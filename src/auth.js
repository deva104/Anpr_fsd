// Credentials: user passwords, login sessions, route guards and device tokens.
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import config from './config.js';

const BCRYPT_ROUNDS = 10;
const SESSION_HOURS = 12;

/** Name of the httpOnly cookie that carries the session JWT. */
export const SESSION_COOKIE = 'token';

export function hashPassword(plain) {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

export function verifyPassword(plain, hash) {
  return bcrypt.compare(plain, hash);
}

/**
 * A signed session token for a user who has just logged in. tv is the user's token_version:
 * raising it in the database ends every session signed with an older one (see verifySession).
 */
export function signSessionToken(user) {
  return jwt.sign({ sub: String(user.id), role: user.role, tv: user.token_version ?? 0 }, config.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: `${SESSION_HOURS}h`,
  });
}

/** Options for the session cookie. Also needed to clear it, which must match path and flags. */
export function sessionCookieOptions(req) {
  return {
    httpOnly: true,          // page scripts cannot read it, so an XSS bug cannot steal the session
    sameSite: 'strict',      // never sent from another site's page: blocks CSRF and cross-site WebSockets
    secure: req.secure,      // Secure when the request came over HTTPS; plain HTTP on a LAN still works
    path: '/',
    maxAge: SESSION_HOURS * 60 * 60 * 1000,
  };
}

/**
 * Check a session token and load its user. Returns { user, expiresAt } or null.
 * The user is read fresh from the database every time, so deactivating an account or
 * changing its role takes effect immediately instead of when the 12 h token runs out, and a
 * token whose version (tv) is older than the user's token_version is refused: that is how a
 * password change, a reset or "Sign out everywhere" ends sessions on other devices.
 * user.mustChangePassword: signed in with a temporary password (only the Account page works).
 */
export function verifySession(token, db) {
  if (typeof token !== 'string' || token === '') return null;
  let payload;
  try {
    // Pinning the algorithm stops a forged token from choosing a weaker one (or "none").
    payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    return null; // expired, tampered with, or signed with another secret
  }
  const id = Number(payload.sub);
  if (!Number.isInteger(id)) return null;
  const row = db.prepare(`SELECT id, username, role, token_version, must_change_password
                          FROM users WHERE id = ? AND active = 1`).get(id);
  // Tokens from before Phase 14 have no tv; they count as version 0.
  if (!row || (payload.tv ?? 0) !== row.token_version) return null;
  const user = { id: row.id, username: row.username, role: row.role, mustChangePassword: row.must_change_password === 1 };
  return { user, expiresAt: payload.exp };
}

/** End every session of a user, everywhere (their tokens no longer match). */
export function revokeSessions(db, userId) {
  db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(userId);
}

/** The logged-in user for an Express request (needs cookie-parser), or null. */
export function userFromRequest(req, db) {
  return verifySession(req.cookies?.[SESSION_COOKIE], db)?.user ?? null;
}

/**
 * Cookies from a raw Cookie header. Used for the WebSocket upgrade, which arrives before
 * (and outside) Express, so cookie-parser never sees it.
 */
export function parseCookies(header) {
  const cookies = {};
  if (typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at === -1) continue;
    const name = part.slice(0, at).trim();
    if (!name) continue;
    const value = part.slice(at + 1).trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

/** Reply code that tells the browser to go to the Account page and change the password. */
export const PASSWORD_CHANGE_REQUIRED = 'password_change_required';

/**
 * Route guard: 401 unless logged in. Sets req.user. A user still on a temporary password
 * gets 403 here, so it is not enough to hide the other pages: only the routes that use
 * requireSession (the Account page's) work until the password is changed.
 */
export function requireLogin(req, res, next) {
  const user = userFromRequest(req, req.app.locals.db);
  if (!user) return res.status(401).json({ error: 'login required' });
  if (user.mustChangePassword) {
    return res.status(403).json({ error: 'change your temporary password first', code: PASSWORD_CHANGE_REQUIRED });
  }
  req.user = user;
  next();
}

/** Like requireLogin, but also lets in a user who must still change a temporary password. */
export function requireSession(req, res, next) {
  const user = userFromRequest(req, req.app.locals.db);
  if (!user) return res.status(401).json({ error: 'login required' });
  req.user = user;
  next();
}

/** Route guard, used after requireLogin: 403 unless the user has this role. */
export function requireRole(role) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'login required' });
    if (req.user.role !== role) return res.status(403).json({ error: `${role} only` });
    next();
  };
}

// Device tokens are 32 random bytes, so a fast sha256 is enough to store them safely
// (bcrypt exists to slow down guessing of short human passwords; that risk does not apply).
// Being deterministic also lets ingest find the device with one indexed lookup.
export function hashDeviceToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/** A new device token. Show `token` once; store only `hash` and `hint`. */
export function newDeviceToken() {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashDeviceToken(token), hint: token.slice(-4) };
}
