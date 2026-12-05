// The Tsinglink TSC620 adapter, fed a multipart push shaped like the one captured from the
// camera: header "accesstoken", field "ievent" (URL-encoded XML), and "image" parts named
// after the <Snapshot> entries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { newDeviceToken } from '../src/auth.js';
import tsinglink, { decodeIevent, readPlateEvent, xmlAttributes } from '../src/adapters/tsinglink.js';
import { JPEG, START, getJson, postForm, postJson, startTestServer } from './helpers.js';

const EVENT_PREFIX = '201115202620201359_00_20241210135431';
const LOCAL = `${EVENT_PREFIX}_0004.jpg`;   // the plate crop
const GLOBAL = `${EVENT_PREFIX}_0005.jpg`;  // the full scene
// Two different JPEGs, so the test can tell which file became which image.
const PLATE_JPEG = Buffer.concat([JPEG, Buffer.from('plate crop')]);
const SCENE_JPEG = Buffer.concat([JPEG, Buffer.from('full scene')]);

/** The ievent XML as the camera sends it (decoded), with a choice of event id and plate. */
function ieventXml({ id = 'E_IVS_PLR', plate = 'PB65BD7016', confidence = '99', snapshots = [LOCAL, GLOBAL] } = {}) {
  const [local, global] = snapshots;
  return '<M Type="IVSEvent">'
    + `<E ID="${id}" Time="1733810071" Level="Notify">`
    + '<Src Type="201" ID="201115202620201359"><Res Type="IV" Idx="0" Name="Camera1"/></Src>'
    + `<Desc LicStr="${plate}" Color="White"/>`
    + `<Desc2 Region="India" Confidence2="${confidence}" Direction="Unknown"/>`
    + '<Slices>'
    + (local ? `<Slice ViewType="Local"><Snapshot Type="JPEG">${local}</Snapshot></Slice>` : '')
    + (global ? `<Slice ViewType="Global"><Snapshot Type="JPEG">${global}</Snapshot></Slice>` : '')
    + '</Slices></E></M>';
}

/** The multipart body: URL-encoded ievent, then the image parts. */
function push(xml, images = [[LOCAL, PLATE_JPEG], [GLOBAL, SCENE_JPEG]]) {
  const form = new FormData();
  form.append('ievent', encodeURIComponent(xml));
  for (const [name, bytes] of images) form.append('image', new Blob([bytes], { type: 'image/jpeg' }), name);
  return form;
}

/** A test server with one Tsinglink device (IN unless asked otherwise). */
async function setup(t, { direction = 'IN' } = {}) {
  const s = await startTestServer(t);
  const token = newDeviceToken();
  const id = Number(s.db.prepare(`INSERT INTO devices (name, adapter_type, direction, token_hash, token_hint, enabled, created_at)
                                  VALUES ('Back gate TSC620', 'tsinglink', ?, ?, ?, 1, 0)`)
    .run(direction, token.hash, token.hint).lastInsertRowid);
  const send = (form, headers = { accesstoken: token.token }, path = '/ingest/tsinglink') => postForm(`${s.base}${path}`, form, headers);
  return { s, id, token: token.token, send };
}

const OK = { code: 0, result: 0, status: 'ok' };

test('E_IVS_PLR: plate PB65BD7016, confidence 99, a plate image and a full image', async (t) => {
  const { s, id, send } = await setup(t);
  const reply = await send(push(ieventXml()));
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, OK);

  const row = s.event(1);
  assert.deepEqual(
    [row.device_id, row.plate_raw, row.plate, row.confidence, row.direction, row.decision],
    [id, 'PB65BD7016', 'PB65BD7016', 99, 'IN', 'unknown'],
  );
  assert.equal(row.captured_at, 1733810071, 'the camera clock is stored');
  assert.equal(row.received_at, START, 'decisions use the server clock');
  assert.equal(row.external_id, EVENT_PREFIX);
  // Local -> plate crop, Global -> full scene, matched by file name.
  assert.deepEqual(readFileSync(join(s.snapshotDir, row.image_plate)), PLATE_JPEG);
  assert.deepEqual(readFileSync(join(s.snapshotDir, row.image_full)), SCENE_JPEG);
  assert.deepEqual(JSON.parse(row.meta), { cameraPuid: '201115202620201359', cameraName: 'Camera1', region: 'India', color: 'White', plateWidth: null });
});

test('a non-PLR event yields no PlateEvent: 200 for the camera, nothing stored, the camera counts as seen', async (t) => {
  const { s, id, send } = await setup(t);
  const reply = await send(push(ieventXml({ id: 'E_IVS_VEHICLE' }), []));
  assert.deepEqual([reply.status, reply.body], [200, OK]);
  assert.equal(s.count('events'), 0);
  assert.equal(s.db.prepare('SELECT last_seen_at FROM devices WHERE id = ?').get(id).last_seen_at > 0, true);
  assert.deepEqual(tsinglink.parse({ body: { ievent: encodeURIComponent(ieventXml({ id: 'E_IVS_FACE' })) }, files: {} }, { id }), []);
});

test('the device direction is used, not the camera\'s "Unknown"', async (t) => {
  const { s, send } = await setup(t, { direction: 'OUT' });
  await send(push(ieventXml()));
  assert.equal(s.event(1).direction, 'OUT');
});

