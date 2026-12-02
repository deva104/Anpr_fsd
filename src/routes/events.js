// GET /api/events?plate=&decision=&device=&from=&to=&pending=&order=&page=&size=  (logged in)
// GET /api/events/export.csv?  the same filters, every matching row         (admin)
// GET /api/events/:id                                                       (logged in)
// PATCH /api/events/:id/resolve {action: 'approve'|'deny'}                  (logged in)
// POST /api/events/:id/notes {text}                                         (logged in)
// GET /snapshots/:file                                                      (logged in)
import express from 'express';
import { requireLogin, requireRole } from '../auth.js';
import { AUDIT } from '../audit.js';
import { csvRow, UTF8_BOM } from '../csv.js';
import { nowSeconds, transaction } from '../db.js';
import { attachNotes, EVENT_VIEW_SELECT, getEventView } from '../pipeline/event-view.js';
import { createPresence } from '../pipeline/presence.js';
import { createPasses } from '../passes.js';
import { normalizePlate } from '../pipeline/normalize.js';
import { badRequest, FieldError, text } from './fields.js';
import { DAY_SECONDS, istDateTime, istDay, istDayStart, queryInt } from './query.js';

const DECISIONS = new Set(['allowed', 'blocked', 'expired', 'review', 'unknown']);
// What the review queue shows: anything the gate did not settle on its own, not yet resolved.
const NEEDS_GUARD = ['review', 'unknown', 'expired'];
const DEFAULT_SIZE = 25;
const MAX_SIZE = 200;
const FILTER_KEYS = ['plate', 'decision', 'device', 'from', 'to', 'pending'];
// newest: the feed and History. oldest: the review queue, longest-waiting car first.
const ORDERS = { newest: 'DESC', oldest: 'ASC' };
export const NOTE_MAX_LENGTH = 200;
// Far more than a gate sees in a year of one lane, and still a file Excel opens quickly.
export const EXPORT_MAX_ROWS = 100_000;

/** A day ('YYYY-MM-DD', India time) or epoch seconds. `end` gives the first second after that day. */
function parseTime(value, { end = false } = {}) {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') return null;
  if (/^\d+$/.test(value)) return Number(value);
  const start = istDayStart(value);
  if (start === null) return null;
  return end ? start + DAY_SECONDS : start;
}

/**
 * Turn the query string into a parameterised WHERE clause. Shared with the CSV export.
 * @returns {{ error: string } | { where: string, params: Array, page: number, size: number }}
 */
export function parseEventFilters(query) {
  const conditions = [];
  const params = [];

  if (query.plate !== undefined) {
    if (typeof query.plate !== 'string') return { error: 'plate must be given once' };
    // Stored plates are normalised (A-Z, 0-9 only), so the filter is too; that also means
    // it can never contain LIKE wildcards.
    const plate = normalizePlate(query.plate);
    if (plate) {
      conditions.push('e.plate LIKE ?');
      params.push(`%${plate}%`);
    }
  }

  if (query.decision !== undefined && query.decision !== '') {
    if (typeof query.decision !== 'string') return { error: 'decision must be given once' };
    const decisions = query.decision.split(',');
    if (!decisions.every((d) => DECISIONS.has(d))) return { error: `decision must be one of ${[...DECISIONS].join(', ')}` };
    conditions.push(`e.decision IN (${decisions.map(() => '?').join(', ')})`);
    params.push(...decisions);
  }

  const device = queryInt(query.device, undefined, 1, Number.MAX_SAFE_INTEGER);
  if (device === null) return { error: 'device must be a device id' };
  if (device !== undefined) {
    conditions.push('e.device_id = ?');
    params.push(device);
  }

  const from = parseTime(query.from);
  const to = parseTime(query.to, { end: true });
  if (from === null || to === null) return { error: 'from and to must be dates (YYYY-MM-DD) or epoch seconds' };
  if (from !== undefined) {
    conditions.push('e.received_at >= ?');
    params.push(from);
  }
  if (to !== undefined) {
    conditions.push('e.received_at < ?');
    params.push(to);
  }
  if (from !== undefined && to !== undefined && from >= to) return { error: 'from must be before to' };

  if (query.pending === '1' || query.pending === 'true') {
    conditions.push(`e.decision IN (${NEEDS_GUARD.map(() => '?').join(', ')}) AND e.resolved_action IS NULL`);
    params.push(...NEEDS_GUARD);
  } else if (query.pending !== undefined && query.pending !== '' && query.pending !== '0' && query.pending !== 'false') {
    return { error: 'pending must be 1 or 0' };
  }

  const page = queryInt(query.page, 1, 1, 1_000_000);
  const size = queryInt(query.size, DEFAULT_SIZE, 1, MAX_SIZE);
  if (page === null || size === null) return { error: `page must be 1 or more and size 1 to ${MAX_SIZE}` };

  const order = query.order === undefined || query.order === '' ? 'newest' : query.order;
  if (!Object.hasOwn(ORDERS, order)) return { error: 'order must be newest or oldest' };

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return { where, params, page, size, from, to, direction: ORDERS[order] };
}

