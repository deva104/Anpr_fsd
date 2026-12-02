// SQLite access through the built-in node:sqlite module (no ORM).
// Every *_at column holds Unix epoch seconds, always taken from the server clock.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import config from './config.js';

// The schema is built by numbered migrations; PRAGMA user_version records how far a database
// has got. Migration 1 is the schema of phases 1-10. It uses CREATE ... IF NOT EXISTS, so a
// database made before migrations existed (user_version 0, tables already there) passes
// through it unchanged and keeps its data. Never edit a migration once it has shipped: add a
// new one at the end.
const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  username      TEXT    NOT NULL UNIQUE,
  password_hash TEXT    NOT NULL,
  role          TEXT    NOT NULL CHECK (role IN ('admin', 'guard')),
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id            INTEGER PRIMARY KEY,
  name          TEXT    NOT NULL,
  adapter_type  TEXT    NOT NULL,
  direction     TEXT    NOT NULL CHECK (direction IN ('IN', 'OUT')),
  token_hash    TEXT    UNIQUE,          -- sha256 of the device token; NULL for the manual adapter
  token_hint    TEXT,                    -- last 4 characters, so admins can tell tokens apart
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_seen_at  INTEGER,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vehicles (
  id            INTEGER PRIMARY KEY,
  plate         TEXT    NOT NULL UNIQUE, -- stored normalised: A-Z and 0-9 only
  owner_name    TEXT    NOT NULL,
  flat          TEXT,
  phone         TEXT,
  category      TEXT    NOT NULL CHECK (category IN ('resident', 'staff', 'visitor', 'delivery')),
  status        TEXT    NOT NULL CHECK (status IN ('allowed', 'blocked')),
  valid_from    INTEGER,
  valid_until   INTEGER,
  notes         TEXT,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id              INTEGER PRIMARY KEY,
  device_id       INTEGER NOT NULL REFERENCES devices(id),
  external_id     TEXT,                  -- camera's own id (or derived hash) for dedupe
  plate_raw       TEXT    NOT NULL,      -- exactly as received
  plate           TEXT    NOT NULL,      -- normalised
  confidence      INTEGER NOT NULL CHECK (confidence BETWEEN 0 AND 100),
  captured_at     INTEGER,               -- camera clock: stored, never trusted for logic
  received_at     INTEGER NOT NULL,      -- server clock: used for ordering, stats, debounce
  direction       TEXT    NOT NULL CHECK (direction IN ('IN', 'OUT')),
  decision        TEXT    NOT NULL CHECK (decision IN ('allowed', 'blocked', 'expired', 'review', 'unknown')),
  reason          TEXT,
  vehicle_id      INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
  image_full      TEXT,
  image_plate     TEXT,
  source_user_id  INTEGER REFERENCES users(id),
  resolved_action TEXT CHECK (resolved_action IN ('approve', 'deny')),
  resolved_by     INTEGER REFERENCES users(id),
  resolved_at     INTEGER,
  meta            TEXT,
  -- SQLite treats NULLs as distinct here, so events without an external id never clash.
  UNIQUE (device_id, external_id)
);

CREATE INDEX IF NOT EXISTS idx_events_received_at ON events (received_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_plate ON events (plate);
-- Serves the debounce lookup: same device + same plate, most recent first.
CREATE INDEX IF NOT EXISTS idx_events_device_plate_time ON events (device_id, plate, received_at);

CREATE TABLE IF NOT EXISTS gate_commands (
  id          INTEGER PRIMARY KEY,
  event_id    INTEGER REFERENCES events(id),  -- NULL for a manual open from the console
  device_id   INTEGER NOT NULL REFERENCES devices(id),
  action      TEXT    NOT NULL CHECK (action IN ('open', 'deny')),
  trigger     TEXT    NOT NULL CHECK (trigger IN ('auto', 'guard', 'manual')),
  user_id     INTEGER REFERENCES users(id),
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY,
  user_id     INTEGER REFERENCES users(id),   -- NULL when nobody is logged in (e.g. failed login)
  action      TEXT    NOT NULL,
  entity      TEXT,
  entity_id   INTEGER,
  details     TEXT,
  created_at  INTEGER NOT NULL
);
`;

const MIGRATION_2 = `
-- Phase 12: why a guard opened the gate by hand, and guards' notes on events.
ALTER TABLE gate_commands ADD COLUMN reason TEXT;

CREATE TABLE event_notes (
  id          INTEGER PRIMARY KEY,
  event_id    INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  text        TEXT    NOT NULL CHECK (length(text) BETWEEN 1 AND 200),
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_event_notes_event ON event_notes (event_id, created_at);
`;

const MIGRATION_3 = `
-- Phase 13: who is inside now, each stay from entry to exit, and alerts for the guards.
CREATE TABLE presence (
  plate             TEXT    PRIMARY KEY,                    -- normalised
  vehicle_id        INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
  entered_event_id  INTEGER REFERENCES events(id) ON DELETE SET NULL,
  entered_at        INTEGER NOT NULL,
  device_id         INTEGER NOT NULL REFERENCES devices(id)
);

CREATE TABLE visits (
  id              INTEGER PRIMARY KEY,
  plate           TEXT    NOT NULL,
  vehicle_id      INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
  entry_event_id  INTEGER REFERENCES events(id) ON DELETE SET NULL,
  exit_event_id   INTEGER REFERENCES events(id) ON DELETE SET NULL,
  entered_at      INTEGER,            -- NULL: left with no recorded entry
  exited_at       INTEGER,            -- NULL: came in again with no recorded exit
  duration_s      INTEGER             -- NULL when either end is unknown
);
CREATE INDEX idx_visits_plate ON visits (plate, exited_at);

CREATE TABLE alerts (
  id          INTEGER PRIMARY KEY,
  type        TEXT    NOT NULL CHECK (type IN ('overstay', 'blocked_exit')),
  plate       TEXT    NOT NULL,
  event_id    INTEGER REFERENCES events(id) ON DELETE SET NULL,
  message     TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  ack_by      INTEGER REFERENCES users(id),
  ack_at      INTEGER
);
CREATE INDEX idx_alerts_open ON alerts (ack_at, created_at);
`;

const MIGRATION_4 = `
-- Phase 14: sessions that can be revoked, forced password changes, and live settings.
-- Every session token carries the token_version it was issued with; raising the number
-- ends every session of that user at once (password change or reset, deactivation, role
-- change, "Sign out everywhere").
ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0;
-- Set for a new user and after an admin's reset: the temporary password must be replaced
-- before anything else.
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1));

