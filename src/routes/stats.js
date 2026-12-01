// GET /api/stats/today   (logged in)
// Today's numbers for the Live Gate cards and hourly chart. "Today" is the India-time
// calendar day of the server clock (received_at): never the browser's or a camera's clock.
import express from 'express';
import { requireLogin } from '../auth.js';
import { nowSeconds } from '../db.js';
import { staticSettings } from '../settings.js';
import { DAY_SECONDS, istDay, istDayStart } from './query.js';

const HOURS_PER_DAY = 24; // India has no daylight saving, so every day has exactly 24 hours

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {() => number} [deps.now]  epoch seconds; tests pass a fake clock
 * @param {{ get: (key: string) => any }} [deps.settings]  for the visitor slots
 */
export function createStatsRouter({ db, now = nowSeconds, settings = staticSettings() }) {
  const router = express.Router();

  const sql = {
    // SUM(condition) counts the rows where it is true; COALESCE gives 0 on a day with no rows.
    counts: db.prepare(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(direction = 'IN'), 0)       AS entries,
             COALESCE(SUM(direction = 'OUT'), 0)      AS exits,
             COALESCE(SUM(decision = 'allowed'), 0)   AS allowed,
             COALESCE(SUM(decision = 'blocked'), 0)   AS blocked,
             COALESCE(SUM(decision = 'expired'), 0)   AS expired,
             COALESCE(SUM(decision = 'review'), 0)    AS review,
             COALESCE(SUM(decision = 'unknown'), 0)   AS unknown
      FROM events WHERE received_at >= ? AND received_at < ?`),
    // Hour 0 is 00:00-00:59 India time. CAST keeps the bucket a whole number whatever type
    // the bound value arrives as.
    hourly: db.prepare(`
      SELECT CAST((received_at - ?) / 3600 AS INTEGER) AS hour, COUNT(*) AS n
      FROM events WHERE received_at >= ? AND received_at < ?
      GROUP BY hour`),
    // Inside now: everyone, and visitors (a visitor pass, or an unregistered car let in).
    inside: db.prepare(`
      SELECT COUNT(*) AS total, COALESCE(SUM(v.category IS NULL OR v.category = 'visitor'), 0) AS visitors
      FROM presence p LEFT JOIN vehicles v ON v.id = p.vehicle_id`),
    // Same rule as the review queue, over every day: an unresolved car from last night
    // still needs a guard this morning.
    pending: db.prepare(`
      SELECT COUNT(*) AS n FROM events
      WHERE decision IN ('review', 'unknown', 'expired') AND resolved_action IS NULL`),
  };

  router.get('/today', requireLogin, (req, res) => {
    const time = now();
    const day = istDay(time);
    const from = istDayStart(day);
    const to = from + DAY_SECONDS;
    const hourly = new Array(HOURS_PER_DAY).fill(0);
    for (const { hour, n } of sql.hourly.all(from, from, to)) hourly[hour] = n;
    // from/to let the page link each card to the History page, and refresh at midnight.
    const inside = { ...sql.inside.get(), visitorSlots: settings.get('visitorSlots') };
    res.json({ day, from, to, now: time, counts: { ...sql.counts.get(from, to) }, pending: sql.pending.get().n, hourly, inside });
  });

  return router;
}
