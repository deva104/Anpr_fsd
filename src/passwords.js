// Password rules, shared by the Users page (a new user's temporary password) and the
// Account page (choosing your own). The browser shows the same rules as a live checklist
// (public/js/password-rules.js); the server always checks them again.
import { randomInt } from 'node:crypto';

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;

/**
 * What is wrong with a new password, or '' if nothing. Length matters more than mixing
 * symbols in, so the rules are: long enough, not built on the username, and (when changing
 * your own) not the same as the current one.
 * @param {string} password
 * @param {{ username?: string, current?: string }} [context]
 */
export function passwordProblem(password, { username, current } = {}) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  if (username && password.toLowerCase().includes(username.toLowerCase())) return 'Do not use the username in the password.';
  if (current !== undefined && password === current) return 'Choose a password different from the current one.';
  return '';
}

// No 0/O, 1/l/I: a temporary password is read off a screen and typed by someone else.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

/** A random temporary password (12 characters is about 69 bits). */
export function temporaryPassword(length = 12) {
  let password = '';
  for (let i = 0; i < length; i += 1) password += ALPHABET[randomInt(ALPHABET.length)];
  return password;
}
