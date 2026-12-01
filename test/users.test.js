// Phase 14: user accounts, temporary passwords, changing your own password and ending
// sessions everywhere (token_version), as the Users and Account pages use them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { revokeSessions } from '../src/auth.js';
import { passwordProblem, temporaryPassword } from '../src/passwords.js';
import { CLOSE_SESSION_ENDED } from '../src/ws.js';
import { USERS, getJson, openSocket, postJson, sendJson, startTestServer } from './helpers.js';

const NEW_PASSWORD = 'gate-night-shift-7';

async function asAdmin(s) {
  return (await s.login('admin')).cookie;
}

/** Add guard2 through the API and sign in with its temporary password. */
async function addGuard2(s, admin) {
  const created = await postJson(`${s.base}/api/users`, { username: 'guard2', role: 'guard', password: 'temporary-123' }, { Cookie: admin });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const login = await s.login('guard2', 'temporary-123');
  assert.equal(login.status, 200);
  return { id: created.body.user.id, cookie: login.cookie, user: login.body.user };
}

test('password rules and temporary passwords', () => {
  assert.match(passwordProblem('short'), /at least 10/);
  assert.match(passwordProblem('guard2-is-me', { username: 'guard2' }), /username/);
  assert.match(passwordProblem('same-as-before', { current: 'same-as-before' }), /different/);
  assert.match(passwordProblem('x'.repeat(129)), /at most 128/);
  assert.equal(passwordProblem('long enough phrase', { username: 'guard', current: 'old' }), '');
  const made = new Set(Array.from({ length: 20 }, () => temporaryPassword()));
  assert.equal(made.size, 20);
  for (const password of made) assert.match(password, /^[A-HJ-NP-Za-km-z2-9]{12}$/); // no 0 O 1 l I
});

test('only admins see and change users; the list shows each last login', async (t) => {
  const s = await startTestServer(t);
  const guard = (await s.login('guard')).cookie;
  for (const [method, path] of [['GET', '/api/users'], ['POST', '/api/users'], ['PATCH', `/api/users/${USERS.guard}`], ['POST', `/api/users/${USERS.guard}/reset-password`]]) {
    const body = method === 'GET' ? undefined : {};
    assert.equal((await sendJson(method, `${s.base}${path}`, body, { Cookie: guard })).status, 403, `${method} ${path}`);
  }
  const admin = await asAdmin(s);
  const list = await getJson(`${s.base}/api/users`, { Cookie: admin });
  assert.equal(list.body.me, USERS.admin);
  const byName = Object.fromEntries(list.body.items.map((u) => [u.username, u]));
  assert.deepEqual(Object.keys(byName), ['admin', 'guard', 'old-guard'], 'active users first, then by name');
  // Both logged in during this test (the audit log uses the real clock); old-guard never.
  assert.ok(byName.admin.last_login_at > 0 && byName.guard.last_login_at > 0);
  assert.equal(byName['old-guard'].last_login_at, null);
  assert.equal(byName['old-guard'].active, false);
  assert.equal('password_hash' in byName.admin, false);
});

test('adding a user checks the name, role and password, and the name is unique', async (t) => {
  const s = await startTestServer(t);
  const admin = await asAdmin(s);
  const add = (body) => postJson(`${s.base}/api/users`, body, { Cookie: admin });
  const field = async (body) => {
    const reply = await add(body);
    return [reply.status, reply.body.field];
  };
  assert.deepEqual(await field({ username: 'Guard 2', role: 'guard', password: 'temporary-123' }), [400, 'username']);
  assert.deepEqual(await field({ username: 'guard2', role: 'boss', password: 'temporary-123' }), [400, 'role']);
  assert.deepEqual(await field({ username: 'guard2', role: 'guard', password: 'short' }), [400, 'password']);
  assert.deepEqual(await field({ username: 'guard2', role: 'guard', password: 'guard2-temp-pass' }), [400, 'password']);
  assert.deepEqual(await field({ username: 'guard', role: 'guard', password: 'temporary-123' }), [409, 'username']);

  const created = await add({ username: 'guard2', role: 'guard', password: 'temporary-123' });
  assert.equal(created.status, 201);
  assert.deepEqual(
    [created.body.user.username, created.body.user.role, created.body.user.active, created.body.user.must_change_password],
    ['guard2', 'guard', true, true],
  );
  assert.deepEqual(s.audit().at(-1), {
    user_id: USERS.admin, action: 'user.create', entity: 'user', entity_id: created.body.user.id,
    details: JSON.stringify({ username: 'guard2', role: 'guard' }),
  });
});

