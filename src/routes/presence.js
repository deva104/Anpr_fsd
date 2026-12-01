// GET /api/presence      (logged in)  who is inside now, longest stay first
// GET /api/alerts?all=   (logged in)  open alerts (or, with all=1, the latest 50)
// PATCH /api/alerts/:id/ack (logged in) a guard has handled it; audited, broadcast
import express from 'express';
import config from '../config.js';
import { requireLogin } from '../auth.js';
import { AUDIT } from '../audit.js';
import { nowSeconds } from '../db.js';
import { overstayLimit, stayCategory } from '../pipeline/overstay.js';
import { queryInt } from './query.js';

const RECENT_ALERTS = 50;

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {ReturnType<import('../alerts.js').createAlerts>} deps.alerts
 * @param {{ write: Function }} deps.audit
 * @param {() => number} [deps.now]
 * @param {{ visitorMaxMinutes: number, deliveryMaxMinutes: number, visitorSlots: number }} [deps.limits]
 */
export function createPresenceRouter({
  db, alerts, audit, now = nowSeconds,
  limits = { visitorMaxMinutes: config.visitorMaxMinutes, deliveryMaxMinutes: config.deliveryMaxMinutes, visitorSlots: config.visitorSlots },
}) {
  const router = express.Router();
  const inside = db.prepare(`
    SELECT p.plate, p.vehicle_id, p.entered_event_id, p.entered_at, d.name AS device_name,
           v.owner_name, v.flat, v.category, v.valid_until
    FROM presence p
    JOIN devices d ON d.id = p.device_id
    LEFT JOIN vehicles v ON v.id = p.vehicle_id
    ORDER BY p.entered_at, p.plate`);

  router.get('/presence', requireLogin, (req, res) => {
    const time = now();
    const items = inside.all().map((row) => {
      const limit = overstayLimit(row, limits);
      return {
        ...row,
        stay_category: stayCategory(row.category),
        limit_at: limit?.at ?? null,
        overstay: limit ? time >= limit.at : false,
        overstay_why: limit && time >= limit.at ? limit.why : null,
      };
    });
    const visitors = items.filter((item) => item.stay_category === 'visitor').length;
    res.json({ now: time, items, summary: { total: items.length, visitors, visitorSlots: limits.visitorSlots } });
  });

  router.get('/alerts', requireLogin, (req, res) => {
    const all = req.query.all === '1';
    res.json({ items: all ? alerts.recent(RECENT_ALERTS) : alerts.open() });
  });

  router.patch('/alerts/:id/ack', requireLogin, (req, res) => {
    const id = queryInt(req.params.id, null, 1, Number.MAX_SAFE_INTEGER);
    const existing = id === null ? null : alerts.get(id);
    if (!existing) return res.status(404).json({ error: 'alert not found' });
    const alert = alerts.acknowledge(id, req.user.id);
    if (!alert) {
      return res.status(409).json({ error: `already acknowledged by ${existing.ack_by_name ?? 'another user'}`, alert: existing });
    }
    audit.write({
      userId: req.user.id, action: AUDIT.ALERT_ACK, entity: 'alert', entityId: id,
      details: { type: alert.type, plate: alert.plate, message: alert.message },
    });
    res.json({ alert });
  });

  return router;
}
