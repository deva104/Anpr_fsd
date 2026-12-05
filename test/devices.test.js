// The Devices API (plug and play): list, create with a token shown once, edit, enable /
// disable, rotate, setup text, guards read-only, audit rows, and a new device's token
// feeding the gate straight away.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashDeviceToken } from '../src/auth.js';
import { DEVICES, USERS, getJson, openSocket, postJson, sendJson as send, startTestServer, waitFor } from './helpers.js';

async function setup(t) {
  const s = await startTestServer(t);
  const admin = { Cookie: s.cookieFor(USERS.admin, 'admin') };
  const guard = { Cookie: s.cookieFor(USERS.guard) };
  return { s, admin, guard, url: `${s.base}/api/devices` };
}

const tokenRow = (s, id) => ({ ...s.db.prepare('SELECT token_hash, token_hint FROM devices WHERE id = ?').get(id) });
const statusMessages = (s, id) => s.messages.filter((m) => m.type === 'device:status' && m.data.id === id);

test('GET /api/devices shows admins each token\'s last 4 characters, never the hash', async (t) => {
  const { s, admin, url } = await setup(t);
  const reply = await getJson(url, admin);
  assert.equal(reply.status, 200);
  const byId = new Map(reply.body.devices.map((d) => [d.id, d]));
  assert.equal(byId.get(DEVICES.camera).token_hint, s.tokens.camera.slice(-4));
  assert.equal(byId.get(DEVICES.manual).token_hint, null);
  assert.equal(JSON.stringify(reply.body).includes('token_hash'), false);
  assert.ok(Number.isInteger(reply.body.now));
});

test('a new camera gets a token shown once; the token works at once and browsers see it live', async (t) => {
  const { s, admin, url } = await setup(t);
  const { ws, messages } = await openSocket(s.wsUrl, admin);
  t.after(() => ws.close());

  const created = await postJson(url, { name: '  Back gate camera ', adapter_type: 'generic-http', direction: 'OUT' }, admin);
  assert.equal(created.status, 201);
  const { device, token, url: cameraUrl, setup: setupText } = created.body;
  assert.equal(device.name, 'Back gate camera');
  assert.equal(device.adapter_label, 'Generic HTTP (JSON)');
  assert.equal(device.direction, 'OUT');
  assert.equal(device.enabled, true);
  assert.equal(device.last_seen_at, null);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/); // 32 random bytes, base64url
  assert.equal(device.token_hint, token.slice(-4));
  assert.equal(cameraUrl, `${s.base}/ingest/http/${token}`);
  assert.ok(setupText.includes(`POST ${cameraUrl}`));
  assert.ok(setupText.includes('"Back gate camera" (OUT)'));

  // Only the hash and the hint are stored, and the token is never sent again.
  assert.deepEqual(tokenRow(s, device.id), { token_hash: hashDeviceToken(token), token_hint: token.slice(-4) });
  assert.equal(JSON.stringify((await getJson(url, admin)).body).includes(token), false);
  assert.equal(JSON.stringify((await getJson(`${url}/${device.id}/setup`, admin)).body).includes(token), false);

  // Every open browser learns about the new lane, without the token hint.
  const announced = await waitFor(() => messages.find((m) => m.type === 'device:status' && m.data.id === device.id),
    1000, 'device:status');
  assert.equal(announced.data.name, 'Back gate camera');
  assert.equal('token_hint' in announced.data, false);

  // The camera posts to the URL it was given, and the read reaches the browser.
  const read = await postJson(cameraUrl, { plate: 'KA05MG1909', confidence: 97 });
  assert.deepEqual(read.body, { status: 'ok', decision: 'allowed', eventId: 1 });
  const event = await waitFor(() => messages.find((m) => m.type === 'event:new'), 1000, 'event:new');
  assert.equal(event.data.device_id, device.id);
  assert.equal(event.data.device_name, 'Back gate camera');
  assert.equal(event.data.direction, 'OUT');
  // The header form works with the same token.
  const viaHeader = await postJson(`${s.base}/ingest/http`, { plate: 'GJ01ZZ0001' }, { 'X-Device-Key': token });
  assert.equal(viaHeader.body.status, 'ok');

  const audit = s.audit();
  assert.deepEqual(audit.filter((a) => a.action === 'device.create'), [{
    user_id: USERS.admin, action: 'device.create', entity: 'device', entity_id: device.id,
    details: JSON.stringify({ name: 'Back gate camera', adapter_type: 'generic-http', direction: 'OUT' }),
  }]);
  assert.equal(audit.some((a) => (a.details ?? '').includes(token)), false);
});

test('a manual device gets no token and is used from the simulator', async (t) => {
  const { s, admin, guard, url } = await setup(t);
  const created = await postJson(url, { name: 'Guard booth', adapter_type: 'manual', direction: 'IN' }, admin);
  assert.equal(created.status, 201);
  const { device, token, url: cameraUrl, setup: setupText } = created.body;
  assert.equal(token, null);
  assert.equal(cameraUrl, null);
  assert.equal(device.token_hint, null);
  assert.match(setupText, /Gate simulator/);
  assert.deepEqual(tokenRow(s, device.id), { token_hash: null, token_hint: null });

  const read = await postJson(`${s.base}/api/ingest/manual`, { deviceId: device.id, plate: 'KA05MG1909' }, guard);
  assert.equal(read.body.status, 'ok');

  const rotate = await postJson(`${url}/${device.id}/rotate-token`, {}, admin);
  assert.equal(rotate.status, 400);
  assert.match(rotate.body.error, /do not use a token/);
});

