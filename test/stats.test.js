// GET /api/stats/today: the Live Gate cards and hourly chart. "Today" is the India-time day
// of the server clock; the cards must agree with the History page's filters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { START, USERS, getJson, postJson, startTestServer } from './helpers.js';
import { DAY_SECONDS, istDayStart } from '../src/routes/query.js';

// START is 15 Jan 2027, 13:30 India time.
const DAY = '2027-01-15';
const DAY_START = istDayStart(DAY);
const HOUR = 3600;

async function setup(t) {
  const s = await startTestServer(t);
  let clock = START;
  const setClock = (time) => {
    s.advance(time - clock);
    clock = time;
  };
  const read = async (time, token, plate, confidence = 96) => {
    setClock(time);
    const reply = await postJson(`${s.base}/ingest/http/${token}`, { plate, confidence });
    assert.equal(reply.body.status, 'ok', `${plate} at ${time}`);
  };
  const stats = async () => (await getJson(`${s.base}/api/stats/today`, { Cookie: s.cookieFor(USERS.guard) })).body;
  return { s, setClock, read, stats };
}

test('counts today\'s events by decision and direction, hour by hour in India time', async (t) => {
  const { s, setClock, read, stats } = await setup(t);
  const { camera, exitCamera } = s.tokens;
  await read(DAY_START - 60, camera, 'GJ01ZZ0001');                  // yesterday 23:59: not today
  await read(DAY_START, camera, 'KA05MG1909');                       // 00:00:00, allowed
  await read(DAY_START + 9 * HOUR + 10, camera, 'MH12AB1234');       // 09:00, blocked
  await read(DAY_START + 9 * HOUR + 3599, camera, 'KA05MG1909');     // 09:59:59, allowed
  await read(DAY_START + 13 * HOUR, exitCamera, 'GJ01ZZ0002');       // 13:00, exit with no entry: review
  await read(DAY_START + 23 * HOUR + 3599, camera, 'KA05MG19G9', 70); // 23:59:59, review
  await read(DAY_START + DAY_SECONDS, camera, 'GJ01ZZ0003');         // tomorrow 00:00: not today

  setClock(START);
  const today = await stats();
  assert.deepEqual([today.day, today.from, today.to, today.now], [DAY, DAY_START, DAY_START + DAY_SECONDS, START]);
  assert.deepEqual(today.counts, {
    total: 5, entries: 4, exits: 1, allowed: 2, blocked: 1, expired: 0, review: 2, unknown: 0,
  });
  const hourly = new Array(24).fill(0);
  hourly[0] = 1;
  hourly[9] = 2;
  hourly[13] = 1;
  hourly[23] = 1;
  assert.deepEqual(today.hourly, hourly);
  assert.equal(today.hourly.reduce((a, b) => a + b), today.counts.total);

  // Awaiting review matches the review queue: every unresolved one, whatever the day.
  assert.equal(today.pending, 4);
  s.db.prepare("UPDATE events SET resolved_action = 'approve', resolved_by = 1, resolved_at = 0 WHERE plate = 'GJ01ZZ0001'").run();
  assert.equal((await stats()).pending, 3);

  // Each card agrees with the History filter it links to.
  const guard = { Cookie: s.cookieFor(USERS.guard) };
  const historyTotal = async (query) => (await getJson(`${s.base}/api/events?from=${DAY}&to=${DAY}${query}`, guard)).body.total;
  assert.equal(await historyTotal(''), today.counts.total);
  assert.equal(await historyTotal('&decision=allowed'), today.counts.allowed);
  assert.equal(await historyTotal('&decision=blocked'), today.counts.blocked);
  assert.equal(await historyTotal('&decision=unknown'), today.counts.unknown);
  assert.equal((await getJson(`${s.base}/api/events?pending=1`, guard)).body.total, 3);
});

test('at midnight India time the day starts over', async (t) => {
  const { s, setClock, read, stats } = await setup(t);
  await read(DAY_START + 23 * HOUR, s.tokens.camera, 'KA05MG1909');
  await read(DAY_START + DAY_SECONDS + 5, s.tokens.camera, 'MH12AB1234');

  setClock(DAY_START + DAY_SECONDS - 1); // 23:59:59
  assert.equal((await stats()).counts.total, 1);
  setClock(DAY_START + DAY_SECONDS + 10); // 00:00:10 the next day
  const next = await stats();
  assert.equal(next.day, '2027-01-16');
  assert.deepEqual([next.counts.total, next.counts.blocked, next.hourly[0]], [1, 1, 1]);
});

test('an empty day is all zeros, and stats need a login', async (t) => {
  const { s, stats } = await setup(t);
  const empty = await stats();
  assert.deepEqual(empty.counts, { total: 0, entries: 0, exits: 0, allowed: 0, blocked: 0, expired: 0, review: 0, unknown: 0 });
  assert.deepEqual(empty.hourly, new Array(24).fill(0));
  assert.equal(empty.pending, 0);
  assert.equal((await getJson(`${s.base}/api/stats/today`)).status, 401);
});
