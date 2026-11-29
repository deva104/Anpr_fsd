import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { openDb } from '../src/db.js';
import { createGate } from '../src/pipeline/gate.js';
import { createIngest } from '../src/pipeline/ingest.js';
import { DeviceAuthError, ValidationError } from '../src/pipeline/errors.js';

const START = 1_800_000_000;
const DAY = 86_400;
const MANUAL = 1;
const CAMERA = 2;
const DISABLED = 3;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

/** A fresh in-memory gate with the seed's key vehicles, a fake clock and a broadcast spy. */
function setup(t, { debounceSeconds = 30, openMs = 40 } = {}) {
  const db = openDb(':memory:');
  db.exec(`
    INSERT INTO users (id, username, password_hash, role, created_at) VALUES (1, 'guard', 'x', 'guard', 0);
    INSERT INTO devices (id, name, adapter_type, direction, enabled, created_at) VALUES
      (1, 'Manual gate', 'manual', 'IN', 1, 0),
      (2, 'Main gate camera', 'generic-http', 'IN', 1, 0),
      (3, 'Old camera', 'generic-http', 'OUT', 0, 0);
  `);
  const addVehicle = db.prepare(`
    INSERT INTO vehicles (id, plate, owner_name, flat, category, status, valid_from, valid_until, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`);
  addVehicle.run(1, 'KA05MG1909', 'D. Harale', 'A-503', 'resident', 'allowed', null, null);
  addVehicle.run(2, 'MH12AB1234', 'Ex-tenant', 'B-101', 'resident', 'blocked', null, null);
  addVehicle.run(3, 'MH14XY7777', 'Plumber', 'C-204', 'visitor', 'allowed', START - 3 * DAY, START - DAY);
  addVehicle.run(4, 'MH12CD5678', 'Security', null, 'staff', 'allowed', null, null);

  let clock = START;
  const now = () => clock;
  const messages = [];
  const logs = [];
  const broadcast = (type, data) => messages.push({ type, data });
  const snapshotDir = mkdtempSync(join(tmpdir(), 'gate-snapshots-'));
  const gate = createGate({ db, broadcast, openMs, now });
  const ingest = createIngest({
    db, gate, broadcast, now, snapshotDir, debounceSeconds, confAuto: 85, log: (m) => logs.push(m),
  });

  t.after(() => {
    gate.stop();
    db.close();
    rmSync(snapshotDir, { recursive: true, force: true });
  });

  return {
    db, gate, ingest, messages, logs, snapshotDir,
    advance(seconds) { clock += seconds; },
    count: (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
    event: (id) => ({ ...db.prepare('SELECT * FROM events WHERE id = ?').get(id) }),
    commands: () => db.prepare('SELECT event_id, device_id, action, trigger FROM gate_commands ORDER BY id').all().map((r) => ({ ...r })),
    types: () => messages.map((m) => m.type),
  };
}

const read = (plateRaw, confidence = 98, extra = {}) => ({ deviceId: MANUAL, plateRaw, confidence, ...extra });

test('every simulator scenario from CLAUDE.md gives the expected result', (t) => {
  const g = setup(t);
  const scenarios = [
    ['Resident car', 'KA05MG1909', 98, 'allowed', 'Registered resident', 'open'],
    ['Blocked vehicle', 'MH12AB1234', 97, 'blocked', 'Blocked vehicle', 'deny'],
    ['Expired visitor pass', 'MH14XY7777', 95, 'expired', 'Pass expired', 'deny'],
    ['Unknown visitor', 'GJ01ZZ0001', 96, 'unknown', 'Not registered', null],
    ['Misread plate', 'KA05MG19G9', 70, 'review', 'Possible misread of KA05MG1909', null],
    ['Low-confidence read', 'KA05MG1909', 60, 'review', 'Low confidence (60)', null],
  ];
  for (const [name, plate, confidence, decision, reason, gateAction] of scenarios) {
    g.advance(60); // past the debounce window, so each scenario is a new arrival
    const before = g.count('gate_commands');
    const outcome = g.ingest(read(plate, confidence));
    assert.equal(outcome.status, 'ok', name);
    assert.equal(outcome.decision, decision, name);
    assert.equal(outcome.reason, reason, name);
    const commands = g.commands().slice(before);
    assert.deepEqual(commands.map((c) => c.action), gateAction ? [gateAction] : [], name);
  }

  // Repeat read: the same plate twice, one second apart, is one event.
  g.advance(60);
  const first = g.ingest(read('KA05MG1909', 98));
  g.advance(1);
  const second = g.ingest(read('KA05MG1909', 98));
  assert.equal(first.status, 'ok');
  assert.deepEqual(second, { status: 'debounced', eventId: first.eventId, decision: 'allowed' });
  assert.equal(g.count('events'), scenarios.length + 1);
});

test('an allowed read is stored, broadcast, and opens the gate, which then closes', async (t) => {
  const g = setup(t, { openMs: 40 });
  const outcome = g.ingest(read('ka 05 mg 1909', 98, { sourceUserId: 1 }));
  assert.deepEqual(outcome, { status: 'ok', eventId: 1, decision: 'allowed', reason: 'Registered resident' });

  const row = g.event(1);
  assert.equal(row.plate, 'KA05MG1909');
  assert.equal(row.plate_raw, 'ka 05 mg 1909');
  assert.equal(row.confidence, 98);
  assert.equal(row.direction, 'IN');
  assert.equal(row.received_at, START);
  assert.equal(row.vehicle_id, 1);
  assert.equal(row.source_user_id, 1);
  assert.equal(row.external_id, null);

  assert.deepEqual(g.types(), ['event:new', 'gate:command', 'gate:state']);
  const [newEvent, command, state] = g.messages.map((m) => m.data);
  assert.equal(newEvent.id, 1);
  assert.equal(newEvent.owner_name, 'D. Harale');
  assert.equal(newEvent.flat, 'A-503');
  assert.equal(newEvent.device_name, 'Manual gate');
  assert.equal('meta' in newEvent, false);
  assert.equal(command.action, 'open');
  assert.equal(command.trigger, 'auto');
  assert.equal(command.eventId, 1);
  assert.deepEqual(state, { deviceId: MANUAL, state: 'open', since: START, eventId: 1 });
  assert.deepEqual(g.commands(), [{ event_id: 1, device_id: MANUAL, action: 'open', trigger: 'auto' }]);

  await sleep(150);
  const last = g.messages.at(-1);
  assert.equal(last.type, 'gate:state');
  assert.equal(last.data.state, 'closed');
  assert.equal(g.gate.stateOf(MANUAL).state, 'closed');
});

test('blocked and expired reads deny without opening; review and unknown wait for a guard', (t) => {
  const g = setup(t);
  g.ingest(read('MH12AB1234'));
  g.ingest(read('MH14XY7777'));
  g.ingest(read('GJ01ZZ0001'));
  g.ingest(read('KA05MG19G9', 70));
  assert.deepEqual(g.commands().map((c) => [c.event_id, c.action]), [[1, 'deny'], [2, 'deny']]);
  assert.equal(g.types().includes('gate:state'), false);
  assert.equal(g.gate.stateOf(MANUAL).state, 'closed');
});

test('a misread links the suggested vehicle so the guard can see whose car it may be', (t) => {
  const g = setup(t);
  const { eventId } = g.ingest(read('KA05MG19G9', 70));
  assert.equal(g.event(eventId).vehicle_id, 1);
  assert.equal(g.messages[0].data.vehicle_plate, 'KA05MG1909');
});

test('direction comes from the device unless the read gives one', (t) => {
  const g = setup(t);
  const a = g.ingest(read('KA05MG1909'));
  const b = g.ingest(read('MH12CD5678', 98, { direction: 'out' }));
  assert.equal(g.event(a.eventId).direction, 'IN');
  assert.equal(g.event(b.eventId).direction, 'OUT');
});

test('reads from unknown or disabled devices are rejected with 401 and logged', (t) => {
  const g = setup(t);
  for (const deviceId of [99, DISABLED, undefined, '1']) {
    assert.throws(() => g.ingest(read('KA05MG1909', 98, { deviceId })), (err) => err instanceof DeviceAuthError && err.status === 401);
  }
  assert.equal(g.logs.length, 4);
  assert.match(g.logs[1], /disabled device 3/);
  assert.equal(g.count('events'), 0);
  assert.equal(g.messages.length, 0);
});

test('unusable reads are rejected with 400 and nothing is stored', (t) => {
  const g = setup(t);
  const bad = [
    read('AB'),
    read('KA05MG1909', 'high'),
    read('KA05MG1909', 98, { direction: 'UP' }),
    read('KA05MG1909', 98, { capturedAt: '2026-11-29T12:00:00Z' }), // adapters convert to seconds first
    read('KA05MG1909', 98, { externalId: 'x'.repeat(129) }),
    read('KA05MG1909', 98, { images: [{ kind: 'thumbnail', buffer: JPEG }] }),
    read('KA05MG1909', 98, { images: [{ kind: 'full', buffer: 'not binary' }] }),
  ];
  for (const event of bad) {
    assert.throws(() => g.ingest(event), (err) => err instanceof ValidationError && err.status === 400, JSON.stringify(event));
  }
  assert.equal(g.count('events'), 0);
});

test('confidence is clamped to 0-100', (t) => {
  const g = setup(t);
  const { eventId } = g.ingest(read('KA05MG1909', 150));
  assert.equal(g.event(eventId).confidence, 100);
});

test('the device last-seen time is updated by every read, even a rejected one', (t) => {
  const g = setup(t);
  g.ingest(read('KA05MG1909'));
  g.advance(5);
  assert.throws(() => g.ingest(read('AB')), ValidationError);
  assert.equal(g.db.prepare('SELECT last_seen_at FROM devices WHERE id = ?').get(MANUAL).last_seen_at, START + 5);
});

test('dedupe: a resent camera event id is reported as a duplicate', (t) => {
  const g = setup(t);
  const first = g.ingest({ deviceId: CAMERA, plateRaw: 'GJ01ZZ0001', confidence: 96, externalId: 'cam-42' });
  g.advance(120); // well past the debounce window: only dedupe can catch this
  const again = g.ingest({ deviceId: CAMERA, plateRaw: 'GJ01ZZ0001', confidence: 96, externalId: 'cam-42' });
  assert.deepEqual(again, { status: 'duplicate', eventId: first.eventId, decision: 'unknown' });
  assert.equal(g.count('events'), 1);
  assert.equal(g.event(first.eventId).external_id, 'cam-42');

  // Event ids are only unique per camera.
  const other = g.ingest({ deviceId: MANUAL, plateRaw: 'GJ01ZZ0001', confidence: 96, externalId: 'cam-42' });
  assert.equal(other.status, 'ok');
  assert.equal(g.count('events'), 2);
});

test('dedupe: without an event id, the capture time identifies a resend', (t) => {
  const g = setup(t);
  const capturedAt = START - 10;
  const first = g.ingest({ deviceId: CAMERA, plateRaw: 'GJ01ZZ0001', confidence: 96, capturedAt });
  g.advance(120);
  const again = g.ingest({ deviceId: CAMERA, plateRaw: 'gj 01 zz 0001', confidence: 96, capturedAt });
  assert.equal(again.status, 'duplicate');
  assert.equal(again.eventId, first.eventId);
  assert.match(g.event(first.eventId).external_id, /^sha1:[0-9a-f]{40}$/);
  assert.equal(g.event(first.eventId).captured_at, capturedAt);

  const later = g.ingest({ deviceId: CAMERA, plateRaw: 'GJ01ZZ0001', confidence: 96, capturedAt: capturedAt + 120 });
  assert.equal(later.status, 'ok');
  assert.equal(g.count('events'), 2);
});

test('dedupe: with neither event id nor capture time, a later identical read is a new event', (t) => {
  const g = setup(t);
  g.ingest(read('GJ01ZZ0001'));
  g.advance(120);
  assert.equal(g.ingest(read('GJ01ZZ0001')).status, 'ok');
  assert.equal(g.count('events'), 2);
});

test('debounce: a repeat read within the window creates no event and no second gate command', (t) => {
  const g = setup(t);
  const first = g.ingest(read('KA05MG1909', 98));
  g.advance(1);
  const repeat = g.ingest(read('KA05MG1909', 98));
  assert.deepEqual(repeat, { status: 'debounced', eventId: first.eventId, decision: 'allowed' });
  assert.equal(g.count('events'), 1);
  assert.equal(g.count('gate_commands'), 1);
  assert.equal(g.types().includes('event:updated'), false);
});

test('debounce keeps the best confidence and re-decides', (t) => {
  const g = setup(t);
  const first = g.ingest(read('ka05 mg1909', 60));
  assert.equal(first.decision, 'review');
  assert.equal(g.count('gate_commands'), 0);

  g.advance(2);
  const better = g.ingest(read('KA05MG1909', 98));
  assert.deepEqual(better, { status: 'debounced', eventId: first.eventId, decision: 'allowed', reason: 'Registered resident' });
  const row = g.event(first.eventId);
  assert.equal(row.confidence, 98);
  assert.equal(row.plate_raw, 'KA05MG1909');
  assert.equal(row.decision, 'allowed');
  assert.equal(row.reason, 'Registered resident');
  assert.equal(row.received_at, START); // arrival time stays the first sighting

  const updated = g.messages.find((m) => m.type === 'event:updated');
  assert.equal(updated.data.id, first.eventId);
  assert.equal(updated.data.confidence, 98);
  assert.equal(updated.data.decision, 'allowed');
  // The car is still at the barrier, so the clearer read opens it.
  assert.deepEqual(g.commands(), [{ event_id: first.eventId, device_id: MANUAL, action: 'open', trigger: 'auto' }]);

  // A worse read afterwards changes nothing.
  g.advance(2);
  const messagesBefore = g.messages.length;
  const worse = g.ingest(read('KA 05 MG 1909', 70));
  assert.deepEqual(worse, { status: 'debounced', eventId: first.eventId, decision: 'allowed' });
  assert.equal(g.event(first.eventId).confidence, 98);
  assert.equal(g.event(first.eventId).plate_raw, 'KA05MG1909');
  assert.equal(g.messages.length, messagesBefore);
  assert.equal(g.count('events'), 1);
  assert.equal(g.count('gate_commands'), 1);
});

test('debounce: a higher-confidence read with the same decision updates without a new gate command', (t) => {
  const g = setup(t);
  const first = g.ingest(read('KA05MG1909', 90));
  g.advance(1);
  g.ingest(read('KA05MG1909', 97));
  assert.equal(g.event(first.eventId).confidence, 97);
  assert.equal(g.types().filter((type) => type === 'event:updated').length, 1);
  assert.equal(g.count('gate_commands'), 1);
});

test('debounce window: up to DEBOUNCE_SECONDS after the first read, per device', (t) => {
  const g = setup(t, { debounceSeconds: 30 });
  const first = g.ingest(read('KA05MG1909'));
  g.advance(30);
  assert.equal(g.ingest(read('KA05MG1909')).status, 'debounced');
  g.advance(1); // 31 s after the first read
  const next = g.ingest(read('KA05MG1909'));
  assert.equal(next.status, 'ok');
  assert.notEqual(next.eventId, first.eventId);

  // The same plate at another gate is a separate arrival.
  assert.equal(g.ingest({ ...read('KA05MG1909'), deviceId: CAMERA }).status, 'ok');
  assert.equal(g.count('events'), 3);
});

test('debounce never overrules a guard who already resolved the event', (t) => {
  const g = setup(t);
  const first = g.ingest(read('KA05MG1909', 60));
  g.db.prepare("UPDATE events SET resolved_action = 'deny', resolved_by = 1, resolved_at = ? WHERE id = ?").run(START, first.eventId);
  g.advance(1);
  const later = g.ingest(read('KA05MG1909', 99));
  assert.deepEqual(later, { status: 'debounced', eventId: first.eventId, decision: 'review' });
  assert.equal(g.event(first.eventId).confidence, 60);
  assert.equal(g.count('gate_commands'), 0);
});

test('debounce can be switched off with DEBOUNCE_SECONDS=0', (t) => {
  const g = setup(t, { debounceSeconds: 0 });
  g.ingest(read('KA05MG1909'));
  g.ingest(read('KA05MG1909'));
  assert.equal(g.count('events'), 2);
});

test('images are saved under server-chosen names, typed by their bytes not the claimed MIME', (t) => {
  const g = setup(t);
  const { eventId } = g.ingest(read('KA05MG1909', 98, {
    images: [
      { kind: 'full', buffer: JPEG, mime: 'image/png' },
      { kind: 'plate', buffer: PNG, mime: 'image/jpeg' },
    ],
  }));
  const row = g.event(eventId);
  assert.equal(row.image_full, `${eventId}_full.jpg`);
  assert.equal(row.image_plate, `${eventId}_plate.png`);
  assert.deepEqual(readFileSync(join(g.snapshotDir, row.image_full)), JPEG);
  assert.deepEqual(readFileSync(join(g.snapshotDir, row.image_plate)), PNG);
  // Broadcast after the images are saved, so the browser can load them straight away.
  assert.equal(g.messages[0].data.image_full, `${eventId}_full.jpg`);
});

test('an image that is not a JPEG or PNG is skipped, and the event is still stored', (t) => {
  const g = setup(t);
  const html = Buffer.from('<script>alert(1)</script>');
  const { eventId, status } = g.ingest(read('KA05MG1909', 98, { images: [{ kind: 'full', buffer: html, mime: 'image/jpeg' }] }));
  assert.equal(status, 'ok');
  assert.equal(g.event(eventId).image_full, null);
  assert.equal(existsSync(join(g.snapshotDir, `${eventId}_full.jpg`)), false);
  assert.match(g.logs.join('\n'), /not a JPEG or PNG/);
});

test('meta is stored as JSON and capped at 8 KB', (t) => {
  const g = setup(t);
  const small = g.ingest(read('KA05MG1909', 98, { meta: { camera: 'lane-1', score: 0.98 } }));
  assert.deepEqual(JSON.parse(g.event(small.eventId).meta), { camera: 'lane-1', score: 0.98 });

  g.advance(60);
  const big = g.ingest(read('KA05MG1909', 98, { meta: { blob: '"\u{1F697}'.repeat(5000) } }));
  const stored = g.event(big.eventId).meta;
  assert.ok(Buffer.byteLength(stored) <= 8 * 1024, `stored ${Buffer.byteLength(stored)} bytes`);
  assert.equal(JSON.parse(stored).truncated, true);
});

test('a barrier opened again while open stays up until the newest countdown ends', async (t) => {
  const g = setup(t, { openMs: 150 });
  g.gate.command({ deviceId: MANUAL, action: 'open', trigger: 'manual', userId: 1 });
  await sleep(100);
  g.gate.command({ deviceId: MANUAL, action: 'open', trigger: 'manual', userId: 1 });
  await sleep(100); // 200 ms after the first open, 100 ms after the second
  assert.equal(g.gate.stateOf(MANUAL).state, 'open');
  assert.deepEqual(g.gate.getState().map((s) => s.state), ['open']);
  await sleep(150);
  assert.equal(g.gate.stateOf(MANUAL).state, 'closed');
  assert.equal(g.messages.filter((m) => m.type === 'gate:state' && m.data.state === 'closed').length, 1);
  assert.deepEqual(g.commands().map((c) => [c.event_id, c.trigger]), [[null, 'manual'], [null, 'manual']]);
});
