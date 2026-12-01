// Phase 12 server side: vehicle lookup, manual gate open with a required reason, the gate
// log, guards' notes on events, and the review queue's oldest-first order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEVICES, START, USERS, getJson, postJson, startTestServer } from './helpers.js';

async function setup(t) {
  const s = await startTestServer(t);
  const guard = { Cookie: s.cookieFor(USERS.guard) };
  const admin = { Cookie: s.cookieFor(USERS.admin, 'admin') };
  const camera = `${s.base}/ingest/http/${s.tokens.camera}`;
  const read = async (plate, confidence = 96) => {
    s.advance(60);
    return (await postJson(camera, { plate, confidence })).body.eventId;
  };
  return { s, guard, admin, read };
}

/* ---------- Lookup ---------- */

test('lookup finds a vehicle by its last digits, by the whole plate, and suggests near misses', async (t) => {
  const { s, guard, read } = await setup(t);
  s.db.prepare(`INSERT INTO vehicles (plate, owner_name, flat, phone, category, status, valid_until, created_at)
                VALUES ('MH12EF1909', 'K. Joshi', 'C-2', '+919800000009', 'visitor', 'allowed', ?, 0)`).run(START - 1);
  await read('KA05MG1909');
  const lookup = async (q) => (await getJson(`${s.base}/api/lookup?q=${encodeURIComponent(q)}`, guard)).body;

  const byDigits = await lookup('1909');
  assert.equal(byDigits.exact, null);
  assert.deepEqual(byDigits.suffix.map((v) => v.plate), ['KA05MG1909', 'MH12EF1909']);
  const resident = byDigits.suffix[0];
  assert.deepEqual([resident.owner_name, resident.flat, resident.status, resident.pass], ['D. Harale', 'A-503', 'allowed', 'none']);
  assert.deepEqual([resident.last_seen_at, resident.last_seen_device, resident.last_seen_direction], [START + 60, 'Main gate camera', 'IN']);
  const visitor = byDigits.suffix[1];
  assert.deepEqual([visitor.phone, visitor.pass, visitor.last_seen_at], ['+919800000009', 'expired', null]);

  const whole = await lookup('ka 05 mg 1909');
  assert.equal(whole.exact.plate, 'KA05MG1909');
  assert.deepEqual(whole.near, [], 'no "did you mean" when the plate is registered');

  const misread = await lookup('KA05MG19G9');
  assert.equal(misread.exact, null);
  assert.deepEqual(misread.near.map((v) => v.plate), ['KA05MG1909']);

  assert.deepEqual([(await lookup('0000')).suffix, (await lookup('0000')).near], [[], []]);
});

test('lookup refuses a query that is too short or too long, and needs a login', async (t) => {
  const { s, guard } = await setup(t);
  for (const q of ['', '7', '-', 'x'.repeat(21)]) {
    const reply = await getJson(`${s.base}/api/lookup?q=${encodeURIComponent(q)}`, guard);
    assert.equal(reply.status, 400, JSON.stringify(q));
    assert.equal(reply.body.field, 'q');
  }
  assert.equal((await getJson(`${s.base}/api/lookup?q=1&q=2`, guard)).status, 400);
  assert.equal((await getJson(`${s.base}/api/lookup?q=1909`)).status, 401);
});

/* ---------- Manual gate open ---------- */

const manualOpen = (s, deviceId, body, headers) => postJson(`${s.base}/api/gate/${deviceId}/open`, body, headers);

test('a manual open without a reason is refused; "other" needs a note', async (t) => {
  const { s, guard } = await setup(t);
  for (const [body, field] of [
    [{}, 'reason'],
    [{ reason: 'because' }, 'reason'],
    [{ reason: 'other' }, 'note'],
    [{ reason: 'other', note: '   ' }, 'note'],
    [{ reason: 'emergency', note: 'x'.repeat(201) }, 'note'],
  ]) {
    const reply = await manualOpen(s, DEVICES.camera, body, guard);
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.equal(reply.body.field, field, JSON.stringify(body));
  }
  assert.equal(s.count('gate_commands'), 0);
  assert.equal(s.audit().filter((a) => a.action === 'gate.manual_open').length, 0);
});

