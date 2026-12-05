// Reports (guards and admins, read only):
//   GET /api/reports?from=YYYY-MM-DD&to=YYYY-MM-DD   everything for the Reports page, in one
//                                                     reply; India-time days, both included,
//                                                     today when left out
//   GET /api/reports/shift?date=YYYY-MM-DD&shift=06-14|14-22|22-06
//                                                     the handover summary of one shift; the
//                                                     current shift when left out
import express from 'express';
import { requireLogin } from '../auth.js';
import { nowSeconds } from '../db.js';
import { createReports, dayRange, SHIFTS, shiftAt } from '../reports.js';
import { staticSettings } from '../settings.js';
import { istDay, istDayStart } from './query.js';

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {() => number} [deps.now]
 * @param {{ get: (key: string) => any }} [deps.settings]  confAuto decides "low confidence"
 */
export function createReportsRouter({ db, now = nowSeconds, settings = staticSettings() }) {
  const router = express.Router();
  router.use(requireLogin);
  const reports = createReports(db);
  const single = (value) => (typeof value === 'string' ? value : undefined);

  router.get('/', (req, res) => {
    const time = now();
    const today = istDay(time);
    const range = dayRange(single(req.query.from) ?? today, single(req.query.to) ?? single(req.query.from) ?? today);
    if (range.error) return res.status(400).json(range);
    res.json(reports.range(range, { now: time, confAuto: settings.get('confAuto') }));
  });

  router.get('/shift', (req, res) => {
    const time = now();
    const current = shiftAt(time);
    const date = single(req.query.date) ?? current.date;
    const shift = single(req.query.shift) ?? current.shift;
    if (istDayStart(date) === null) return res.status(400).json({ error: 'date must be a date like 2026-12-01', field: 'date' });
    if (!Object.hasOwn(SHIFTS, shift)) {
      return res.status(400).json({ error: `shift must be one of ${Object.keys(SHIFTS).join(', ')}`, field: 'shift' });
    }
    res.json({ ...reports.shift(date, shift, { now: time }), shifts: SHIFTS, current });
  });

  return router;
}
