// Credentials: user passwords and device tokens.
// Login, JWT cookies and role middleware are added in Phase 4.
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';

const BCRYPT_ROUNDS = 10;

export function hashPassword(plain) {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

export function verifyPassword(plain, hash) {
  return bcrypt.compare(plain, hash);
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
