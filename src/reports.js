// Reports (Phase 16): everything the Reports page shows for a range of India-time days, and
// the shift summary a guard hands over. Every number is one plain SQL query over the events,
// visits, alerts and gate commands, so a test can check each against SQL of its own.
// SQLite has no median, so the two medians are taken in JavaScript from the sorted values.
import { DAY_SECONDS, istDay, istDayStart } from './routes/query.js';

const IST_OFFSET = (5 * 60 + 30) * 60;
const HOUR = 3600;
export const MAX_RANGE_DAYS = 366;
export const FREQUENT_MIN_READS = 3;      // "frequent unregistered": 3 or more reads in the range
const FREQUENT_LIMIT = 50;
export const LOW_CONFIDENCE_WARN = 0.15;  // a camera over 15% low-confidence reads gets a warning
export const LOW_CONFIDENCE_MIN_READS = 5; // ...once it has enough reads for the share to mean something
// Monday first, as a week is read in India.
export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** The three shifts: India-time hours; the night shift ends at 06:00 the next day. */
export const SHIFTS = Object.freeze({
  '06-14': { label: '06:00-14:00', from: 6, to: 14 },
  '14-22': { label: '14:00-22:00', from: 14, to: 22 },
  '22-06': { label: '22:00-06:00', from: 22, to: 30 },
});

/** The middle value (the mean of the two middle ones for an even count), or null for none. */
export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/**
 * A range of whole India-time days, 'YYYY-MM-DD' to 'YYYY-MM-DD' inclusive.
 * @returns {{ from: string, to: string, start: number, end: number, days: number } | { error: string, field: string }}
 */
export function dayRange(from, to) {
  const start = istDayStart(from);
  if (start === null) return { error: 'from must be a date like 2026-12-01', field: 'from' };
  const last = istDayStart(to);
  if (last === null) return { error: 'to must be a date like 2026-12-31', field: 'to' };
  if (last < start) return { error: 'to must not be before from', field: 'to' };
  const end = last + DAY_SECONDS;
  const days = (end - start) / DAY_SECONDS;
  if (days > MAX_RANGE_DAYS) return { error: `a report covers at most ${MAX_RANGE_DAYS} days`, field: 'to' };
  return { from, to, start, end, days };
}

