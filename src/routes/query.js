// Reading values from the query string, and India-time days. Express gives strings (or
// arrays when a key is repeated), so every helper rejects anything that is not a single,
// well-formed value.

/** A whole number within [min, max], the fallback if absent, or null if invalid. */
export function queryInt(value, fallback, min, max) {
  if (value === undefined || value === '') return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return number >= min && number <= max ? number : null;
}

// India has one time zone and no daylight saving, so a fixed offset is exact.
const IST_OFFSET_SECONDS = (5 * 60 + 30) * 60;
export const DAY_SECONDS = 24 * 60 * 60;

/** 'YYYY-MM-DD' (a calendar day in India) -> epoch seconds at 00:00 IST, or null if invalid. */
export function istDayStart(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const [year, month, day] = text.split('-').map(Number);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  // Date.UTC rolls 2026-02-30 over to March; reject such dates instead.
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return ms / 1000 - IST_OFFSET_SECONDS;
}

/** Epoch seconds -> the India-time calendar day, 'YYYY-MM-DD'. */
export function istDay(epochSeconds) {
  return new Date((epochSeconds + IST_OFFSET_SECONDS) * 1000).toISOString().slice(0, 10);
}

/** Epoch seconds -> 'YYYY-MM-DD HH:MM:SS' in India time (Excel reads this as a date and time). */
export function istDateTime(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return '';
  return new Date((epochSeconds + IST_OFFSET_SECONDS) * 1000).toISOString().slice(0, 19).replace('T', ' ');
}
