// Shared setup for HTTP tests: the real app, routes and WebSocket hub, an in-memory
// database, a fake clock and a broadcast spy, listening on a random local port.
// (node --test also loads this file; it defines no tests, so nothing runs.)
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import bcrypt from 'bcryptjs';
import WebSocket from 'ws';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { createGate } from '../src/pipeline/gate.js';
import { createIngest } from '../src/pipeline/ingest.js';
import { createOverstayWatch } from '../src/pipeline/overstay.js';
import { createPresence } from '../src/pipeline/presence.js';
import { createAlerts } from '../src/alerts.js';
import { createSettings, defaultsFromConfig } from '../src/settings.js';
import { createPasses } from '../src/passes.js';
import { createAttemptLimiter, createTokenBucket } from '../src/ratelimit.js';
import { createHub } from '../src/ws.js';
import { newDeviceToken, SESSION_COOKIE, signSessionToken } from '../src/auth.js';

export const START = 1_800_000_000;
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

export const DEVICES = { manual: 1, camera: 2, disabledCamera: 3, exitCamera: 4 };
export const USERS = { admin: 1, guard: 2, inactive: 3 };
export const PASSWORDS = { admin: 'admin-pass', guard: 'guard-pass', 'old-guard': 'old-pass' };

/**
 * @param {import('node:test').TestContext} t
 * @param {{ rate?: { capacity: number, refillPerSecond: number }, maxBytes?: number, heartbeatMs?: number,
 *           exportMaxRows?: number, limits?: object, exitPolicy?: string }} [options]
 *        limits and exitPolicy are the starting live settings; the test can change them
 *        through PUT /api/settings like an admin would.
 */
export async function startTestServer(t, {
  rate = { capacity: 1000, refillPerSecond: 1000 },
  maxBytes = 64 * 1024,
  heartbeatMs = 60_000,
  exportMaxRows,
  limits = { visitorMaxMinutes: 240, deliveryMaxMinutes: 30, visitorSlots: 10 },
  exitPolicy = 'open_all',
} = {}) {
  const db = openDb(':memory:');
  const tokens = { camera: newDeviceToken(), disabledCamera: newDeviceToken(), exitCamera: newDeviceToken() };

  // Real bcrypt hashes, at the lowest cost so the tests stay fast.
  const hash = (password) => bcrypt.hashSync(password, 4);
  const addUser = db.prepare('INSERT INTO users (id, username, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, ?, 0)');
  addUser.run(USERS.admin, 'admin', hash(PASSWORDS.admin), 'admin', 1);
  addUser.run(USERS.guard, 'guard', hash(PASSWORDS.guard), 'guard', 1);
  addUser.run(USERS.inactive, 'old-guard', hash(PASSWORDS['old-guard']), 'guard', 0);
  db.exec(`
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
  const log = (message) => logs.push(message);
  const snapshotDir = mkdtempSync(join(tmpdir(), 'gate-http-'));

  const hub = createHub({ db, heartbeatMs, log });
  // Recorded for assertions and sent to real WebSocket clients.
  const broadcast = (type, data) => {
    messages.push({ type, data });
    hub.broadcast(type, data);
  };
  // Fixed starting values, so a personal .env cannot change what the tests expect.
  const settings = createSettings({
    db, now, log,
    defaults: {
      ...defaultsFromConfig(), siteName: 'Gate Console', confAuto: 85, debounceSeconds: 30, gateOpenSeconds: 5, exitPolicy, ...limits,
    },
  });
  const gate = createGate({ db, broadcast, openMs: 50, now });
  const presence = createPresence({ db });
  const alerts = createAlerts({ db, broadcast, now });
  const passes = createPasses({ db, broadcast, now });
  const ingest = createIngest({ db, gate, broadcast, now, log, snapshotDir, presence, alerts, settings, passes });
  // Not started: tests move the fake clock and call overstay.check() themselves.
  const overstay = createOverstayWatch({ db, alerts, now, settings });
  const ingestLimiter = createTokenBucket(rate);
  const loginLimiter = createAttemptLimiter({ maxAttempts: 5, windowMs: 10 * 60 * 1000, now: () => clock * 1000 });
  const app = createApp({
    db, ingest, gate, ingestLimiter, broadcast, hub, loginLimiter, ingestMaxBytes: maxBytes, snapshotDir, log, now, exportMaxRows,
    presence, alerts, settings, passes,
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  hub.attach(server);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    hub.close();
    server.closeAllConnections(); // fetch keeps connections alive; do not wait for them to time out
    await new Promise((resolve) => server.close(resolve));
    gate.stop();
    db.close();
    rmSync(snapshotDir, { recursive: true, force: true });
  });

  return {
    base, db, hub, messages, logs, snapshotDir, overstay, settings,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    tokens: { camera: tokens.camera.token, disabledCamera: tokens.disabledCamera.token, exitCamera: tokens.exitCamera.token },
    advance(seconds) { clock += seconds; },
    count: (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
    event: (id) => ({ ...db.prepare('SELECT * FROM events WHERE id = ?').get(id) }),
    audit: () => db.prepare('SELECT user_id, action, entity, entity_id, details FROM audit_log ORDER BY id').all().map((r) => ({ ...r })),
    /** Cookie header for a logged-in user, without going through the login route. */
    cookieFor: (userId, role = 'guard') => `${SESSION_COOKIE}=${signSessionToken({ id: userId, role })}`,
    /** Log in through the real route; returns the reply and the Cookie header to send back. */
    async login(username, password = PASSWORDS[username]) {
      const reply = await postJson(`${base}/api/auth/login`, { username, password });
      const setCookie = reply.headers.get('set-cookie');
      return { ...reply, setCookie, cookie: setCookie ? setCookie.split(';')[0] : null };
    },
  };
}

/** POST JSON and return { status, headers, body } with the reply parsed (null if empty). */
export async function postJson(url, data, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof data === 'string' ? data : JSON.stringify(data),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

/** Any method with an optional JSON body (PUT, DELETE, PATCH); returns { status, body }. */
export async function sendJson(method, url, data, headers = {}) {
  const response = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

export async function postForm(url, form, headers = {}) {
  const response = await fetch(url, { method: 'POST', headers, body: form });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

export async function getJson(url, headers = {}) {
  const response = await fetch(url, { headers });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

/**
 * Open a WebSocket. Resolves { ws, messages } once open, where messages collects every parsed
 * message; rejects with err.statusCode if the server refuses the handshake.
 */
export function openSocket(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw)));
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('unexpected-response', (req, res) => {
      req.destroy();
      reject(Object.assign(new Error(`handshake refused with ${res.statusCode}`), { statusCode: res.statusCode }));
    });
    ws.once('error', reject);
  });
}

/** Wait until check() returns a truthy value, or fail after timeoutMs. */
export async function waitFor(check, timeoutMs = 1000, what = 'condition') {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
