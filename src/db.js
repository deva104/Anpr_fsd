// SQLite access through the built-in node:sqlite module (no ORM).
// Every *_at column holds Unix epoch seconds, always taken from the server clock.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import config from './config.js';

// CREATE ... IF NOT EXISTS makes startup safe to repeat. It does not alter tables that
// already exist, so during development delete data/gate.db after changing a table.
const SCHEMA = `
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
  db.exec(SCHEMA);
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
