// Cleaning of values that arrive from cameras and the simulator.
import { ValidationError } from './errors.js';

export const PLATE_MIN_LENGTH = 4;
export const PLATE_MAX_LENGTH = 12;
// plate_raw is stored exactly as received, so cap it to keep junk out of the database.
const PLATE_RAW_MAX_LENGTH = 64;

/**
 * "ka-05 mg 1909" -> "KA05MG1909". Keeps only ASCII letters and digits, upper-cased.
 * Non-ASCII characters are removed *before* upper-casing, because toUpperCase() maps a few
 * of them onto ASCII letters (for example the dotless "ı" becomes "I").
 */
export function normalizePlate(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/** Normalise a plate read and reject ones too short or long to be a number plate. */
export function checkPlateRead(raw) {
  if (typeof raw !== 'string') throw new ValidationError('plate must be text');
  if (raw.length > PLATE_RAW_MAX_LENGTH) throw new ValidationError(`plate text is longer than ${PLATE_RAW_MAX_LENGTH} characters`);
  const plate = normalizePlate(raw);
  if (plate.length < PLATE_MIN_LENGTH || plate.length > PLATE_MAX_LENGTH) {
    throw new ValidationError(`plate must have ${PLATE_MIN_LENGTH} to ${PLATE_MAX_LENGTH} letters or digits, got "${plate}"`);
  }
  return plate;
}

/** Whole number 0-100. Numeric strings are accepted because multipart form fields are text. */
export function normalizeConfidence(value) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number)) {
    throw new ValidationError('confidence must be a number from 0 to 100');
  }
  return Math.min(100, Math.max(0, Math.round(number)));
}

/** 'IN', 'OUT', or null meaning "use the device's direction". */
export function normalizeDirection(value) {
  if (value === null || value === undefined || value === '') return null;
  const direction = typeof value === 'string' ? value.trim().toUpperCase() : value;
  if (direction !== 'IN' && direction !== 'OUT') throw new ValidationError('direction must be IN or OUT');
  return direction;
}

// Indian registration formats, used only when adding vehicles to the registry. Camera reads
// are never rejected with these: a misread still has to reach the review queue.
const STANDARD_PLATE = /^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{4}$/; // KA05MG1909
const BH_SERIES_PLATE = /^\d{2}BH\d{4}[A-Z]{1,2}$/;        // 22BH6543C

export function isRegistryPlate(plate) {
  return STANDARD_PLATE.test(plate) || BH_SERIES_PLATE.test(plate);
}