test('bad device input gets 400 naming the field; a duplicate name gets 409', async (t) => {
  const { s, admin, url } = await setup(t);
  const good = { name: 'Side gate', adapter_type: 'generic-http', direction: 'IN' };
  const cases = [
    [{}, 'name'],
    [{ ...good, name: '   ' }, 'name'],
    [{ ...good, name: 'x'.repeat(61) }, 'name'],
    [{ ...good, name: 'Side\u0007gate' }, 'name'],
    [{ ...good, name: 42 }, 'name'],
    [{ ...good, adapter_type: undefined }, 'adapter_type'],
    [{ ...good, adapter_type: 'example-camera' }, 'adapter_type'], // the template is not registered
    [{ ...good, adapter_type: 'toString' }, 'adapter_type'],
    [{ ...good, direction: 'in' }, 'direction'],
    [{ ...good, direction: undefined }, 'direction'],
  ];
  for (const [body, field] of cases) {
    const reply = await postJson(url, body, admin);
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.equal(reply.body.field, field, JSON.stringify(body));
    assert.equal(typeof reply.body.error, 'string');
  }
  assert.equal((await postJson(url, [good], admin)).status, 400);
  assert.deepEqual((await postJson(url, '{"name":', admin)).body, { error: 'invalid JSON' });

  // Names are compared ignoring case: two lanes must be told apart on the Live Gate page.
  const duplicate = await postJson(url, { ...good, name: 'main GATE camera' }, admin);
  assert.equal(duplicate.status, 409);
  assert.deepEqual(duplicate.body, { error: 'A device named "main GATE camera" already exists', field: 'name' });
  assert.equal(s.count('devices'), 4);
});

test('PUT changes name, direction and enabled; disabling refuses the camera until enabled again', async (t) => {
  const { s, admin, url } = await setup(t);
  const deviceUrl = `${url}/${DEVICES.camera}`;
  const cameraUrl = `${s.base}/ingest/http/${s.tokens.camera}`;

  const renamed = await send('PUT', deviceUrl, { name: 'Front gate camera', direction: 'OUT', adapter_type: 'generic-http' }, admin);
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.device.name, 'Front gate camera');
  assert.equal(renamed.body.device.direction, 'OUT');
  assert.equal(renamed.body.device.token_hint, s.tokens.camera.slice(-4));
  assert.equal(statusMessages(s, DEVICES.camera).at(-1).data.name, 'Front gate camera');

  const disabled = await send('PUT', deviceUrl, { enabled: false }, admin);
  assert.equal(disabled.body.device.enabled, false);
  assert.equal(statusMessages(s, DEVICES.camera).at(-1).data.enabled, false);
  const refused = await postJson(cameraUrl, { plate: 'KA05MG1909' });
  assert.deepEqual([refused.status, refused.body], [401, { status: 'error', reason: 'device is disabled' }]);

  await send('PUT', deviceUrl, { enabled: true }, admin);
  assert.equal((await postJson(cameraUrl, { plate: 'KA05MG1909' })).body.decision, 'allowed');
  assert.equal(s.count('events'), 1);

  // Sending the current values changes nothing, so nothing is audited or broadcast.
  const broadcasts = statusMessages(s, DEVICES.camera).length;
  const same = await send('PUT', deviceUrl, { name: 'Front gate camera', enabled: true }, admin);
  assert.equal(same.status, 200);
  assert.equal(statusMessages(s, DEVICES.camera).length, broadcasts);

  // Its own name in other letter case is fine; another device's name is not.
  assert.equal((await send('PUT', deviceUrl, { name: 'FRONT gate camera' }, admin)).status, 200);
  const taken = await send('PUT', deviceUrl, { name: 'exit camera' }, admin);
  assert.deepEqual([taken.status, taken.body.field], [409, 'name']);

  assert.deepEqual(s.audit().filter((a) => a.action === 'device.update').map((a) => JSON.parse(a.details)), [
    { name: 'Front gate camera', changes: { name: ['Main gate camera', 'Front gate camera'], direction: ['IN', 'OUT'] } },
    { name: 'Front gate camera', changes: { enabled: [true, false] } },
    { name: 'Front gate camera', changes: { enabled: [false, true] } },
    { name: 'FRONT gate camera', changes: { name: ['Front gate camera', 'FRONT gate camera'] } },
  ]);
});

