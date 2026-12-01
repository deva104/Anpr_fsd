// Devices (the gate lanes and the inputs that feed them) and their barriers.
//   GET  /api/devices                    logged in (admins also see each token's last 4 characters)
//   POST /api/devices                    admin; the reply holds the new token, shown this once
//   PUT  /api/devices/:id                admin; name, direction, enabled (only the fields sent)
//   POST /api/devices/:id/rotate-token   admin; the old token stops working at once
//   GET  /api/devices/:id/setup          admin; setup text with a placeholder for the token
//   GET  /api/adapters                   admin; the input types a device can have
//   GET  /api/gate/state                 logged in
//   POST /api/gate/:deviceId/open        logged in (guard or admin); a reason is required
//   GET  /api/gate/log?limit=            logged in; the latest gate commands, newest first
// Only a token's sha256 hash and last 4 characters are stored. A lost token cannot be shown
// again; rotating gives a new one.
import express from 'express';
import { newDeviceToken, requireLogin, requireRole } from '../auth.js';
import { AUDIT } from '../audit.js';
import { nowSeconds, transaction } from '../db.js';
import { getAdapter, ingestUrl, listAdapters, publicDevice } from '../adapters/index.js';
import { badRequest, changesBetween, FieldError, oneOf, requireObject, text } from './fields.js';
import { queryInt } from './query.js';

export const DIRECTIONS = ['IN', 'OUT'];

// Why a guard opens the barrier by hand. The code is sent; the label is stored and shown.
export const MANUAL_OPEN_REASONS = Object.freeze({
  emergency: 'Emergency vehicle',
  resident_unregistered: 'Resident without registered vehicle',
  delivery_phone: 'Delivery confirmed by phone',
  other: 'Other',
});
const MANUAL_NOTE_MAX_LENGTH = 200;
const GATE_LOG_DEFAULT = 20;
const GATE_LOG_MAX = 100;

/** { reason, note } from the request -> the text stored in gate_commands.reason. */
function readManualOpen(body) {
  requireObject(body, 'request');
  const { reason } = body;
  if (typeof reason !== 'string' || !Object.hasOwn(MANUAL_OPEN_REASONS, reason)) {
    throw new FieldError('reason', 'Choose why the gate is being opened.');
  }
  const note = text(body.note, 'note', { label: 'Note', max: MANUAL_NOTE_MAX_LENGTH });
  if (reason === 'other' && !note) throw new FieldError('note', 'Say why the gate is being opened.');
  return note ? `${MANUAL_OPEN_REASONS[reason]}: ${note}` : MANUAL_OPEN_REASONS[reason];
}
const NAME_MAX_LENGTH = 60;
const EDITABLE = ['name', 'direction', 'enabled'];
const TOKEN_PLACEHOLDER = '<device token>';

const FIELDS = {
  name: (value) => text(value, 'name', { label: 'Name', max: NAME_MAX_LENGTH, required: true }),
  direction: (value) => oneOf(value, 'direction', DIRECTIONS, 'Direction'),
  enabled(value) {
    if (typeof value !== 'boolean') throw new FieldError('enabled', 'Enabled must be true or false');
    return value ? 1 : 0;
  },
  adapter_type(value) {
    if (typeof value !== 'string' || !getAdapter(value)) {
      const types = listAdapters().map(({ type }) => type).join(', ');
      throw new FieldError('adapter_type', `Input type must be one of: ${types}`);
    }
    return value;
  },
};

/** A new device: name, input type and direction are all required. */
function readNewDevice(body) {
  requireObject(body, 'device');
  return {
    name: FIELDS.name(body.name),
    adapter_type: FIELDS.adapter_type(body.adapter_type),
    direction: FIELDS.direction(body.direction),
  };
}

/** An update: only the fields sent are read, the rest are kept. */
function readDeviceChanges(body, existing) {
  requireObject(body, 'device');
  // The type decides how a camera authenticates and what it sends, so it is fixed.
  if (Object.hasOwn(body, 'adapter_type') && body.adapter_type !== existing.adapter_type) {
    throw new FieldError('adapter_type', 'The input type of a device cannot be changed. Add a new device instead.');
  }
  const names = EDITABLE.filter((name) => Object.hasOwn(body, name));
  if (names.length === 0) throw new FieldError(null, `nothing to change; send any of: ${EDITABLE.join(', ')}`);
  const row = { ...existing };
  for (const name of names) row[name] = FIELDS[name](body[name]);
  return row;
}

