// Cleaning of values that arrive from cameras and the simulator.
import { ValidationError } from './errors.js';
// The plate rules live in one file that the browser loads too, so the vehicle form checks
// plates with exactly the same code as the server.
import { normalizePlate, isRegistryPlate } from '../../public/js/plates.js';

export { normalizePlate, isRegistryPlate };

export const PLATE_MIN_LENGTH = 4;
export const PLATE_MAX_LENGTH = 12;
// plate_raw is stored exactly as received, so cap it to keep junk out of the database.
const PLATE_RAW_MAX_LENGTH = 64;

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

