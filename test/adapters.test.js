// The adapter registry and the manual (simulator) adapter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { getAdapter, ingestUrl, listAdapters } from '../src/adapters/index.js';
import template from '../src/adapters/_template.js';
import { DEVICES, USERS, postJson, startTestServer } from './helpers.js';

test('the registry lists the manual, generic-http and tsinglink adapters, not the template', () => {
  assert.deepEqual(listAdapters(), [
    { type: 'manual', label: 'Manual entry (simulator)', usesToken: false },
    { type: 'generic-http', label: 'Generic HTTP (JSON)', usesToken: true },
    { type: 'tsinglink', label: 'Tsinglink TSC620 (iCVS UploadByHttp)', usesToken: true },
  ]);
  assert.equal(getAdapter('generic-http').type, 'generic-http');
  assert.equal(getAdapter(template.type), null);
  assert.equal(getAdapter('nope'), null);
});

test('the template has every function an adapter needs', () => {
  for (const name of ['authenticate', 'parse', 'respond', 'setupInstructions']) {
    assert.equal(typeof template[name], 'function', name);
  }
  assert.ok(template.routes.length > 0);
  assert.equal(template.usesToken, true);
  assert.equal(ingestUrl(template, 'http://gate.local', 'TOKEN123'), 'http://gate.local/ingest/example/TOKEN123');
});

test('the camera URL comes from the adapter route with a :token placeholder', () => {
  assert.equal(ingestUrl(getAdapter('generic-http'), 'http://192.168.1.10:3000', 'TOKEN123'),
    'http://192.168.1.10:3000/ingest/http/TOKEN123');
  assert.equal(ingestUrl(getAdapter('manual'), 'http://gate.local', 'TOKEN123'), null);
});

test('setup instructions show the URL with the token, or a placeholder', () => {
  const device = { id: 2, name: 'Main gate camera', direction: 'IN' };
  const generic = getAdapter('generic-http');
  const withToken = generic.setupInstructions(device, 'http://192.168.1.10:3000', 'TOKEN123');
  assert.match(withToken, /POST http:\/\/192\.168\.1\.10:3000\/ingest\/http\/TOKEN123/);
  assert.match(withToken, /X-Device-Key: TOKEN123/);
  assert.match(generic.setupInstructions(device, 'http://gate.local'), /\/ingest\/http\/<device token>/);
  assert.match(getAdapter('manual').setupInstructions(device, 'http://gate.local'), /Gate simulator/);
});

test('manual: a logged-in user\'s entry goes through the pipeline and records who sent it', async (t) => {
  const s = await startTestServer(t);
  const reply = await postJson(`${s.base}/api/ingest/manual`,
    { deviceId: DEVICES.manual, plate: 'ka05mg1909', confidence: 98, direction: 'IN' },
    { Cookie: s.cookieFor(USERS.guard) });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { status: 'ok', decision: 'allowed', eventId: 1 });
  const row = s.event(1);
  assert.equal(row.source_user_id, USERS.guard);
  assert.equal(row.device_id, DEVICES.manual);
  assert.equal(row.plate, 'KA05MG1909');
  assert.deepEqual(s.messages.map((m) => m.type), ['event:new', 'gate:command', 'gate:state']);
});

test('manual: confidence defaults to 100 and replies match generic-http (debounced)', async (t) => {
  const s = await startTestServer(t);
  const cookie = { Cookie: s.cookieFor(USERS.admin, 'admin') };
  const first = await postJson(`${s.base}/api/ingest/manual`, { deviceId: DEVICES.manual, plate: 'GJ01ZZ0001' }, cookie);
  assert.equal(s.event(first.body.eventId).confidence, 100);
  const again = await postJson(`${s.base}/api/ingest/manual`, { deviceId: DEVICES.manual, plate: 'GJ01ZZ0001' }, cookie);
  assert.deepEqual(again.body, { status: 'debounced', eventId: first.body.eventId });
});

test('manual: the simulator can target a camera lane and gets the same decision as the camera would', async (t) => {
  const s = await startTestServer(t);
  const manual = await postJson(`${s.base}/api/ingest/manual`, { deviceId: DEVICES.exitCamera, plate: 'MH12AB1234', confidence: 97 },
    { Cookie: s.cookieFor(USERS.guard) });
  s.advance(60);
  const camera = await postJson(`${s.base}/ingest/http/${s.tokens.exitCamera}`, { plate: 'MH12AB1234', confidence: 97 });
  assert.equal(manual.body.decision, 'blocked');
  assert.equal(camera.body.decision, manual.body.decision);
  assert.equal(s.event(manual.body.eventId).direction, 'OUT');
});

test('manual: no login, a forged or expired cookie, or an inactive user gets 401', async (t) => {
  const s = await startTestServer(t);
  const body = { deviceId: DEVICES.manual, plate: 'KA05MG1909' };
  const forged = jwt.sign({ sub: String(USERS.admin), role: 'admin' }, 'some-other-secret');
  const { default: config } = await import('../src/config.js');
  const expired = jwt.sign({ sub: String(USERS.admin), role: 'admin', exp: Math.floor(Date.now() / 1000) - 60 }, config.jwtSecret);
  // An "alg: none" token has no signature at all; it must never be accepted.
  const part = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');
  const unsigned = `${part({ alg: 'none', typ: 'JWT' })}.${part({ sub: String(USERS.admin), role: 'admin' })}.`;
  const cookies = [undefined, 'token=garbage', `token=${forged}`, `token=${expired}`, `token=${unsigned}`, s.cookieFor(USERS.inactive)];
  for (const cookie of cookies) {
    const reply = await postJson(`${s.base}/api/ingest/manual`, body, cookie ? { Cookie: cookie } : {});
    assert.equal(reply.status, 401, String(cookie));
    assert.deepEqual(reply.body, { status: 'error', reason: 'login required' });
  }
  assert.equal(s.count('events'), 0);
});

test('manual: an unknown or disabled device gets 401; a missing plate gets 400', async (t) => {
  const s = await startTestServer(t);
  const cookie = { Cookie: s.cookieFor(USERS.guard) };
  const unknown = await postJson(`${s.base}/api/ingest/manual`, { deviceId: 99, plate: 'KA05MG1909' }, cookie);
  assert.deepEqual([unknown.status, unknown.body.reason], [401, 'unknown device']);
  const noDevice = await postJson(`${s.base}/api/ingest/manual`, { plate: 'KA05MG1909' }, cookie);
  assert.equal(noDevice.status, 401);
  const disabled = await postJson(`${s.base}/api/ingest/manual`, { deviceId: DEVICES.disabledCamera, plate: 'KA05MG1909' }, cookie);
  assert.deepEqual([disabled.status, disabled.body.reason], [401, 'device is disabled']);
  const noPlate = await postJson(`${s.base}/api/ingest/manual`, { deviceId: DEVICES.manual }, cookie);
  assert.deepEqual([noPlate.status, noPlate.body.reason], [400, 'plate is required']);
  assert.equal(s.count('events'), 0);
});

test('unknown API paths still get a JSON 404', async (t) => {
  const s = await startTestServer(t);
  const response = await fetch(`${s.base}/api/nope`);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'not found' });
});
