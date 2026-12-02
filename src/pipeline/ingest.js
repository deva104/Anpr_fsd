// The ingest pipeline: every plate read, from the simulator or a camera, goes through here.
// After an adapter has turned its request into a PlateEvent (step 2), nothing below knows
// or cares where the read came from. Step numbers match the diagram in CLAUDE.md.
//
// ingest() is synchronous from start to finish (node:sqlite and the snapshot writes are
// sync). Two reads therefore can never interleave: the dedupe and debounce checks always
// see every earlier event, with no transaction or lock needed.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import config from '../config.js';
import { nowSeconds, transaction } from '../db.js';
import { checkPlateRead, normalizeConfidence, normalizeDirection } from './normalize.js';
import { decide } from './decide.js';
import { applyExitPolicy } from './exit-policy.js';
import { createPresence, metaWithPresenceNote, REENTRY_NOTE } from './presence.js';
import { ALERT_TYPES, createAlerts } from '../alerts.js';
import { staticSettings } from '../settings.js';
import { createPasses } from '../passes.js';
import { DeviceAuthError, ValidationError } from './errors.js';
import { attachNotes, EVENT_VIEW_SELECT } from './event-view.js';

const META_MAX_BYTES = 8 * 1024;
const EXTERNAL_ID_MAX_LENGTH = 128;
const IMAGE_KINDS = new Set(['full', 'plate']);

/**
 * Build the ingest function around its dependencies, so tests can pass an in-memory
 * database, a fake clock and a broadcast spy.
 *
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {{ command: Function }} deps.gate          from createGate()
 * @param {(type: string, data: object) => void} [deps.broadcast]
 * @param {() => number} [deps.now]                  server clock, epoch seconds
 * @param {(message: string) => void} [deps.log]
 * @param {ReturnType<import('./presence.js').createPresence>} deps.presence   who is inside
 * @param {ReturnType<import('../alerts.js').createAlerts>} deps.alerts        guard alerts
 * @param {ReturnType<import('../passes.js').createPasses>} [deps.passes]      visitor passes
 * @param {{ get: (key: string) => any }} [deps.settings]  live settings (confAuto, debounceSeconds,
 *        exitPolicy), read on every call so a change on the Settings page applies to the next read.
 *        Without it, the three values below (or their .env defaults) are fixed.
 * @param {number} [deps.debounceSeconds]
 * @param {number} [deps.confAuto]
 * @param {string} [deps.exitPolicy]                 'open_all' or 'same_as_entry'
 * @returns {(event: object) => { status: 'ok'|'duplicate'|'debounced', eventId: number, decision?: string, reason?: string }}
 */
