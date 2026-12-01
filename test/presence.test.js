// Phase 13: who is inside, visits, exit rules in the pipeline, overstay alerts on a fake
// clock, acknowledging alerts, the vehicle profile and the header search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEVICES, START, USERS, getJson, postJson, sendJson, startTestServer } from './helpers.js';

const DAY = 24 * 60 * 60;

async function setup(t, options) {
  const s = await startTestServer(t, options);
  const guard = { Cookie: s.cookieFor(USERS.guard) };
  const admin = { Cookie: s.cookieFor(USERS.admin, 'admin') };
  let clock = START;
  const at = (time) => {
    s.advance(time - clock);
    clock = time;
  };
  const send = async (token, plate, confidence = 96) => (await postJson(`${s.base}/ingest/http/${token}`, { plate, confidence })).body;
  const inAt = (time, plate, confidence) => { at(time); return send(s.tokens.camera, plate, confidence); };
  const outAt = (time, plate, confidence) => { at(time); return send(s.tokens.exitCamera, plate, confidence); };
  const presence = () => s.db.prepare('SELECT plate, vehicle_id, entered_event_id, entered_at FROM presence ORDER BY plate').all().map((r) => ({ ...r }));
  const visits = () => s.db.prepare('SELECT plate, entry_event_id, exit_event_id, entered_at, exited_at, duration_s FROM visits ORDER BY id').all().map((r) => ({ ...r }));
  const vehicle = (plate, category, extra = {}) => s.db.prepare(`
    INSERT INTO vehicles (plate, owner_name, category, status, valid_from, valid_until, created_at)
    VALUES (?, ?, ?, 'allowed', ?, ?, 0)`).run(plate, `${category} owner`, category, extra.validFrom ?? null, extra.validUntil ?? null);
  const resolve = (id, action, headers = guard) => sendJson('PATCH', `${s.base}/api/events/${id}/resolve`, { action }, headers);
  return { s, guard, admin, at, inAt, outAt, presence, visits, vehicle, resolve };
}

/* ---------- Presence and visits ---------- */

test('a resident coming in is inside; going out ends the visit with its duration', async (t) => {
  const { s, guard, inAt, outAt, presence, visits } = await setup(t);
  const entry = await inAt(START + 60, 'KA05MG1909', 98);
  assert.equal(entry.decision, 'allowed');
  assert.deepEqual(presence(), [{ plate: 'KA05MG1909', vehicle_id: 1, entered_event_id: entry.eventId, entered_at: START + 60 }]);

  const list = (await getJson(`${s.base}/api/presence`, guard)).body;
  assert.deepEqual(list.items.map((i) => [i.plate, i.owner_name, i.stay_category, i.overstay]), [['KA05MG1909', 'D. Harale', 'resident', false]]);
  assert.deepEqual(list.summary, { total: 1, visitors: 0, visitorSlots: 10 });
  assert.deepEqual((await getJson(`${s.base}/api/stats/today`, guard)).body.inside, { total: 1, visitors: 0, visitorSlots: 10 });

  const exit = await outAt(START + 60 + 2 * 3600, 'KA05MG1909', 98);
  assert.equal(exit.decision, 'allowed');
  assert.deepEqual(presence(), []);
  assert.deepEqual(visits(), [{
    plate: 'KA05MG1909', entry_event_id: entry.eventId, exit_event_id: exit.eventId,
    entered_at: START + 60, exited_at: START + 60 + 7200, duration_s: 7200,
  }]);
});

test('an exit with no recorded entry is a visit without a start; a second entry closes the first stay', async (t) => {
  const { s, inAt, outAt, presence, visits } = await setup(t);
  const out = await outAt(START + 60, 'KA05MG1909', 98);
  assert.deepEqual(visits(), [{ plate: 'KA05MG1909', entry_event_id: null, exit_event_id: out.eventId, entered_at: null, exited_at: START + 60, duration_s: null }]);

  const first = await inAt(START + 120, 'KA05MG1909', 98);
  const second = await inAt(START + 600, 'KA05MG1909', 98); // left unseen in between
  assert.deepEqual(presence()[0].entered_event_id, second.eventId);
  assert.deepEqual(visits()[1], { plate: 'KA05MG1909', entry_event_id: first.eventId, exit_event_id: null, entered_at: START + 120, exited_at: null, duration_s: null });
  assert.equal(JSON.parse(s.event(second.eventId).meta).presence, 're-entry without exit');
});

