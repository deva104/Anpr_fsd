// The vehicle registry: the list the gate decides against. The pipeline reads it on every
// plate read, so a change here applies to the very next vehicle at the gate.
//   GET    /api/vehicles?q=    logged in (guards may look vehicles up)
//   POST   /api/vehicles       admin
//   PUT    /api/vehicles/:id   admin; only the fields sent are changed
//   DELETE /api/vehicles/:id   admin; past events keep their plate text, their link is cleared
// Bad input gets 400 { error, field }, so the form can show the message next to that field.
import express from 'express';
import { requireLogin, requireRole } from '../auth.js';
import { AUDIT } from '../audit.js';
import { nowSeconds } from '../db.js';
import { isRegistryPlate, normalizePlate } from '../pipeline/normalize.js';
import { DAY_SECONDS, istDayStart, queryInt } from './query.js';

export const CATEGORIES = ['resident', 'staff', 'visitor', 'delivery'];
export const STATUSES = ['allowed', 'blocked'];
const LIST_LIMIT = 500;   // a society's registry is a few hundred vehicles; search narrows it
const SEARCH_MAX_LENGTH = 64;
const SQLITE_CONSTRAINT_UNIQUE = 2067;

const COLUMNS = 'id, plate, owner_name, flat, phone, category, status, valid_from, valid_until, notes, created_at';

/** A rejected field. field is null when the problem is the request as a whole. */
class FieldError extends Error {
  constructor(field, message) {
    super(message);
    this.field = field;
  }
}

/* ---------- Reading and checking each field ---------- */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CONTROL_CHARS_EXCEPT_NEWLINES = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Optional (or required) single-line text, trimmed; '' and null mean "none". */
function text(value, field, { label, max, required = false, multiline = false }) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    if (required) throw new FieldError(field, `${label} is required`);
    return null;
  }
  if (typeof value !== 'string') throw new FieldError(field, `${label} must be text`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new FieldError(field, `${label} must be at most ${max} characters`);
  if ((multiline ? CONTROL_CHARS_EXCEPT_NEWLINES : CONTROL_CHARS).test(trimmed)) {
    throw new FieldError(field, `${label} contains characters that are not allowed`);
  }
  return trimmed;
}

function oneOf(value, field, allowed, label) {
  if (!allowed.includes(value)) throw new FieldError(field, `${label} must be one of: ${allowed.join(', ')}`);
  return value;
}

/**
 * A pass date: 'YYYY-MM-DD' (a day in India) or epoch seconds; '' or null clears it.
 * "Valid until 2026-12-31" means to the end of that day, so it is stored as 23:59:59 IST.
 */
function passDay(value, field, label, { endOfDay = false } = {}) {
  if (value === undefined || value === null || value === '') return null;
  if (Number.isSafeInteger(value) && value >= 0) return value;
  const start = istDayStart(value);
  if (start === null) throw new FieldError(field, `${label} must be a date like 2026-12-31`);
  return endOfDay ? start + DAY_SECONDS - 1 : start;
}

// One reader per column. Each returns the value to store or throws FieldError.
const FIELDS = {
  plate(value) {
    if (typeof value !== 'string' || value.trim() === '') throw new FieldError('plate', 'Plate is required');
    if (value.length > 20) throw new FieldError('plate', 'Plate is too long');
    const plate = normalizePlate(value);
    if (!isRegistryPlate(plate)) {
      throw new FieldError('plate', `"${plate}" is not an Indian plate (for example KA05MG1909 or 22BH6543C)`);
    }
    return plate;
  },
  owner_name: (value) => text(value, 'owner_name', { label: 'Owner name', max: 80, required: true }),
  flat: (value) => text(value, 'flat', { label: 'Flat', max: 20 }),
  phone(value) {
    const phone = text(value, 'phone', { label: 'Phone', max: 20 });
    if (phone === null) return null;
    const compact = phone.replace(/[\s()-]/g, '');
    if (!/^\+?\d{7,15}$/.test(compact)) throw new FieldError('phone', 'Phone must be 7 to 15 digits, optionally starting with +');
    return compact;
  },
  category: (value) => oneOf(value, 'category', CATEGORIES, 'Category'),
  status: (value) => oneOf(value, 'status', STATUSES, 'Status'),
  valid_from: (value) => passDay(value, 'valid_from', 'Valid from'),
  valid_until: (value) => passDay(value, 'valid_until', 'Valid until', { endOfDay: true }),
  notes: (value) => text(value, 'notes', { label: 'Notes', max: 500, multiline: true }),
};
const FIELD_NAMES = Object.keys(FIELDS);

/**
 * Turn a request body into a complete row. For a new vehicle every field is read (status
 * defaults to allowed); for an update only the fields present are read, the rest are kept.
 */
function readVehicle(body, existing = null) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new FieldError(null, 'send the vehicle as a JSON object');
  }
  const row = existing ? { ...existing } : { status: 'allowed' };
  const names = existing ? FIELD_NAMES.filter((name) => Object.hasOwn(body, name)) : FIELD_NAMES;
  if (names.length === 0) throw new FieldError(null, `nothing to change; send any of: ${FIELD_NAMES.join(', ')}`);

  for (const name of names) {
    if (!existing && name === 'status' && body.status === undefined) continue; // keep the default
    row[name] = FIELDS[name](body[name]);
  }
  if (row.valid_from !== null && row.valid_until !== null && row.valid_until < row.valid_from) {
    throw new FieldError('valid_until', 'Valid until must not be before valid from');
  }
  return row;
}

/** Field -> [before, after] for the audit log. */
function changesBetween(before, after) {
  const changes = {};
  for (const name of FIELD_NAMES) {
    if (before[name] !== after[name]) changes[name] = [before[name], after[name]];
  }
  return changes;
}