// One spreadsheet column per entry: [heading, value from the export row].
const EXPORT_COLUMNS = [
  ['Event ID', (e) => e.id],
  ['Time (IST)', (e) => istDateTime(e.received_at)],
  ['Device', (e) => e.device_name],
  ['Direction', (e) => e.direction],
  ['Plate', (e) => e.plate],
  ['Plate as read', (e) => e.plate_raw],
  ['Confidence', (e) => e.confidence],
  ['Decision', (e) => e.decision],
  ['Reason', (e) => e.reason],
  ['Owner', (e) => e.owner_name],
  ['Flat', (e) => e.flat],
  ['Category', (e) => e.vehicle_category],
  ['Guard action', (e) => e.resolved_action],
  ['Resolved by', (e) => e.resolved_by_name],
  ['Resolved at (IST)', (e) => istDateTime(e.resolved_at)],
  ['Entered by', (e) => e.source_user_name],
  ['Camera time (IST)', (e) => istDateTime(e.captured_at)],
];

const EXPORT_SELECT = `
SELECT e.id, e.received_at, d.name AS device_name, e.direction, e.plate, e.plate_raw, e.confidence,
       e.decision, e.reason, v.owner_name, v.flat, v.category AS vehicle_category,
       e.resolved_action, ru.username AS resolved_by_name, e.resolved_at,
       su.username AS source_user_name, e.captured_at
FROM events e
JOIN devices d ON d.id = e.device_id
LEFT JOIN vehicles v ON v.id = e.vehicle_id
LEFT JOIN users ru ON ru.id = e.resolved_by
LEFT JOIN users su ON su.id = e.source_user_id`;

/** "gate-events_2026-11-01_to_2026-11-30.csv", built only from checked values. */
function exportFileName({ from, to }, time) {
  const first = from === undefined ? null : istDay(from);
  const last = istDay(to === undefined ? time : to - 1);
  return first ? `gate-events_${first}_to_${last}.csv` : `gate-events_to_${last}.csv`;
}

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {{ write: Function }} deps.audit        from createAuditLog()
 * @param {() => number} [deps.now]               epoch seconds
 * @param {number} [deps.exportMaxRows]           tests pass a small one
 * @param {{ command: Function }} [deps.gate]      from createGate(), for guard decisions
 * @param {(type: string, data: object) => void} [deps.broadcast]  live updates to browsers
 * @param {ReturnType<typeof createPresence>} [deps.presence]   who is inside (an approve moves a car)
 * @param {ReturnType<typeof createPasses>} [deps.passes]       visitor passes (an approve uses one)
 */
