// Phase 15: visitor passes (the decision rule, uses, the API) and the CSV bulk import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../src/pipeline/decide.js';
import { passStatus } from '../src/passes.js';
import { START, USERS, getJson, postJson, sendJson, startTestServer } from './helpers.js';

const HOUR = 3600;
const OPTIONS = { confAuto: 85 };
const pass = (overrides = {}) => ({
  id: 7, plate: 'GJ01ZZ0001', type: 'guest', host_flat: 'A-503', valid_from: 1000, valid_until: 1000 + 2 * HOUR,
  uses_allowed: null, uses_count: 0, cancelled_at: null, ...overrides,
});
const read = (plate, extra = {}) => ({ plate, confidence: 96, now: 2000, ...extra });
const registry = [{ id: 1, plate: 'KA05MG1909', category: 'resident', status: 'allowed', valid_from: null, valid_until: null },
  { id: 2, plate: 'MH12AB1234', category: 'resident', status: 'blocked', valid_from: null, valid_until: null }];

/* ---------- The rule (pure) ---------- */

test('rule 4b: an active pass lets the car in, with the flat in the reason', () => {
  assert.deepEqual(decide(read('GJ01ZZ0001'), registry, OPTIONS, [pass()]),
    { decision: 'allowed', reason: 'Visitor pass: guest of A-503', vehicleId: null, passId: 7 });
  assert.equal(decide(read('GJ01ZZ0001'), registry, OPTIONS, [pass({ type: 'cab' })]).reason, 'Cab pass: for A-503');
  // Unsure reads wait for a guard, as for a registered car.
  assert.deepEqual(decide(read('GJ01ZZ0001', { confidence: 60 }), registry, OPTIONS, [pass()]).decision, 'review');
});

test('rule 4b: used up, not yet started, ended or cancelled', () => {
  const once = pass({ uses_allowed: 1, uses_count: 1 });
  assert.deepEqual(decide(read('GJ01ZZ0001'), registry, OPTIONS, [once]),
    { decision: 'expired', reason: 'Pass already used', vehicleId: null, passId: 7 });
  assert.equal(decide(read('GJ01ZZ0001', { direction: 'OUT' }), registry, OPTIONS, [once]).decision, 'allowed', 'leaving never uses a pass');
  assert.equal(decide(read('GJ01ZZ0001', { now: 500 }), registry, OPTIONS, [pass()]).reason, 'Pass not yet valid');
  // Ended or cancelled passes are ignored: the car is simply not registered.
  assert.equal(decide(read('GJ01ZZ0001', { now: 99_999 }), registry, OPTIONS, [pass()]).decision, 'unknown');
  assert.equal(decide(read('GJ01ZZ0001'), registry, OPTIONS, [pass({ cancelled_at: 1500 })]).decision, 'unknown');
  // Of two passes, the one that works now wins.
  assert.equal(decide(read('GJ01ZZ0001'), registry, OPTIONS, [once, pass({ id: 8 })]).passId, 8);
});

test('a blocked registered car wins over a pass, and misreads consider active passes', () => {
  assert.equal(decide(read('MH12AB1234'), registry, OPTIONS, [pass({ plate: 'MH12AB1234' })]).decision, 'blocked');
  assert.deepEqual(decide(read('GJ01ZZ0081'), registry, OPTIONS, [pass()]),
    { decision: 'review', reason: 'Possible misread of GJ01ZZ0001 (visitor pass)', vehicleId: null, passId: 7 });
  assert.equal(decide(read('GJ01ZZ0081'), registry, OPTIONS, [pass({ cancelled_at: 1 })]).decision, 'unknown');
});

test('pass status', () => {
  assert.equal(passStatus(pass(), 2000), 'active');
  assert.equal(passStatus(pass(), 500), 'upcoming');
  assert.equal(passStatus(pass(), 99_999), 'expired');
  assert.equal(passStatus(pass({ uses_allowed: 1, uses_count: 1 }), 2000), 'used');
  assert.equal(passStatus(pass({ cancelled_at: 1 }), 2000), 'cancelled');
});

/* ---------- Through the API and the pipeline ---------- */

async function setup(t) {
  const s = await startTestServer(t);
  const guard = { Cookie: (await s.login('guard')).cookie };
  const admin = { Cookie: (await s.login('admin')).cookie };
  const newPass = (body, who = guard) => postJson(`${s.base}/api/passes`, {
    plate: 'GJ01ZZ0001', type: 'guest', host_flat: 'A-503', valid_from: START, valid_until: START + 2 * HOUR, ...body,
  }, who);
  // The manual adapter replies like a camera's (status, decision, eventId); the reason is on the event.
  const gateRead = async (plate, extra = {}) => {
    const reply = await postJson(`${s.base}/api/ingest/manual`, { deviceId: 1, plate, confidence: 96, ...extra }, guard);
    if (reply.body?.eventId) reply.body.reason = s.event(reply.body.eventId).reason;
    return reply;
  };
  return { s, guard, admin, newPass, gateRead };
}

