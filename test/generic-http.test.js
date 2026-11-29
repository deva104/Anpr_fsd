import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashDeviceToken } from '../src/auth.js';
import { DEVICES, JPEG, PNG, START, postForm, postJson, startTestServer } from './helpers.js';

const url = (s, token = s.tokens.camera) => `${s.base}/ingest/http/${token}`;

test('a JSON read is ingested and answered with the decision', async (t) => {
  const s = await startTestServer(t);
  const reply = await postJson(url(s), {
    plate: 'KA05MG1909', confidence: 97, eventId: 'abc-123', capturedAt: '2026-11-29T12:00:00+05:30', direction: 'IN',
  });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { status: 'ok', decision: 'allowed', eventId: 1 });

  const row = s.event(1);
  assert.equal(row.device_id, DEVICES.camera);
  assert.equal(row.plate, 'KA05MG1909');
  assert.equal(row.confidence, 97);
  assert.equal(row.external_id, 'abc-123');
  assert.equal(row.captured_at, Date.parse('2026-11-29T06:30:00Z') / 1000);
  assert.equal(row.received_at, START); // server time, not the camera's
  assert.equal(row.source_user_id, null);
  assert.deepEqual(JSON.parse(row.meta), {
    plate: 'KA05MG1909', confidence: 97, eventId: 'abc-123', capturedAt: '2026-11-29T12:00:00+05:30', direction: 'IN',
  });
  assert.deepEqual(s.messages.map((m) => m.type), ['event:new', 'gate:command', 'gate:state']);
});

test('the token can also come in the X-Device-Key header', async (t) => {
  const s = await startTestServer(t);
  const reply = await postJson(`${s.base}/ingest/http`, { plate: 'KA05MG1909' }, { 'X-Device-Key': s.tokens.camera });
  assert.deepEqual(reply.body, { status: 'ok', decision: 'allowed', eventId: 1 });
});

test('a bad, missing or disabled token gets 401, is logged without the token, and stores nothing', async (t) => {
  const s = await startTestServer(t);
  const attempts = [
    [`${s.base}/ingest/http/not-a-real-token`, {}, 'bad token'],
    [`${s.base}/ingest/http`, {}, 'bad token'],
    [`${s.base}/ingest/http`, { 'X-Device-Key': 'wrong' }, 'bad token'],
    [url(s, s.tokens.disabledCamera), {}, 'device is disabled'],
  ];
  for (const [target, headers, reason] of attempts) {
    const reply = await postJson(target, { plate: 'KA05MG1909' }, headers);
    assert.equal(reply.status, 401);
    assert.deepEqual(reply.body, { status: 'error', reason });
  }

  assert.equal(s.count('events'), 0);
  assert.equal(s.logs.length, attempts.length);
  for (const line of s.logs) {
    assert.match(line, /^\[ingest\] 401 on generic-http /);
    assert.equal(line.includes('not-a-real-token'), false);
    assert.equal(line.includes(s.tokens.disabledCamera), false);
  }
});

test('a token only works on the route of its device\'s adapter type', async (t) => {
  const s = await startTestServer(t);
  // Give the manual device a token: it still must not be accepted as a generic-http camera.
  s.db.prepare('UPDATE devices SET token_hash = ? WHERE id = ?').run(hashDeviceToken('manual-device-token'), DEVICES.manual);
  const reply = await postJson(`${s.base}/ingest/http/manual-device-token`, { plate: 'KA05MG1909' });
  assert.equal(reply.status, 401);
  assert.equal(s.count('events'), 0);
});

test('a resent event id gets {"status":"duplicate"}', async (t) => {
  const s = await startTestServer(t);
  const read = { plate: 'GJ01ZZ0001', confidence: 96, eventId: 'cam-7' };
  assert.deepEqual((await postJson(url(s), read)).body, { status: 'ok', decision: 'unknown', eventId: 1 });
  s.advance(120); // past the debounce window, so only dedupe can catch it
  const again = await postJson(url(s), read);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { status: 'duplicate' });
  assert.equal(s.count('events'), 1);
});