test('a read the gate does not open for changes nothing; a guard approve does', async (t) => {
  const { s, inAt, presence, resolve, outAt } = await setup(t);
  const blocked = await inAt(START + 60, 'MH12AB1234', 97);
  const unknown = await inAt(START + 120, 'GJ01ZZ0001');
  const misread = await inAt(START + 180, 'KA05MG19G9', 70);
  assert.deepEqual([blocked.decision, unknown.decision, misread.decision], ['blocked', 'unknown', 'review']);
  assert.deepEqual(presence(), []);

  assert.equal((await resolve(unknown.eventId, 'deny')).status, 200);
  assert.deepEqual(presence(), []);

  // A guard lets the unknown car in later: it is now inside, as a visitor (no vehicle).
  const again = await inAt(START + 900, 'GJ01ZZ0001');
  assert.equal((await resolve(again.eventId, 'approve')).status, 200);
  // Approving "possible misread of KA05MG1909" lets in that registered car.
  assert.equal((await resolve(misread.eventId, 'approve')).status, 200);
  assert.deepEqual(presence().map((p) => [p.plate, p.vehicle_id, p.entered_event_id]),
    [['GJ01ZZ0001', null, again.eventId], ['KA05MG1909', 1, misread.eventId]]);

  // On its way out the visitor's plate is still unregistered, but its entry was recorded.
  const leave = await outAt(START + 1800, 'GJ01ZZ0001');
  assert.deepEqual([leave.decision, s.event(leave.eventId).reason], ['allowed', 'Leaving: entry was recorded']);
  assert.deepEqual(presence().map((p) => p.plate), ['KA05MG1909']);
});

/* ---------- Exit rules in the pipeline ---------- */

test('exit lane, open_all: a blocked car is let out with an alert; an expired visitor can leave', async (t) => {
  const { s, guard, outAt, vehicle } = await setup(t);
  vehicle('MH14XY7777', 'visitor', { validUntil: START - DAY });

  const blocked = await outAt(START + 60, 'MH12AB1234', 97);
  assert.deepEqual([blocked.decision, s.event(blocked.eventId).reason], ['blocked', 'Blocked vehicle']);
  const command = (eventId) => s.db.prepare('SELECT action FROM gate_commands WHERE event_id = ?').get(eventId)?.action;
  assert.equal(command(blocked.eventId), 'open');
  const alert = s.messages.find((m) => m.type === 'alert:new').data;
  assert.deepEqual([alert.type, alert.plate, alert.event_id, alert.message], ['blocked_exit', 'MH12AB1234', blocked.eventId, 'Blocked vehicle MH12AB1234 left']);
  // Browsers hear about the event before the alert that points to it.
  const order = s.messages.map((m) => m.type);
  assert.ok(order.indexOf('event:new') < order.indexOf('alert:new'));

  const expired = await outAt(START + 120, 'MH14XY7777', 95);
  assert.deepEqual([expired.decision, command(expired.eventId)], ['expired', 'open']);
  assert.equal((await getJson(`${s.base}/api/alerts`, guard)).body.items.length, 1, 'no alert for an ended pass');

  const stranger = await outAt(START + 180, 'GJ01ZZ0009');
  assert.deepEqual([stranger.decision, s.event(stranger.eventId).reason, command(stranger.eventId)], ['review', 'Exit without recorded entry', undefined]);
});

test('exit lane, same_as_entry: exits follow the entry rules', async (t) => {
  const { s, outAt } = await setup(t, { exitPolicy: 'same_as_entry' });
  const blocked = await outAt(START + 60, 'MH12AB1234', 97);
  assert.deepEqual([blocked.decision, s.db.prepare('SELECT action FROM gate_commands WHERE event_id = ?').get(blocked.eventId).action], ['blocked', 'deny']);
  assert.equal(s.messages.some((m) => m.type === 'alert:new'), false);
  assert.equal((await outAt(START + 120, 'GJ01ZZ0009')).decision, 'unknown');
});

