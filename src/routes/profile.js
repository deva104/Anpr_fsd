// GET /api/profile/:plate?page=   (logged in)  everything about one plate, registered or not
// GET /api/search?q=              (logged in)  the header search
//
// The profile: the registry entry (or none), key figures, whether it is inside now, its
// visits, and a paged timeline of every read of that plate with its notes.
// The search looks at registered vehicles and at every plate read in the last 30 days:
//   exact   the plate itself
//   suffix  plates ending in what was typed (registered first, then most recently seen)
//   near    when there is no exact match, plates one character away
import express from 'express';
import { requireLogin } from '../auth.js';
import { nowSeconds } from '../db.js';
import { levenshtein } from '../pipeline/decide.js';
import { attachNotes, EVENT_VIEW_SELECT } from '../pipeline/event-view.js';
import { normalizePlate } from '../pipeline/normalize.js';
import { DAY_SECONDS, queryInt } from './query.js';

const TIMELINE_SIZE = 20;
const VISITS_SHOWN = 50;
const RECENT_DAYS = 30;
const SEARCH_LIMIT = 10;
const NEAR_MIN_LENGTH = 6;

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {() => number} [deps.now]
 */
export function createProfileRouter({ db, now = nowSeconds }) {
  const router = express.Router();
  const VEHICLE = 'id, plate, owner_name, flat, phone, category, status, valid_from, valid_until, notes';
  const sql = {
    vehicle: db.prepare(`SELECT ${VEHICLE} FROM vehicles WHERE plate = ?`),
    seen: db.prepare('SELECT MIN(received_at) AS first_seen, MAX(received_at) AS last_seen, COUNT(*) AS reads FROM events WHERE plate = ?'),
    visitFigures: db.prepare(`
      SELECT COUNT(*) AS visits, AVG(duration_s) AS average_s
      FROM visits WHERE plate = ? AND COALESCE(exited_at, entered_at) >= ?`),
    inside: db.prepare(`
      SELECT p.entered_at, p.entered_event_id, d.name AS device_name
      FROM presence p JOIN devices d ON d.id = p.device_id WHERE p.plate = ?`),
    visits: db.prepare(`
      SELECT id, entry_event_id, exit_event_id, entered_at, exited_at, duration_s
      FROM visits WHERE plate = ? ORDER BY COALESCE(exited_at, entered_at) DESC, id DESC LIMIT ?`),
    timeline: db.prepare(`${EVENT_VIEW_SELECT} WHERE e.plate = ? ORDER BY e.received_at DESC, e.id DESC LIMIT ? OFFSET ?`),
    // For the search: every registered plate, and every plate read in the last 30 days.
    registered: db.prepare('SELECT plate, owner_name, flat, category, status FROM vehicles'),
    recentPlates: db.prepare('SELECT plate, MAX(received_at) AS last_seen FROM events WHERE received_at >= ? GROUP BY plate'),
  };

  /** A plate from the URL or a query: normalised, 2 to 12 letters or digits, else null. */
  const cleanPlate = (value, min) => {
    if (typeof value !== 'string' || value.length > 20) return null;
    const plate = normalizePlate(value);
    return plate.length >= min && plate.length <= 12 ? plate : null;
  };

  router.get('/profile/:plate', requireLogin, (req, res) => {
    const plate = cleanPlate(req.params.plate, 4);
    if (!plate) return res.status(400).json({ error: 'A plate has 4 to 12 letters or digits.' });
    const page = queryInt(req.query.page, 1, 1, 100_000);
    if (page === null) return res.status(400).json({ error: 'page must be 1 or more' });

    const time = now();
    const seen = sql.seen.get(plate);
    const recent = sql.visitFigures.get(plate, time - RECENT_DAYS * DAY_SECONDS);
    const vehicle = sql.vehicle.get(plate);
    const inside = sql.inside.get(plate);
    res.json({
      plate,
      now: time,
      vehicle: vehicle ? { ...vehicle } : null,
      inside: inside ? { ...inside } : null,
      figures: {
        first_seen: seen.first_seen,
        last_seen: seen.last_seen,
        reads: seen.reads,
        visits_30d: recent.visits,
        average_inside_s: recent.average_s === null ? null : Math.round(recent.average_s),
      },
      visits: sql.visits.all(plate, VISITS_SHOWN).map((row) => ({ ...row })),
      timeline: {
        items: attachNotes(db, sql.timeline.all(plate, TIMELINE_SIZE, (page - 1) * TIMELINE_SIZE)),
        page,
        size: TIMELINE_SIZE,
        total: seen.reads,
      },
    });
  });

  router.get('/search', requireLogin, (req, res) => {
    const query = cleanPlate(req.query.q, 2);
    if (!query) return res.status(400).json({ error: 'Type at least 2 letters or digits of a plate.', field: 'q' });

    // One entry per plate: the registry details if any, and when it was last read.
    const plates = new Map();
    for (const row of sql.registered.all()) plates.set(row.plate, { ...row, registered: true, last_seen_at: null });
    for (const { plate, last_seen: lastSeen } of sql.recentPlates.all(now() - RECENT_DAYS * DAY_SECONDS)) {
      const known = plates.get(plate);
      if (known) known.last_seen_at = lastSeen;
      else plates.set(plate, { plate, registered: false, last_seen_at: lastSeen });
    }

    // Registered plates first, then the most recently seen, then alphabetical.
    const ranked = (list) => list.sort((a, b) => Number(b.registered) - Number(a.registered)
      || (b.last_seen_at ?? 0) - (a.last_seen_at ?? 0) || a.plate.localeCompare(b.plate)).slice(0, SEARCH_LIMIT);
    const all = [...plates.values()];
    const exact = plates.get(query) ?? null;
    const suffix = ranked(all.filter((p) => p.plate !== query && p.plate.endsWith(query)));
    const near = exact || query.length < NEAR_MIN_LENGTH ? [] : ranked(all.filter((p) => levenshtein(p.plate, query) === 1));
    res.json({ query, exact, suffix, near });
  });

  return router;
}
