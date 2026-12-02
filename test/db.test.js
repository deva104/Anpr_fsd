import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, SCHEMA_VERSION, migrate, openDb, nowSeconds } from '../src/db.js';

const PHASE_10_SCHEMA = readFileSync(new URL('./fixtures/phase10-schema.sql', import.meta.url), 'utf8');
const ALL_TABLES = ['alerts', 'audit_log', 'devices', 'event_notes', 'events', 'gate_commands', 'passes', 'presence', 'settings', 'users', 'vehicles', 'visits'];
const tablesOf = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
const columnsOf = (db, table) => db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((r) => r.name);
const versionOf = (db) => db.prepare('PRAGMA user_version').get().user_version;

function withTempFile(run) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-db-'));
  try {
    return run(join(dir, 'gate.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withDevice(db) {
  return db.prepare(`INSERT INTO devices (name, adapter_type, direction, created_at)
                     VALUES ('Test gate', 'manual', 'IN', ?)`).run(nowSeconds()).lastInsertRowid;
}

function insertEvent(db, deviceId, externalId, overrides = {}) {
  const e = { decision: 'unknown', confidence: 90, ...overrides };
  return db.prepare(`
    INSERT INTO events (device_id, external_id, plate_raw, plate, confidence, received_at, direction, decision)
    VALUES (?, ?, 'KA 05 MG 1909', 'KA05MG1909', ?, ?, 'IN', ?)`)
    .run(deviceId, externalId, e.confidence, nowSeconds(), e.decision);
}

test('migrating an empty database creates every table and records the version', () => {
  const db = openDb(':memory:');
  assert.deepEqual(tablesOf(db), ALL_TABLES);
  assert.equal(versionOf(db), SCHEMA_VERSION);
  assert.ok(columnsOf(db, 'gate_commands').includes('reason'));
  assert.deepEqual(MIGRATIONS.map((m) => m.version), MIGRATIONS.map((_, i) => i + 1), 'versions are numbered 1, 2, 3, ...');
  assert.deepEqual(migrate(db), [], 'running again changes nothing');
  db.close();
});

test('migrating a Phase 10 database keeps every row and adds the new parts', () => {
  withTempFile((file) => {
    // A database exactly as Phase 10 left it: its schema, no user_version, some data.
    const old = new DatabaseSync(file);
    old.exec(PHASE_10_SCHEMA);
    old.exec(`
      INSERT INTO users (id, username, password_hash, role, created_at) VALUES (1, 'admin', 'h', 'admin', 0);
      INSERT INTO devices (id, name, adapter_type, direction, created_at) VALUES (1, 'Main gate', 'manual', 'IN', 0);
      INSERT INTO vehicles (plate, owner_name, category, status, created_at) VALUES ('KA05MG1909', 'D. Harale', 'resident', 'allowed', 0);
      INSERT INTO events (id, device_id, plate_raw, plate, confidence, received_at, direction, decision)
        VALUES (7, 1, 'KA05MG1909', 'KA05MG1909', 98, 100, 'IN', 'allowed');
      INSERT INTO gate_commands (event_id, device_id, action, trigger, created_at) VALUES (7, 1, 'open', 'auto', 100);
      INSERT INTO audit_log (user_id, action, created_at) VALUES (1, 'auth.login', 0);
    `);
    assert.equal(versionOf(old), 0);
    old.close();

    const db = openDb(file);
    assert.equal(versionOf(db), SCHEMA_VERSION);
    assert.deepEqual(tablesOf(db), ALL_TABLES);
    for (const [table, rows] of [['users', 1], ['devices', 1], ['vehicles', 1], ['events', 1], ['gate_commands', 1], ['audit_log', 1]]) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, rows, table);
    }
    // Existing users keep their sessions (version 0, as old tokens carry) and their passwords.
    assert.deepEqual({ ...db.prepare('SELECT token_version, must_change_password FROM users').get() }, { token_version: 0, must_change_password: 0 });
    // The old gate command is still there, with no reason; new ones can carry one.
    assert.deepEqual({ ...db.prepare('SELECT event_id, action, reason FROM gate_commands').get() }, { event_id: 7, action: 'open', reason: null });
    db.prepare("INSERT INTO event_notes (event_id, user_id, text, created_at) VALUES (7, 1, 'Driver showed ID', 1)").run();
    db.close();

    // Opening it again applies nothing and keeps the note.
    const again = openDb(file);
    assert.equal(again.prepare('SELECT COUNT(*) AS n FROM event_notes').get().n, 1);
    again.close();
  });
});

