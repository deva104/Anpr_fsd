// The vehicle registry API: search, create, update, delete, validation, 409 on a duplicate
// plate, guards read-only, audit rows, and the gate using a change straight away.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { USERS, getJson, postJson, startTestServer } from './helpers.js';
import { istDayStart } from '../src/routes/query.js';
import * as serverRules from '../src/pipeline/normalize.js';
import * as browserRules from '../public/js/plates.js';

/** PUT or DELETE with a JSON body; returns { status, body }. */
async function send(method, url, data, headers = {}) {
  const response = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function setup(t) {
  const s = await startTestServer(t);
  const admin = { Cookie: s.cookieFor(USERS.admin, 'admin') };
  const guard = { Cookie: s.cookieFor(USERS.guard) };
  const url = `${s.base}/api/vehicles`;
  return { s, admin, guard, url };
}

const NEW_VEHICLE = {
  plate: 'mh 14 gh-9087', owner_name: '  M. Deshpande ', flat: 'C-401', phone: '98000 00003',
  category: 'resident', valid_from: '2027-01-01', valid_until: '2027-01-15', notes: 'Second car',
};

test('GET /api/vehicles lists by plate for any logged-in user, and searches plate, owner and flat', async (t) => {
  const { s, guard, url } = await setup(t);
  assert.equal((await getJson(url)).status, 401);

  const all = await getJson(url, guard);
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.items.map((v) => v.plate), ['KA05MG1909', 'MH12AB1234']);
  assert.equal(all.body.total, 2);
  assert.equal(typeof all.body.now, 'number');

  s.db.prepare("UPDATE vehicles SET owner_name = '100% Plumbing' WHERE plate = 'MH12AB1234'").run();
  const plates = async (q) => (await getJson(`${url}?q=${encodeURIComponent(q)}`, guard)).body.items.map((v) => v.plate);
  assert.deepEqual(await plates('ka 05-mg'), ['KA05MG1909']); // spaces and dashes ignored
  assert.deepEqual(await plates('harale'), ['KA05MG1909']);   // owner, any case
  assert.deepEqual(await plates('B-101'), ['MH12AB1234']);    // flat
  assert.deepEqual(await plates('100%'), ['MH12AB1234']);     // % is text, not a wildcard
  assert.deepEqual(await plates('%'), ['MH12AB1234']);
  assert.deepEqual(await plates('_'), []);
  assert.deepEqual(await plates('zz'), []);

  assert.equal((await getJson(`${url}?q=${'x'.repeat(65)}`, guard)).status, 400);
  assert.equal((await getJson(`${url}?q=a&q=b`, guard)).status, 400);
});

test('POST /api/vehicles cleans the input, stores pass days in India time and writes an audit row', async (t) => {
  const { s, admin, url } = await setup(t);
  const reply = await postJson(url, NEW_VEHICLE, admin);
  assert.equal(reply.status, 201);
  const v = reply.body.vehicle;
  assert.equal(v.plate, 'MH14GH9087');
  assert.equal(v.owner_name, 'M. Deshpande');
  assert.equal(v.phone, '9800000003');
  assert.equal(v.status, 'allowed'); // the default
  assert.equal(v.valid_from, istDayStart('2027-01-01'));
  assert.equal(v.valid_until, istDayStart('2027-01-15') + 24 * 60 * 60 - 1); // to the end of that day
  assert.equal(v.notes, 'Second car');

  const minimal = await postJson(url, { plate: '22BH6543C', owner_name: 'V. Nair', category: 'staff', status: 'blocked', flat: '' }, admin);
  assert.equal(minimal.status, 201);
  assert.deepEqual([minimal.body.vehicle.flat, minimal.body.vehicle.phone, minimal.body.vehicle.valid_until], [null, null, null]);

  const [created] = s.audit();
  assert.equal(created.user_id, USERS.admin);
  assert.equal(created.action, 'vehicle.create');
  assert.equal(created.entity, 'vehicle');
  assert.equal(created.entity_id, v.id);
  assert.deepEqual(JSON.parse(created.details), { plate: 'MH14GH9087', owner_name: 'M. Deshpande', category: 'resident', status: 'allowed' });
});