test('a manual open with a reason opens the gate, and is in the gate log and the audit log', async (t) => {
  const { s, guard, admin, read } = await setup(t);
  await read('KA05MG1909'); // an automatic open first, so the log has both kinds

  const reply = await manualOpen(s, DEVICES.camera, { reason: 'delivery_phone', note: 'Courier for C-204' }, guard);
  assert.equal(reply.status, 201);
  assert.deepEqual(reply.body.command, {
    id: 2, eventId: null, deviceId: DEVICES.camera, action: 'open', trigger: 'manual', userId: USERS.guard,
    reason: 'Delivery confirmed by phone: Courier for C-204', createdAt: START + 60,
  });
  const broadcast = s.messages.filter((m) => m.type === 'gate:command').at(-1).data;
  assert.equal(broadcast.reason, 'Delivery confirmed by phone: Courier for C-204');
  assert.equal(s.messages.filter((m) => m.type === 'gate:state').at(-1).data.state, 'open');

  // Admins too, and "other" with its note.
  assert.equal((await manualOpen(s, DEVICES.exitCamera, { reason: 'other', note: 'Ambulance' }, admin)).status, 201);

  const log = await getJson(`${s.base}/api/gate/log`, guard);
  assert.deepEqual(log.body.items.map((c) => [c.device_name, c.action, c.trigger, c.username, c.reason, c.plate]), [
    ['Exit camera', 'open', 'manual', 'admin', 'Other: Ambulance', null],
    ['Main gate camera', 'open', 'manual', 'guard', 'Delivery confirmed by phone: Courier for C-204', null],
    ['Main gate camera', 'open', 'auto', null, null, 'KA05MG1909'],
  ]);
  assert.equal((await getJson(`${s.base}/api/gate/log?limit=1`, guard)).body.items.length, 1);
  assert.equal((await getJson(`${s.base}/api/gate/log?limit=0`, guard)).status, 400);

  assert.deepEqual(s.audit().filter((a) => a.action === 'gate.manual_open').map((a) => [a.user_id, a.entity_id, JSON.parse(a.details)]), [
    [USERS.guard, DEVICES.camera, { device: 'Main gate camera', reason: 'Delivery confirmed by phone: Courier for C-204' }],
    [USERS.admin, DEVICES.exitCamera, { device: 'Exit camera', reason: 'Other: Ambulance' }],
  ]);
});

test('a disabled lane can still be opened by hand; unknown lanes and anonymous users cannot', async (t) => {
  const { s, guard } = await setup(t);
  assert.equal((await manualOpen(s, DEVICES.disabledCamera, { reason: 'emergency' }, guard)).status, 201);
  assert.equal((await manualOpen(s, 999, { reason: 'emergency' }, guard)).status, 404);
  assert.equal((await manualOpen(s, 'abc', { reason: 'emergency' }, guard)).status, 404);
  assert.equal((await manualOpen(s, DEVICES.camera, { reason: 'emergency' })).status, 401);
  assert.equal((await getJson(`${s.base}/api/gate/log`)).status, 401);
});

/* ---------- Notes ---------- */

test('a guard adds a note: stored, audited, broadcast, and part of the event everywhere', async (t) => {
  const { s, guard, read } = await setup(t);
  const id = await read('GJ01ZZ0001');
  const reply = await postJson(`${s.base}/api/events/${id}/notes`, { text: '  Driver showed ID  ' }, guard);
  assert.equal(reply.status, 201);
  assert.deepEqual(reply.body.note, { id: 1, text: 'Driver showed ID', created_at: START + 60, user_id: USERS.guard, username: 'guard' });

  assert.deepEqual(s.messages.filter((m) => m.type === 'event:note').map((m) => m.data), [{ eventId: id, note: reply.body.note }]);
  assert.deepEqual(s.audit().filter((a) => a.action === 'event.note').map((a) => [a.user_id, a.entity_id, JSON.parse(a.details)]),
    [[USERS.guard, id, { plate: 'GJ01ZZ0001', text: 'Driver showed ID' }]]);

  await postJson(`${s.base}/api/events/${id}/notes`, { text: 'Called flat B-101' }, guard);
  const one = (await getJson(`${s.base}/api/events/${id}`, guard)).body.event;
  assert.deepEqual(one.notes.map((n) => n.text), ['Driver showed ID', 'Called flat B-101']);
  const list = (await getJson(`${s.base}/api/events`, guard)).body.items;
  assert.deepEqual(list[0].notes.map((n) => n.text), ['Driver showed ID', 'Called flat B-101']);

  // A guard decision keeps the notes on the event it broadcasts.
  const resolved = await sendResolve(s, id, guard);
  assert.equal(resolved.notes.length, 2);
});

async function sendResolve(s, id, headers) {
  const response = await fetch(`${s.base}/api/events/${id}/resolve`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action: 'approve' }),
  });
  return (await response.json()).event;
}

test('a note must be 1 to 200 characters of plain text, on an event that exists', async (t) => {
  const { s, guard, read } = await setup(t);
  const id = await read('GJ01ZZ0001');
  for (const text of [undefined, '', '   ', 'x'.repeat(201), 'bad\u0007bell', 42]) {
    const reply = await postJson(`${s.base}/api/events/${id}/notes`, { text }, guard);
    assert.equal(reply.status, 400, JSON.stringify(text));
    assert.equal(reply.body.field, 'text');
  }
  assert.equal((await postJson(`${s.base}/api/events/999/notes`, { text: 'hi' }, guard)).status, 404);
  assert.equal((await postJson(`${s.base}/api/events/${id}/notes`, { text: 'hi' })).status, 401);
  assert.equal(s.count('event_notes'), 0);
});

/* ---------- Queue order ---------- */

test('the review queue can be listed longest wait first', async (t) => {
  const { s, guard, read } = await setup(t);
  const first = await read('GJ01ZZ0001');
  const second = await read('GJ01ZZ0002');
  const third = await read('KA05MG19G9', 70);
  const ids = async (query) => (await getJson(`${s.base}/api/events?pending=1&${query}`, guard)).body.items.map((e) => e.id);
  assert.deepEqual(await ids('order=oldest'), [first, second, third]);
  assert.deepEqual(await ids('order=newest'), [third, second, first]);
  assert.deepEqual(await ids(''), [third, second, first]);
  assert.equal((await getJson(`${s.base}/api/events?order=sideways`, guard)).status, 400);
});
