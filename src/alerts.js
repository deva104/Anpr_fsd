// Alerts for the guards: a car overstaying, or a blocked vehicle let out by an exit lane.
// An alert stays open until a guard acknowledges it. New ones are broadcast as alert:new,
// acknowledgements as alert:ack, so every open Live Gate shows the same list.
import { nowSeconds } from './db.js';

export const ALERT_TYPES = Object.freeze({ OVERSTAY: 'overstay', BLOCKED_EXIT: 'blocked_exit' });

const COLUMNS = `a.id, a.type, a.plate, a.event_id, a.message, a.created_at, a.ack_by, u.username AS ack_by_name, a.ack_at`;

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {(type: string, data: object) => void} [deps.broadcast]
 * @param {() => number} [deps.now]
 */
export function createAlerts({ db, broadcast = () => {}, now = nowSeconds }) {
  const sql = {
    insert: db.prepare('INSERT INTO alerts (type, plate, event_id, message, created_at) VALUES (?, ?, ?, ?, ?)'),
    byId: db.prepare(`SELECT ${COLUMNS} FROM alerts a LEFT JOIN users u ON u.id = a.ack_by WHERE a.id = ?`),
    open: db.prepare(`SELECT ${COLUMNS} FROM alerts a LEFT JOIN users u ON u.id = a.ack_by WHERE a.ack_at IS NULL ORDER BY a.created_at, a.id`),
    recent: db.prepare(`SELECT ${COLUMNS} FROM alerts a LEFT JOIN users u ON u.id = a.ack_by ORDER BY a.id DESC LIMIT ?`),
    ack: db.prepare('UPDATE alerts SET ack_by = ?, ack_at = ? WHERE id = ? AND ack_at IS NULL'),
    // One overstay alert per stay: a stay is the plate plus the time it came in.
    overstayRaised: db.prepare("SELECT 1 FROM alerts WHERE type = 'overstay' AND plate = ? AND created_at >= ?"),
  };
  const view = (id) => ({ ...sql.byId.get(id) });

  return {
    /**
     * Store an alert. Inside a transaction, pass { announce: false } and call announce()
     * after the commit, so browsers never hear about a row that was rolled back.
     */
    raise({ type, plate, eventId = null, message }, { announce = true } = {}) {
      const id = Number(sql.insert.run(type, plate, eventId, message, now()).lastInsertRowid);
      const alert = view(id);
      if (announce) broadcast('alert:new', alert);
      return alert;
    },
    announce(alert) {
      broadcast('alert:new', alert);
    },

    get: (id) => (sql.byId.get(id) ? view(id) : null),
    open: () => sql.open.all().map((row) => ({ ...row })),
    recent: (limit) => sql.recent.all(limit).map((row) => ({ ...row })),
    overstayRaisedSince: (plate, enteredAt) => sql.overstayRaised.get(plate, enteredAt) !== undefined,

    /** Mark an alert as handled. Returns the alert, or null if it was already acknowledged. */
    acknowledge(id, userId) {
      if (sql.ack.run(userId, now(), id).changes === 0) return null;
      const alert = view(id);
      broadcast('alert:ack', alert);
      return alert;
    },
  };
}