test('a plate that is already registered gets 409, however it is typed', async (t) => {
  const { s, admin, url } = await setup(t);
  for (const plate of ['KA05MG1909', 'ka-05-mg-1909']) {
    const reply = await postJson(url, { plate, owner_name: 'Someone', category: 'visitor' }, admin);
    assert.equal(reply.status, 409, plate);
    assert.deepEqual(reply.body, { error: 'KA05MG1909 is already registered', field: 'plate' });
  }
  // Renaming another vehicle onto a registered plate is refused the same way.
  const rename = await send('PUT', `${url}/2`, { plate: 'KA05 MG 1909' }, admin);
  assert.equal(rename.status, 409);
  assert.equal(rename.body.field, 'plate');
  assert.equal(s.count('vehicles'), 2);
  assert.equal(s.audit().length, 0);
});

test('bad input is refused with 400 naming the field', async (t) => {
  const { s, admin, url } = await setup(t);
  const base = { plate: 'MH14GH9087', owner_name: 'M. Deshpande', category: 'resident' };
  const cases = [
    [{ ...base, plate: 'KA05MG19G9' }, 'plate'],  // a misread is fine at the gate, not in the registry
    [{ ...base, plate: 'GATE' }, 'plate'],
    [{ ...base, plate: '' }, 'plate'],
    [{ ...base, plate: 12345 }, 'plate'],
    [{ ...base, owner_name: '   ' }, 'owner_name'],
    [{ ...base, owner_name: 'x'.repeat(81) }, 'owner_name'],
    [{ ...base, owner_name: 'Tab\there' }, 'owner_name'],
    [{ ...base, category: 'vip' }, 'category'],
    [{ plate: base.plate, owner_name: base.owner_name }, 'category'],
    [{ ...base, status: 'maybe' }, 'status'],
    [{ ...base, phone: '12-34' }, 'phone'],
    [{ ...base, phone: '98000abc00' }, 'phone'],
    [{ ...base, valid_from: '2027-02-30' }, 'valid_from'],
    [{ ...base, valid_until: 'next week' }, 'valid_until'],
    [{ ...base, valid_from: '2027-01-15', valid_until: '2027-01-14' }, 'valid_until'],
    [{ ...base, notes: 'n'.repeat(501) }, 'notes'],
  ];
  for (const [body, field] of cases) {
    const reply = await postJson(url, body, admin);
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.equal(reply.body.field, field, JSON.stringify(body));
    assert.equal(typeof reply.body.error, 'string');
  }
  // Notes may have several lines; one day is a valid pass (from and until the same day).
  assert.equal((await postJson(url, { ...base, notes: 'Line 1\nLine 2', valid_from: '2027-01-15', valid_until: '2027-01-15' }, admin)).status, 201);

  assert.equal((await postJson(url, [base], admin)).status, 400);
  const broken = await postJson(url, '{"plate":', admin);
  assert.deepEqual([broken.status, broken.body], [400, { error: 'invalid JSON' }]);
  assert.equal(s.count('vehicles'), 3);
});

test('PUT changes only the fields sent and audits what changed', async (t) => {
  const { s, admin, url } = await setup(t);
  const block = await send('PUT', `${url}/1`, { status: 'blocked' }, admin);
  assert.equal(block.status, 200);
  assert.equal(block.body.vehicle.status, 'blocked');
  assert.equal(block.body.vehicle.owner_name, 'D. Harale'); // untouched
  assert.equal(block.body.vehicle.flat, 'A-503');

  const edit = await send('PUT', `${url}/1`, { flat: '', valid_until: '2027-03-31', status: 'allowed' }, admin);
  assert.equal(edit.body.vehicle.flat, null);
  assert.equal(edit.body.vehicle.valid_until, istDayStart('2027-03-31') + 24 * 60 * 60 - 1);

  // Sending the same values again changes nothing, so no audit row.
  assert.equal((await send('PUT', `${url}/1`, { status: 'allowed' }, admin)).status, 200);

  const rows = s.audit();
  assert.deepEqual(rows.map((r) => r.action), ['vehicle.update', 'vehicle.update']);
  assert.deepEqual(JSON.parse(rows[0].details), { plate: 'KA05MG1909', changes: { status: ['allowed', 'blocked'] } });
  assert.deepEqual(JSON.parse(rows[1].details).changes, {
    flat: ['A-503', null], status: ['blocked', 'allowed'], valid_until: [null, istDayStart('2027-03-31') + 24 * 60 * 60 - 1],
  });

  // The until-before-from check uses the stored value of the field that was not sent.
  await send('PUT', `${url}/1`, { valid_from: '2027-01-10' }, admin);
  assert.equal((await send('PUT', `${url}/1`, { valid_until: '2027-01-09' }, admin)).body.field, 'valid_until');

  assert.equal((await send('PUT', `${url}/1`, {}, admin)).status, 400);
  assert.equal((await send('PUT', `${url}/1`, { colour: 'red' }, admin)).status, 400);
  for (const id of ['999', 'abc', '0']) assert.equal((await send('PUT', `${url}/${id}`, { status: 'blocked' }, admin)).status, 404, id);
});