test('the same plate again within the window gets {"status":"debounced","eventId":…}', async (t) => {
  const s = await startTestServer(t);
  const first = await postJson(url(s), { plate: 'KA05MG1909', confidence: 98, eventId: 'e1' });
  s.advance(1);
  const repeat = await postJson(url(s), { plate: 'KA05MG1909', confidence: 98, eventId: 'e2' });
  assert.equal(repeat.status, 200);
  assert.deepEqual(repeat.body, { status: 'debounced', eventId: first.body.eventId });
  assert.equal(s.count('events'), 1);
});

test('capturedAt accepts ISO text and epoch seconds or milliseconds', async (t) => {
  const s = await startTestServer(t);
  const expected = 1_795_000_000;
  const forms = [expected, expected * 1000, String(expected), String(expected * 1000), new Date(expected * 1000).toISOString(), expected + 0.9];
  for (const [i, capturedAt] of forms.entries()) {
    const reply = await postJson(url(s), { plate: `GJ01ZZ000${i}`, capturedAt });
    assert.equal(reply.status, 200, JSON.stringify(capturedAt));
    assert.equal(s.event(reply.body.eventId).captured_at, expected, JSON.stringify(capturedAt));
  }
});

test('missing confidence means 100; direction in the body overrides the device', async (t) => {
  const s = await startTestServer(t);
  const a = await postJson(url(s), { plate: 'KA05MG1909' });
  assert.equal(s.event(a.body.eventId).confidence, 100);
  const b = await postJson(url(s), { plate: 'MH12AB1234', direction: 'out' });
  assert.equal(s.event(b.body.eventId).direction, 'OUT');
  const c = await postJson(url(s, s.tokens.exitCamera), { plate: 'GJ01ZZ0001' });
  assert.equal(s.event(c.body.eventId).direction, 'OUT');
});

test('a blocked plate is answered "blocked"', async (t) => {
  const s = await startTestServer(t);
  const reply = await postJson(url(s), { plate: 'mh 12 ab 1234', confidence: 97 });
  assert.deepEqual(reply.body, { status: 'ok', decision: 'blocked', eventId: 1 });
});

test('bad data gets 400 with a reason', async (t) => {
  const s = await startTestServer(t);
  const cases = [
    [{}, 'plate is required'],
    [{ plate: '' }, 'plate is required'],
    [{ plate: 1234 }, 'plate must be text'],
    [{ plate: 'AB' }, /plate must have 4 to 12/],
    [{ plate: 'KA05MG1909', confidence: 'high' }, /confidence/],
    [{ plate: 'KA05MG1909', direction: 'UP' }, /direction/],
    [{ plate: 'KA05MG1909', capturedAt: 'yesterday' }, /capturedAt/],
    [{ plate: 'KA05MG1909', imageBase64: 'not base64!' }, 'imageBase64 is not valid base64'],
    [[{ plate: 'KA05MG1909' }], 'body must be a JSON object or form fields'],
    ['{"plate": "KA05', 'invalid JSON'],
  ];
  for (const [body, reason] of cases) {
    const reply = await postJson(url(s), body);
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.equal(reply.body.status, 'error');
    if (reason instanceof RegExp) assert.match(reply.body.reason, reason);
    else assert.equal(reply.body.reason, reason);
  }
  assert.equal(s.count('events'), 0);
});

test('a heartbeat is accepted, creates no event and updates last seen', async (t) => {
  const s = await startTestServer(t);
  const reply = await postJson(url(s), { heartbeat: true });
  assert.deepEqual(reply.body, { status: 'ok', events: 0 });
  assert.equal(s.count('events'), 0);
  assert.ok(s.db.prepare('SELECT last_seen_at FROM devices WHERE id = ?').get(DEVICES.camera).last_seen_at > 0);
});