export function createIngest({
  db,
  gate,
  broadcast = () => {},
  now = nowSeconds,
  log = console.warn,
  snapshotDir = config.snapshotDir,
  debounceSeconds,
  confAuto,
  exitPolicy,
  settings = staticSettings({ debounceSeconds, confAuto, exitPolicy }),
  // Both only wrap the database, so separate instances (the default) behave the same.
  presence = createPresence({ db }),
  alerts = createAlerts({ db, broadcast, now }),
  passes = createPasses({ db, broadcast, now }),
}) {
  // Prepared once; the closure keeps them for every call.
  const sql = {
    device: db.prepare('SELECT id, name, direction, enabled FROM devices WHERE id = ?'),
    touchDevice: db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?'),
    byExternalId: db.prepare('SELECT id, decision FROM events WHERE device_id = ? AND external_id = ?'),
    latestSamePlate: db.prepare(`
      SELECT id, confidence, decision, resolved_action FROM events
      WHERE device_id = ? AND plate = ? AND received_at >= ?
      ORDER BY received_at DESC, id DESC LIMIT 1`),
    // Only plates within one character of the read's length can be an exact match or one
    // edit away. A housing-society registry is small, so this is cheap without an index.
    candidates: db.prepare(`
      SELECT id, plate, category, status, valid_from, valid_until FROM vehicles
      WHERE length(plate) BETWEEN ? AND ?`),
    insertEvent: db.prepare(`
      INSERT INTO events (device_id, external_id, plate_raw, plate, confidence, captured_at, received_at,
                          direction, decision, reason, vehicle_id, pass_id, source_user_id, meta)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    setImages: db.prepare('UPDATE events SET image_full = ?, image_plate = ? WHERE id = ?'),
    improveEvent: db.prepare(`
      UPDATE events SET plate_raw = ?, confidence = ?, decision = ?, reason = ?, vehicle_id = ?, pass_id = ?
      WHERE id = ?`),
    view: db.prepare(`${EVENT_VIEW_SELECT} WHERE e.id = ?`),
  };
  // An event as browsers see it, notes included (a repeat read can update a noted event).
  const viewOf = (id) => attachNotes(db, [sql.view.get(id)])[0];


  // Step 1: the adapter already authenticated the request; this also covers a device that
  // was disabled since, or a manual entry naming a device id that does not exist.
  function requireDevice(deviceId) {
    const device = Number.isInteger(deviceId) ? sql.device.get(deviceId) : undefined;
    if (!device || !device.enabled) {
      log(`[ingest] rejected read from ${device ? 'disabled' : 'unknown'} device ${String(deviceId)}`);
      throw new DeviceAuthError();
    }
    return device;
  }

  // Step 6: the entry rules (decide.js), then the exit rules for an OUT lane, which need to
  // know whether the plate's entry was recorded.
  function decideFor(read, at) {
    const [shortest, longest] = [read.plate.length - 1, read.plate.length + 1];
    const vehicles = sql.candidates.all(shortest, longest);
    const passList = passes.forDecision(at, shortest, longest);
    const verdict = decide(
      { plate: read.plate, confidence: read.confidence, now: at, direction: read.direction },
      vehicles, { confAuto: settings.get('confAuto') }, passList,
    );
    const inside = presence.isInside(read.plate);
    return { ...applyExitPolicy(verdict, { direction: read.direction, inside, plate: read.plate, policy: settings.get('exitPolicy') }), inside };
  }

  /**
   * The gate opened for this read: update who is inside, count the use of a visitor pass on
   * the way in, and for a blocked car let out of an exit lane, store an alert. Runs inside the
   * event's transaction; returns what to announce after the commit.
   * @returns {{ alert: object|null, usedPass: number|null }}
   */
  function admit(eventId, read, outcome, at, deviceId) {
    let usedPass = null;
    if (outcome.gateAction === 'open') {
      presence.record({
        eventId, plate: read.plate, vehicleId: outcome.vehicleId, passId: outcome.passId ?? null, direction: read.direction, at, deviceId,
      });
      if (read.direction === 'IN' && outcome.passId && passes.use(outcome.passId)) usedPass = outcome.passId;
    }
    const alert = outcome.alert
      ? alerts.raise({ type: ALERT_TYPES.BLOCKED_EXIT, plate: read.plate, eventId, message: outcome.alert }, { announce: false })
      : null;
    return { alert, usedPass };
  }

  /** After the commit: tell every browser about a new alert or a pass that was used. */
  function announce({ alert, usedPass }) {
    if (alert) alerts.announce(alert);
    if (usedPass) passes.announce(usedPass);
  }

  // A camera may resend an event it thinks failed. Its own event id catches that; without
  // one, the capture time is the next best fingerprint. With neither, only debounce applies.
  function dedupeKey(deviceId, read) {
    if (read.externalId) return read.externalId;
    if (read.capturedAt === null) return null;
    const hash = createHash('sha1').update(`${deviceId}|${read.plate}|${read.capturedAt}`).digest('hex');
    return `sha1:${hash}`;
  }

  function runGate(eventId, deviceId, action) {
    if (action) gate.command({ eventId, deviceId, action, trigger: 'auto' });
  }

  // Step 5: the same car seen again within the window is not a new arrival. Keep the best
  // read of it: a clearer frame (higher confidence) replaces the plate text and re-decides.
  function debounce(existing, read, receivedAt, deviceId) {
    const unchanged = { status: 'debounced', eventId: existing.id, decision: existing.decision };
    // Once a guard has resolved the event, a later camera frame must not overrule them.
    if (read.confidence <= existing.confidence || existing.resolved_action !== null) return unchanged;

    const verdict = decideFor(read, receivedAt);
    const changed = verdict.decision !== existing.decision;
    const admitted = transaction(db, () => {
      sql.improveEvent.run(read.plateRaw, read.confidence, verdict.decision, verdict.reason, verdict.vehicleId,
        verdict.passId ?? null, existing.id);
      // Presence moves only when the better read changes what the gate does.
      return changed ? admit(existing.id, read, verdict, receivedAt, deviceId) : { alert: null, usedPass: null };
    });
    broadcast('event:updated', viewOf(existing.id));
    announce(admitted);
    // In practice this is "review (low confidence)" becoming "allowed": the car is still at
    // the barrier, so open it rather than make it wait for a guard.
    if (changed) runGate(existing.id, deviceId, verdict.gateAction);
    return { status: 'debounced', eventId: existing.id, decision: verdict.decision, reason: verdict.reason };
  }

  // Step 7: images get server-chosen names, and the type comes from the file's own bytes,
  // never from the name or MIME type the sender claimed.
  function saveImages(eventId, images) {
    const saved = { full: null, plate: null };
    for (const { kind, buffer } of images) {
      if (saved[kind]) continue; // first image of each kind wins
      const extension = imageExtension(buffer);
      if (!extension) {
        log(`[ingest] event ${eventId}: ignored ${kind} image, not a JPEG or PNG`);
        continue;
      }
      const name = `${eventId}_${kind}.${extension}`;
      try {
        mkdirSync(snapshotDir, { recursive: true });
        writeFileSync(join(snapshotDir, name), buffer);
        saved[kind] = name;
      } catch (err) {
        // A full disk must not stop the gate from working; the event is kept without the image.
        log(`[ingest] event ${eventId}: could not save ${kind} image: ${err.message}`);
      }
    }
    if (saved.full || saved.plate) sql.setImages.run(saved.full, saved.plate, eventId);
  }

  return function ingest(plateEvent) {
    const receivedAt = now(); // server time is the truth; the camera's clock is only stored
    const device = requireDevice(plateEvent.deviceId);
    sql.touchDevice.run(receivedAt, device.id);

    const read = normalizeEvent(plateEvent, device);                                // step 3

    const key = dedupeKey(device.id, read);                                         // step 4
    if (key) {
      const duplicate = sql.byExternalId.get(device.id, key);
      if (duplicate) return { status: 'duplicate', eventId: duplicate.id, decision: duplicate.decision };
    }

    const debounceFor = settings.get('debounceSeconds');
    if (debounceFor > 0) {                                                          // step 5
      const recent = sql.latestSamePlate.get(device.id, read.plate, receivedAt - debounceFor);
      if (recent) return debounce(recent, read, receivedAt, device.id);
    }

    const verdict = decideFor(read, receivedAt);                                    // step 6
    // A car let in while already "inside" left unseen: say so on the new read.
    const meta = read.direction === 'IN' && verdict.gateAction === 'open' && verdict.inside
      ? metaWithPresenceNote(read.meta, REENTRY_NOTE)
      : read.meta;

    const { eventId, admitted } = transaction(db, () => {                           // step 7
      const id = Number(sql.insertEvent.run(
        device.id, key, read.plateRaw, read.plate, read.confidence, read.capturedAt, receivedAt,
        read.direction, verdict.decision, verdict.reason, verdict.vehicleId, verdict.passId ?? null, read.sourceUserId, meta,
      ).lastInsertRowid);
      saveImages(id, read.images);
      return { eventId: id, admitted: admit(id, read, verdict, receivedAt, device.id) };
    });

    broadcast('event:new', viewOf(eventId));                                        // step 8
    announce(admitted);
    runGate(eventId, device.id, verdict.gateAction);                                // step 9
    return { status: 'ok', eventId, decision: verdict.decision, reason: verdict.reason };
  };
}

/** Check and clean every PlateEvent field. Throws ValidationError on anything unusable. */
function normalizeEvent(event, device) {
  return {
    plateRaw: event.plateRaw,
    plate: checkPlateRead(event.plateRaw),
    confidence: normalizeConfidence(event.confidence),
    direction: normalizeDirection(event.direction) ?? device.direction,
    externalId: normalizeExternalId(event.externalId),
    capturedAt: normalizeCapturedAt(event.capturedAt),
    sourceUserId: normalizeUserId(event.sourceUserId),
    images: normalizeImages(event.images),
    meta: metaText(event.meta),
  };
}

function normalizeExternalId(value) {
  if (value === null || value === undefined) return null;
  const id = typeof value === 'number' ? String(value) : value;
  if (typeof id !== 'string') throw new ValidationError('eventId must be text');
  const trimmed = id.trim();
  if (trimmed.length > EXTERNAL_ID_MAX_LENGTH) throw new ValidationError(`eventId is longer than ${EXTERNAL_ID_MAX_LENGTH} characters`);
  return trimmed || null;
}

// Adapters convert ISO text and milliseconds; by here it must already be epoch seconds.
function normalizeCapturedAt(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ValidationError('capturedAt must be epoch seconds');
  }
  return Math.floor(value);
}

function normalizeUserId(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value)) throw new ValidationError('sourceUserId must be a user id');
  return value;
}

function normalizeImages(images) {
  if (images === null || images === undefined) return [];
  if (!Array.isArray(images)) throw new ValidationError('images must be a list');
  for (const image of images) {
    if (!IMAGE_KINDS.has(image?.kind)) throw new ValidationError('image kind must be "full" or "plate"');
    if (!(image.buffer instanceof Uint8Array)) throw new ValidationError('image data must be binary');
  }
  return images;
}

/** Raw payload kept for debugging, capped at 8 KB so one chatty camera cannot bloat the database. */
function metaText(meta) {
  if (meta === null || meta === undefined) return null;
  let text;
  try {
    text = JSON.stringify(meta);
  } catch {
    return JSON.stringify({ unreadable: true });
  }
  if (text === undefined) return null;
  const bytes = Buffer.byteLength(text);
  if (bytes <= META_MAX_BYTES) return text;
  // 1000 characters is at most 6000 bytes even if every one becomes a \uXXXX escape,
  // which leaves room for the wrapper and stays under the cap.
  return JSON.stringify({ truncated: true, bytes, preview: text.slice(0, 1000) });
}

/** 'jpg' or 'png' from the file signature, otherwise null. */
function imageExtension(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buffer.length >= png.length && png.every((byte, i) => buffer[i] === byte)) return 'png';
  return null;
}