test('a temporary password only opens the Account page until it is changed', async (t) => {
  const s = await startTestServer(t);
  const guard2 = await addGuard2(s, await asAdmin(s));
  assert.equal(guard2.user.mustChangePassword, true, 'the login reply says so');

  const me = await getJson(`${s.base}/api/auth/me`, { Cookie: guard2.cookie });
  assert.equal(me.body.user.mustChangePassword, true);
  const blocked = await getJson(`${s.base}/api/events`, { Cookie: guard2.cookie });
  assert.deepEqual([blocked.status, blocked.body.code], [403, 'password_change_required']);
  const simulator = await postJson(`${s.base}/api/ingest/manual`, { deviceId: 1, plate: 'KA05MG1909' }, { Cookie: guard2.cookie });
  assert.equal(simulator.status, 401);
  await assert.rejects(openSocket(s.wsUrl, { Cookie: guard2.cookie }), (err) => err.statusCode === 403);

  const changed = await postJson(`${s.base}/api/auth/password`, { currentPassword: 'temporary-123', newPassword: NEW_PASSWORD }, { Cookie: guard2.cookie });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.user.mustChangePassword, false);
  const fresh = changed.headers.get('set-cookie').split(';')[0];
  assert.equal((await getJson(`${s.base}/api/events`, { Cookie: fresh })).status, 200, 'the new cookie works everywhere');
  assert.equal((await getJson(`${s.base}/api/auth/me`, { Cookie: guard2.cookie })).status, 401, 'the old one has ended');
  assert.equal((await s.login('guard2', NEW_PASSWORD)).status, 200);
  assert.equal((await s.login('guard2', 'temporary-123')).status, 401);
});

test('changing your password checks the current one and the rules, and ends your other sessions', async (t) => {
  const s = await startTestServer(t);
  const here = (await s.login('guard')).cookie;
  const phone = (await s.login('guard')).cookie;
  const socket = await openSocket(s.wsUrl, { Cookie: phone });
  const change = (body, cookie = here) => postJson(`${s.base}/api/auth/password`, body, { Cookie: cookie });

  const wrong = await change({ currentPassword: 'not-it', newPassword: NEW_PASSWORD });
  assert.deepEqual([wrong.status, wrong.body.field], [400, 'currentPassword']);
  const weak = await change({ currentPassword: 'guard-pass', newPassword: 'short' });
  assert.deepEqual([weak.status, weak.body.field], [400, 'newPassword']);
  const same = await change({ currentPassword: 'guard-pass', newPassword: 'guard-pass' });
  assert.equal(same.status, 400);
  assert.equal((await getJson(`${s.base}/api/auth/me`, { Cookie: phone })).status, 200, 'nothing changed yet');

  const closed = once(socket.ws, 'close');
  const ok = await change({ currentPassword: 'guard-pass', newPassword: NEW_PASSWORD });
  assert.equal(ok.status, 200);
  assert.equal((await closed)[0], CLOSE_SESSION_ENDED, 'the live feed on the other device closes at once');
  assert.equal((await getJson(`${s.base}/api/auth/me`, { Cookie: phone })).status, 401);
  assert.equal((await getJson(`${s.base}/api/auth/me`, { Cookie: ok.headers.get('set-cookie').split(';')[0] })).status, 200);
  assert.equal(s.audit().at(-1).action, 'auth.password_change');
  assert.equal(s.audit().some((row) => (row.details ?? '').includes(NEW_PASSWORD)), false, 'never a password in the audit log');
});

test('wrong current passwords count against the login limit', async (t) => {
  const s = await startTestServer(t);
  const cookie = (await s.login('guard')).cookie;
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await postJson(`${s.base}/api/auth/password`, { currentPassword: `guess-${i}`, newPassword: NEW_PASSWORD }, { Cookie: cookie })).status, 400);
  }
  const locked = await postJson(`${s.base}/api/auth/password`, { currentPassword: 'guard-pass', newPassword: NEW_PASSWORD }, { Cookie: cookie });
  assert.equal(locked.status, 429);
});

test('done-when: resetting guard2\'s password logs that session out (at once, not only at the 30 s recheck)', async (t) => {
  const s = await startTestServer(t);
  const admin = await asAdmin(s);
  const guard2 = await addGuard2(s, admin);
  const changed = await postJson(`${s.base}/api/auth/password`, { currentPassword: 'temporary-123', newPassword: NEW_PASSWORD }, { Cookie: guard2.cookie });
  const cookie = changed.headers.get('set-cookie').split(';')[0];
  const socket = await openSocket(s.wsUrl, { Cookie: cookie });

  const closed = once(socket.ws, 'close');
  const reset = await postJson(`${s.base}/api/users/${guard2.id}/reset-password`, {}, { Cookie: admin });
  assert.equal(reset.status, 200);
  assert.match(reset.body.password, /^[A-HJ-NP-Za-km-z2-9]{12}$/);
  assert.equal(reset.body.user.must_change_password, true);
  assert.equal((await closed)[0], CLOSE_SESSION_ENDED);
  assert.equal((await getJson(`${s.base}/api/events`, { Cookie: cookie })).status, 401);

  const again = await s.login('guard2', reset.body.password);
  assert.deepEqual([again.status, again.body.user.mustChangePassword], [200, true]);
  const row = s.audit().find((entry) => entry.action === 'user.reset_password');
  assert.deepEqual(JSON.parse(row.details), { username: 'guard2' });
  assert.equal(s.audit().some((entry) => (entry.details ?? '').includes(reset.body.password)), false);
  assert.equal((await postJson(`${s.base}/api/users/${USERS.admin}/reset-password`, {}, { Cookie: admin })).status, 409, 'not your own');
});

