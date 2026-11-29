// The WebSocket hub: cookie authentication on upgrade and live broadcasts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { CLOSE_SESSION_ENDED } from '../src/ws.js';
import { DEVICES, USERS, openSocket, postJson, startTestServer, waitFor } from './helpers.js';

async function refusal(promise) {
  try {
    const { ws } = await promise;
    ws.terminate();
  } catch (err) {
    return err.statusCode;
  }
  return 'accepted';
}

test('a WebSocket without a valid session cookie is refused with 401', async (t) => {
  const s = await startTestServer(t);
  assert.equal(await refusal(openSocket(s.wsUrl)), 401);
  assert.equal(await refusal(openSocket(s.wsUrl, { Cookie: 'token=forged.jwt.value' })), 401);
  assert.equal(await refusal(openSocket(s.wsUrl, { Cookie: s.cookieFor(USERS.inactive) })), 401);
  assert.equal(s.hub.clientCount(), 0);
  assert.ok(s.logs.some((line) => line.startsWith('[ws] refused')));
});

test('a WebSocket from another site\'s page is refused, from this site it is accepted', async (t) => {
  const s = await startTestServer(t);
  const cookie = (await s.login('guard')).cookie;
  assert.equal(await refusal(openSocket(s.wsUrl, { Cookie: cookie, Origin: 'https://evil.example' })), 403);
  assert.equal(await refusal(openSocket(s.wsUrl, { Cookie: cookie, Origin: 'null' })), 403);
  const host = new URL(s.base).host;
  assert.equal(await refusal(openSocket(s.wsUrl, { Cookie: cookie, Origin: `http://${host}` })), 'accepted');
});

test('only /ws accepts WebSocket connections', async (t) => {
  const s = await startTestServer(t);
  const cookie = (await s.login('guard')).cookie;
  assert.equal(await refusal(openSocket(s.wsUrl.replace('/ws', '/other'), { Cookie: cookie })), 404);
});

test('broadcasts from a camera read arrive at every logged-in browser', async (t) => {
  const s = await startTestServer(t);
  const guard = await openSocket(s.wsUrl, { Cookie: (await s.login('guard')).cookie });
  const admin = await openSocket(s.wsUrl, { Cookie: (await s.login('admin')).cookie });
  assert.equal(s.hub.clientCount(), 2);

  const reply = await postJson(`${s.base}/ingest/http/${s.tokens.camera}`, { plate: 'KA05MG1909', confidence: 97 });
  assert.equal(reply.body.decision, 'allowed');

  for (const client of [guard, admin]) {
    // Barrier opens, then closes again after the (test) 50 ms.
    await waitFor(() => client.messages.some((m) => m.type === 'gate:state' && m.data.state === 'closed'), 1000, 'gate close');
    assert.deepEqual(client.messages.map((m) => m.type), ['event:new', 'gate:command', 'gate:state', 'gate:state']);
    const [newEvent, command, opened] = client.messages.map((m) => m.data);
    assert.equal(newEvent.id, reply.body.eventId);
    assert.equal(newEvent.plate, 'KA05MG1909');
    assert.equal(newEvent.owner_name, 'D. Harale');
    assert.equal(newEvent.device_name, 'Main gate camera');
    assert.deepEqual([command.action, command.trigger, command.deviceId], ['open', 'auto', DEVICES.camera]);
    assert.equal(opened.state, 'open');
  }
  guard.ws.close();
  admin.ws.close();
});

test('event:updated arrives when a clearer read improves an event', async (t) => {
  const s = await startTestServer(t);
  const client = await openSocket(s.wsUrl, { Cookie: s.cookieFor(USERS.guard) });
  const manual = (body) => postJson(`${s.base}/api/ingest/manual`, { deviceId: DEVICES.manual, ...body }, { Cookie: s.cookieFor(USERS.guard) });
  await manual({ plate: 'KA05MG1909', confidence: 60 });
  s.advance(2);
  await manual({ plate: 'KA05MG1909', confidence: 98 });
  const updated = await waitFor(() => client.messages.find((m) => m.type === 'event:updated'), 1000, 'event:updated');
  assert.equal(updated.data.confidence, 98);
  assert.equal(updated.data.decision, 'allowed');
  client.ws.close();
});

test('logging out closes that session\'s sockets with code 4001, other sessions stay', async (t) => {
  const s = await startTestServer(t);
  const mine = (await s.login('guard')).cookie;
  const other = (await s.login('admin')).cookie;
  const a = await openSocket(s.wsUrl, { Cookie: mine });
  const b = await openSocket(s.wsUrl, { Cookie: other });

  const closed = once(a.ws, 'close');
  await postJson(`${s.base}/api/auth/logout`, {}, { Cookie: mine });
  const [code, reason] = await closed;
  assert.equal(code, CLOSE_SESSION_ENDED);
  assert.equal(String(reason), 'logged out');
  await waitFor(() => s.hub.clientCount() === 1, 1000, 'one client left');
  assert.equal(b.ws.readyState, b.ws.OPEN);
  b.ws.close();
});

test('the heartbeat closes sockets of a user who was deactivated', async (t) => {
  const s = await startTestServer(t, { heartbeatMs: 40 });
  const client = await openSocket(s.wsUrl, { Cookie: (await s.login('guard')).cookie });
  await new Promise((resolve) => setTimeout(resolve, 100)); // survives a few heartbeats while active
  assert.equal(client.ws.readyState, client.ws.OPEN);

  const closed = once(client.ws, 'close');
  s.db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(USERS.guard);
  const [code] = await closed;
  assert.equal(code, CLOSE_SESSION_ENDED);
});

test('messages from the browser are ignored and oversized ones drop the socket', async (t) => {
  const s = await startTestServer(t);
  const client = await openSocket(s.wsUrl, { Cookie: s.cookieFor(USERS.guard) });
  client.ws.send('hello');
  const closed = once(client.ws, 'close');
  client.ws.send('x'.repeat(5000));
  const [code] = await closed;
  assert.equal(code, 1009); // "message too big"
  await waitFor(() => s.hub.clientCount() === 0, 1000, 'client removed');
});
