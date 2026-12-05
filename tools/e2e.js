// End-to-end check of the whole app, as a guard's browser and a camera would use it:
//   npm run e2e
// It starts the real server (node src/server.js) as a separate process on a free port with
// a fresh database in a temporary folder, seeds it, then walks through the demo: simulator
// scenarios, live WebSocket updates, the vehicle registry, plugging in a new camera with
// tools/fake-camera.js, guards approving and denying reads, stats, history, CSV export and
// the audit log. Your own data/gate.db is never touched. Exit code 0 when every step passes.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STEP_TIMEOUT_MS = 5000;

/* ---------- Small helpers ---------- */

let failures = 0;
let passes = 0;

/** Thrown by a step that cannot be checked this time (not a failure). */
class Skip extends Error {}

/** Run one named step; a failure is reported and the run goes on to the next step. */
async function step(name, run) {
  try {
    await run();
    passes += 1;
    console.log(`  ok    ${name}`);
  } catch (err) {
    if (err instanceof Skip) {
      console.log(`  skip  ${name}\n        ${err.message}`);
      return;
    }
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Run a Node script to the end; resolves with its output. */
function runNode(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- An HTTP client with a cookie, like one browser ---------- */

function browser(base) {
  let cookie = '';
  async function request(method, path, body) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const type = response.headers.get('content-type') ?? '';
    // ignoreBOM keeps a CSV's byte order mark in the text (response.text() would drop it).
    const data = type.includes('json')
      ? await response.json()
      : new TextDecoder('utf-8', { ignoreBOM: true }).decode(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, data };
  }
  return {
    get: (path) => request('GET', path),
    post: (path, body) => request('POST', path, body ?? {}),
    put: (path, body) => request('PUT', path, body),
    patch: (path, body) => request('PATCH', path, body),
    cookie: () => cookie,
  };
}

/** A logged-in WebSocket that records every message, with a wait-for helper. */
function liveFeed(base, cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { Cookie: cookie, Origin: base } });
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw)));
    ws.once('error', reject);
    ws.once('unexpected-response', (req, res) => reject(new Error(`WebSocket refused with ${res.statusCode}`)));
    ws.once('open', () => resolve({
      ws,
      messages,
      async waitFor(match, what) {
        const until = Date.now() + STEP_TIMEOUT_MS;
        for (;;) {
          const found = messages.find(match);
          if (found) return found;
          if (Date.now() > until) throw new Error(`no ${what} arrived over the WebSocket`);
          await sleep(20);
        }
      },
    }));
  });
}

/* ---------- The run ---------- */

