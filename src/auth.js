// Credentials: user passwords, login sessions and device tokens.
// The login/logout routes, role middleware and login rate limit are added in Phase 4.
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

/** A signed session token for a user who has just logged in. */
export function signSessionToken(user) {
  return jwt.sign({ sub: String(user.id), role: user.role }, config.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: `${SESSION_HOURS}h`,
  });
}

/**
 * The logged-in user for a request (needs cookie-parser), or null.
 * The user is read fresh from the database on every request, so deactivating an account
 * or changing its role takes effect immediately instead of when the 12 h token runs out.
 */
export function userFromRequest(req, db) {
  const token = req.cookies?.[SESSION_COOKIE];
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
  return db.prepare('SELECT id, username, role FROM users WHERE id = ? AND active = 1').get(id) ?? null;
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
