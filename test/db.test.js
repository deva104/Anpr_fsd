import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, nowSeconds } from '../src/db.js';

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

test('schema creates every table', () => {
  const db = openDb(':memory:');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
  assert.deepEqual(tables, ['audit_log', 'devices', 'events', 'gate_commands', 'users', 'vehicles']);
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