test('multipart: fields plus "image" and "plateImage" files', async (t) => {
  const s = await startTestServer(t);
  const form = new FormData();
  form.append('plate', 'KA05MG1909');
  form.append('confidence', '96');
  form.append('eventId', 'mp-1');
  form.append('capturedAt', '1795000000000');
  form.append('image', new Blob([JPEG], { type: 'image/jpeg' }), 'scene.jpg');
  form.append('plateImage', new Blob([PNG], { type: 'image/png' }), 'plate.png');
  const reply = await postForm(url(s), form);
  assert.deepEqual(reply.body, { status: 'ok', decision: 'allowed', eventId: 1 });

  const row = s.event(1);
  assert.equal(row.confidence, 96);
  assert.equal(row.captured_at, 1_795_000_000);
  assert.equal(row.image_full, '1_full.jpg');
  assert.equal(row.image_plate, '1_plate.png');
  assert.deepEqual(readFileSync(join(s.snapshotDir, '1_full.jpg')), JPEG);
  assert.deepEqual(readFileSync(join(s.snapshotDir, '1_plate.png')), PNG);
  // The debug payload describes the files but does not contain them.
  const meta = JSON.parse(row.meta);
  assert.equal(meta.plate, 'KA05MG1909');
  assert.deepEqual(meta.files, [
    { field: 'image', size: JPEG.length, mimetype: 'image/jpeg' },
    { field: 'plateImage', size: PNG.length, mimetype: 'image/png' },
  ]);
});

test('multipart with an unexpected file field gets 400', async (t) => {
  const s = await startTestServer(t);
  const form = new FormData();
  form.append('plate', 'KA05MG1909');
  form.append('photo', new Blob([JPEG]), 'photo.jpg');
  const reply = await postForm(url(s), form);
  assert.equal(reply.status, 400);
  assert.match(reply.body.reason, /unexpected file field "photo"/);
});

test('JSON: base64 images, with or without a data: prefix', async (t) => {
  const s = await startTestServer(t);
  const reply = await postJson(url(s), {
    plate: 'KA05MG1909',
    imageBase64: `data:image/jpeg;base64,${JPEG.toString('base64')}`,
    plateImageBase64: PNG.toString('base64'),
  });
  assert.equal(reply.status, 200);
  const row = s.event(reply.body.eventId);
  assert.equal(row.image_full, '1_full.jpg');
  assert.equal(row.image_plate, '1_plate.png');
  assert.deepEqual(readFileSync(join(s.snapshotDir, '1_full.jpg')), JPEG);
  assert.equal('imageBase64' in JSON.parse(row.meta), false);
});

test('form-urlencoded fields work too', async (t) => {
  const s = await startTestServer(t);
  const response = await fetch(url(s), {
    method: 'POST',
    body: new URLSearchParams({ plate: 'KA05MG1909', confidence: '91' }),
  });
  assert.deepEqual(await response.json(), { status: 'ok', decision: 'allowed', eventId: 1 });
});

test('a body over the size limit gets 413', async (t) => {
  const s = await startTestServer(t, { maxBytes: 4096 });
  const big = await postJson(url(s), { plate: 'KA05MG1909', imageBase64: Buffer.alloc(8000).toString('base64') });
  assert.equal(big.status, 413);
  assert.deepEqual(big.body, { status: 'error', reason: 'body too large' });

  const form = new FormData();
  form.append('plate', 'KA05MG1909');
  form.append('image', new Blob([Buffer.alloc(8000, 0xff)]), 'big.jpg');
  const bigUpload = await postForm(url(s), form);
  assert.equal(bigUpload.status, 413);
  assert.equal(s.count('events'), 0);
});

test('more than the allowed requests per second from one device get 429', async (t) => {
  const s = await startTestServer(t, { rate: { capacity: 3, refillPerSecond: 0.001 } });
  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push((await postJson(url(s), { plate: `GJ01ZZ000${i}` })).status);
  assert.deepEqual(statuses, [200, 200, 200, 429, 429]);

  const limited = await postJson(url(s), { plate: 'GJ01ZZ0009' });
  assert.deepEqual(limited.body, { status: 'error', reason: 'rate limit exceeded' });
  assert.equal(limited.headers.get('retry-after'), '1');
  // The limit is per device: another camera is unaffected.
  assert.equal((await postJson(url(s, s.tokens.exitCamera), { plate: 'GJ01ZZ0009' })).status, 200);
});
