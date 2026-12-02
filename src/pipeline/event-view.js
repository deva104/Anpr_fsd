// The shape of an event as browsers see it: the event row plus the device name, the
// matched vehicle's owner details and who resolved it. Shared by WebSocket broadcasts and
// the events API so both always send the same fields. `meta` is left out: it is raw debug
// data, up to 8 KB.

export const EVENT_VIEW_SELECT = `
SELECT e.id, e.device_id, d.name AS device_name, e.external_id,
       e.plate_raw, e.plate, e.confidence, e.captured_at, e.received_at, e.direction,
       e.decision, e.reason, e.vehicle_id,
       v.plate AS vehicle_plate, v.owner_name, v.flat, v.category AS vehicle_category,
       e.pass_id, ps.plate AS pass_plate, ps.visitor_name AS pass_visitor, ps.host_flat AS pass_flat, ps.type AS pass_type,
       e.image_full, e.image_plate, e.source_user_id,
       e.resolved_action, e.resolved_by, ru.username AS resolved_by_name, e.resolved_at
FROM events e
JOIN devices d ON d.id = e.device_id
LEFT JOIN vehicles v ON v.id = e.vehicle_id
LEFT JOIN passes ps ON ps.id = e.pass_id
LEFT JOIN users ru ON ru.id = e.resolved_by`;

/**
 * Add each event's guard notes (oldest first) as event.notes, with one query for all of
 * them. Returns new objects; the rows passed in are not changed.
 */
export function attachNotes(db, events) {
  if (events.length === 0) return [];
  const ids = events.map((event) => event.id);
  const rows = db.prepare(`
    SELECT n.id, n.event_id, n.text, n.created_at, n.user_id, u.username
    FROM event_notes n LEFT JOIN users u ON u.id = n.user_id
    WHERE n.event_id IN (${ids.map(() => '?').join(', ')})
    ORDER BY n.created_at, n.id`).all(...ids);
  const byEvent = new Map(ids.map((id) => [id, []]));
  for (const { event_id: eventId, ...note } of rows) byEvent.get(eventId).push(note);
  return events.map((event) => ({ ...event, notes: byEvent.get(event.id) }));
}

export function getEventView(db, id) {
  const row = db.prepare(`${EVENT_VIEW_SELECT} WHERE e.id = ?`).get(id);
  return row ? attachNotes(db, [row])[0] : null;
}