/** The shift a moment falls in: { date, shift }, where date is the day the shift starts. */
export function shiftAt(epochSeconds) {
  const hour = Math.floor(((epochSeconds + IST_OFFSET) % DAY_SECONDS) / HOUR);
  if (hour >= 6 && hour < 14) return { date: istDay(epochSeconds), shift: '06-14' };
  if (hour >= 14 && hour < 22) return { date: istDay(epochSeconds), shift: '14-22' };
  // 22:00-05:59: the night shift that started at 22:00, yesterday if it is after midnight.
  return { date: istDay(hour < 6 ? epochSeconds - DAY_SECONDS : epochSeconds), shift: '22-06' };
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createReports(db) {
  const sql = {
    reads: db.prepare(`
      SELECT COUNT(*) AS reads, COUNT(DISTINCT plate) AS plates,
             COALESCE(SUM(resolved_action IS NULL AND decision IN ('allowed', 'blocked', 'expired')), 0) AS automated
      FROM events WHERE received_at >= ? AND received_at < ?`),
    // How long a car waited for a guard: from the read to the guard's decision.
    resolveTimes: db.prepare(`
      SELECT resolved_at - received_at AS seconds FROM events
      WHERE received_at >= ? AND received_at < ? AND resolved_at IS NOT NULL`),
    // Finished stays of visitors (a registered visitor, or an unregistered car or pass holder).
    visitorStays: db.prepare(`
      SELECT vi.duration_s AS seconds FROM visits vi LEFT JOIN vehicles v ON v.id = vi.vehicle_id
      WHERE vi.exited_at >= ? AND vi.exited_at < ? AND vi.duration_s IS NOT NULL
        AND (v.category IS NULL OR v.category = 'visitor')`),
    overstays: db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE type = 'overstay' AND created_at >= ? AND created_at < ?"),
    manualOpens: db.prepare("SELECT COUNT(*) AS n FROM gate_commands WHERE trigger = 'manual' AND created_at >= ? AND created_at < ?"),
    // Day of week (0 = Monday) and hour, India time. 1970-01-01 was a Thursday (3 from Monday).
    heatmap: db.prepare(`
      SELECT CAST(((received_at + ${IST_OFFSET}) / 86400 + 3) % 7 AS INTEGER) AS weekday,
             CAST(((received_at + ${IST_OFFSET}) % 86400) / 3600 AS INTEGER) AS hour,
             COUNT(*) AS n
      FROM events WHERE received_at >= ? AND received_at < ? GROUP BY weekday, hour`),
    daily: db.prepare(`
      SELECT CAST((received_at - ?) / 86400 AS INTEGER) AS day, COUNT(*) AS n
      FROM events WHERE received_at >= ? AND received_at < ? GROUP BY day`),
    // Plates read often but not in the registry: regular visitors who should be registered
    // or given a pass, or a car someone should look at.
    frequent: db.prepare(`
      SELECT e.plate, COUNT(*) AS reads, MIN(e.received_at) AS first_seen, MAX(e.received_at) AS last_seen,
             EXISTS (SELECT 1 FROM passes p WHERE p.plate = e.plate AND p.cancelled_at IS NULL
                     AND p.valid_from <= ? AND p.valid_until >= ?
                     AND (p.uses_allowed IS NULL OR p.uses_count < p.uses_allowed)) AS has_pass
      FROM events e
      WHERE e.received_at >= ? AND e.received_at < ?
        AND NOT EXISTS (SELECT 1 FROM vehicles v WHERE v.plate = e.plate)
      GROUP BY e.plate HAVING COUNT(*) >= ${FREQUENT_MIN_READS}
      ORDER BY reads DESC, last_seen DESC, e.plate LIMIT ${FREQUENT_LIMIT}`),
    devices: db.prepare(`
      SELECT d.id, d.name, d.adapter_type, d.direction, d.enabled, d.last_seen_at,
             COUNT(e.id) AS reads, AVG(e.confidence) AS average_confidence,
             COALESCE(SUM(e.confidence < ?), 0) AS low_confidence
      FROM devices d
      LEFT JOIN events e ON e.device_id = d.id AND e.received_at >= ? AND e.received_at < ?
      GROUP BY d.id ORDER BY d.name, d.id`),
    // The shift summary.
    shiftCounts: db.prepare(`
      SELECT COUNT(*) AS reads,
             COALESCE(SUM(direction = 'IN'), 0) AS entries, COALESCE(SUM(direction = 'OUT'), 0) AS exits,
             COALESCE(SUM(decision = 'allowed'), 0) AS allowed, COALESCE(SUM(decision = 'blocked'), 0) AS blocked,
             COALESCE(SUM(decision = 'expired'), 0) AS expired, COALESCE(SUM(decision = 'review'), 0) AS review,
             COALESCE(SUM(decision = 'unknown'), 0) AS unknown,
             COALESCE(SUM(decision IN ('review', 'unknown', 'expired') AND resolved_action IS NULL), 0) AS unresolved
      FROM events WHERE received_at >= ? AND received_at < ?`),
    shiftDecisions: db.prepare(`
      SELECT u.username, COALESCE(SUM(e.resolved_action = 'approve'), 0) AS approved,
             COALESCE(SUM(e.resolved_action = 'deny'), 0) AS denied
      FROM events e LEFT JOIN users u ON u.id = e.resolved_by
      WHERE e.resolved_at >= ? AND e.resolved_at < ? GROUP BY e.resolved_by ORDER BY u.username`),
    shiftManualOpens: db.prepare(`
      SELECT g.id, g.created_at AS at, d.name AS device_name, g.reason, u.username
      FROM gate_commands g JOIN devices d ON d.id = g.device_id LEFT JOIN users u ON u.id = g.user_id
      WHERE g.trigger = 'manual' AND g.created_at >= ? AND g.created_at < ? ORDER BY g.created_at, g.id`),
    shiftNotes: db.prepare(`
      SELECT n.id, n.created_at AS at, n.event_id, e.plate, n.text, u.username
      FROM event_notes n JOIN events e ON e.id = n.event_id LEFT JOIN users u ON u.id = n.user_id
      WHERE n.created_at >= ? AND n.created_at < ? ORDER BY n.created_at, n.id`),
    shiftAlerts: db.prepare(`
      SELECT a.id, a.created_at AS at, a.type, a.plate, a.message, a.ack_at, u.username AS ack_by_name
      FROM alerts a LEFT JOIN users u ON u.id = a.ack_by
      WHERE a.created_at >= ? AND a.created_at < ? ORDER BY a.created_at, a.id`),
  };
  const values = (statement, ...params) => statement.all(...params).map((row) => row.seconds);
  const plain = (rows) => rows.map((row) => ({ ...row }));

  return {
    /**
     * Everything for the Reports page.
     * @param {{ start: number, end: number, from: string, to: string, days: number }} range
     * @param {{ now: number, confAuto: number }} options
     */
    range(range, { now, confAuto }) {
      const { start, end } = range;
      const reads = sql.reads.get(start, end);
      const heatmap = WEEKDAYS.map(() => new Array(24).fill(0));
      for (const { weekday, hour, n } of sql.heatmap.all(start, end)) heatmap[weekday][hour] = n;
      const daily = Array.from({ length: range.days }, (_, i) => ({ day: istDay(start + i * DAY_SECONDS), reads: 0 }));
      for (const { day, n } of sql.daily.all(start, start, end)) daily[day].reads = n;

      const devices = sql.devices.all(confAuto, start, end).map((row) => {
        const lowShare = row.reads ? row.low_confidence / row.reads : 0;
        // The simulator's confidence is whatever the guard set; only cameras get the hint.
        const warn = row.adapter_type !== 'manual' && row.reads >= LOW_CONFIDENCE_MIN_READS && lowShare > LOW_CONFIDENCE_WARN;
        return {
          ...row,
          enabled: row.enabled === 1,
          average_confidence: row.average_confidence === null ? null : Math.round(row.average_confidence * 10) / 10,
          low_share: Math.round(lowShare * 1000) / 1000,
          warning: warn ? `${row.name}: ${Math.round(lowShare * 100)}% low-confidence reads, check angle or lens` : null,
        };
      });

      return {
        range,
        generatedAt: now,
        confAuto,
        cards: {
          reads: reads.reads,
          uniquePlates: reads.plates,
          automated: reads.automated,
          automationRate: reads.reads ? Math.round((reads.automated / reads.reads) * 1000) / 1000 : null,
          medianResolveSeconds: median(values(sql.resolveTimes, start, end)),
          medianVisitorStaySeconds: median(values(sql.visitorStays, start, end)),
          overstays: sql.overstays.get(start, end).n,
          manualOpens: sql.manualOpens.get(start, end).n,
        },
        heatmap: { weekdays: WEEKDAYS, counts: heatmap },
        daily,
        frequentUnregistered: plain(sql.frequent.all(now, now, start, end)).map((row) => ({ ...row, has_pass: row.has_pass === 1 })),
        devices,
      };
    },

    /** The handover summary of one shift. */
    shift(date, shiftId, { now }) {
      const shift = SHIFTS[shiftId];
      const day = istDayStart(date);
      const start = day + shift.from * HOUR;
      const end = day + shift.to * HOUR;
      return {
        date,
        shift: { id: shiftId, label: shift.label, start, end, endsInFuture: end > now },
        generatedAt: now,
        counts: { ...sql.shiftCounts.get(start, end) },
        decisions: plain(sql.shiftDecisions.all(start, end)),
        manualOpens: plain(sql.shiftManualOpens.all(start, end)),
        notes: plain(sql.shiftNotes.all(start, end)),
        alerts: plain(sql.shiftAlerts.all(start, end)),
      };
    },
  };
}
