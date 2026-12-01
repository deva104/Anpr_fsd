// PATCH /api/events/:id/resolve: a guard approves or denies an event the gate left waiting.
// It must issue a gate command, reach every open browser, write an audit row, and refuse
// anything that is not waiting (including a second guard pressing at the same moment).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEVICES, START, USERS, getJson, openSocket, postJson, sendJson as send, startTestServer, waitFor } from './helpers.js';

async function setup(t) {
  const s = await startTestServer(t);
  const camera = `${s.base}/ingest/http/${s.tokens.camera}`;
  const read = async (plate, confidence = 96) => {
    s.advance(60);
    return (await postJson(camera, { plate, confidence })).body.eventId;
  };
  const ids = {
    allowed: await read('KA05MG1909', 98),
    unknown: await read('GJ01ZZ0001'),
    review: await read('KA05MG19G9', 70),
  };
  const guard = { Cookie: s.cookieFor(USERS.guard) };
  const resolve = (id, action, headers = guard) => send('PATCH', `${s.base}/api/events/${id}/resolve`, { action }, headers);
  return { s, ids, guard, resolve };
}

const commands = (s) => s.db.prepare('SELECT event_id, device_id, action, trigger, user_id FROM gate_commands ORDER BY id').all().map((r) => ({ ...r }));

test('approve opens the gate, is stored, audited and reaches every browser', async (t) => {
  const { s, ids, resolve } = await setup(t);
  // Two browsers, as two tabs or two guards would have.
  const tabs = await Promise.all([openSocket(s.wsUrl, { Cookie: s.cookieFor(USERS.guard) }), openSocket(s.wsUrl, { Cookie: s.cookieFor(USERS.admin, 'admin') })]);
  t.after(() => tabs.forEach(({ ws }) => ws.close()));

  const reply = await resolve(ids.unknown, 'approve');
  assert.equal(reply.status, 200);
  const { event } = reply.body;
  assert.deepEqual([event.resolved_action, event.resolved_by, event.resolved_by_name, event.resolved_at],
    ['approve', USERS.guard, 'guard', START + 180]);
  assert.equal(event.decision, 'unknown'); // the gate's own decision is kept; the guard's is beside it

  assert.deepEqual(commands(s).at(-1), { event_id: ids.unknown, device_id: DEVICES.camera, action: 'open', trigger: 'guard', user_id: USERS.guard });
  // Like the pipeline: browsers hear about the decision first, then the barrier moves.
  const order = s.messages.map((m) => m.type).filter((type) => type === 'event:resolved' || type === 'gate:command');
  assert.deepEqual(order.slice(-2), ['event:resolved', 'gate:command']);
  for (const { messages } of tabs) {
    const resolved = await waitFor(() => messages.find((m) => m.type === 'event:resolved'), 1000, 'event:resolved');
    assert.deepEqual([resolved.data.id, resolved.data.resolved_action], [ids.unknown, 'approve']);
    await waitFor(() => messages.find((m) => m.type === 'gate:command' && m.data.trigger === 'guard'), 1000, 'gate:command');
    const open = await waitFor(() => messages.find((m) => m.type === 'gate:state' && m.data.eventId === ids.unknown), 1000, 'gate:state');
    assert.equal(open.data.state, 'open');
  }

  assert.deepEqual(s.audit().filter((a) => a.action === 'event.resolve'), [{
    user_id: USERS.guard, action: 'event.resolve', entity: 'event', entity_id: ids.unknown,
    details: JSON.stringify({ plate: 'GJ01ZZ0001', decision: 'unknown', action: 'approve' }),
  }]);
  // It leaves the review queue.
  const queue = await getJson(`${s.base}/api/events?pending=1`, { Cookie: s.cookieFor(USERS.guard) });
  assert.deepEqual(queue.body.items.map((e) => e.id), [ids.review]);
});

test('deny records a deny command and keeps the barrier down', async (t) => {
  const { s, ids, resolve } = await setup(t);
  const before = s.messages.length;
  assert.equal((await resolve(ids.review, 'deny', { Cookie: s.cookieFor(USERS.admin, 'admin') })).status, 200);
  assert.deepEqual(commands(s).at(-1), { event_id: ids.review, device_id: DEVICES.camera, action: 'deny', trigger: 'guard', user_id: USERS.admin });
  const after = s.messages.slice(before);
  assert.ok(after.some((m) => m.type === 'event:resolved'));
  assert.equal(after.some((m) => m.type === 'gate:state' && m.data.eventId === ids.review), false);
});

test('an event can be resolved once: the second press, even at the same moment, gets 409', async (t) => {
  const { s, ids, resolve } = await setup(t);
  const replies = await Promise.all([resolve(ids.unknown, 'approve'), resolve(ids.unknown, 'deny', { Cookie: s.cookieFor(USERS.admin, 'admin') })]);
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
  const loser = replies.find((r) => r.status === 409);
  assert.match(loser.body.error, /^already (approved|denied) by (guard|admin)$/);
  assert.equal(loser.body.event.id, ids.unknown);
  assert.equal(commands(s).filter((c) => c.trigger === 'guard').length, 1);
  assert.equal(s.audit().filter((a) => a.action === 'event.resolve').length, 1);
});

test('the gate\'s own decisions, bad actions, unknown events and anonymous users are refused', async (t) => {
  const { s, ids, resolve } = await setup(t);
  const settled = await resolve(ids.allowed, 'deny');
  assert.equal(settled.status, 409);
  assert.equal(settled.body.error, 'an allowed event was settled by the gate and cannot be resolved');
  for (const action of ['open', '', undefined]) assert.equal((await resolve(ids.unknown, action)).status, 400, String(action));
  for (const id of [999, 'abc']) assert.equal((await resolve(id, 'approve')).status, 404, String(id));
  assert.equal((await resolve(ids.unknown, 'approve', {})).status, 401);
  assert.equal(commands(s).filter((c) => c.trigger === 'guard').length, 0);
  assert.equal(s.event(ids.unknown).resolved_action, null);
});

test('the audit page API lists the resolution with the user name, newest first, admins only', async (t) => {
  const { s, ids, resolve } = await setup(t);
  await resolve(ids.unknown, 'approve');
  await resolve(ids.review, 'deny');
  const admin = { Cookie: s.cookieFor(USERS.admin, 'admin') };
  const page = await getJson(`${s.base}/api/audit?size=1`, admin);
  assert.deepEqual([page.body.total, page.body.page, page.body.size], [2, 1, 1]);
  assert.deepEqual(page.body.items.map((a) => [a.username, a.action, a.entity_id, a.details.action]), [['guard', 'event.resolve', ids.review, 'deny']]);
  assert.equal((await getJson(`${s.base}/api/audit?page=2&size=1`, admin)).body.items[0].entity_id, ids.unknown);
  assert.equal((await getJson(`${s.base}/api/audit`, { Cookie: s.cookieFor(USERS.guard) })).status, 403);
});
