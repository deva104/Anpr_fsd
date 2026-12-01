// GET /api/lookup?q=   (logged in)
// The guard's quick vehicle lookup on Live Gate: type the last 4 digits seen on a plate, or
// the whole plate. Answers from the vehicle registry with:
//   exact   the plate itself
//   suffix  plates ending in what was typed ("1909" -> KA05MG1909, MH12EF0909 ...)
//   near    when there is no exact match, plates one character away ("Did you mean ...")
// Each vehicle comes with its owner, flat, phone, category, status, pass and last sighting.
import express from 'express';
import { requireLogin } from '../auth.js';
import { nowSeconds } from '../db.js';
import { levenshtein } from '../pipeline/decide.js';
import { normalizePlate } from '../pipeline/normalize.js';

const QUERY_MAX_LENGTH = 20;
const QUERY_MIN_LENGTH = 2;
const SUFFIX_LIMIT = 20;
const NEAR_MIN_LENGTH = 6; // same rule as the misread check in decide.js

/** Where the vehicle's pass stands right now. */
function passState({ valid_from: from, valid_until: until }, now) {
  if (from === null && until === null) return 'none';
  if (from !== null && now < from) return 'not_yet';
  if (until !== null && now > until) return 'expired';
  return 'valid';
}

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {() => number} [deps.now]  epoch seconds; tests pass a fake clock
 */
export function createLookupRouter({ db, now = nowSeconds }) {
  const router = express.Router();
  const COLUMNS = 'id, plate, owner_name, flat, phone, category, status, valid_from, valid_until';
  const sql = {
    exact: db.prepare(`SELECT ${COLUMNS} FROM vehicles WHERE plate = ?`),
    // A normalised plate holds only A-Z and 0-9, so it can never contain LIKE wildcards.
    endsWith: db.prepare(`SELECT ${COLUMNS} FROM vehicles WHERE plate LIKE ? AND plate != ? ORDER BY plate LIMIT ?`),
    all: db.prepare(`SELECT ${COLUMNS} FROM vehicles`),
    lastSeen: db.prepare(`
      SELECT e.received_at, e.direction, d.name AS device_name
      FROM events e JOIN devices d ON d.id = e.device_id
      WHERE e.plate = ? ORDER BY e.received_at DESC, e.id DESC LIMIT 1`),
  };

  function card(vehicle, time) {
    const seen = sql.lastSeen.get(vehicle.plate);
    return {
      ...vehicle,
      pass: passState(vehicle, time),
      last_seen_at: seen?.received_at ?? null,
      last_seen_device: seen?.device_name ?? null,
      last_seen_direction: seen?.direction ?? null,
    };
  }

  router.get('/', requireLogin, (req, res) => {
    const { q } = req.query;
    if (typeof q !== 'string' || q.length > QUERY_MAX_LENGTH) {
      return res.status(400).json({ error: `Enter one plate or part of a plate, at most ${QUERY_MAX_LENGTH} characters.`, field: 'q' });
    }
    const plate = normalizePlate(q);
    if (plate.length < QUERY_MIN_LENGTH) {
      return res.status(400).json({ error: 'Enter at least the last 2 characters of the plate, or the whole plate.', field: 'q' });
    }

    const time = now();
    const exactRow = sql.exact.get(plate);
    const suffixRows = sql.endsWith.all(`%${plate}`, plate, SUFFIX_LIMIT + 1);
    const nearRows = exactRow || plate.length < NEAR_MIN_LENGTH
      ? []
      : sql.all.all().filter((vehicle) => levenshtein(vehicle.plate, plate) === 1);

    res.json({
      query: plate,
      now: time,
      exact: exactRow ? card(exactRow, time) : null,
      suffix: suffixRows.slice(0, SUFFIX_LIMIT).map((vehicle) => card(vehicle, time)),
      suffixMore: suffixRows.length > SUFFIX_LIMIT,
      near: nearRows.map((vehicle) => card(vehicle, time)),
    });
  });

  return router;
}
