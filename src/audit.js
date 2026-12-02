// Audit log: who did what, and when. Written by the routes that change things
// (login/logout, vehicle and device changes, CSV exports, guard decisions and notes on
// events, manual gate opens, acknowledged alerts, users, passwords, sessions, settings,
// CSV imports and visitor passes).
import { nowSeconds } from './db.js';

/** Action names, so every writer uses the same spelling. */
export const AUDIT = Object.freeze({
  LOGIN: 'auth.login',
  LOGIN_FAILED: 'auth.login_failed',
  LOGOUT: 'auth.logout',
  VEHICLE_CREATE: 'vehicle.create',
  VEHICLE_UPDATE: 'vehicle.update',
  VEHICLE_DELETE: 'vehicle.delete',
  DEVICE_CREATE: 'device.create',
  DEVICE_UPDATE: 'device.update',
  DEVICE_ROTATE: 'device.rotate_token',
  EVENT_RESOLVE: 'event.resolve',
  EVENTS_EXPORT: 'events.export',
  EVENT_NOTE: 'event.note',
  GATE_MANUAL_OPEN: 'gate.manual_open',
  ALERT_ACK: 'alert.ack',
  PASSWORD_CHANGE: 'auth.password_change',
  SIGN_OUT_EVERYWHERE: 'auth.sign_out_everywhere',
  USER_CREATE: 'user.create',
  USER_DEACTIVATE: 'user.deactivate',
  USER_REACTIVATE: 'user.reactivate',
  USER_ROLE: 'user.role_change',
  USER_RESET_PASSWORD: 'user.reset_password',
  SETTINGS_UPDATE: 'settings.update',
  VEHICLE_IMPORT: 'vehicle.import',
  PASS_CREATE: 'pass.create',
  PASS_CANCEL: 'pass.cancel',
});

const DETAILS_MAX_LENGTH = 2000;

export function createAuditLog(db) {
  const insert = db.prepare(`
    INSERT INTO audit_log (user_id, action, entity, entity_id, details, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const countAll = db.prepare('SELECT COUNT(*) AS n FROM audit_log');
  const page = db.prepare(`
    SELECT a.id, a.user_id, u.username, a.action, a.entity, a.entity_id, a.details, a.created_at
    FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
    ORDER BY a.id DESC LIMIT ? OFFSET ?`);

  return {
    /**
     * @param {{ userId: number|null, action: string, entity?: string, entityId?: number,
     *           details?: object }} entry  details is stored as JSON (never passwords or tokens)
     */
    write({ userId = null, action, entity = null, entityId = null, details = null }) {
      let text = details === null ? null : JSON.stringify(details);
      if (text && text.length > DETAILS_MAX_LENGTH) text = JSON.stringify({ truncated: true });
      const id = insert.run(userId, action, entity, entityId, text, nowSeconds()).lastInsertRowid;
      return Number(id);
    },

    /** Newest first. */
    list({ pageNumber, size }) {
      const rows = page.all(size, (pageNumber - 1) * size).map((row) => ({
        ...row,
        details: row.details === null ? null : JSON.parse(row.details),
      }));
      return { items: rows, page: pageNumber, size, total: countAll.get().n };
    },
  };
}