/** Where this request reached the server, e.g. "http://192.168.1.20:3000", for camera URLs. */
const baseUrlOf = (req) => `${req.protocol}://${req.get('host')}`;

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {{ getState: () => Array<object> }} deps.gate         from createGate()
 * @param {{ write: Function }} deps.audit                      from createAuditLog()
 * @param {(type: string, data: object) => void} [deps.broadcast]  live updates to browsers
 * @param {() => number} [deps.now]                             epoch seconds; tests pass a fake clock
 */
export function createDevicesRouter({ db, gate, audit, broadcast = () => {}, now = nowSeconds }) {
  const router = express.Router();
  // Only on the routes that take a body: this router is mounted at /api, so a router-wide
  // parser would also run for unrelated /api requests that fall through to it.
  const json = express.json({ limit: '10kb' });

  const COLUMNS = 'id, name, adapter_type, direction, enabled, last_seen_at, created_at, token_hint';
  const sql = {
    all: db.prepare(`SELECT ${COLUMNS} FROM devices ORDER BY id`),
    byId: db.prepare(`SELECT ${COLUMNS} FROM devices WHERE id = ?`),
    nameTaken: db.prepare('SELECT 1 FROM devices WHERE name = ? COLLATE NOCASE AND id != ?'),
    insert: db.prepare(`
      INSERT INTO devices (name, adapter_type, direction, token_hash, token_hint, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, 1, ?)`),
    update: db.prepare('UPDATE devices SET name = ?, direction = ?, enabled = ? WHERE id = ?'),
    setToken: db.prepare('UPDATE devices SET token_hash = ?, token_hint = ? WHERE id = ?'),
  };

  const findDevice = (req) => {
    const id = queryInt(req.params.id, null, 1, Number.MAX_SAFE_INTEGER);
    return id === null ? undefined : sql.byId.get(id);
  };
  const notFound = (res) => res.status(404).json({ error: 'device not found' });
  // Two lanes with the same name would be impossible to tell apart on the Live Gate page.
  const duplicateName = (res, name) => res.status(409).json({ error: `A device named "${name}" already exists`, field: 'name' });
  const forAdmin = (row) => publicDevice(row, { withTokenHint: true });
  // Every browser updates its lanes, simulator and device list. Token hints stay out.
  const announce = (row) => broadcast('device:status', publicDevice(row));

  /** The one reply that carries a token: after create and rotate. token is null for manual devices. */
  function withToken(req, row, token) {
    const adapter = getAdapter(row.adapter_type);
    const baseUrl = baseUrlOf(req);
    return {
      device: forAdmin(row),
      token,
      url: token ? ingestUrl(adapter, baseUrl, token) : null,
      setup: adapter.setupInstructions(publicDevice(row), baseUrl, token ?? undefined),
    };
  }

  // GET /api/devices: every lane, for the status dots, the simulator and the Devices page.
  router.get('/devices', requireLogin, (req, res) => {
    const describe = req.user.role === 'admin' ? forAdmin : (row) => publicDevice(row);
    // `now` lets the page judge "online" by the server's clock.
    res.json({ devices: sql.all.all().map(describe), now: now() });
  });

  router.post('/devices', requireLogin, requireRole('admin'), json, (req, res) => {
    let fields;
    try {
      fields = readNewDevice(req.body);
    } catch (err) {
      if (err instanceof FieldError) return badRequest(res, err);
      throw err;
    }
    // node:sqlite is synchronous, so nothing can run between this check and the insert.
    if (sql.nameTaken.get(fields.name, 0)) return duplicateName(res, fields.name);

    const token = getAdapter(fields.adapter_type).usesToken ? newDeviceToken() : null;
    const id = Number(sql.insert.run(
      fields.name, fields.adapter_type, fields.direction, token?.hash ?? null, token?.hint ?? null, now(),
    ).lastInsertRowid);
    const row = sql.byId.get(id);
    // Never the token itself: the audit log is readable by every admin, for good.
    audit.write({
      userId: req.user.id, action: AUDIT.DEVICE_CREATE, entity: 'device', entityId: id,
      details: { name: row.name, adapter_type: row.adapter_type, direction: row.direction },
    });
    announce(row);
    res.status(201).json(withToken(req, row, token?.token ?? null));
  });

  router.put('/devices/:id', requireLogin, requireRole('admin'), json, (req, res) => {
    const existing = findDevice(req);
    if (!existing) return notFound(res);
    let row;
    try {
      row = readDeviceChanges(req.body, existing);
    } catch (err) {
      if (err instanceof FieldError) return badRequest(res, err);
      throw err;
    }
    const changes = changesBetween(existing, row, EDITABLE);
    if (Object.keys(changes).length > 0) {
      if (changes.name && sql.nameTaken.get(row.name, row.id)) return duplicateName(res, row.name);
      sql.update.run(row.name, row.direction, row.enabled, row.id);
      if (changes.enabled) changes.enabled = changes.enabled.map(Boolean);
      audit.write({
        userId: req.user.id, action: AUDIT.DEVICE_UPDATE, entity: 'device', entityId: row.id,
        details: { name: row.name, changes },
      });
      announce(row);
    }
    res.json({ device: forAdmin(sql.byId.get(row.id)) });
  });

  router.post('/devices/:id/rotate-token', requireLogin, requireRole('admin'), (req, res) => {
    const existing = findDevice(req);
    if (!existing) return notFound(res);
    const adapter = getAdapter(existing.adapter_type);
    if (!adapter?.usesToken) {
      return res.status(400).json({ error: `${publicDevice(existing).adapter_label} devices do not use a token` });
    }
    const token = newDeviceToken();
    sql.setToken.run(token.hash, token.hint, existing.id);
    audit.write({
      userId: req.user.id, action: AUDIT.DEVICE_ROTATE, entity: 'device', entityId: existing.id,
      details: { name: existing.name, token_hint: token.hint },
    });
    res.json(withToken(req, sql.byId.get(existing.id), token.token));
  });

  // The setup text again, later. The token itself cannot be shown, so a placeholder stands in.
  router.get('/devices/:id/setup', requireLogin, requireRole('admin'), (req, res) => {
    const row = findDevice(req);
    if (!row) return notFound(res);
    const adapter = getAdapter(row.adapter_type);
    if (!adapter) return res.status(400).json({ error: `the ${row.adapter_type} adapter is not installed` });
    const baseUrl = baseUrlOf(req);
    res.json({
      device: forAdmin(row),
      url: adapter.usesToken ? ingestUrl(adapter, baseUrl, TOKEN_PLACEHOLDER) : null,
      setup: adapter.setupInstructions(publicDevice(row), baseUrl),
    });
  });

  // GET /api/adapters: the input types an admin can choose when adding a device.
  router.get('/adapters', requireLogin, requireRole('admin'), (req, res) => {
    res.json({ adapters: listAdapters() });
  });

  // GET /api/gate/state: barriers used since startup (others are closed). `now` lets the
  // browser count "open for N s" with the server's clock instead of its own.
  router.get('/gate/state', requireLogin, (req, res) => {
    res.json({ now: nowSeconds(), barriers: gate.getState() });
  });

  // POST /api/gate/:deviceId/open: a guard opens a barrier by hand (an ambulance, a resident
  // in a borrowed car). Never without a reason: it is stored with the command and audited.
  // A disabled device can still be opened: its camera may be the very thing that is broken.
  router.post('/gate/:deviceId/open', requireLogin, json, (req, res) => {
    const id = queryInt(req.params.deviceId, null, 1, Number.MAX_SAFE_INTEGER);
    const device = id === null ? undefined : sql.byId.get(id);
    if (!device) return notFound(res);
    let reason;
    try {
      reason = readManualOpen(req.body);
    } catch (err) {
      if (err instanceof FieldError) return badRequest(res, err);
      throw err;
    }
    // The audit row and the command are stored together; the command goes last, so its
    // broadcast (and the barrier) only follow a write that succeeded.
    const command = transaction(db, () => {
      audit.write({
        userId: req.user.id, action: AUDIT.GATE_MANUAL_OPEN, entity: 'device', entityId: device.id,
        details: { device: device.name, reason },
      });
      return gate.command({ deviceId: device.id, action: 'open', trigger: 'manual', userId: req.user.id, reason });
    });
    res.status(201).json({ command });
  });

  // GET /api/gate/log: what the barriers were told to do, and why, newest first.
  const gateLog = db.prepare(`
    SELECT g.id, g.event_id, e.plate, g.device_id, d.name AS device_name, g.action, g.trigger,
           g.reason, g.user_id, u.username, g.created_at
    FROM gate_commands g
    JOIN devices d ON d.id = g.device_id
    LEFT JOIN users u ON u.id = g.user_id
    LEFT JOIN events e ON e.id = g.event_id
    ORDER BY g.id DESC LIMIT ?`);
  router.get('/gate/log', requireLogin, (req, res) => {
    const limit = queryInt(req.query.limit, GATE_LOG_DEFAULT, 1, GATE_LOG_MAX);
    if (limit === null) return res.status(400).json({ error: `limit must be 1 to ${GATE_LOG_MAX}` });
    res.json({ items: gateLog.all(limit).map((row) => ({ ...row })), reasons: MANUAL_OPEN_REASONS });
  });

  return router;
}
