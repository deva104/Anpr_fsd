// Visitor passes (Phase 15): one plate, one flat, one time window. A guard or an admin makes
// one in a few seconds when a guest phones ahead; the gate then lets the car in without
// anyone touching the registry. The decision itself is in pipeline/decide.js (rule 4b).
import { nowSeconds } from './db.js';
import { passReason } from './pipeline/decide.js';
import { isRegistryPlate, normalizePlate } from './pipeline/normalize.js';
import { FieldError, oneOf, requireObject, text } from './routes/fields.js';

export const PASS_TYPES = ['guest', 'cab', 'delivery', 'service'];
export const MAX_WINDOW_SECONDS = 7 * 24 * 60 * 60;   // the longest pass: one week
const MAX_START_AHEAD_SECONDS = 30 * 24 * 60 * 60;    // made at most a month in advance
const START_GRACE_SECONDS = 60 * 60;                   // "from now" by a browser clock a little behind
const ENDED_LIST_SIZE = 50;

const COLUMNS = `ps.id, ps.plate, ps.visitor_name, ps.host_flat, ps.type, ps.valid_from, ps.valid_until,
  ps.uses_allowed, ps.uses_count, ps.note, ps.created_by, cu.username AS created_by_name, ps.created_at,
  ps.cancelled_at, ps.cancelled_by, xu.username AS cancelled_by_name`;
const FROM = `FROM passes ps LEFT JOIN users cu ON cu.id = ps.created_by LEFT JOIN users xu ON xu.id = ps.cancelled_by`;

/**
 * Where a pass stands: 'active' (lets the car in now), 'upcoming', or one of the ended ones:
 * 'used' (no uses left), 'expired' (window over), 'cancelled'.
 */
export function passStatus(pass, now) {
  if (pass.cancelled_at !== null) return 'cancelled';
  if (now > pass.valid_until) return 'expired';
  if (pass.uses_allowed !== null && pass.uses_count >= pass.uses_allowed) return 'used';
  if (now < pass.valid_from) return 'upcoming';
  return 'active';
}

function epoch(value, field, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new FieldError(field, `${label} must be a time (epoch seconds)`);
  return value;
}

/** A new pass from a request body; throws FieldError naming the field. */
export function readPass(body, now) {
  requireObject(body, 'pass');
  if (typeof body.plate !== 'string' || !body.plate.trim()) throw new FieldError('plate', 'Enter the number plate');
  const plate = normalizePlate(body.plate);
  if (!isRegistryPlate(plate)) throw new FieldError('plate', `"${plate}" is not an Indian plate (for example KA05MG1909 or 22BH6543C)`);
  const pass = {
    plate,
    type: oneOf(body.type, 'type', PASS_TYPES, 'Type'),
    visitor_name: text(body.visitor_name, 'visitor_name', { label: 'Visitor name', max: 60 }),
    host_flat: text(body.host_flat, 'host_flat', { label: 'Flat', max: 20, required: true }),
    valid_from: epoch(body.valid_from, 'valid_from', 'Valid from'),
    valid_until: epoch(body.valid_until, 'valid_until', 'Valid until'),
    uses_allowed: body.allow_once === true ? 1 : null,
    note: text(body.note, 'note', { label: 'Note', max: 200 }),
  };
  if (pass.valid_until <= pass.valid_from) throw new FieldError('valid_until', 'The pass must end after it starts');
  if (pass.valid_until - pass.valid_from > MAX_WINDOW_SECONDS) throw new FieldError('valid_until', 'A pass can last at most 7 days');
  if (pass.valid_until <= now) throw new FieldError('valid_until', 'That time has already passed');
  if (pass.valid_from < now - START_GRACE_SECONDS) throw new FieldError('valid_from', 'A pass cannot start in the past');
  if (pass.valid_from > now + MAX_START_AHEAD_SECONDS) throw new FieldError('valid_from', 'A pass can start at most 30 days ahead');
  return pass;
}

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {(type: string, data: object) => void} [deps.broadcast]
 * @param {() => number} [deps.now]
 */