test('DELETE removes the vehicle but keeps its events, unlinked', async (t) => {
  const { s, admin, url } = await setup(t);
  const read = await postJson(`${s.base}/ingest/http/${s.tokens.camera}`, { plate: 'KA05MG1909', confidence: 98 });
  assert.equal(s.event(read.body.eventId).vehicle_id, 1);

  const reply = await send('DELETE', `${url}/1`, undefined, admin);
  assert.equal(reply.status, 204);
  assert.equal(s.count('vehicles'), 1);
  const event = s.event(read.body.eventId);
  assert.deepEqual([event.plate, event.vehicle_id, event.decision], ['KA05MG1909', null, 'allowed']);

  const [deleted] = s.audit();
  assert.equal(deleted.action, 'vehicle.delete');
  assert.deepEqual(JSON.parse(deleted.details), { plate: 'KA05MG1909', owner_name: 'D. Harale' });
  assert.equal((await send('DELETE', `${url}/1`, undefined, admin)).status, 404);
});

test('guards can look vehicles up but not change them', async (t) => {
  const { s, guard, url } = await setup(t);
  const attempts = [
    ['POST', url, { plate: 'MH14GH9087', owner_name: 'X', category: 'resident' }],
    ['PUT', `${url}/1`, { status: 'blocked' }],
    ['DELETE', `${url}/1`, undefined],
  ];
  for (const [method, target, body] of attempts) {
    const asGuard = await send(method, target, body, guard);
    assert.deepEqual([asGuard.status, asGuard.body], [403, { error: 'admin only' }], method);
    assert.equal((await send(method, target, body)).status, 401, method);
  }
  assert.equal(s.count('vehicles'), 2);
  assert.equal(s.db.prepare('SELECT status FROM vehicles WHERE id = 1').get().status, 'allowed');
});

test('the gate uses a registry change on the very next read', async (t) => {
  const { s, admin, url } = await setup(t);
  const camera = `${s.base}/ingest/http/${s.tokens.camera}`;
  assert.equal((await postJson(camera, { plate: 'GJ01ZZ0001', confidence: 96 })).body.decision, 'unknown');

  assert.equal((await postJson(url, { plate: 'GJ01ZZ0001', owner_name: 'Guest', category: 'visitor' }, admin)).status, 201);
  s.advance(60); // past the debounce window
  assert.equal((await postJson(camera, { plate: 'GJ01ZZ0001', confidence: 96 })).body.decision, 'allowed');

  await send('PUT', `${url}/1`, { status: 'blocked' }, admin);
  assert.equal((await postJson(camera, { plate: 'KA05MG1909', confidence: 98 })).body.decision, 'blocked');
});

test('the browser and the server check plates with the same code', () => {
  assert.equal(serverRules.isRegistryPlate, browserRules.isRegistryPlate);
  assert.equal(serverRules.normalizePlate, browserRules.normalizePlate);
  for (const plate of ['KA05MG1909', 'MH1AB1234', 'DL3CAB1234', '22BH6543C', '22BH6543CD']) {
    assert.equal(browserRules.isRegistryPlate(plate), true, plate);
  }
  for (const plate of ['KA05MG19G9', 'KA05MGAB1909', '2BH6543C', 'BH6543C', 'ka05mg1909']) {
    assert.equal(browserRules.isRegistryPlate(plate), false, plate);
  }
});
