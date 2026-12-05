// Login, logout, sessions, roles, the login rate limit and the audit log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCookies } from '../src/auth.js';
import { createAttemptLimiter } from '../src/ratelimit.js';
import { USERS, getJson, postJson, startTestServer } from './helpers.js';

test('login sets an httpOnly, SameSite=Strict 12 h session cookie and returns the user', async (t) => {
  const s = await startTestServer(t);
  const reply = await s.login('admin');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { user: { id: USERS.admin, username: 'admin', role: 'admin', mustChangePassword: false } });

  const flags = reply.setCookie.split(';').map((part) => part.trim().toLowerCase());
  assert.match(reply.setCookie, /^token=[\w-]+\.[\w-]+\.[\w-]+;/);
  assert.ok(flags.includes('httponly'), reply.setCookie);
  assert.ok(flags.includes('samesite=strict'), reply.setCookie);
  assert.ok(flags.includes('path=/'), reply.setCookie);
  assert.ok(flags.includes(`max-age=${12 * 60 * 60}`), reply.setCookie);
  assert.equal(flags.includes('secure'), false); // plain HTTP in this test
  assert.equal('password_hash' in reply.body.user, false);
});

test('me returns the logged-in user; without a session it is 401', async (t) => {
  const s = await startTestServer(t);
  const { cookie } = await s.login('guard');
  const me = await getJson(`${s.base}/api/auth/me`, { Cookie: cookie });
  assert.deepEqual(me.body, { user: { id: USERS.guard, username: 'guard', role: 'guard', mustChangePassword: false }, site: { name: 'Gate Console' } });

  const anonymous = await getJson(`${s.base}/api/auth/me`);
  assert.equal(anonymous.status, 401);
  assert.deepEqual(anonymous.body, { error: 'login required' });
  const garbage = await getJson(`${s.base}/api/auth/me`, { Cookie: 'token=not.a.jwt' });
  assert.equal(garbage.status, 401);
});

test('wrong password, unknown user and inactive user all get the same 401', async (t) => {
  const s = await startTestServer(t);
  for (const [username, password] of [['admin', 'nope'], ['nobody', 'whatever'], ['old-guard', 'old-pass']]) {
    const reply = await s.login(username, password);
    assert.equal(reply.status, 401, username);
    assert.deepEqual(reply.body, { error: 'invalid username or password' });
    assert.equal(reply.setCookie, null);
  }
});

