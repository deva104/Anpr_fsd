// Small helpers that several adapters need. Not an adapter itself.
import { ParseError } from '../pipeline/errors.js';

// Epoch values at or above this are milliseconds. 1e11 seconds is the year 5138, while
// 1e11 milliseconds is 1973, so no real capture time is ambiguous.
const MILLISECONDS_FROM = 1e11;

/**
 * A camera timestamp as epoch seconds. Accepts ISO 8601 text ("2026-11-29T12:00:00+05:30"),
 * or epoch seconds / milliseconds as a number or numeric text. Empty means "not sent".
 */
export function toEpochSeconds(value, field = 'capturedAt') {
  if (value === undefined || value === null || value === '') return null;
  const numeric = typeof value === 'number' || (typeof value === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(value));
  if (numeric) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) throw new ParseError(`${field} is not a valid time`);
    return Math.floor(number >= MILLISECONDS_FROM ? number / 1000 : number);
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  throw new ParseError(`${field} must be ISO 8601 text or epoch seconds/milliseconds`);
}

/** Decode a base64 image field; a "data:image/jpeg;base64," prefix is allowed. */
export function decodeBase64Image(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new ParseError(`${field} must be base64 text`);
  const data = value.replace(/^data:[\w/+.-]*;base64,/, '').replace(/\s+/g, '');
  // Buffer.from() silently skips bad characters, so check first to report a broken upload.
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(data)) throw new ParseError(`${field} is not valid base64`);
  return Buffer.from(data, 'base64');
}

/**
 * The reply format of generic-http, also used by the manual adapter:
 *   200 {"status":"ok","decision":"allowed","eventId":12}
 *   200 {"status":"duplicate"}
 *   200 {"status":"debounced","eventId":12}
 *   200 {"status":"ok","events":0}               (heartbeat, nothing to ingest)
 *   4xx {"status":"error","reason":"..."}
 * Both adapters send one read per request, so only the first result is reported.
 */
export function jsonReply(res, outcome) {
  if (outcome.error) return res.status(outcome.httpStatus).json({ status: 'error', reason: outcome.error });
  const [result] = outcome.results;
  if (!result) return res.json({ status: 'ok', events: 0 });
  if (result.status === 'duplicate') return res.json({ status: 'duplicate' });
  if (result.status === 'debounced') return res.json({ status: 'debounced', eventId: result.eventId });
  return res.json({ status: 'ok', decision: result.decision, eventId: result.eventId });
}