export function createPasses({ db, broadcast = () => {}, now = nowSeconds }) {
  const sql = {
    get: db.prepare(`SELECT ${COLUMNS} ${FROM} WHERE ps.id = ?`),
    insert: db.prepare(`
      INSERT INTO passes (plate, visitor_name, host_flat, type, valid_from, valid_until, uses_allowed, note, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    cancel: db.prepare('UPDATE passes SET cancelled_at = ?, cancelled_by = ? WHERE id = ? AND cancelled_at IS NULL'),
    // Never past the allowance, even if two guards approve the same car at once.
    use: db.prepare(`UPDATE passes SET uses_count = uses_count + 1
                     WHERE id = ? AND (uses_allowed IS NULL OR uses_count < uses_allowed)`),
    current: db.prepare(`SELECT ${COLUMNS} ${FROM} WHERE ps.cancelled_at IS NULL AND ps.valid_until >= ?
                         ORDER BY ps.valid_from, ps.id`),
    ended: db.prepare(`SELECT ${COLUMNS} ${FROM}
                       WHERE ps.cancelled_at IS NOT NULL OR ps.valid_until < ?
                          OR (ps.uses_allowed IS NOT NULL AND ps.uses_count >= ps.uses_allowed)
                       ORDER BY ps.id DESC LIMIT ?`), // most recently made first
    // What the gate compares a read with: passes that can still matter, near the read's length.
    forDecision: db.prepare(`
      SELECT id, plate, type, host_flat, valid_from, valid_until, uses_allowed, uses_count, cancelled_at
      FROM passes WHERE cancelled_at IS NULL AND valid_until >= ? AND length(plate) BETWEEN ? AND ?`),
    registered: db.prepare('SELECT category, status FROM vehicles WHERE plate = ?'),
  };

  /** The pass as browsers see it: its row, its status right now, and the gate's reason text. */
  const view = (row, time = now()) => (row ? { ...row, status: passStatus(row, time), reason: passReason(row) } : null);
  const get = (id) => view(sql.get.get(id));

  return {
    get,

    /** For the pipeline: the passes a read of this length might match or nearly match. */
    forDecision: (at, minLength, maxLength) => sql.forDecision.all(at, minLength, maxLength),

    /** For the Passes page: active and upcoming in start order, ended most recently made first. */
    list() {
      const time = now();
      const current = sql.current.all(time).map((row) => view(row, time));
      return {
        now: time,
        active: current.filter((p) => p.status === 'active'),
        upcoming: current.filter((p) => p.status === 'upcoming'),
        ended: sql.ended.all(time, ENDED_LIST_SIZE).map((row) => view(row, time)),
      };
    },

    /**
     * Make a pass. A registered plate is refused: the registry decides for it (blocked or
     * expired stays so), so the pass would never be used and would only mislead.
     * @throws {FieldError}
     */
    create(body, userId) {
      const time = now();
      const pass = readPass(body, time);
      const registered = sql.registered.get(pass.plate);
      if (registered) {
        throw new FieldError('plate', `${pass.plate} is in the vehicle registry (${registered.category}, ${registered.status}); the registry decides for it, so a pass would not be used`);
      }
      const id = Number(sql.insert.run(pass.plate, pass.visitor_name, pass.host_flat, pass.type, pass.valid_from,
        pass.valid_until, pass.uses_allowed, pass.note, userId, time).lastInsertRowid);
      const created = get(id);
      broadcast('pass:changed', created);
      return created;
    },

    /** Cancel a pass. Returns the pass, or null if it was cancelled already. */
    cancel(id, userId) {
      if (sql.cancel.run(now(), userId, id).changes === 0) return null;
      const cancelled = get(id);
      broadcast('pass:changed', cancelled);
      return cancelled;
    },

    /**
     * An entry the gate opened for used the pass. Runs inside the event's transaction; call
     * announce(id) after the commit. Returns true when a use was counted.
     */
    use: (id) => sql.use.run(id).changes > 0,
    announce(id) {
      const pass = get(id);
      if (pass) broadcast('pass:changed', pass);
    },
  };
}