async function main() {
  const folder = mkdtempSync(join(tmpdir(), 'gate-e2e-'));
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    DB_PATH: join(folder, 'gate.db'),
    SNAPSHOT_DIR: join(folder, 'snapshots'),
    JWT_SECRET: randomBytes(32).toString('hex'),
    // The expected results below rely on these, so a personal .env cannot change them
    // (real environment variables win over .env).
    GATE_OPEN_SECONDS: '2', // the shortest the Settings page allows
    DEBOUNCE_SECONDS: '30',
    CONF_AUTO: '85',
    INGEST_RATE_PER_SECOND: '20',
  };
  let server = null;
  let serverLog = '';
  const sockets = [];

  try {
    console.log(`Gate Console end-to-end check (server on port ${port}, temporary database)\n`);

    // Seeding prints the camera's URL once; that is the only time its token exists in clear.
    let cameraUrl = null;
    await step('seed a fresh database', async () => {
      const { code, output } = await runNode(['tools/seed.js'], env);
      check(code === 0, `seed exited with ${code}: ${output}`);
      cameraUrl = /Camera URL: (\S+)/.exec(output)?.[1];
      check(cameraUrl, 'seed did not print the camera URL');
    });

    await step('start the server and answer /api/health', async () => {
      server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
      server.stdout.on('data', (chunk) => { serverLog += chunk; });
      server.stderr.on('data', (chunk) => { serverLog += chunk; });
      const until = Date.now() + STEP_TIMEOUT_MS;
      for (;;) {
        try {
          const health = await (await fetch(`${base}/api/health`)).json();
          check(health.status === 'ok' && health.db === 'ok', 'health is not ok');
          return;
        } catch {
          if (server.exitCode !== null || Date.now() > until) throw new Error(`server did not start:\n${serverLog}`);
          await sleep(100);
        }
      }
    });

    const guard = browser(base);
    const admin = browser(base);
    let guardLive = null;
    let adminLive = null;

    await step('log in as guard and admin; a wrong password is refused', async () => {
      check((await browser(base).post('/api/auth/login', { username: 'guard', password: 'nope' })).status === 401, 'wrong password was accepted');
      check((await guard.post('/api/auth/login', { username: 'guard', password: 'guard123' })).status === 200, 'guard login failed');
      check((await admin.post('/api/auth/login', { username: 'admin', password: 'admin123' })).status === 200, 'admin login failed');
      check((await guard.get('/api/auth/me')).data.user.role === 'guard', 'guard /me is wrong');
    });
    // "Today" in India time when the run started, to notice a run that crosses midnight.
    const dayAtStart = (await guard.get('/api/stats/today')).data?.day;

    await step('both browsers connect to the live feed; no cookie is refused', async () => {
      guardLive = await liveFeed(base, guard.cookie());
      adminLive = await liveFeed(base, admin.cookie());
      sockets.push(guardLive.ws, adminLive.ws);
      let refused = false;
      await liveFeed(base, '').catch(() => { refused = true; });
      check(refused, 'a WebSocket without a login was accepted');
    });

    const { data: { devices } } = await guard.get('/api/devices');
    const manual = devices.find((d) => d.adapter_type === 'manual');
    const send = (plate, confidence) => guard.post('/api/ingest/manual', { deviceId: manual.id, plate, confidence });
    const results = {};

    await step('simulator scenarios give the expected decisions', async () => {
      // Each scenario a different plate, so the 30 s repeat-read rule does not merge them.
      const scenarios = [
        ['resident', 'KA05MG1909', 98, 'allowed'],
        ['blocked', 'MH12AB1234', 97, 'blocked'],
        ['expired', 'MH14XY7777', 95, 'expired'],
        ['unknown', 'GJ01ZZ0001', 96, 'unknown'],
        ['misread', 'KA05MG19G9', 70, 'review'],
      ];
      for (const [name, plate, confidence, expected] of scenarios) {
        const reply = await send(plate, confidence);
        check(reply.data.decision === expected, `${name}: expected ${expected}, got ${JSON.stringify(reply.data)}`);
        results[name] = reply.data.eventId;
      }
    });

    await step('a repeat read within 30 s is one event (debounced)', async () => {
      const reply = await send('KA05MG1909', 98);
      check(reply.data.status === 'debounced' && reply.data.eventId === results.resident, `got ${JSON.stringify(reply.data)}`);
    });

    await step('the allowed car opened the barrier, live, and it closed again', async () => {
      await guardLive.waitFor((m) => m.type === 'event:new' && m.data.id === results.resident, 'event:new');
      await guardLive.waitFor((m) => m.type === 'gate:state' && m.data.state === 'open' && m.data.eventId === results.resident, 'gate open');
      await guardLive.waitFor((m) => m.type === 'gate:state' && m.data.state === 'closed', 'gate closed');
      const blocked = guardLive.messages.find((m) => m.type === 'event:new' && m.data.id === results.blocked);
      check(blocked?.data.decision === 'blocked', 'the blocked read did not reach the browser');
    });

    await step('vehicles: admin adds and blocks one, the next read uses it; guards cannot change it', async () => {
      const added = await admin.post('/api/vehicles', { plate: 'mh 12 jk-2020', owner_name: 'E2E Visitor', flat: 'D-101', category: 'visitor' });
      check(added.status === 201 && added.data.vehicle.plate === 'MH12JK2020', `add vehicle: ${added.status} ${JSON.stringify(added.data)}`);
      check((await admin.post('/api/vehicles', { plate: 'MH12JK2020', owner_name: 'Twin', category: 'resident' })).status === 409, 'a duplicate plate was accepted');
      check((await admin.post('/api/vehicles', { plate: 'NOT A PLATE', owner_name: 'X', category: 'resident' })).data.field === 'plate', 'a bad plate was not refused on its field');
      check((await guard.post('/api/vehicles', { plate: 'MH12JK2021', owner_name: 'X', category: 'resident' })).status === 403, 'a guard could add a vehicle');
      const first = await send('MH12JK2020', 97);
      check(first.data.decision === 'allowed', `first read: ${JSON.stringify(first.data)}`);
      check((await admin.put(`/api/vehicles/${added.data.vehicle.id}`, { status: 'blocked' })).data.vehicle?.status === 'blocked', 'block failed');
      // On the camera's lane, so the 30 s repeat rule (per lane) does not merge it with the first.
      const second = await fetch(cameraUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plate: 'MH12JK2020', confidence: 97 }) });
      const secondData = await second.json();
      check(secondData.decision === 'blocked', `read after blocking: ${JSON.stringify(secondData)}`);
    });

    await step('the seeded camera posts over HTTP; a wrong token gets 401', async () => {
      const reply = await fetch(cameraUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plate: 'MH12CD5678', confidence: 97 }) });
      const data = await reply.json();
      check(reply.status === 200 && data.decision === 'allowed', `camera read: ${reply.status} ${JSON.stringify(data)}`);
      const bad = await fetch(`${base}/ingest/http/not-a-real-token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"plate":"KA05MG1909"}' });
      check(bad.status === 401, `wrong token gave ${bad.status}`);
    });

    await step('plug in a new camera: add it, then tools/fake-camera.js reaches the live feed', async () => {
      const created = await admin.post('/api/devices', { name: 'Back gate camera', adapter_type: 'generic-http', direction: 'OUT' });
      check(created.status === 201 && created.data.url, `create device: ${created.status} ${JSON.stringify(created.data)}`);
      await guardLive.waitFor((m) => m.type === 'device:status' && m.data.name === 'Back gate camera', 'device:status for the new lane');
      const camera = await runNode(['tools/fake-camera.js', created.data.url, 'MH12PQ4321', '97'], env);
      check(camera.code === 0 && camera.output.includes('-> 200'), `fake-camera: ${camera.output.replace(created.data.token, '<token>')}`);
      const event = await guardLive.waitFor((m) => m.type === 'event:new' && m.data.device_name === 'Back gate camera', 'the new camera\'s read');
      check(event.data.direction === 'OUT' && event.data.decision === 'allowed', `new camera event: ${event.data.direction} ${event.data.decision}`);

      // Disabled: its reads are refused until it is enabled again.
      const id = created.data.device.id;
      check((await admin.put(`/api/devices/${id}`, { enabled: false })).data.device?.enabled === false, 'disable failed');
      const refused = await runNode(['tools/fake-camera.js', created.data.url, 'MH12PQ4321', '97'], env);
      check(refused.output.includes('-> 401'), 'a disabled camera was not refused');
      check((await admin.put(`/api/devices/${id}`, { enabled: true })).data.device?.enabled === true, 'enable failed');
      // A new token: the old URL stops working at once.
      const rotated = await admin.post(`/api/devices/${id}/rotate-token`);
      check(rotated.status === 200 && rotated.data.url !== created.data.url, `rotate: ${rotated.status}`);
      const old = await runNode(['tools/fake-camera.js', created.data.url, 'MH12PQ4321', '97'], env);
      check(old.output.includes('-> 401'), 'the old token still worked after rotating');
      check((await guard.post('/api/devices', { name: 'X', adapter_type: 'generic-http', direction: 'IN' })).status === 403, 'a guard could add a device');
    });

    await step('a guard approves the unknown car: gate command, every browser updated', async () => {
      const reply = await guard.patch(`/api/events/${results.unknown}/resolve`, { action: 'approve' });
      check(reply.status === 200 && reply.data.event.resolved_by_name === 'guard', `resolve: ${reply.status} ${JSON.stringify(reply.data)}`);
      await adminLive.waitFor((m) => m.type === 'event:resolved' && m.data.id === results.unknown, 'event:resolved in the other browser');
      await adminLive.waitFor((m) => m.type === 'gate:command' && m.data.trigger === 'guard' && m.data.action === 'open', 'the guard gate command');
      const again = await admin.patch(`/api/events/${results.unknown}/resolve`, { action: 'deny' });
      check(again.status === 409, `a second resolve gave ${again.status}`);
    });

    await step('a guard denies the misread: a deny command, the barrier stays down', async () => {
      const reply = await guard.patch(`/api/events/${results.misread}/resolve`, { action: 'deny' });
      check(reply.status === 200 && reply.data.event.resolved_action === 'deny', `deny: ${reply.status} ${JSON.stringify(reply.data)}`);
      await adminLive.waitFor((m) => m.type === 'gate:command' && m.data.eventId === results.misread && m.data.action === 'deny', 'the deny command');
      await sleep(200);
      check(!adminLive.messages.some((m) => m.type === 'gate:state' && m.data.eventId === results.misread), 'the barrier opened for a denied car');
      check((await guard.patch(`/api/events/${results.resident}/resolve`, { action: 'deny' })).status === 409, 'an allowed event could be resolved');
    });

    // Events so far: resident, blocked, expired, unknown, misread (manual lane); the registry
    // test vehicle twice (allowed, then blocked); the seeded camera; the new camera (OUT).
    await step('today\'s stats agree with what happened', async () => {
      const { data } = await guard.get('/api/stats/today');
      if (data.day !== dayAtStart) throw new Skip(`midnight (India time) passed during the run: ${dayAtStart} -> ${data.day}`);
      check(data.counts.total === 9, `total ${data.counts.total}, expected 9`);
      check(data.counts.allowed === 4 && data.counts.blocked === 2 && data.counts.exits === 1, `counts ${JSON.stringify(data.counts)}`);
      check(data.pending === 1, `pending ${data.pending}, expected 1 (the expired pass)`);
      check(data.hourly.reduce((a, b) => a + b) === 9, 'hourly buckets do not add up');
    });

    await step('history filters and pages the same events', async () => {
      const { data } = await guard.get(`/api/events?decision=allowed&size=2`);
      check(data.total === 4 && data.items.length === 2, `allowed: total ${data.total}, items ${data.items.length}`);
      const page2 = (await guard.get(`/api/events?decision=allowed&size=2&page=2`)).data;
      check(page2.items.length === 2 && !page2.items.some((e) => data.items.some((f) => f.id === e.id)), 'page 2 repeats page 1');
      check((await guard.get('/api/events?pending=1')).data.total === 1, 'pending filter');
    });

    await step('admin exports the history as an Excel-ready CSV; guards cannot', async () => {
      const file = await admin.get('/api/events/export.csv?from=2000-01-01');
      check(file.status === 200 && file.headers.get('content-type') === 'text/csv; charset=utf-8', `export: ${file.status}`);
      check(file.data.startsWith('﻿Event ID,'), 'the CSV does not start with the BOM and header');
      check(file.data.split('\r\n').filter(Boolean).length === 10, 'expected a header and 9 rows');
      check((await guard.get('/api/events/export.csv')).status === 403, 'a guard could export');
    });

    await step('the audit log recorded logins, vehicle and device changes, both decisions and the export', async () => {
      const { data } = await admin.get('/api/audit?size=200');
      const actions = new Set(data.items.map((entry) => entry.action));
      for (const action of ['auth.login', 'auth.login_failed', 'vehicle.create', 'vehicle.update', 'device.create', 'device.update',
        'device.rotate_token', 'event.resolve', 'events.export']) {
        check(actions.has(action), `no ${action} entry`);
      }
      check(data.items.filter((entry) => entry.action === 'event.resolve').length === 2, 'expected two guard decisions');
      check(!/admin123|guard123/.test(JSON.stringify(data)), 'a password reached the audit log');
      check((await guard.get('/api/audit')).status === 403, 'a guard could read the audit log');
    });

    await step('every page is served', async () => {
      for (const page of ['/', '/login.html', '/vehicles.html', '/devices.html', '/history.html', '/audit.html', '/vehicle.html', '/users.html', '/account.html', '/settings.html', '/passes.html', '/reports.html', '/templates/vehicles.csv', '/css/style.css', '/js/pages/live.js']) {
        const reply = await fetch(`${base}${page}`);
        check(reply.status === 200, `${page} gave ${reply.status}`);
      }
    });

    await step('logout ends the session and closes its live feed', async () => {
      await guard.post('/api/auth/logout');
      check((await guard.get('/api/auth/me')).status === 401, 'still logged in after logout');
      const until = Date.now() + STEP_TIMEOUT_MS;
      while (guardLive.ws.readyState !== WebSocket.CLOSED) {
        if (Date.now() > until) throw new Error('the guard\'s WebSocket stayed open');
        await sleep(20);
      }
    });
  } finally {
    for (const ws of sockets) ws.terminate();
    if (server && server.exitCode === null) {
      server.kill();
      await new Promise((resolve) => server.once('exit', resolve));
    }
    rmSync(folder, { recursive: true, force: true });
  }

  if (failures > 0 && serverLog.trim()) {
    console.log(`\nLast lines of the server log:\n${serverLog.trim().split('\n').slice(-30).join('\n')}`);
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
