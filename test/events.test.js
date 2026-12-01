// The read APIs behind the Live Gate page: events, devices, gate state, snapshots, and the
// security headers on every reply.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEVICES, JPEG, START, USERS, getJson, postJson, startTestServer } from './helpers.js';
import { istDayStart } from '../src/routes/query.js';

async function seedEvents(s) {
  const camera = `${s.base}/ingest/http/${s.tokens.camera}`;
  const reads = [
    [camera, { plate: 'KA05MG1909', confidence: 98 }],      // 1 allowed
    [camera, { plate: 'MH12AB1234', confidence: 97 }],      // 2 blocked
    [camera, { plate: 'GJ01ZZ0001', confidence: 96 }],      // 3 unknown
    [camera, { plate: 'KA05MG19G9', confidence: 70 }],      // 4 review
    [`${s.base}/ingest/http/${s.tokens.exitCamera}`, { plate: 'GJ01ZZ0002', confidence: 90 }], // 5 review: exit without recorded entry
  ];
  for (const [url, body] of reads) {
    s.advance(60);
    assert.equal((await postJson(url, body)).status, 200);
  }
}

test('GET /api/events lists newest first with paging', async (t) => {
  const s = await startTestServer(t);
  await seedEvents(s);
  const cookie = { Cookie: s.cookieFor(USERS.guard) };
  const all = await getJson(`${s.base}/api/events`, cookie);
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.items.map((e) => e.id), [5, 4, 3, 2, 1]);
  assert.deepEqual([all.body.page, all.body.size, all.body.total], [1, 25, 5]);
  assert.equal(all.body.items[0].device_name, 'Exit camera');
  assert.equal('meta' in all.body.items[0], false);

  const page2 = await getJson(`${s.base}/api/events?size=2&page=2`, cookie);
  assert.deepEqual(page2.body.items.map((e) => e.id), [3, 2]);
});

test('GET /api/events filters by plate, decision, device, pending and date', async (t) => {
  const s = await startTestServer(t);
  await seedEvents(s);
  const ids = async (query) => (await getJson(`${s.base}/api/events?${query}`, { Cookie: s.cookieFor(USERS.guard) })).body.items.map((e) => e.id);

  assert.deepEqual(await ids('plate=ka 05'), [4, 1]);       // normalised, partial
  assert.deepEqual(await ids('plate=gj01zz'), [5, 3]);
  assert.deepEqual(await ids('decision=unknown'), [3]);
  assert.deepEqual(await ids('decision=review'), [5, 4]);
  assert.deepEqual(await ids('decision=allowed,blocked'), [2, 1]);
  assert.deepEqual(await ids(`device=${DEVICES.exitCamera}`), [5]);
  assert.deepEqual(await ids('pending=1'), [5, 4, 3]);

  // START is 15 Jan 2027, 13:30 India time; all seeded events are that afternoon.
  assert.deepEqual(await ids('from=2027-01-15&to=2027-01-15'), [5, 4, 3, 2, 1]);
  assert.deepEqual(await ids('from=2027-01-16'), []);
  assert.deepEqual(await ids('to=2027-01-14'), []);
  assert.deepEqual(await ids(`from=${START + 150}`), [5, 4, 3]); // epoch seconds work too

  // A resolved event leaves the queue.
  s.db.prepare("UPDATE events SET resolved_action = 'deny', resolved_by = 1, resolved_at = 0 WHERE id = 3").run();
  assert.deepEqual(await ids('pending=1'), [5, 4]);
});

test('GET /api/events rejects bad filters with 400 and needs a login', async (t) => {
  const s = await startTestServer(t);
  const cookie = { Cookie: s.cookieFor(USERS.guard) };
  for (const query of ['decision=maybe', 'decision=allowed,', 'device=abc', 'from=2027-02-30', 'to=yesterday', 'size=500', 'page=0', 'pending=yes', 'plate=a&plate=b']) {
    const reply = await getJson(`${s.base}/api/events?${query}`, cookie);
    assert.equal(reply.status, 400, query);
    assert.equal(typeof reply.body.error, 'string');
  }
  assert.equal((await getJson(`${s.base}/api/events`)).status, 401);
});

