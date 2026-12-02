// Who is inside now (presence) and each stay from entry to exit (visits).
//
// A read changes presence only when the gate opened for it: automatically (allowed, or an
// exit let out by the exit rules) or because a guard approved it.
//   IN:  the plate is now inside. If it was inside already (it left unseen, e.g. through a
//        lane without a camera), the old stay is closed with no exit and the new read's meta
//        notes "re-entry without exit".
//   OUT: the plate is no longer inside and the stay becomes a visit with its duration. An
//        exit with no recorded entry still makes a visit, with entered_at NULL.
// Every call runs inside the caller's transaction, together with the event it belongs to.

export const REENTRY_NOTE = 're-entry without exit';

/** @param {{ db: import('node:sqlite').DatabaseSync }} deps */
export function createPresence({ db }) {
  const sql = {
    get: db.prepare('SELECT plate, vehicle_id, pass_id, entered_event_id, entered_at, device_id FROM presence WHERE plate = ?'),
    upsert: db.prepare(`
      INSERT INTO presence (plate, vehicle_id, pass_id, entered_event_id, entered_at, device_id) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (plate) DO UPDATE SET vehicle_id = excluded.vehicle_id, pass_id = excluded.pass_id,
                                        entered_event_id = excluded.entered_event_id,
                                        entered_at = excluded.entered_at, device_id = excluded.device_id`),
    remove: db.prepare('DELETE FROM presence WHERE plate = ?'),
    visit: db.prepare(`
      INSERT INTO visits (plate, vehicle_id, entry_event_id, exit_event_id, entered_at, exited_at, duration_s)
      VALUES (?, ?, ?, ?, ?, ?, ?)`),
  };

  return {
    /** The plate's current stay, or null. */
    get: (plate) => sql.get.get(plate) ?? null,
    isInside: (plate) => sql.get.get(plate) !== undefined,

    /**
     * Record a read the gate opened for.
     * @param {{ eventId: number, plate: string, vehicleId: number|null, passId?: number|null,
     *           direction: 'IN'|'OUT', at: number, deviceId: number }} read
     *        passId: the visitor pass it came in on (Phase 15), for the overstay check
     * @returns {{ change: 'entered'|'reentered'|'left'|'left_without_entry' }}
     */
    record({ eventId, plate, vehicleId, passId = null, direction, at, deviceId }) {
      const inside = sql.get.get(plate);
      if (direction === 'IN') {
        if (inside) sql.visit.run(plate, inside.vehicle_id, inside.entered_event_id, null, inside.entered_at, null, null);
        sql.upsert.run(plate, vehicleId, passId, eventId, at, deviceId);
        return { change: inside ? 'reentered' : 'entered' };
      }
      sql.remove.run(plate);
      sql.visit.run(plate, vehicleId ?? inside?.vehicle_id ?? null, inside?.entered_event_id ?? null, eventId,
        inside?.entered_at ?? null, at, inside ? at - inside.entered_at : null);
      return { change: inside ? 'left' : 'left_without_entry' };
    },
  };
}

/** The event's stored meta with a presence note added (meta is JSON text, or null). */
export function metaWithPresenceNote(metaText, note) {
  let meta = null;
  try {
    meta = metaText === null ? null : JSON.parse(metaText);
  } catch {
    meta = null;
  }
  const merged = meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...meta, presence: note } : { payload: meta, presence: note };
  return JSON.stringify(merged);
}