test('the 30 s socket recheck also ends a revoked session', async (t) => {
  const s = await startTestServer(t, { heartbeatMs: 40 });
  const socket = await openSocket(s.wsUrl, { Cookie: (await s.login('guard')).cookie });
  const closed = once(socket.ws, 'close');
  revokeSessions(s.db, USERS.guard); // straight in the database: no route told the hub
  assert.equal((await closed)[0], CLOSE_SESSION_ENDED);
});

test('deactivating and changing a role end the sessions; nobody can lock themselves out', async (t) => {
  const s = await startTestServer(t);
  const admin = await asAdmin(s);
  const patch = (id, body) => sendJson('PATCH', `${s.base}/api/users/${id}`, body, { Cookie: admin });

  assert.equal((await patch(USERS.admin, { active: false })).status, 409);
  assert.equal((await patch(USERS.admin, { role: 'guard' })).status, 409);
  assert.equal((await patch(USERS.guard, {})).status, 400);
  assert.equal((await patch(USERS.guard, { role: 'boss' })).status, 400);
  assert.equal((await patch(999, { active: false })).status, 404);

  const guardCookie = (await s.login('guard')).cookie;
  const promoted = await patch(USERS.guard, { role: 'admin' });
  assert.equal(promoted.body.user.role, 'admin');
  assert.equal((await getJson(`${s.base}/api/auth/me`, { Cookie: guardCookie })).status, 401, 'signs in again with the new role');
  const asNewAdmin = (await s.login('guard')).cookie;
  assert.equal((await getJson(`${s.base}/api/users`, { Cookie: asNewAdmin })).status, 200);

  const off = await patch(USERS.guard, { active: false });
  assert.equal(off.body.user.active, false);
  assert.equal((await getJson(`${s.base}/api/auth/me`, { Cookie: asNewAdmin })).status, 401);
  assert.equal((await s.login('guard')).status, 401);
  const on = await patch(USERS.guard, { active: true });
  assert.equal(on.body.user.active, true);
  assert.equal((await s.login('guard')).status, 200);

  assert.deepEqual(s.audit().filter((r) => r.action.startsWith('user.')).map((r) => [r.action, JSON.parse(r.details)]), [
    ['user.role_change', { username: 'guard', from: 'guard', to: 'admin' }],
    ['user.deactivate', { username: 'guard' }],
    ['user.reactivate', { username: 'guard' }],
  ]);
});

test('sign out everywhere ends every session of that user, this one included', async (t) => {
  const s = await startTestServer(t);
  const one = (await s.login('guard')).cookie;
  const two = (await s.login('guard')).cookie;
  const other = (await s.login('admin')).cookie;
  const reply = await postJson(`${s.base}/api/auth/sign-out-everywhere`, {}, { Cookie: one });
  assert.equal(reply.status, 204);
  assert.match(reply.headers.get('set-cookie'), /^token=;/);
  for (const cookie of [one, two]) assert.equal((await getJson(`${s.base}/api/auth/me`, { Cookie: cookie })).status, 401);
  assert.equal((await getJson(`${s.base}/api/auth/me`, { Cookie: other })).status, 200, 'other users are not affected');
  assert.equal(s.audit().at(-1).action, 'auth.sign_out_everywhere');
});

test('your recent sign-ins: the last 10, failed attempts included', async (t) => {
  const s = await startTestServer(t);
  await s.login('guard', 'wrong-one');
  for (let i = 0; i < 11; i += 1) {
    s.advance(60);
    await s.login('guard');
  }
  const cookie = (await s.login('guard')).cookie;
  const { body } = await getJson(`${s.base}/api/auth/logins`, { Cookie: cookie });
  assert.equal(body.items.length, 10);
  assert.ok(body.items.every((item) => item.ok && item.ip));
  assert.ok(body.items[0].at >= body.items.at(-1).at, 'newest first');

  const fresh = await startTestServer(t);
  await fresh.login('guard', 'wrong-one');
  const mine = (await fresh.login('guard')).cookie;
  const list = (await getJson(`${fresh.base}/api/auth/logins`, { Cookie: mine })).body.items;
  assert.deepEqual(list.map((item) => item.ok), [true, false]);
});