test('a resend from the camera\'s offline queue is stored once', async (t) => {
  const { s, send } = await setup(t);
  await send(push(ieventXml()));
  s.advance(3600); // much later: debounce would not catch it, the event id does
  const again = await send(push(ieventXml()));
  assert.deepEqual([again.status, again.body], [200, OK]);
  assert.equal(s.count('events'), 1);
});

test('the token: AccessToken header or the URL; a wrong, missing or other-type token gets 401', async (t) => {
  const { s, token, send } = await setup(t);
  assert.deepEqual((await send(push(ieventXml()), {}, `/ingest/tsinglink/${token}`)).body, OK);
  for (const headers of [{}, { accesstoken: 'not-a-token' }, { accesstoken: s.tokens.camera }]) {
    const reply = await send(push(ieventXml({ plate: 'MH12AB1234' })), headers);
    assert.equal(reply.status, 401, JSON.stringify(headers));
    assert.deepEqual([reply.body.code, reply.body.result, reply.body.status], [0, 1, 'error']);
  }
  // And a Tsinglink token does not work on the generic-http route.
  assert.equal((await postJson(`${s.base}/ingest/http/${token}`, { plate: 'KA05MG1909' })).status, 401);
});

test('a broken ievent gets 400 with result 1', async (t) => {
  const { send } = await setup(t);
  const cases = [
    new FormData(),                                                      // no ievent at all
    (() => { const f = new FormData(); f.append('ievent', '%E0%A4%A'); return f; })(), // bad URL encoding
    (() => { const f = new FormData(); f.append('ievent', encodeURIComponent('<M Type="IVSEvent"></M>')); return f; })(), // no <E>
    push(ieventXml({ confidence: 'high' })),
  ];
  for (const form of cases) {
    const reply = await send(form);
    assert.equal(reply.status, 400);
    assert.deepEqual([reply.body.code, reply.body.result, reply.body.status], [0, 1, 'error']);
  }
});

test('reading the XML: attributes, entities, "+" for spaces, Desc is not Desc2', () => {
  assert.equal(decodeIevent('%3CM+Type%3D%22IVSEvent%22%3E'), '<M Type="IVSEvent">');
  assert.equal(decodeIevent('<M Type="IVSEvent">'), '<M Type="IVSEvent">', 'already decoded XML is used as it is');
  const xml = ieventXml();
  assert.deepEqual(xmlAttributes(xml, 'Desc'), { LicStr: 'PB65BD7016', Color: 'White' });
  assert.deepEqual(xmlAttributes(xml, 'Desc2'), { Region: 'India', Confidence2: '99', Direction: 'Unknown' });
  assert.equal(xmlAttributes(xml, 'E').ID, 'E_IVS_PLR');
  assert.equal(xmlAttributes('<Res Name=\'Gate &amp; Lane&#32;2\'/>', 'Res').Name, 'Gate & Lane 2');
  assert.equal(readPlateEvent(ieventXml({ id: 'E_IVS_HEARTBEAT' })), null);
});

test('snapshots given with a folder still match; no snapshots means no images and no event id', () => {
  const device = { id: 9 };
  const withFolder = ieventXml({ snapshots: [`/mnt/sd/ivs/${LOCAL}`, `/mnt/sd/ivs/${GLOBAL}`] });
  const files = [
    { originalname: GLOBAL, buffer: SCENE_JPEG, size: SCENE_JPEG.length, mimetype: 'image/jpeg' },
    { originalname: LOCAL, buffer: PLATE_JPEG, size: PLATE_JPEG.length, mimetype: 'image/jpeg' },
  ];
  const [event] = tsinglink.parse({ body: { ievent: encodeURIComponent(withFolder) }, files: { image: files } }, device);
  assert.deepEqual(event.images.map((image) => [image.kind, image.buffer]), [['plate', PLATE_JPEG], ['full', SCENE_JPEG]]);
  assert.equal(event.externalId, EVENT_PREFIX);

  const [bare] = tsinglink.parse({ body: { ievent: encodeURIComponent(ieventXml({ snapshots: [] })) }, files: {} }, device);
  assert.deepEqual([bare.images, bare.externalId, bare.capturedAt], [[], null, 1733810071]);
  // A detection without plate text is not a read (and a 400 would make the camera resend it).
  assert.deepEqual(tsinglink.parse({ body: { ievent: encodeURIComponent(ieventXml({ plate: '' })) }, files: {} }, device), []);
});

test('the Devices page: a Tsinglink device gets the clean URL, the token and the iCVS steps', async (t) => {
  const s = await startTestServer(t);
  const admin = { Cookie: (await s.login('admin')).cookie };
  const reply = await postJson(`${s.base}/api/devices`, { name: 'Back gate TSC620', adapter_type: 'tsinglink', direction: 'IN' }, admin);
  assert.equal(reply.status, 201);
  assert.equal(reply.body.url, `${s.base}/ingest/tsinglink`);
  assert.match(reply.body.setup, /Device manage → AI → UploadByHttp/);
  assert.match(reply.body.setup, /Enable Upload/);
  assert.match(reply.body.setup, /Enable Offline Events/);
  assert.ok(reply.body.setup.includes(`AccessToken             ${reply.body.token}`));
  // The token it was given works straight away.
  const sent = await postForm(`${s.base}/ingest/tsinglink`, push(ieventXml()), { accesstoken: reply.body.token });
  assert.deepEqual(sent.body, OK);
  const later = await getJson(`${s.base}/api/devices/${reply.body.device.id}/setup`, admin);
  assert.equal(later.body.url, `${s.base}/ingest/tsinglink`);
});
