// Overstay watch: every 60 s, compare who is inside with the limits and raise an alert for
// each stay that has gone over (once per stay).
//   visitor   (a registered visitor, or any unregistered car let in): visitorMaxMinutes,
//             and also the end of the visitor's pass (valid_until), whichever comes first
//   delivery: deliveryMaxMinutes
//   residents and staff: no limit
// The clock is injected, so tests can move time on and call check() directly.
import { nowSeconds } from '../db.js';
import { staticSettings } from '../settings.js';
import { istDateTime } from '../routes/query.js';
import { ALERT_TYPES } from '../alerts.js';

/** "4 h 5 min", "35 min". */
export function formatDuration(seconds) {
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes} min`;
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/** Category for the limits: an unregistered car someone let in counts as a visitor. */
export const stayCategory = (category) => category ?? 'visitor';

// SQL for a stay (presence p, vehicles v, passes ps): a car on a delivery pass is a delivery,
// any other pass a visitor; the pass's end works like a registered visitor's valid_until.
export const STAY_CATEGORY = "COALESCE(v.category, CASE WHEN ps.type = 'delivery' THEN 'delivery' END)";
export const STAY_UNTIL = 'COALESCE(v.valid_until, ps.valid_until)';

/**
 * When a stay goes over its limit (epoch seconds), and why; null when it has no limit.
 * @param {{ category: string|null, entered_at: number, valid_until: number|null }} stay
 */
export function overstayLimit(stay, { visitorMaxMinutes, deliveryMaxMinutes }) {
  const category = stayCategory(stay.category);
  if (category === 'delivery') {
    return { at: stay.entered_at + deliveryMaxMinutes * 60, why: 'time', limit: deliveryMaxMinutes * 60 };
  }
  if (category !== 'visitor') return null;
  const byTime = stay.entered_at + visitorMaxMinutes * 60;
  if (stay.valid_until !== null && stay.valid_until < byTime) return { at: stay.valid_until, why: 'pass', limit: null };
  return { at: byTime, why: 'time', limit: visitorMaxMinutes * 60 };
}

/** The two overstay limits, as they are set right now. */
export const limitsFrom = (settings) => ({
  visitorMaxMinutes: settings.get('visitorMaxMinutes'),
  deliveryMaxMinutes: settings.get('deliveryMaxMinutes'),
});

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {ReturnType<import('../alerts.js').createAlerts>} deps.alerts
 * @param {() => number} [deps.now]
 * @param {{ get: (key: string) => any }} [deps.settings]  live settings: the limits are read on every check
 * @param {number} [deps.intervalMs]
 */
export function createOverstayWatch({ db, alerts, now = nowSeconds, intervalMs = 60_000, settings = staticSettings() }) {
  const inside = db.prepare(`
    SELECT p.plate, p.entered_event_id, p.entered_at, ${STAY_CATEGORY} AS category, ${STAY_UNTIL} AS valid_until
    FROM presence p LEFT JOIN vehicles v ON v.id = p.vehicle_id LEFT JOIN passes ps ON ps.id = p.pass_id`);
  let timer = null;

  /** Raise an alert for every stay over its limit that has none yet. Returns the new alerts. */
  function check() {
    const time = now();
    const raised = [];
    const limits = limitsFrom(settings);
    for (const stay of inside.all()) {
      const limit = overstayLimit(stay, limits);
      if (!limit || time < limit.at) continue;
      if (alerts.overstayRaisedSince(stay.plate, stay.entered_at)) continue;
      const who = stayCategory(stay.category) === 'delivery' ? 'Delivery' : 'Visitor';
      // The entry time, not "inside for N min": the check runs once a minute, so a rounded
      // stay would often read the same as the limit ("inside for 1 min (limit 1 min)").
      const message = limit.why === 'pass'
        ? `${who} ${stay.plate} is still inside; the pass ended at ${istDateTime(stay.valid_until).slice(0, 16)}`
        : `${who} ${stay.plate} has been inside longer than the ${formatDuration(limit.limit)} limit (entered ${istDateTime(stay.entered_at).slice(0, 16)})`;
      raised.push(alerts.raise({ type: ALERT_TYPES.OVERSTAY, plate: stay.plate, eventId: stay.entered_event_id, message }));
    }
    return raised;
  }

  return {
    check,
    start() {
      check();
      timer = setInterval(check, intervalMs);
      timer.unref(); // the watch must not keep the process (or a test run) alive
    },
    stop() {
      clearInterval(timer);
    },
  };
}