const isDuplicatePlate = (err) => err?.code === 'ERR_SQLITE_ERROR' && err.errcode === SQLITE_CONSTRAINT_UNIQUE;

// LIKE treats % and _ as wildcards; a name search for "50%" should mean the text "50%".
const escapeLike = (textValue) => textValue.replace(/[\\%_]/g, (c) => `\\${c}`);

/* ---------- Routes ---------- */

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {{ write: Function }} deps.audit  from createAuditLog()
 * @param {() => number} [deps.now]         epoch seconds; tests pass a fake clock
 */
export function createVehiclesRouter({ db, audit, now = nowSeconds }) {
  const router = express.Router();
  router.use(express.json({ limit: '10kb' }));

  const sql = {
    byId: db.prepare(`SELECT ${COLUMNS} FROM vehicles WHERE id = ?`),
    insert: db.prepare(`
      INSERT INTO vehicles (plate, owner_name, flat, phone, category, status, valid_from, valid_until, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    update: db.prepare(`
      UPDATE vehicles SET plate = ?, owner_name = ?, flat = ?, phone = ?, category = ?, status = ?,
                          valid_from = ?, valid_until = ?, notes = ?
      WHERE id = ?`),
    remove: db.prepare('DELETE FROM vehicles WHERE id = ?'),
  };
  const values = (row) => [row.plate, row.owner_name, row.flat, row.phone, row.category, row.status,
    row.valid_from, row.valid_until, row.notes];

  const badRequest = (res, err) => res.status(400).json(err.field ? { error: err.message, field: err.field } : { error: err.message });
  const duplicate = (res, plate) => res.status(409).json({ error: `${plate} is already registered`, field: 'plate' });
  const findVehicle = (req) => {
    const id = queryInt(req.params.id, null, 1, Number.MAX_SAFE_INTEGER);
    return id === null ? undefined : sql.byId.get(id);
  };

  // GET /api/vehicles?q=  Matches the plate (spaces and dashes ignored), owner or flat.
  router.get('/', requireLogin, (req, res) => {
    const { q = '' } = req.query;
    if (typeof q !== 'string' || q.length > SEARCH_MAX_LENGTH) {
      return res.status(400).json({ error: `q must be one search text of at most ${SEARCH_MAX_LENGTH} characters` });
    }
    const conditions = [];
    const params = [];
    const search = q.trim();
    if (search) {
      // A normalised plate holds only A-Z and 0-9, so it never contains LIKE wildcards.
      const plate = normalizePlate(search);
      if (plate) {
        conditions.push('plate LIKE ?');
        params.push(`%${plate}%`);
      }
      const like = `%${escapeLike(search)}%`;
      conditions.push("owner_name LIKE ? ESCAPE '\\'", "flat LIKE ? ESCAPE '\\'");
      params.push(like, like);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' OR ')}` : '';
    const total = db.prepare(`SELECT COUNT(*) AS n FROM vehicles ${where}`).get(...params).n;
    const items = db.prepare(`SELECT ${COLUMNS} FROM vehicles ${where} ORDER BY plate LIMIT ?`).all(...params, LIST_LIMIT);
    // `now` lets the page mark expired passes by the server's clock, as the gate does.
    res.json({ items, total, limit: LIST_LIMIT, now: now() });
  });

  router.post('/', requireLogin, requireRole('admin'), (req, res) => {
    let row;
    try {
      row = readVehicle(req.body);
    } catch (err) {
      if (err instanceof FieldError) return badRequest(res, err);
      throw err;
    }
    let id;
    try {
      id = Number(sql.insert.run(...values(row), now()).lastInsertRowid);
    } catch (err) {
      if (isDuplicatePlate(err)) return duplicate(res, row.plate);
      throw err;
    }
    audit.write({
      userId: req.user.id, action: AUDIT.VEHICLE_CREATE, entity: 'vehicle', entityId: id,
      details: { plate: row.plate, owner_name: row.owner_name, category: row.category, status: row.status },
    });
    res.status(201).json({ vehicle: { ...sql.byId.get(id) } });
  });

  router.put('/:id', requireLogin, requireRole('admin'), (req, res) => {
    const existing = findVehicle(req);
    if (!existing) return res.status(404).json({ error: 'vehicle not found' });
    let row;
    try {
      row = readVehicle(req.body, existing);
    } catch (err) {
      if (err instanceof FieldError) return badRequest(res, err);
      throw err;
    }
    const changes = changesBetween(existing, row);
    if (Object.keys(changes).length > 0) {
      try {
        sql.update.run(...values(row), existing.id);
      } catch (err) {
        if (isDuplicatePlate(err)) return duplicate(res, row.plate);
        throw err;
      }
      audit.write({
        userId: req.user.id, action: AUDIT.VEHICLE_UPDATE, entity: 'vehicle', entityId: existing.id,
        details: { plate: row.plate, changes },
      });
    }
    res.json({ vehicle: { ...sql.byId.get(existing.id) } });
  });

  router.delete('/:id', requireLogin, requireRole('admin'), (req, res) => {
    const existing = findVehicle(req);
    if (!existing) return res.status(404).json({ error: 'vehicle not found' });
    // events.vehicle_id is ON DELETE SET NULL: the history stays, unlinked.
    sql.remove.run(existing.id);
    audit.write({
      userId: req.user.id, action: AUDIT.VEHICLE_DELETE, entity: 'vehicle', entityId: existing.id,
      details: { plate: existing.plate, owner_name: existing.owner_name },
    });
    res.status(204).end();
  });

  return router;
}
