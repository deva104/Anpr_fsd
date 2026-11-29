// POST /api/auth/login, POST /api/auth/logout, GET /api/auth/me
import { randomBytes } from 'node:crypto';
import express from 'express';
import { AUDIT } from '../audit.js';
import {
  SESSION_COOKIE, hashPassword, requireLogin, sessionCookieOptions, signSessionToken, verifyPassword,
} from '../auth.js';

const USERNAME_MAX = 64;
const PASSWORD_MAX = 128;

const publicUser = ({ id, username, role }) => ({ id, username, role });

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {ReturnType<import('../audit.js').createAuditLog>} deps.audit
 * @param {ReturnType<import('../ratelimit.js').createAttemptLimiter>} deps.loginLimiter
 * @param {{ disconnectSession: (token: string) => void }} [deps.hub]  WebSocket hub
 */
export function createAuthRouter({ db, audit, loginLimiter, hub }) {
  const router = express.Router();
  router.use(express.json({ limit: '10kb' }));

  const findUser = db.prepare('SELECT id, username, role, password_hash, active FROM users WHERE username = ?');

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
    res.json({ user: publicUser(user) });
  });

  router.post('/logout', requireLogin, (req, res) => {
    audit.write({ userId: req.user.id, action: AUDIT.LOGOUT, entity: 'user', entityId: req.user.id });
    // Live screens opened with this session stop receiving plates straight away.
    hub?.disconnectSession(req.cookies[SESSION_COOKIE]);
    const { maxAge, ...clearOptions } = sessionCookieOptions(req);
    res.clearCookie(SESSION_COOKIE, clearOptions);
    res.status(204).end();
  });

  router.get('/me', requireLogin, (req, res) => {
    res.json({ user: publicUser(req.user) });
  });

  return router;
}
