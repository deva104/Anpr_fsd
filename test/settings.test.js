// Phase 14: live settings. Saved on the Settings page, they apply to the next read, the next
// gate opening and the next overstay check, with no restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createGate } from '../src/pipeline/gate.js';
import { SETTINGS, createSettings, parseSetting, staticSettings } from '../src/settings.js';
import { USERS, getJson, postJson, sendJson, startTestServer } from './helpers.js';

const save = (s, cookie, values) => sendJson('PUT', `${s.base}/api/settings`, { values }, { Cookie: cookie });
const read = (s, cookie, plate, extra = {}) => postJson(`${s.base}/api/ingest/manual`, { deviceId: 1, plate, ...extra }, { Cookie: cookie });

test('each setting is checked against its range', () => {
  assert.deepEqual(parseSetting('confAuto', '99'), { value: 99 });
  assert.deepEqual(parseSetting('confAuto', 50), { value: 50 });
  for (const bad of ['49', '100', '85.5', '', 'abc', null]) assert.ok('error' in parseSetting('confAuto', bad), String(bad));
  assert.ok('error' in parseSetting('gateOpenSeconds', '1'));
  assert.deepEqual(parseSetting('debounceSeconds', '0'), { value: 0 });
  assert.deepEqual(parseSetting('exitPolicy', 'same_as_entry'), { value: 'same_as_entry' });
  assert.ok('error' in parseSetting('exitPolicy', 'open_none'));
  assert.deepEqual(parseSetting('siteName', '  Green Park Society  '), { value: 'Green Park Society' });
  assert.ok('error' in parseSetting('siteName', 'Two\nlines'));
  assert.ok('error' in parseSetting('siteName', 'x'.repeat(61)));
  assert.ok('error' in parseSetting('noSuchSetting', 1));
  assert.equal(SETTINGS.length, 10);
  assert.equal(staticSettings({ confAuto: 70 }).get('confAuto'), 70);
  assert.throws(() => staticSettings().get('nope'));
});

test('only admins read and save settings', async (t) => {
  const s = await startTestServer(t);
  const guard = (await s.login('guard')).cookie;
  assert.equal((await getJson(`${s.base}/api/settings`, { Cookie: guard })).status, 403);
  assert.equal((await save(s, guard, { confAuto: 90 })).status, 403);
  assert.equal((await getJson(`${s.base}/api/settings`)).status, 401);

  const admin = (await s.login('admin')).cookie;
  const { body } = await getJson(`${s.base}/api/settings`, { Cookie: admin });
  const conf = body.items.find((item) => item.key === 'confAuto');
  assert.deepEqual([conf.value, conf.default, conf.min, conf.max, conf.updatedAt], [85, 85, 50, 99, null]);
  assert.deepEqual(body.items.map((item) => item.key), SETTINGS.map((setting) => setting.key));
});

test('done-when: raising the threshold to 99 sends the next 97-confidence resident read to review, with no restart', async (t) => {
  const s = await startTestServer(t);
  const admin = (await s.login('admin')).cookie;
  const before = await read(s, admin, 'KA05MG1909', { confidence: 97 });
  assert.equal(before.body.decision, 'allowed');

  s.advance(60); // past the debounce window, so the next read is a new event
  const saved = await save(s, admin, { confAuto: '99' });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.changes, [{ key: 'confAuto', from: 85, to: 99 }]);
  const after = await read(s, admin, 'KA05MG1909', { confidence: 97 });
  assert.deepEqual([after.body.decision, s.event(after.body.eventId).reason], ['review', 'Low confidence (97)']);

  // Audited as old -> new, and every open page is told.
  const row = s.audit().findLast((entry) => entry.action === 'settings.update');
  assert.deepEqual(JSON.parse(row.details), { changes: { confAuto: [85, 99] } });
  assert.equal(row.user_id, USERS.admin);
  const message = s.messages.find((m) => m.type === 'settings:updated');
  assert.deepEqual(message.data.changed, ['confAuto']);
  assert.equal(message.data.values.confAuto, 99);
});