test('login checks its input', async (t) => {
  const s = await startTestServer(t);
  const url = `${s.base}/api/auth/login`;
  for (const body of [{}, { username: 'admin' }, { password: 'x' }, { username: '  ', password: 'x' }, { username: 1, password: 2 }]) {
    assert.equal((await postJson(url, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await postJson(url, { username: 'admin', password: 'x'.repeat(129) })).status, 400);
  const broken = await postJson(url, '{"username":');
  assert.deepEqual([broken.status, broken.body], [400, { error: 'invalid JSON' }]);
});

test('logout clears the cookie, is audited, and needs a session', async (t) => {
  const s = await startTestServer(t);
  const { cookie } = await s.login('guard');
  const reply = await postJson(`${s.base}/api/auth/logout`, {}, { Cookie: cookie });
  assert.equal(reply.status, 204);
  assert.match(reply.headers.get('set-cookie'), /^token=;.*Expires=Thu, 01 Jan 1970/);
  assert.equal((await postJson(`${s.base}/api/auth/logout`, {})).status, 401);
  assert.deepEqual(s.audit().map((a) => a.action), ['auth.login', 'auth.logout']);
});

test('a deactivated user is locked out at once, even with an unexpired cookie', async (t) => {
  const s = await startTestServer(t);
  const { cookie } = await s.login('guard');
  s.db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(USERS.guard);
  assert.equal((await getJson(`${s.base}/api/auth/me`, { Cookie: cookie })).status, 401);
});

test('roles: a guard gets 403 on admin routes, an admin gets through, nobody gets 401', async (t) => {
  const s = await startTestServer(t);
  const guard = (await s.login('guard')).cookie;
  const admin = (await s.login('admin')).cookie;
  for (const path of ['/api/adapters', '/api/audit']) {
    const asGuard = await getJson(`${s.base}${path}`, { Cookie: guard });
    assert.deepEqual([asGuard.status, asGuard.body], [403, { error: 'admin only' }], path);
    assert.equal((await getJson(`${s.base}${path}`, { Cookie: admin })).status, 200, path);
    assert.equal((await getJson(`${s.base}${path}`)).status, 401, path);
  }
  // Guards may still use what is not admin-only.
  assert.equal((await getJson(`${s.base}/api/auth/me`, { Cookie: guard })).status, 200);
});

test('the role is read from the database, not trusted from the token', async (t) => {
  const s = await startTestServer(t);
  // A token claiming "admin" for the guard's account (as if the role had changed since).
  const cookie = s.cookieFor(USERS.guard, 'admin');
  assert.equal((await getJson(`${s.base}/api/adapters`, { Cookie: cookie })).status, 403);
});

test('GET /api/adapters lists the registered input types', async (t) => {
  const s = await startTestServer(t);
  const reply = await getJson(`${s.base}/api/adapters`, { Cookie: (await s.login('admin')).cookie });
  assert.deepEqual(reply.body.adapters.map((a) => a.type), ['manual', 'generic-http', 'tsinglink']);
});

test('login rate limit: 5 failed attempts per username per 10 minutes', async (t) => {
  const s = await startTestServer(t);
  for (let i = 0; i < 5; i++) assert.equal((await s.login('guard', 'wrong')).status, 401, `attempt ${i + 1}`);

  // Locked: even the right password is refused now.
  const locked = await s.login('guard');
  assert.equal(locked.status, 429);
  assert.match(locked.body.error, /too many failed attempts/);
  assert.equal(locked.headers.get('retry-after'), '600');
  assert.equal(locked.setCookie, null);

  // Other usernames are not affected.
  assert.equal((await s.login('admin')).status, 200);

  s.advance(9 * 60);
  assert.equal((await s.login('guard')).status, 429);
  s.advance(60);
  assert.equal((await s.login('guard')).status, 200);
});

test('a successful login clears earlier failures', async (t) => {
  const s = await startTestServer(t);
  for (let i = 0; i < 4; i++) await s.login('guard', 'wrong');
  assert.equal((await s.login('guard')).status, 200);
  for (let i = 0; i < 4; i++) assert.equal((await s.login('guard', 'wrong')).status, 401);
  assert.equal((await s.login('guard')).status, 200);
});

test('parallel guesses cannot slip past the limit', async (t) => {
  const s = await startTestServer(t);
  const replies = await Promise.all(Array.from({ length: 12 }, () => s.login('guard', 'wrong')));
  const statuses = replies.map((r) => r.status).sort();
  assert.deepEqual(statuses, [...Array(5).fill(401), ...Array(7).fill(429)]);
});

test('unknown usernames are rate limited too, but not written to the audit log', async (t) => {
  const s = await startTestServer(t);
  for (let i = 0; i < 5; i++) await s.login('mallory', 'x');
  assert.equal((await s.login('mallory', 'x')).status, 429);
  assert.deepEqual(s.audit(), []);
});

test('audit: logins, failures (with the lock) and logouts are written', async (t) => {
  const s = await startTestServer(t);
  for (let i = 0; i < 5; i++) await s.login('guard', 'wrong');
  const { cookie } = await s.login('admin');
  await postJson(`${s.base}/api/auth/logout`, {}, { Cookie: cookie });

  const rows = s.audit();
  assert.deepEqual(rows.map((r) => [r.user_id, r.action]), [
    ...Array(5).fill([USERS.guard, 'auth.login_failed']),
    [USERS.admin, 'auth.login'],
    [USERS.admin, 'auth.logout'],
  ]);
  assert.equal(JSON.parse(rows[3].details).locked, undefined);
  assert.equal(JSON.parse(rows[4].details).locked, true);
  assert.equal(rows[5].entity, 'user');
  assert.equal(rows[5].entity_id, USERS.admin);
  for (const row of rows) assert.equal(String(row.details).includes('wrong'), false); // passwords never logged
});

test('GET /api/audit pages newest first, with usernames', async (t) => {
  const s = await startTestServer(t);
  const { cookie } = await s.login('admin');
  await s.login('guard');
  await s.login('guard', 'wrong');
  const all = await getJson(`${s.base}/api/audit`, { Cookie: cookie });
  assert.equal(all.body.total, 3);
  assert.deepEqual(all.body.items.map((i) => [i.username, i.action]), [
    ['guard', 'auth.login_failed'], ['guard', 'auth.login'], ['admin', 'auth.login'],
  ]);
  assert.deepEqual(all.body.items[0].details, { ip: '127.0.0.1' });

  const second = await getJson(`${s.base}/api/audit?page=2&size=2`, { Cookie: cookie });
  assert.deepEqual([second.body.page, second.body.size, second.body.items.length], [2, 2, 1]);
  assert.equal(second.body.items[0].username, 'admin');

  for (const query of ['page=0', 'page=abc', 'size=0', 'size=1000', 'page=1&page=2']) {
    assert.equal((await getJson(`${s.base}/api/audit?${query}`, { Cookie: cookie })).status, 400, query);
  }
});

test('the attempt limiter counts within a sliding window', () => {
  let ms = 0;
  const limiter = createAttemptLimiter({ maxAttempts: 3, windowMs: 1000, now: () => ms });
  assert.equal(limiter.record('a'), false);
  ms = 400;
  limiter.record('a');
  ms = 800;
  assert.equal(limiter.record('a'), true); // third attempt uses up the allowance
  assert.equal(limiter.retryAfterSeconds('a'), 1);
  ms = 1000; // the first attempt (at 0) has left the window
  assert.equal(limiter.retryAfterSeconds('a'), 0);
  assert.equal(limiter.retryAfterSeconds('b'), 0);
  limiter.reset('a');
  assert.equal(limiter.record('a'), false);
});

test('parseCookies reads a Cookie header', () => {
  assert.deepEqual(parseCookies('token=abc.def; theme=light; empty=; x=a%20b'), { token: 'abc.def', theme: 'light', empty: '', x: 'a b' });
  assert.deepEqual(parseCookies(undefined), {});
  assert.deepEqual(parseCookies('garbage; =nothing'), {});
});
