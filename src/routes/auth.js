// POST /api/auth/login, POST /api/auth/logout, GET /api/auth/me                 (Phase 4)
// POST /api/auth/password, POST /api/auth/sign-out-everywhere, GET /api/auth/logins (Phase 14)
// The Account page's routes use requireSession, so they also work for a user who must still
// replace a temporary password; everything else in the API refuses that user (403).
import { randomBytes } from 'node:crypto';
import express from 'express';
import { AUDIT } from '../audit.js';
import {
  SESSION_COOKIE, hashPassword, requireSession, revokeSessions, sessionCookieOptions, signSessionToken, verifyPassword,
} from '../auth.js';
import { transaction } from '../db.js';
import { PASSWORD_MAX, passwordProblem } from '../passwords.js';
import { staticSettings } from '../settings.js';

const USERNAME_MAX = 64;
const RECENT_LOGINS = 10;

const publicUser = ({ id, username, role, mustChangePassword = false }) => ({ id, username, role, mustChangePassword });

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {ReturnType<import('../audit.js').createAuditLog>} deps.audit
 * @param {ReturnType<import('../ratelimit.js').createAttemptLimiter>} deps.loginLimiter
 * @param {{ disconnectSession: Function, disconnectUser: Function }} [deps.hub]  WebSocket hub
 * @param {{ get: (key: string) => any }} [deps.settings]  for the site name
 */