test('PUT refuses an input type change, bad values and unknown devices', async (t) => {
  const { admin, url } = await setup(t);
  const deviceUrl = `${url}/${DEVICES.camera}`;
  const cases = [
    [{ adapter_type: 'manual' }, 'adapter_type'],
    [{ enabled: 'false' }, 'enabled'],
    [{ enabled: 0 }, 'enabled'],
    [{ direction: 'SIDEWAYS' }, 'direction'],
    [{ name: null }, 'name'],
    [{}, undefined],
    [{ token_hash: 'x' }, undefined], // not editable, so "nothing to change"
  ];
  for (const [body, field] of cases) {
    const reply = await send('PUT', deviceUrl, body, admin);
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.equal(reply.body.field, field, JSON.stringify(body));
  }
  for (const id of ['999', 'abc', '0']) {
    assert.equal((await send('PUT', `${url}/${id}`, { enabled: false }, admin)).status, 404, id);
    assert.equal((await postJson(`${url}/${id}/rotate-token`, {}, admin)).status, 404, id);
    assert.equal((await getJson(`${url}/${id}/setup`, admin)).status, 404, id);
  }
});

test('rotating a token stops the old one at once and shows the new one once', async (t) => {
  const { s, admin, url } = await setup(t);
  const oldUrl = `${s.base}/ingest/http/${s.tokens.camera}`;
  assert.equal((await postJson(oldUrl, { plate: 'KA05MG1909' })).status, 200);

  const rotated = await postJson(`${url}/${DEVICES.camera}/rotate-token`, {}, admin);
  assert.equal(rotated.status, 200);
  const { token, device, url: newUrl, setup: setupText } = rotated.body;
  assert.notEqual(token, s.tokens.camera);
  assert.equal(device.token_hint, token.slice(-4));
  assert.equal(newUrl, `${s.base}/ingest/http/${token}`);
  assert.ok(setupText.includes(newUrl));
  assert.deepEqual(tokenRow(s, DEVICES.camera), { token_hash: hashDeviceToken(token), token_hint: token.slice(-4) });

  assert.equal((await postJson(oldUrl, { plate: 'MH12CD5678' })).status, 401);
  assert.equal((await postJson(newUrl, { plate: 'MH12CD5678' })).status, 200);

  const [entry] = s.audit().filter((a) => a.action === 'device.rotate_token');
  assert.deepEqual(entry, {
    user_id: USERS.admin, action: 'device.rotate_token', entity: 'device', entity_id: DEVICES.camera,
    details: JSON.stringify({ name: 'Main gate camera', token_hint: token.slice(-4) }),
  });

  // A disabled camera can get a new token too, and stays disabled.
  const disabled = await postJson(`${url}/${DEVICES.disabledCamera}/rotate-token`, {}, admin);
  assert.equal(disabled.body.device.enabled, false);
});

test('setup text later uses a placeholder for the token', async (t) => {
  const { s, admin, url } = await setup(t);
  const camera = await getJson(`${url}/${DEVICES.camera}/setup`, admin);
  assert.equal(camera.status, 200);
  assert.equal(camera.body.url, `${s.base}/ingest/http/<device token>`);
  assert.ok(camera.body.setup.includes('X-Device-Key: <device token>'));
  assert.equal(camera.body.device.name, 'Main gate camera');
  assert.equal('token' in camera.body, false);

  const manual = await getJson(`${url}/${DEVICES.manual}/setup`, admin);
  assert.equal(manual.body.url, null);
  assert.match(manual.body.setup, /Gate simulator/);
});

test('GET /api/adapters lists the input types and whether they use a token', async (t) => {
  const { s, admin } = await setup(t);
  const reply = await getJson(`${s.base}/api/adapters`, admin);
  assert.deepEqual(reply.body.adapters, [
    { type: 'manual', label: 'Manual entry (simulator)', usesToken: false },
    { type: 'generic-http', label: 'Generic HTTP (JSON)', usesToken: true },
    { type: 'tsinglink', label: 'Tsinglink TSC620 (iCVS UploadByHttp)', usesToken: true },
  ]);
});

test('guards can list devices but change nothing; without a login everything is 401', async (t) => {
  const { s, guard, url } = await setup(t);
  assert.equal((await getJson(url, guard)).status, 200);
  const body = { name: 'Side gate', adapter_type: 'generic-http', direction: 'IN' };
  const attempts = (headers) => [
    postJson(url, body, headers),
    send('PUT', `${url}/${DEVICES.camera}`, { enabled: false }, headers),
    postJson(`${url}/${DEVICES.camera}/rotate-token`, {}, headers),
    getJson(`${url}/${DEVICES.camera}/setup`, headers),
    getJson(`${s.base}/api/adapters`, headers),
  ];
  for (const reply of await Promise.all(attempts(guard))) {
    assert.deepEqual([reply.status, reply.body], [403, { error: 'admin only' }]);
  }
  for (const reply of await Promise.all([...attempts({}), getJson(url)])) {
    assert.equal(reply.status, 401);
  }
  assert.equal(s.count('devices'), 4);
  assert.equal(s.count('audit_log'), 0);
  assert.deepEqual(tokenRow(s, DEVICES.camera).token_hint, s.tokens.camera.slice(-4));
  assert.equal(s.db.prepare('SELECT enabled FROM devices WHERE id = ?').get(DEVICES.camera).enabled, 1);
});