test('a database from a newer version of the app is refused, not damaged', () => {
  withTempFile((file) => {
    const newer = new DatabaseSync(file);
    newer.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    newer.close();
    assert.throws(() => openDb(file), /newer than this app/);
  });
});

test('event notes must be 1 to 200 characters and go when their event goes', () => {
  const db = openDb(':memory:');
  const deviceId = withDevice(db);
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (1, 'g', 'h', 'guard', 0)").run();
  const eventId = insertEvent(db, deviceId, null).lastInsertRowid;
  const add = (text) => db.prepare('INSERT INTO event_notes (event_id, user_id, text, created_at) VALUES (?, 1, ?, 0)').run(eventId, text);
  assert.throws(() => add(''), /CHECK/);
  assert.throws(() => add('x'.repeat(201)), /CHECK/);
  add('x'.repeat(200));
  db.prepare('DELETE FROM events WHERE id = ?').run(eventId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM event_notes').get().n, 0);
  db.close();
});

test('opening an existing database again keeps its rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-db-'));
  const file = join(dir, 'gate.db');
  try {
    const first = openDb(file);
    withDevice(first);
    first.close();
    const second = openDb(file);
    assert.equal(second.prepare('SELECT COUNT(*) AS n FROM devices').get().n, 1);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('foreign keys are enforced', () => {
  const db = openDb(':memory:');
  assert.throws(() => insertEvent(db, 999, null), /FOREIGN KEY/);
  db.close();
});

test('UNIQUE(device_id, external_id) rejects repeats but allows many NULLs', () => {
  const db = openDb(':memory:');
  const deviceId = withDevice(db);
  insertEvent(db, deviceId, 'cam-1');
  assert.throws(() => insertEvent(db, deviceId, 'cam-1'), /UNIQUE/);
  insertEvent(db, deviceId, null);
  insertEvent(db, deviceId, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 3);
  db.close();
});

test('CHECK constraints reject values outside the allowed sets', () => {
  const db = openDb(':memory:');
  const deviceId = withDevice(db);
  assert.throws(() => insertEvent(db, deviceId, null, { decision: 'maybe' }), /CHECK/);
  assert.throws(() => insertEvent(db, deviceId, null, { confidence: 101 }), /CHECK/);
  assert.throws(() => db.prepare(`INSERT INTO users (username, password_hash, role, created_at)
                                  VALUES ('x', 'h', 'superuser', 0)`).run(), /CHECK/);
  db.close();
});

test('deleting a vehicle keeps its events and clears the link', () => {
  const db = openDb(':memory:');
  const deviceId = withDevice(db);
  const vehicleId = db.prepare(`INSERT INTO vehicles (plate, owner_name, category, status, created_at)
                                VALUES ('KA05MG1909', 'D. Harale', 'resident', 'allowed', 0)`).run().lastInsertRowid;
  const eventId = insertEvent(db, deviceId, null).lastInsertRowid;
  db.prepare('UPDATE events SET vehicle_id = ? WHERE id = ?').run(vehicleId, eventId);
  db.prepare('DELETE FROM vehicles WHERE id = ?').run(vehicleId);
  assert.equal(db.prepare('SELECT vehicle_id FROM events WHERE id = ?').get(eventId).vehicle_id, null);
  db.close();
});