export function createEventsRouter({
  db, audit, gate, broadcast = () => {}, now = nowSeconds, exportMaxRows = EXPORT_MAX_ROWS,
  presence = createPresence({ db }),
  passes = createPasses({ db, broadcast, now }),
}) {
  const router = express.Router();
  // Only an unresolved event that is waiting for a guard can be resolved. Putting both
  // conditions in the UPDATE makes it atomic: if two guards press at once, one changes the
  // row and the other changes nothing and gets 409.
  const resolveEvent = db.prepare(`
    UPDATE events SET resolved_action = ?, resolved_by = ?, resolved_at = ?
    WHERE id = ? AND resolved_action IS NULL AND decision IN (${NEEDS_GUARD.map(() => '?').join(', ')})`);

  router.get('/', requireLogin, (req, res) => {
    const filters = parseEventFilters(req.query);
    if (filters.error) return res.status(400).json({ error: filters.error });
    const { where, params, page, size, direction } = filters;
    const total = db.prepare(`SELECT COUNT(*) AS n FROM events e ${where}`).get(...params).n;
    // direction is 'ASC' or 'DESC' from the ORDERS table above, never text from the request.
    const rows = db.prepare(`${EVENT_VIEW_SELECT} ${where} ORDER BY e.received_at ${direction}, e.id ${direction} LIMIT ? OFFSET ?`)
      .all(...params, size, (page - 1) * size);
    res.json({ items: attachNotes(db, rows), page, size, total });
  });

  // Before /:id, which would otherwise take "export.csv" as an id.
  router.get('/export.csv', requireLogin, requireRole('admin'), (req, res) => {
    // Paging is for the screen; the file holds every matching event.
    const query = Object.fromEntries(Object.entries(req.query).filter(([key]) => FILTER_KEYS.includes(key)));
    const filters = parseEventFilters(query);
    if (filters.error) return res.status(400).json({ error: filters.error });
    const { where, params } = filters;
    const rows = db.prepare(`SELECT COUNT(*) AS n FROM events e ${where}`).get(...params).n;
    if (rows > exportMaxRows) {
      return res.status(400).json({ error: `${rows} events match; narrow the filters to at most ${exportMaxRows} for one file` });
    }

    audit.write({ userId: req.user.id, action: AUDIT.EVENTS_EXPORT, entity: 'events', details: { filters: query, rows } });
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${exportFileName(filters, now())}"`,
      'Cache-Control': 'no-store', // personal data: do not leave a copy in the browser cache
    });
    // Rows are read one at a time (iterate) and sent in chunks, so a big export never holds
    // every row in memory at once.
    let chunk = UTF8_BOM + csvRow(EXPORT_COLUMNS.map(([heading]) => heading));
    for (const event of db.prepare(`${EXPORT_SELECT} ${where} ORDER BY e.received_at DESC, e.id DESC`).iterate(...params)) {
      chunk += csvRow(EXPORT_COLUMNS.map(([, value]) => value(event)));
      if (chunk.length > 64 * 1024) {
        res.write(chunk);
        chunk = '';
      }
    }
    res.end(chunk);
  });

  // A guard's decision on a review, unknown or expired event: approve opens the barrier,
  // deny keeps it down. Both are recorded, broadcast to every browser and audited.
  router.patch('/:id/resolve', requireLogin, express.json({ limit: '1kb' }), (req, res) => {
    const id = queryInt(req.params.id, null, 1, Number.MAX_SAFE_INTEGER);
    const event = id === null ? null : getEventView(db, id);
    if (!event) return res.status(404).json({ error: 'event not found' });
    const action = req.body?.action;
    if (action !== 'approve' && action !== 'deny') return res.status(400).json({ error: 'action must be approve or deny' });
    if (!NEEDS_GUARD.includes(event.decision)) {
      // "an allowed event", "a blocked event"
      const article = /^[aeiou]/.test(event.decision) ? 'an' : 'a';
      return res.status(409).json({ error: `${article} ${event.decision} event was settled by the gate and cannot be resolved` });
    }

    // The decision and its audit row are stored together or not at all: an approval with no
    // audit entry (or the other way round) can never exist.
    let usedPass = null;
    const resolved = transaction(db, () => {
      const at = now();
      if (resolveEvent.run(action, req.user.id, at, id, ...NEEDS_GUARD).changes === 0) return false;
      audit.write({
        userId: req.user.id, action: AUDIT.EVENT_RESOLVE, entity: 'event', entityId: id,
        details: { plate: event.plate, decision: event.decision, action },
      });
      // Approving opens the gate, so the car is now inside (IN) or gone (OUT). For a
      // "possible misread", approving says "this is that registered car" (or that pass's
      // car): use its plate. An entry on a visitor pass uses up one of its uses.
      if (action === 'approve') {
        presence.record({
          eventId: id, plate: event.vehicle_plate ?? event.pass_plate ?? event.plate, vehicleId: event.vehicle_id,
          passId: event.pass_id, direction: event.direction, at, deviceId: event.device_id,
        });
        if (event.direction === 'IN' && event.pass_id && passes.use(event.pass_id)) usedPass = event.pass_id;
      }
      return true;
    });
    if (!resolved) {
      // Another guard was quicker. The reply carries the event, so this browser can catch up.
      const by = getEventView(db, id);
      return res.status(409).json({
        error: `already ${by.resolved_action === 'approve' ? 'approved' : 'denied'} by ${by.resolved_by_name ?? 'another user'}`,
        event: by,
      });
    }

    // Then, like the pipeline: tell every browser, and drive the barrier.
    const view = getEventView(db, id);
    broadcast('event:resolved', view);
    if (usedPass) passes.announce(usedPass);
    gate?.command({ eventId: id, deviceId: event.device_id, action: action === 'approve' ? 'open' : 'deny', trigger: 'guard', userId: req.user.id });
    res.json({ event: view });
  });

  // A guard's short note on an event ("Driver showed ID", "Called flat B-101"). Notes are
  // added, never edited, so the record of what was said stays as it was.
  router.post('/:id/notes', requireLogin, express.json({ limit: '2kb' }), (req, res) => {
    const id = queryInt(req.params.id, null, 1, Number.MAX_SAFE_INTEGER);
    const event = id === null ? null : getEventView(db, id);
    if (!event) return res.status(404).json({ error: 'event not found' });
    let note;
    try {
      note = text(req.body?.text, 'text', { label: 'Note', max: NOTE_MAX_LENGTH, required: true });
    } catch (err) {
      if (err instanceof FieldError) return badRequest(res, err);
      throw err;
    }
    const createdAt = now();
    const noteId = transaction(db, () => {
      const newId = Number(db.prepare('INSERT INTO event_notes (event_id, user_id, text, created_at) VALUES (?, ?, ?, ?)')
        .run(id, req.user.id, note, createdAt).lastInsertRowid);
      audit.write({ userId: req.user.id, action: AUDIT.EVENT_NOTE, entity: 'event', entityId: id, details: { plate: event.plate, text: note } });
      return newId;
    });
    const added = { id: noteId, text: note, created_at: createdAt, user_id: req.user.id, username: req.user.username };
    broadcast('event:note', { eventId: id, note: added });
    res.status(201).json({ note: added });
  });

  router.get('/:id', requireLogin, (req, res) => {
    const id = queryInt(req.params.id, null, 1, Number.MAX_SAFE_INTEGER);
    const event = id === null ? undefined : getEventView(db, id);
    if (!event) return res.status(404).json({ error: 'event not found' });
    const { meta } = db.prepare('SELECT meta FROM events WHERE id = ?').get(id);
    res.json({ event: { ...event, meta: meta === null ? null : JSON.parse(meta) } });
  });

  return router;
}

// Only names the pipeline itself generates: "<event id>_<full|plate>.<jpg|png>". Anything
// else (../, other folders, odd characters) is a 404 before the file system is touched.
const SNAPSHOT_NAME = /^\d+_(full|plate)\.(jpg|png)$/;

export function createSnapshotsRouter({ snapshotDir }) {
  const router = express.Router();
  router.get('/:file', requireLogin, (req, res) => {
    const { file } = req.params;
    if (!SNAPSHOT_NAME.test(file)) return res.status(404).json({ error: 'not found' });
    res.sendFile(file, {
      root: snapshotDir,
      dotfiles: 'deny',
      headers: { 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' },
    }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'not found' });
    });
  });
  return router;
}