-- Values an admin saved on the Settings page; a missing key uses its .env default.
CREATE TABLE settings (
  key         TEXT    PRIMARY KEY,
  value       TEXT    NOT NULL,
  updated_by  INTEGER REFERENCES users(id),
  updated_at  INTEGER NOT NULL
);

-- A user's last login (Users page) and recent sign-ins (Account page) come from the audit log.
CREATE INDEX idx_audit_user_action ON audit_log (user_id, action, created_at);
`;

const MIGRATION_5 = `
-- Phase 15: visitor passes. A pass lets one plate in for a set window, for a flat, without
-- adding the car to the registry. uses_allowed NULL = as often as needed inside the window.
CREATE TABLE passes (
  id            INTEGER PRIMARY KEY,
  plate         TEXT    NOT NULL,                       -- normalised, a registry-style plate
  visitor_name  TEXT,
  host_flat     TEXT    NOT NULL,
  type          TEXT    NOT NULL CHECK (type IN ('guest', 'cab', 'delivery', 'service')),
  valid_from    INTEGER NOT NULL,
  valid_until   INTEGER NOT NULL,
  uses_allowed  INTEGER CHECK (uses_allowed IS NULL OR uses_allowed >= 1),
  uses_count    INTEGER NOT NULL DEFAULT 0,
  note          TEXT,
  created_by    INTEGER REFERENCES users(id),
  created_at    INTEGER NOT NULL,
  cancelled_at  INTEGER,
  cancelled_by  INTEGER REFERENCES users(id),
  CHECK (valid_until > valid_from)
);
CREATE INDEX idx_passes_plate ON passes (plate, valid_until);
CREATE INDEX idx_passes_until ON passes (valid_until);

-- Which pass a read used (or, for "possible misread", which pass it may be), and which pass
-- a car inside came in on: the Inside now panel and the overstay check use its window.
ALTER TABLE events ADD COLUMN pass_id INTEGER REFERENCES passes(id) ON DELETE SET NULL;
ALTER TABLE presence ADD COLUMN pass_id INTEGER REFERENCES passes(id) ON DELETE SET NULL;
`;

/** Every migration, in order. version is the user_version the database has afterwards. */
export const MIGRATIONS = Object.freeze([
  { version: 1, name: 'schema of phases 1-10', sql: SCHEMA_V1 },
  { version: 2, name: 'gate_commands.reason, event_notes', sql: MIGRATION_2 },
  { version: 3, name: 'presence, visits, alerts', sql: MIGRATION_3 },
  { version: 4, name: 'users.token_version, users.must_change_password, settings', sql: MIGRATION_4 },
  { version: 5, name: 'passes, events.pass_id, presence.pass_id', sql: MIGRATION_5 },
]);
export const SCHEMA_VERSION = MIGRATIONS.at(-1).version;

/**
 * Bring a database up to SCHEMA_VERSION. Each migration runs in its own transaction
 * together with the user_version bump, so a failure leaves the database at the last
 * complete version. Returns the versions applied.
 */
export function migrate(db) {
  const current = db.prepare('PRAGMA user_version').get().user_version;
  if (current > SCHEMA_VERSION) {
    throw new Error(`the database is at schema version ${current}, newer than this app (${SCHEMA_VERSION})`);
  }
  const applied = [];
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    transaction(db, () => {
      db.exec(migration.sql);
      // A whole number from this file, never input, so it can be written into the statement.
      db.exec(`PRAGMA user_version = ${Number(migration.version)}`);
    });
    applied.push(migration.version);
  }
  return applied;
}

/** Current server time in Unix epoch seconds, the unit every *_at column uses. */
export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

/**
 * Open (and if needed create) a database. Pass ':memory:' for tests.
 * @param {string} file
 * @returns {DatabaseSync}
 */
export function openDb(file = config.dbPath) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // WAL lets the browser-facing reads continue while an ingest is writing.
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  // Wait briefly instead of failing if the seed script and server write at the same time.
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    migrate(db);
  } catch (err) {
    db.close(); // do not leave the file open (and locked on Windows) after refusing it
    throw err;
  }
  return db;
}

let shared = null;

/** The app-wide connection, opened on first use. */
export function getDb() {
  shared ??= openDb();
  return shared;
}

export function closeDb() {
  if (shared) {
    shared.close();
    shared = null;
  }
}

/**
 * Run fn inside a transaction; roll back if it throws.
 * node:sqlite is synchronous, so fn must be synchronous too.
 */
export function transaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
