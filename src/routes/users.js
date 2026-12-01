// User accounts (admin only):
//   GET   /api/users                       every account, with its last login
//   POST  /api/users                       add one, with a temporary password
//   PATCH /api/users/:id                   { active } or { role }
//   POST  /api/users/:id/reset-password    a new temporary password, shown once
// Deactivating, changing the role and resetting the password all end the user's sessions at
// once (their token_version goes up and their live sockets close). Two guards keep the site
// manageable: nobody can lock themselves out, and the last active admin stays an admin.
import express from 'express';
import { AUDIT } from '../audit.js';
import { hashPassword, requireLogin, requireRole, revokeSessions } from '../auth.js';
import { nowSeconds, transaction } from '../db.js';
import { passwordProblem, temporaryPassword } from '../passwords.js';
import { queryInt } from './query.js';

const USERNAME_PATTERN = /^[a-z0-9._-]{3,32}$/;
const ROLES = new Set(['admin', 'guard']);

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {{ write: Function }} deps.audit
 * @param {{ disconnectUser: (userId: number) => void }} [deps.hub]
 * @param {() => number} [deps.now]
 */
export function createUsersRouter({ db, audit, hub, now = nowSeconds }) {
  const router = express.Router();
  router.use(requireLogin, requireRole('admin'));
  const json = express.json({ limit: '2kb' });

  const sql = {
    list: db.prepare(`
      SELECT u.id, u.username, u.role, u.active, u.must_change_password, u.created_at,
             (SELECT MAX(a.created_at) FROM audit_log a WHERE a.user_id = u.id AND a.action = 'auth.login') AS last_login_at
      FROM users u ORDER BY u.active DESC, u.username`),
    one: db.prepare(`
      SELECT u.id, u.username, u.role, u.active, u.must_change_password, u.created_at,
             (SELECT MAX(a.created_at) FROM audit_log a WHERE a.user_id = u.id AND a.action = 'auth.login') AS last_login_at
      FROM users u WHERE u.id = ?`),
    // Usernames are compared without case, so "Guard2" cannot sit next to "guard2".
    taken: db.prepare('SELECT 1 FROM users WHERE lower(username) = lower(?)'),
    insert: db.prepare(`INSERT INTO users (username, password_hash, role, active, must_change_password, created_at)
                        VALUES (?, ?, ?, 1, 1, ?)`),
    activeAdmins: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1"),
    setActive: db.prepare('UPDATE users SET active = ? WHERE id = ?'),
    setRole: db.prepare('UPDATE users SET role = ? WHERE id = ?'),
    setTemporary: db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?'),
  };

  const shape = (row) => ({ ...row, active: row.active === 1, must_change_password: row.must_change_password === 1 });

  /** The user from :id, or null after replying 404. */
  function target(req, res) {
    const id = queryInt(req.params.id, null, 1, Number.MAX_SAFE_INTEGER);
    const row = id === null ? null : sql.one.get(id);
    if (!row) res.status(404).json({ error: 'user not found' });
    return row ?? null;
  }

  /** An active admin who would stop being one: refused if they are the last. */
  const isLastAdmin = (row) => row.role === 'admin' && row.active === 1 && sql.activeAdmins.get().n <= 1;

  router.get('/', (req, res) => {
    res.json({ items: sql.list.all().map(shape), me: req.user.id });
  });

  router.post('/', json, async (req, res) => {
    const { username, role, password } = req.body ?? {};
    const name = typeof username === 'string' ? username.trim() : '';
    if (!USERNAME_PATTERN.test(name)) {
      return res.status(400).json({ error: 'Use 3 to 32 lowercase letters, digits, dots, dashes or underscores.', field: 'username' });
    }
    if (!ROLES.has(role)) return res.status(400).json({ error: 'Choose a role.', field: 'role' });
    const problem = passwordProblem(password, { username: name });
    if (problem) return res.status(400).json({ error: problem, field: 'password' });
    if (sql.taken.get(name)) return res.status(409).json({ error: `There is already a user called ${name}.`, field: 'username' });

    const hash = await hashPassword(password);
    let id;
    try {
      id = Number(sql.insert.run(name, hash, role, now()).lastInsertRowid);
    } catch (err) {
      // Two admins adding the same name at once: the second insert hits UNIQUE after the hash.
      if (String(err.message).includes('UNIQUE')) {
        return res.status(409).json({ error: `There is already a user called ${name}.`, field: 'username' });
      }
      throw err;
    }
    audit.write({ userId: req.user.id, action: AUDIT.USER_CREATE, entity: 'user', entityId: id, details: { username: name, role } });
    res.status(201).json({ user: shape(sql.one.get(id)) });
  });

  router.patch('/:id', json, (req, res) => {
    const row = target(req, res);
    if (!row) return;
    const { active, role } = req.body ?? {};
    const self = row.id === req.user.id;

    if (typeof active === 'boolean') {
      if (active === (row.active === 1)) return res.json({ user: shape(row) });
      if (!active && self) return res.status(409).json({ error: 'You cannot deactivate your own account.' });
      if (!active && isLastAdmin(row)) return res.status(409).json({ error: 'Keep at least one active admin: make another user an admin first.' });
      transaction(db, () => {
        sql.setActive.run(active ? 1 : 0, row.id);
        if (!active) revokeSessions(db, row.id);
      });
      if (!active) hub?.disconnectUser(row.id);
      audit.write({
        userId: req.user.id, action: active ? AUDIT.USER_REACTIVATE : AUDIT.USER_DEACTIVATE, entity: 'user', entityId: row.id,
        details: { username: row.username },
      });
      return res.json({ user: shape(sql.one.get(row.id)) });
    }

    if (role !== undefined) {
      if (!ROLES.has(role)) return res.status(400).json({ error: 'Choose a role.', field: 'role' });
      if (role === row.role) return res.json({ user: shape(row) });
      if (self) return res.status(409).json({ error: 'You cannot change your own role. Ask another admin.' });
      if (isLastAdmin(row)) return res.status(409).json({ error: 'Keep at least one active admin: make another user an admin first.' });
      // A new role means signing in again, so no page keeps showing what the old role allowed.
      transaction(db, () => {
        sql.setRole.run(role, row.id);
        revokeSessions(db, row.id);
      });
      hub?.disconnectUser(row.id);
      audit.write({
        userId: req.user.id, action: AUDIT.USER_ROLE, entity: 'user', entityId: row.id,
        details: { username: row.username, from: row.role, to: role },
      });
      return res.json({ user: shape(sql.one.get(row.id)) });
    }

    res.status(400).json({ error: 'Send active (true or false) or role.' });
  });

  router.post('/:id/reset-password', async (req, res) => {
    const row = target(req, res);
    if (!row) return;
    if (row.id === req.user.id) return res.status(409).json({ error: 'Change your own password on the Account page.' });

    const password = temporaryPassword();
    const hash = await hashPassword(password);
    transaction(db, () => {
      sql.setTemporary.run(hash, row.id);
      revokeSessions(db, row.id);
    });
    hub?.disconnectUser(row.id);
    // The audit row names the user, never the password.
    audit.write({ userId: req.user.id, action: AUDIT.USER_RESET_PASSWORD, entity: 'user', entityId: row.id, details: { username: row.username } });
    // The only time this password exists outside the user's head: it is not stored anywhere.
    res.json({ user: shape(sql.one.get(row.id)), password });
  });

  return router;
}
