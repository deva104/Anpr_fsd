// Shared setup for HTTP tests: the real app and routes, an in-memory database, a fake
// clock and a broadcast spy, listening on a random local port. (node --test also loads
// this file; it defines no tests, so nothing runs.)
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { createGate } from '../src/pipeline/gate.js';
import { createIngest } from '../src/pipeline/ingest.js';
import { createTokenBucket } from '../src/ratelimit.js';
import { newDeviceToken, SESSION_COOKIE, signSessionToken } from '../src/auth.js';

export const START = 1_800_000_000;
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

export const DEVICES = { manual: 1, camera: 2, disabledCamera: 3, exitCamera: 4 };
export const USERS = { admin: 1, guard: 2, inactive: 3 };

/**
 * @param {import('node:test').TestContext} t
 * @param {{ rate?: { capacity: number, refillPerSecond: number }, maxBytes?: number }} [options]
 */
export async function startTestServer(t, { rate = { capacity: 1000, refillPerSecond: 1000 }, maxBytes = 64 * 1024 } = {}) {
  const db = openDb(':memory:');
  const tokens = { camera: newDeviceToken(), disabledCamera: newDeviceToken(), exitCamera: newDeviceToken() };

  db.exec(`
    INSERT INTO users (id, username, password_hash, role, active, created_at) VALUES
      (1, 'admin', 'x', 'admin', 1, 0), (2, 'guard', 'x', 'guard', 1, 0), (3, 'old-guard', 'x', 'guard', 0, 0);
    INSERT INTO vehicles (plate, owner_name, flat, category, status, created_at) VALUES
      ('KA05MG1909', 'D. Harale', 'A-503', 'resident', 'allowed', 0),
      ('MH12AB1234', 'Ex-tenant', 'B-101', 'resident', 'blocked', 0);
  `);
  const addDevice = db.prepare(`INSERT INTO devices (id, name, adapter_type, direction, token_hash, token_hint, enabled, created_at)
                                VALUES (?, ?, ?, ?, ?, ?, ?, 0)`);
  addDevice.run(1, 'Manual gate', 'manual', 'IN', null, null, 1);
  addDevice.run(2, 'Main gate camera', 'generic-http', 'IN', tokens.camera.hash, tokens.camera.hint, 1);
  addDevice.run(3, 'Old camera', 'generic-http', 'IN', tokens.disabledCamera.hash, tokens.disabledCamera.hint, 0);
  addDevice.run(4, 'Exit camera', 'generic-http', 'OUT', tokens.exitCamera.hash, tokens.exitCamera.hint, 1);

  let clock = START;
  const now = () => clock;
  const messages = [];
  const logs = [];
  const broadcast = (type, data) => messages.push({ type, data });
  const log = (message) => logs.push(message);
  const snapshotDir = mkdtempSync(join(tmpdir(), 'gate-http-'));

  const gate = createGate({ db, broadcast, openMs: 50, now });
  const ingest = createIngest({ db, gate, broadcast, now, log, snapshotDir, debounceSeconds: 30, confAuto: 85 });
  const ingestLimiter = createTokenBucket(rate);
  const app = createApp({ db, ingest, ingestLimiter, ingestMaxBytes: maxBytes, log });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    server.closeAllConnections(); // fetch keeps connections alive; do not wait for them to time out
    await new Promise((resolve) => server.close(resolve));
    gate.stop();
    db.close();
    rmSync(snapshotDir, { recursive: true, force: true });
  });

  return {
    base, db, messages, logs, snapshotDir,
    tokens: { camera: tokens.camera.token, disabledCamera: tokens.disabledCamera.token, exitCamera: tokens.exitCamera.token },
    advance(seconds) { clock += seconds; },
    count: (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
    event: (id) => ({ ...db.prepare('SELECT * FROM events WHERE id = ?').get(id) }),
    /** Cookie header for a logged-in user. */
    cookieFor: (userId, role = 'guard') => `${SESSION_COOKIE}=${signSessionToken({ id: userId, role })}`,
  };
}

/** POST JSON and return { status, body } with the reply parsed. */
export async function postJson(url, data, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof data === 'string' ? data : JSON.stringify(data),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

export async function postForm(url, form, headers = {}) {
  const response = await fetch(url, { method: 'POST', headers, body: form });
  return { status: response.status, headers: response.headers, body: await response.json() };
}