test('a wrong value saves nothing; an unchanged value is not audited', async (t) => {
  const s = await startTestServer(t);
  const admin = (await s.login('admin')).cookie;
  const bad = await save(s, admin, { confAuto: 99, gateOpenSeconds: 1, siteName: '' });
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(bad.body.errors).sort(), ['gateOpenSeconds', 'siteName']);
  assert.equal(bad.body.field, 'gateOpenSeconds');
  assert.equal(s.settings.get('confAuto'), 85, 'not saved: one value was wrong');
  assert.equal(s.count('settings'), 0);

  const same = await save(s, admin, { confAuto: 85, exitPolicy: 'open_all' });
  assert.deepEqual([same.status, same.body.changes], [200, []]);
  assert.equal(s.audit().some((entry) => entry.action === 'settings.update'), false);
  assert.equal(s.messages.some((m) => m.type === 'settings:updated'), false);
  assert.equal((await sendJson('PUT', `${s.base}/api/settings`, { values: [1] }, { Cookie: admin })).status, 400);
});

test('saved values survive a restart; a broken saved value falls back to its default', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (1, 'admin', 'h', 'admin', 0)").run();
  const first = createSettings({ db, defaults: staticSettings().all(), now: () => 100 });
  assert.deepEqual(first.update({ siteName: 'Green Park Society', visitorSlots: '25' }, 1).errors, {});

  const logs = [];
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('debounceSeconds', 'lots', 1)").run();
  const again = createSettings({ db, defaults: { ...staticSettings().all(), debounceSeconds: 30 }, log: (line) => logs.push(line) });
  assert.equal(again.get('siteName'), 'Green Park Society');
  assert.equal(again.get('visitorSlots'), 25);
  assert.equal(again.get('debounceSeconds'), 30);
  assert.match(logs[0], /ignoring saved debounceSeconds/);
  const described = again.describe().find((item) => item.key === 'siteName');
  assert.deepEqual([described.updatedAt, described.updatedByName], [100, 'admin']);
  db.close();
});

test('debounce, exit policy, visitor slots, overstay limit and site name apply at once', async (t) => {
  const s = await startTestServer(t);
  const admin = (await s.login('admin')).cookie;

  // Debounce 0: a repeat read is a new event.
  await save(s, admin, { debounceSeconds: 0 });
  const one = await read(s, admin, 'GJ01ZZ0001');
  const two = await read(s, admin, 'GJ01ZZ0001');
  assert.notEqual(two.body.eventId, one.body.eventId);
  assert.equal(two.body.status, 'ok');

  // same_as_entry: the exit camera now keeps a blocked car in.
  await save(s, admin, { exitPolicy: 'same_as_entry' });
  const out = await postJson(`${s.base}/api/ingest/manual`, { deviceId: 4, plate: 'MH12AB1234', direction: 'OUT' }, { Cookie: admin });
  assert.equal(out.body.decision, 'blocked');
  assert.equal(s.messages.some((m) => m.type === 'gate:command' && m.data.eventId === out.body.eventId && m.data.action === 'deny'), true);

  // Visitor slots on the Live Gate numbers.
  await save(s, admin, { visitorSlots: 3 });
  assert.equal((await getJson(`${s.base}/api/stats/today`, { Cookie: admin })).body.inside.visitorSlots, 3);
  assert.equal((await getJson(`${s.base}/api/presence`, { Cookie: admin })).body.summary.visitorSlots, 3);

  // A visitor let in, then a 1-minute limit: the next check raises the alert.
  const visitor = await read(s, admin, 'MH01AA0001');
  await sendJson('PATCH', `${s.base}/api/events/${visitor.body.eventId}/resolve`, { action: 'approve' }, { Cookie: admin });
  s.advance(120);
  assert.deepEqual(s.overstay.check(), [], 'the 240-minute default is not reached');
  await save(s, admin, { visitorMaxMinutes: 1 });
  assert.deepEqual(s.overstay.check().map((alert) => alert.plate), ['MH01AA0001']);

  // The site name comes back with /me, for the header.
  await save(s, admin, { siteName: 'Green Park Society' });
  assert.equal((await getJson(`${s.base}/api/auth/me`, { Cookie: admin })).body.site.name, 'Green Park Society');
});

test('the gate asks for its open time on every opening', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.prepare("INSERT INTO devices (id, name, adapter_type, direction, created_at) VALUES (1, 'Gate', 'manual', 'IN', 0)").run();
  let openMs = 20;
  const states = [];
  const gate = createGate({ db, openMs: () => openMs, broadcast: (type, data) => type === 'gate:state' && states.push([data.state, Date.now()]) });
  t.after(() => gate.stop());
  const timed = async () => {
    states.length = 0;
    gate.command({ deviceId: 1, action: 'open', trigger: 'manual' });
    while (states.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    return states[1][1] - states[0][1];
  };
  assert.ok(await timed() < 150);
  openMs = 200;
  assert.ok(await timed() >= 190, 'the new time applies to the next opening');
});
