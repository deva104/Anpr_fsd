// GET /api/events?plate=&decision=&device=&from=&to=&pending=&page=&size=   (logged in)
// GET /api/events/:id                                                       (logged in)
// GET /snapshots/:file                                                      (logged in)
import express from 'express';
import { requireLogin } from '../auth.js';
import { EVENT_VIEW_SELECT } from '../pipeline/event-view.js';
import { normalizePlate } from '../pipeline/normalize.js';
import { DAY_SECONDS, istDayStart, queryInt } from './query.js';

const DECISIONS = new Set(['allowed', 'blocked', 'expired', 'review', 'unknown']);
// What the review queue shows: anything the gate did not settle on its own, not yet resolved.
const NEEDS_GUARD = ['review', 'unknown', 'expired'];
const DEFAULT_SIZE = 25;
const MAX_SIZE = 200;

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

  if (query.pending === '1' || query.pending === 'true') {
    conditions.push(`e.decision IN (${NEEDS_GUARD.map(() => '?').join(', ')}) AND e.resolved_action IS NULL`);
    params.push(...NEEDS_GUARD);
  } else if (query.pending !== undefined && query.pending !== '' && query.pending !== '0' && query.pending !== 'false') {
    return { error: 'pending must be 1 or 0' };
  }

  const page = queryInt(query.page, 1, 1, 1_000_000);
  const size = queryInt(query.size, DEFAULT_SIZE, 1, MAX_SIZE);
  if (page === null || size === null) return { error: `page must be 1 or more and size 1 to ${MAX_SIZE}` };

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return { where, params, page, size };
}

export function createEventsRouter({ db }) {
  const router = express.Router();

  router.get('/', requireLogin, (req, res) => {
    const filters = parseEventFilters(req.query);
    if (filters.error) return res.status(400).json({ error: filters.error });
    const { where, params, page, size } = filters;
    const total = db.prepare(`SELECT COUNT(*) AS n FROM events e ${where}`).get(...params).n;
    const items = db.prepare(`${EVENT_VIEW_SELECT} ${where} ORDER BY e.received_at DESC, e.id DESC LIMIT ? OFFSET ?`)
      .all(...params, size, (page - 1) * size);
    res.json({ items, page, size, total });
  });

  router.get('/:id', requireLogin, (req, res) => {
    const id = queryInt(req.params.id, null, 1, Number.MAX_SAFE_INTEGER);
    const event = id === null ? undefined : db.prepare(`${EVENT_VIEW_SELECT} WHERE e.id = ?`).get(id);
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