test('GET /api/events/:id returns one event with its debug payload; unknown ids are 404', async (t) => {
  const s = await startTestServer(t);
  await seedEvents(s);
  const cookie = { Cookie: s.cookieFor(USERS.guard) };
  const one = await getJson(`${s.base}/api/events/2`, cookie);
  assert.equal(one.body.event.plate, 'MH12AB1234');
  assert.equal(one.body.event.decision, 'blocked');
  assert.deepEqual(one.body.event.meta, { plate: 'MH12AB1234', confidence: 97 });
  for (const id of ['999', 'abc', '0']) assert.equal((await getJson(`${s.base}/api/events/${id}`, cookie)).status, 404, id);
});

test('GET /api/devices lists lanes without any token data for guards', async (t) => {
  const s = await startTestServer(t);
  const reply = await getJson(`${s.base}/api/devices`, { Cookie: s.cookieFor(USERS.guard) });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.devices.map((d) => d.name), ['Manual gate', 'Main gate camera', 'Old camera', 'Exit camera']);
  for (const device of reply.body.devices) {
    assert.deepEqual(Object.keys(device).sort(),
      ['adapter_label', 'adapter_type', 'created_at', 'direction', 'enabled', 'id', 'last_seen_at', 'name']);
  }
  assert.deepEqual(reply.body.devices.map((d) => d.enabled), [true, true, false, true]);
  assert.equal(reply.body.devices[1].adapter_label, 'Generic HTTP (JSON)');
  assert.equal((await getJson(`${s.base}/api/devices`)).status, 401);
});

test('GET /api/gate/state reports open barriers and the server time', async (t) => {
  const s = await startTestServer(t);
  const cookie = { Cookie: s.cookieFor(USERS.guard) };
  const before = await getJson(`${s.base}/api/gate/state`, cookie);
  assert.deepEqual(before.body.barriers, []);
  assert.ok(Math.abs(before.body.now - Date.now() / 1000) < 5);

  await postJson(`${s.base}/ingest/http/${s.tokens.camera}`, { plate: 'KA05MG1909' });
  const after = await getJson(`${s.base}/api/gate/state`, cookie);
  assert.deepEqual(after.body.barriers, [{ deviceId: DEVICES.camera, state: 'open', since: START, eventId: 1 }]);
});

test('a heartbeat broadcasts device:status', async (t) => {
  const s = await startTestServer(t);
  await postJson(`${s.base}/ingest/http/${s.tokens.camera}`, { heartbeat: true });
  const status = s.messages.find((m) => m.type === 'device:status');
  assert.equal(status.data.id, DEVICES.camera);
  assert.equal(status.data.name, 'Main gate camera');
  assert.equal(status.data.enabled, true);
  assert.ok(status.data.last_seen_at > 0);
  assert.equal('token_hint' in status.data, false);
});

test('snapshots need a login, are served with a fixed type, and only for pipeline file names', async (t) => {
  const s = await startTestServer(t);
  await postJson(`${s.base}/ingest/http/${s.tokens.camera}`, { plate: 'KA05MG1909', imageBase64: JPEG.toString('base64') });
  const cookie = { Cookie: s.cookieFor(USERS.guard) };

  const image = await fetch(`${s.base}/snapshots/1_full.jpg`, { headers: cookie });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), JPEG);

  assert.equal((await fetch(`${s.base}/snapshots/1_full.jpg`)).status, 401);
  for (const name of ['2_full.jpg', '1_full.gif', 'gate.db', '..%2Fgate.db', '..%5Cgate.db', '1_full.jpg.bak', '.env']) {
    assert.equal((await fetch(`${s.base}/snapshots/${name}`, { headers: cookie })).status, 404, name);
  }
});

test('pages are served with a strict Content-Security-Policy', async (t) => {
  const s = await startTestServer(t);
  for (const path of ['/', '/login.html', '/css/style.css', '/js/pages/live.js']) {
    const response = await fetch(`${s.base}${path}`);
    assert.equal(response.status, 200, path);
    const csp = response.headers.get('content-security-policy');
    assert.match(csp, /default-src 'self'/, path);
    assert.match(csp, /script-src 'self'(;|$)/, path);
    assert.match(csp, /frame-ancestors 'none'/, path);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  }
  assert.match((await fetch(`${s.base}/js/api.js`)).headers.get('content-type'), /javascript/);
});

test('istDayStart converts India dates and rejects impossible ones', () => {
  assert.equal(istDayStart('2027-01-15'), Date.UTC(2027, 0, 14, 18, 30) / 1000);
  for (const bad of ['2027-02-30', '2027-13-01', '15-01-2027', '2027-1-5', '', undefined]) assert.equal(istDayStart(bad), null, String(bad));
});