/* ---------- Overstay ---------- */

test('a visitor over the time limit raises one overstay alert; residents never do', async (t) => {
  const { s, guard, inAt, vehicle } = await setup(t, { limits: { visitorMaxMinutes: 1, deliveryMaxMinutes: 30, visitorSlots: 10 } });
  vehicle('GJ05AB1234', 'visitor');
  await inAt(START + 60, 'GJ05AB1234');
  await inAt(START + 60, 'KA05MG1909', 98);

  s.advance(30); // 30 s inside
  assert.deepEqual(s.overstay.check(), []);
  s.advance(31); // 61 s inside
  const [alert] = s.overstay.check();
  assert.deepEqual([alert.type, alert.plate, alert.message], ['overstay', 'GJ05AB1234', 'Visitor GJ05AB1234 has been inside longer than the 1 min limit (entered 2027-01-15 13:31)']);
  assert.deepEqual(s.messages.filter((m) => m.type === 'alert:new').map((m) => m.data.id), [alert.id]);
  s.advance(600);
  assert.deepEqual(s.overstay.check(), [], 'only once per stay');

  const list = (await getJson(`${s.base}/api/presence`, guard)).body.items;
  assert.deepEqual(list.map((i) => [i.plate, i.overstay, i.overstay_why]), [['GJ05AB1234', true, 'time'], ['KA05MG1909', false, null]]);
});

test('deliveries have their own limit, and a visitor pass ending counts as overstay', async (t) => {
  const { s, inAt, vehicle } = await setup(t);
  vehicle('MH01DE3344', 'delivery');
  vehicle('MH14XY7777', 'visitor', { validUntil: START + 600 });
  await inAt(START + 60, 'MH01DE3344', 97);
  await inAt(START + 60, 'MH14XY7777', 97);

  s.advance(10 * 60); // 10 min in: the pass (ends at START + 600) has ended, the delivery is fine
  assert.deepEqual(s.overstay.check().map((a) => a.plate), ['MH14XY7777']);
  assert.match(s.messages.at(-1).data.message, /^Visitor MH14XY7777 is still inside; the pass ended at /);
  s.advance(21 * 60); // 31 min in
  assert.deepEqual(s.overstay.check().map((a) => [a.plate, a.message]), [['MH01DE3344', 'Delivery MH01DE3344 has been inside longer than the 30 min limit (entered 2027-01-15 13:31)']]);
});

test('a guard acknowledges an alert: gone from the open list, broadcast and audited', async (t) => {
  const { s, guard, admin, outAt } = await setup(t);
  await outAt(START + 60, 'MH12AB1234', 97);
  const { items: [alert] } = (await getJson(`${s.base}/api/alerts`, guard)).body;

  const ack = await sendJson('PATCH', `${s.base}/api/alerts/${alert.id}/ack`, undefined, guard);
  assert.equal(ack.status, 200);
  assert.deepEqual([ack.body.alert.ack_by, ack.body.alert.ack_by_name, ack.body.alert.ack_at], [USERS.guard, 'guard', START + 60]);
  assert.deepEqual(s.messages.filter((m) => m.type === 'alert:ack').map((m) => m.data.id), [alert.id]);
  assert.deepEqual((await getJson(`${s.base}/api/alerts`, guard)).body.items, []);
  assert.equal((await getJson(`${s.base}/api/alerts?all=1`, guard)).body.items.length, 1);

  const again = await sendJson('PATCH', `${s.base}/api/alerts/${alert.id}/ack`, undefined, admin);
  assert.deepEqual([again.status, again.body.error], [409, 'already acknowledged by guard']);
  assert.equal((await sendJson('PATCH', `${s.base}/api/alerts/999/ack`, undefined, guard)).status, 404);
  assert.equal((await sendJson('PATCH', `${s.base}/api/alerts/${alert.id}/ack`)).status, 401);
  assert.deepEqual(s.audit().filter((a) => a.action === 'alert.ack').map((a) => [a.user_id, a.entity_id]), [[USERS.guard, alert.id]]);
});