test('done-when: a "next 2 hours" pass lets the unknown visitor in; with Allow once, a second entry is "Pass already used"', async (t) => {
  const { s, newPass, gateRead } = await setup(t);
  const created = await newPass({ allow_once: true, visitor_name: 'R. Mehta' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual([created.body.pass.status, created.body.pass.uses_allowed, created.body.pass.reason], ['active', 1, 'Visitor pass: guest of A-503']);

  const first = await gateRead('GJ01ZZ0001');
  assert.deepEqual([first.body.decision, first.body.reason], ['allowed', 'Visitor pass: guest of A-503']);
  assert.equal(s.event(first.body.eventId).pass_id, created.body.pass.id);
  assert.equal(s.messages.some((m) => m.type === 'gate:command' && m.data.eventId === first.body.eventId && m.data.action === 'open'), true);
  const used = s.messages.findLast((m) => m.type === 'pass:changed').data;
  assert.deepEqual([used.uses_count, used.status], [1, 'used']);

  // Inside now: the car on the pass, with its host flat.
  const inside = (await getJson(`${s.base}/api/presence`, { Cookie: s.cookieFor(USERS.guard) })).body.items;
  assert.deepEqual(inside.map((i) => [i.plate, i.pass_flat, i.stay_category]), [['GJ01ZZ0001', 'A-503', 'visitor']]);

  s.advance(60); // past the debounce window: a second arrival
  const second = await gateRead('GJ01ZZ0001');
  assert.deepEqual([second.body.decision, second.body.reason], ['expired', 'Pass already used']);
  assert.equal(s.messages.some((m) => m.type === 'gate:command' && m.data.eventId === second.body.eventId && m.data.action === 'deny'), true);

  // Leaving by the exit camera still works on the used-up pass.
  const out = await postJson(`${s.base}/api/ingest/manual`, { deviceId: 4, plate: 'GJ01ZZ0001', confidence: 96 }, { Cookie: s.cookieFor(USERS.guard) });
  assert.equal(out.body.decision, 'allowed');
});

test('a low-confidence read on a pass goes to review, and approving it uses the pass', async (t) => {
  const { s, guard, newPass, gateRead } = await setup(t);
  const { body } = await newPass({ allow_once: true });
  const unsure = await gateRead('GJ01ZZ0001', { confidence: 60 });
  assert.deepEqual([unsure.body.decision, unsure.body.reason], ['review', 'Low confidence (60); Visitor pass: guest of A-503']);
  assert.equal(s.db.prepare('SELECT uses_count FROM passes WHERE id = ?').get(body.pass.id).uses_count, 0, 'not used before the guard decides');
  await sendJson('PATCH', `${s.base}/api/events/${unsure.body.eventId}/resolve`, { action: 'approve' }, guard);
  assert.equal(s.db.prepare('SELECT uses_count FROM passes WHERE id = ?').get(body.pass.id).uses_count, 1);
});

test('approving a possible misread of a pass plate counts the car under the pass plate', async (t) => {
  const { s, guard, newPass, gateRead } = await setup(t);
  await newPass({});
  const misread = await gateRead('GJ01ZZ0081');
  assert.equal(misread.body.reason, 'Possible misread of GJ01ZZ0001 (visitor pass)');
  await sendJson('PATCH', `${s.base}/api/events/${misread.body.eventId}/resolve`, { action: 'approve' }, guard);
  assert.deepEqual(s.db.prepare('SELECT plate FROM presence').all().map((r) => r.plate), ['GJ01ZZ0001']);
});

test('pass not yet valid, cancelled, and the checks on a new pass', async (t) => {
  const { s, guard, admin, newPass, gateRead } = await setup(t);
  const later = await newPass({ valid_from: START + 3 * HOUR, valid_until: START + 5 * HOUR });
  assert.equal(later.body.pass.status, 'upcoming');
  assert.equal((await gateRead('GJ01ZZ0001')).body.reason, 'Pass not yet valid');

  const cancel = await postJson(`${s.base}/api/passes/${later.body.pass.id}/cancel`, {}, admin);
  assert.deepEqual([cancel.status, cancel.body.pass.status, cancel.body.pass.cancelled_by_name], [200, 'cancelled', 'admin']);
  assert.equal((await postJson(`${s.base}/api/passes/${later.body.pass.id}/cancel`, {}, admin)).status, 409);
  assert.equal((await postJson(`${s.base}/api/passes/999/cancel`, {}, admin)).status, 404);
  s.advance(60);
  assert.equal((await gateRead('GJ01ZZ0001')).body.decision, 'unknown', 'a cancelled pass no longer counts');

  const refused = async (body) => {
    const reply = await newPass(body);
    return [reply.status, reply.body.field];
  };
  assert.deepEqual(await refused({ plate: 'NOT A PLATE' }), [400, 'plate']);
  assert.deepEqual(await refused({ plate: 'KA05MG1909' }), [400, 'plate'], 'a registered plate: the registry decides');
  assert.deepEqual(await refused({ host_flat: '' }), [400, 'host_flat']);
  assert.deepEqual(await refused({ type: 'vip' }), [400, 'type']);
  assert.deepEqual(await refused({ valid_until: START + 8 * 24 * HOUR }), [400, 'valid_until'], 'at most 7 days');
  assert.deepEqual(await refused({ valid_from: START - 5 * HOUR, valid_until: START - HOUR }), [400, 'valid_until']);
  assert.equal((await getJson(`${s.base}/api/passes`)).status, 401);

  const list = (await getJson(`${s.base}/api/passes`, guard)).body;
  assert.deepEqual([list.active.length, list.upcoming.length, list.ended.map((p) => p.status)], [0, 0, ['cancelled']]);
  assert.deepEqual(s.audit().filter((r) => r.action.startsWith('pass.')).map((r) => [r.action, r.user_id]),
    [['pass.create', USERS.guard], ['pass.cancel', USERS.admin]]);
});

test('the pass end counts for overstay like a registered visitor\'s', async (t) => {
  const { s, newPass, gateRead } = await setup(t);
  await newPass({ valid_until: START + 30 * 60 }); // half an hour, shorter than the 4 h visitor limit
  await gateRead('GJ01ZZ0001');
  s.advance(31 * 60);
  const [alert] = s.overstay.check();
  assert.match(alert.message, /^Visitor GJ01ZZ0001 is still inside; the pass ended at /);
});

/* ---------- CSV import (the server half; the parser is tested in csv.test.js) ---------- */

const vehicleRow = (line, plate, extra = {}) => ({ line, plate, owner_name: `Owner ${line}`, category: 'resident', ...extra });

test('import: admin only, at most 2000 rows, each row checked again, duplicates caught, one audit row', async (t) => {
  const { s, guard, admin } = await setup(t);
  const url = `${s.base}/api/vehicles/import`;
  assert.equal((await postJson(url, { rows: [vehicleRow(2, 'MH01AB1111')] }, guard)).status, 403);
  assert.equal((await postJson(url, { rows: [] }, admin)).status, 400);
  assert.equal((await postJson(url, { rows: Array.from({ length: 2001 }, (_, i) => vehicleRow(i + 2, 'MH01AB1111')) }, admin)).status, 400);

  const reply = await postJson(url, {
    rows: [
      vehicleRow(2, 'mh01 ab 1111', { flat: 'C-1', valid_until: '2027-03-31' }),
      vehicleRow(3, 'MH01AB2222', { category: 'visitor', status: 'blocked' }),
      vehicleRow(4, 'KA05MG1909'),                         // registered already
      vehicleRow(5, 'MH01AB1111'),                         // twice in the file
      vehicleRow(6, 'NOTAPLATE'),
      vehicleRow(7, 'MH01AB3333', { category: 'alien' }),
      vehicleRow(8, 'MH01AB4444', { owner_name: '' }),
    ],
  }, admin);
  assert.equal(reply.status, 200);
  assert.deepEqual([reply.body.added, reply.body.skipped], [2, 5]);
  assert.deepEqual(reply.body.results.map((r) => [r.line, r.status, r.field ?? null]), [
    [2, 'added', null], [3, 'added', null], [4, 'skipped', 'plate'], [5, 'skipped', 'plate'],
    [6, 'skipped', 'plate'], [7, 'skipped', 'category'], [8, 'skipped', 'owner_name'],
  ]);
  assert.match(reply.body.results[3].reason, /more than once/);
  const added = s.db.prepare("SELECT plate, flat, status, valid_until FROM vehicles WHERE plate LIKE 'MH01AB%' ORDER BY plate").all().map((r) => ({ ...r }));
  assert.deepEqual(added.map((r) => [r.plate, r.flat, r.status]), [['MH01AB1111', 'C-1', 'allowed'], ['MH01AB2222', null, 'blocked']]);
  assert.ok(added[0].valid_until > 0, 'dates are read like the vehicle form reads them');
  assert.deepEqual(s.audit().filter((r) => r.action === 'vehicle.import').map((r) => JSON.parse(r.details)), [{ file_rows: 7, rows: 7, added: 2, skipped: 5 }]);
  // The browser sends only the rows it found valid, and says how many the file had.
  await postJson(url, { rows: [vehicleRow(2, 'MH01AB5555')], file_rows: 20 }, admin);
  assert.deepEqual(JSON.parse(s.audit().at(-1).details), { file_rows: 20, rows: 1, added: 1, skipped: 19 });

  const plates = await getJson(`${s.base}/api/vehicles/plates`, admin);
  assert.ok(plates.body.plates.includes('MH01AB2222'));
  assert.equal((await getJson(`${s.base}/api/vehicles/plates`, guard)).status, 403);
});