export function createAuthRouter({ db, audit, loginLimiter, hub, settings = staticSettings() }) {
  const router = express.Router();
  router.use(express.json({ limit: '10kb' }));

  const findUser = db.prepare(`SELECT id, username, role, password_hash, active, token_version, must_change_password
                               FROM users WHERE username = ?`);
  const userById = db.prepare('SELECT id, username, role, password_hash, token_version FROM users WHERE id = ?');
  const setPassword = db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?');
  const recentLogins = db.prepare(`
    SELECT id, action, details, created_at FROM audit_log
    WHERE user_id = ? AND action IN ('auth.login', 'auth.login_failed')
    ORDER BY created_at DESC, id DESC LIMIT ?`);

  // Unknown usernames are still checked against a hash, so the reply takes as long as for a
  // real user with a wrong password and timing does not reveal which usernames exist.
  let dummyHash = null;
  const getDummyHash = async () => (dummyHash ??= await hashPassword(randomBytes(16).toString('hex')));

  router.post('/login', async (req, res) => {
    const { username, password } = req.body ?? {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
      return res.status(400).json({ error: 'username and password are required' });
    }
    if (username.length > USERNAME_MAX || password.length > PASSWORD_MAX) {
      return res.status(400).json({ error: 'username or password is too long' });
    }
    const name = username.trim();

    const wait = loginLimiter.retryAfterSeconds(name);
    if (wait > 0) {
      res.set('Retry-After', String(wait));
      return res.status(429).json({ error: `too many failed attempts, try again in ${Math.ceil(wait / 60)} min` });
    }
    // Counted now, before the slow password check; cleared again if the login succeeds.
    const usedUp = loginLimiter.record(name);

    const user = findUser.get(name);
    const passwordOk = await verifyPassword(password, user?.password_hash ?? await getDummyHash());
    if (!user || !user.active || !passwordOk) {
      // Only for real accounts, so guessing random usernames cannot flood the audit log.
      if (user) {
        audit.write({
          userId: user.id, action: AUDIT.LOGIN_FAILED, entity: 'user', entityId: user.id,
          details: { ip: req.ip, ...(usedUp ? { locked: true } : {}) },
        });
      }
      // Same message for every case, so it does not reveal which usernames exist.
      return res.status(401).json({ error: 'invalid username or password' });
    }

    loginLimiter.reset(name);
    res.cookie(SESSION_COOKIE, signSessionToken(user), sessionCookieOptions(req));
    audit.write({ userId: user.id, action: AUDIT.LOGIN, entity: 'user', entityId: user.id, details: { ip: req.ip } });
    res.json({ user: publicUser({ ...user, mustChangePassword: user.must_change_password === 1 }) });
  });

  router.post('/logout', requireSession, (req, res) => {
    audit.write({ userId: req.user.id, action: AUDIT.LOGOUT, entity: 'user', entityId: req.user.id });
    // Live screens opened with this session stop receiving plates straight away.
    hub?.disconnectSession(req.cookies[SESSION_COOKIE]);
    const { maxAge, ...clearOptions } = sessionCookieOptions(req);
    res.clearCookie(SESSION_COOKIE, clearOptions);
    res.status(204).end();
  });

  router.get('/me', requireSession, (req, res) => {
    res.json({ user: publicUser(req.user), site: { name: settings.get('siteName') } });
  });

  // Change your own password. Every other session of this user ends (their tokens carry the
  // old version); this browser gets a new cookie and stays signed in.
  router.post('/password', requireSession, async (req, res) => {
    const { currentPassword, newPassword } = req.body ?? {};
    if (typeof currentPassword !== 'string' || !currentPassword) {
      return res.status(400).json({ error: 'Enter your current password.', field: 'currentPassword' });
    }
    if (currentPassword.length > PASSWORD_MAX || typeof newPassword !== 'string') {
      return res.status(400).json({ error: 'Enter a new password.', field: 'newPassword' });
    }
    // Guessing the current password from a borrowed session counts against the login limit.
    const name = req.user.username;
    const wait = loginLimiter.retryAfterSeconds(name);
    if (wait > 0) {
      res.set('Retry-After', String(wait));
      return res.status(429).json({ error: `too many wrong passwords, try again in ${Math.ceil(wait / 60)} min` });
    }
    const user = userById.get(req.user.id);
    if (!(await verifyPassword(currentPassword, user.password_hash))) {
      loginLimiter.record(name);
      return res.status(400).json({ error: 'Your current password is not right.', field: 'currentPassword' });
    }
    const problem = passwordProblem(newPassword, { username: name, current: currentPassword });
    if (problem) return res.status(400).json({ error: problem, field: 'newPassword' });

    const hash = await hashPassword(newPassword);
    transaction(db, () => {
      setPassword.run(hash, user.id);
      revokeSessions(db, user.id);
    });
    loginLimiter.reset(name);
    res.cookie(SESSION_COOKIE, signSessionToken(userById.get(user.id)), sessionCookieOptions(req));
    audit.write({ userId: user.id, action: AUDIT.PASSWORD_CHANGE, entity: 'user', entityId: user.id, details: { ip: req.ip } });
    hub?.disconnectUser(user.id);
    res.json({ user: publicUser({ ...req.user, mustChangePassword: false }) });
  });

  // End every session of this user, this browser included (a lost phone, a shared PC).
  router.post('/sign-out-everywhere', requireSession, (req, res) => {
    revokeSessions(db, req.user.id);
    audit.write({ userId: req.user.id, action: AUDIT.SIGN_OUT_EVERYWHERE, entity: 'user', entityId: req.user.id, details: { ip: req.ip } });
    hub?.disconnectUser(req.user.id);
    const { maxAge, ...clearOptions } = sessionCookieOptions(req);
    res.clearCookie(SESSION_COOKIE, clearOptions);
    res.status(204).end();
  });

  // Your last 10 sign-ins, failed ones included, so you can spot one that was not you.
  router.get('/logins', requireSession, (req, res) => {
    const items = recentLogins.all(req.user.id, RECENT_LOGINS).map((row) => {
      const details = row.details ? JSON.parse(row.details) : {};
      return { id: row.id, at: row.created_at, ok: row.action === AUDIT.LOGIN, ip: details.ip ?? null, locked: details.locked === true };
    });
    res.json({ items });
  });

  return router;
}