/* ---------- Profile and search ---------- */

test('the profile shows the registry entry, figures, presence, visits and a paged timeline', async (t) => {
  const { s, guard, inAt, outAt } = await setup(t);
  await inAt(START + 60, 'KA05MG1909', 98);
  await outAt(START + 60 + 3600, 'KA05MG1909', 98);
  await inAt(START + 2 * 3600, 'KA05MG1909', 98);

  const profile = (await getJson(`${s.base}/api/profile/ka05mg1909`, guard)).body;
  assert.equal(profile.plate, 'KA05MG1909');
  assert.deepEqual([profile.vehicle.owner_name, profile.vehicle.flat], ['D. Harale', 'A-503']);
  assert.deepEqual(profile.figures, { first_seen: START + 60, last_seen: START + 7200, reads: 3, visits_30d: 1, average_inside_s: 3600 });
  assert.deepEqual([profile.inside.entered_at, profile.inside.device_name], [START + 7200, 'Main gate camera']);
  assert.deepEqual(profile.visits.map((v) => v.duration_s), [3600]);
  assert.deepEqual(profile.timeline.items.map((e) => e.direction), ['IN', 'OUT', 'IN']);
  assert.deepEqual([profile.timeline.page, profile.timeline.total], [1, 3]);

  const stranger = (await getJson(`${s.base}/api/profile/GJ01ZZ0001`, guard)).body;
  assert.deepEqual([stranger.vehicle, stranger.inside, stranger.figures.reads], [null, null, 0]);
  assert.equal((await getJson(`${s.base}/api/profile/AB`, guard)).status, 400);
  assert.equal((await getJson(`${s.base}/api/profile/KA05MG1909?page=0`, guard)).status, 400);
  assert.equal((await getJson(`${s.base}/api/profile/KA05MG1909`)).status, 401);
});

test('search ranks registered plates first, then the most recently seen; near misses when nothing is exact', async (t) => {
  const { s, guard, inAt, vehicle } = await setup(t);
  vehicle('MH12EF1909', 'staff');
  await inAt(START + 60, 'GJ09XY1909');                 // unregistered, seen
  await inAt(START + 120, 'TN07AA1909');                // unregistered, seen later
  const search = async (q) => (await getJson(`${s.base}/api/search?q=${q}`, guard)).body;

  const digits = await search('1909');
  assert.equal(digits.exact, null);
  assert.deepEqual(digits.suffix.map((r) => [r.plate, r.registered]), [
    ['KA05MG1909', true], ['MH12EF1909', true], ['TN07AA1909', false], ['GJ09XY1909', false],
  ]);
  assert.equal(digits.suffix[2].last_seen_at, START + 120);

  const exact = await search('tn 07 aa 1909');
  assert.deepEqual([exact.exact.plate, exact.exact.registered], ['TN07AA1909', false]);

  const misread = await search('KA05MG19G9');
  assert.deepEqual(misread.near.map((r) => r.plate), ['KA05MG1909']);
  for (const q of ['', 'x', 'x'.repeat(21)]) assert.equal((await getJson(`${s.base}/api/search?q=${q}`, guard)).status, 400, q);
  assert.equal((await getJson(`${s.base}/api/search?q=1909`)).status, 401);
});

test('visitors fill the visitor slots shown on the Live Gate', async (t) => {
  const { s, guard, inAt, resolve, vehicle } = await setup(t);
  vehicle('GJ05AB1234', 'visitor');
  await inAt(START + 60, 'GJ05AB1234');
  const stranger = await inAt(START + 120, 'GJ01ZZ0001');
  await resolve(stranger.eventId, 'approve');
  await inAt(START + 180, 'KA05MG1909', 98);
  assert.deepEqual((await getJson(`${s.base}/api/stats/today`, guard)).body.inside, { total: 3, visitors: 2, visitorSlots: 10 });
  assert.equal(DEVICES.exitCamera, 4);
});
