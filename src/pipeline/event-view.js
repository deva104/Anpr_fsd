// The shape of an event as browsers see it: the event row plus the device name, the
// matched vehicle's owner details and who resolved it. Shared by WebSocket broadcasts and
// the events API so both always send the same fields. `meta` is left out: it is raw debug
// data, up to 8 KB.

export const EVENT_VIEW_SELECT = `
SELECT e.id, e.device_id, d.name AS device_name, e.external_id,
       e.plate_raw, e.plate, e.confidence, e.captured_at, e.received_at, e.direction,
       e.decision, e.reason, e.vehicle_id,
       v.plate AS vehicle_plate, v.owner_name, v.flat, v.category AS vehicle_category,
       e.image_full, e.image_plate, e.source_user_id,
       e.resolved_action, e.resolved_by, ru.username AS resolved_by_name, e.resolved_at
FROM events e
JOIN devices d ON d.id = e.device_id
LEFT JOIN vehicles v ON v.id = e.vehicle_id
LEFT JOIN users ru ON ru.id = e.resolved_by`;

export function getEventView(db, id) {
  return db.prepare(`${EVENT_VIEW_SELECT} WHERE e.id = ?`).get(id) ?? null;
}
