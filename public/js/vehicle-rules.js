// The checks on one vehicle, shared by the Add vehicle form and the CSV import preview, so
// a row the preview calls valid is one the form would accept. The server checks again with
// the same rules (src/routes/vehicles.js). No DOM use here.
import { isRegistryPlate, normalizePlate } from './plates.js';

export const CATEGORIES = ['resident', 'staff', 'visitor', 'delivery'];
export const STATUSES = ['allowed', 'blocked'];
const PHONE = /^\+?\d{7,15}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function plateProblem(value) {
  const plate = normalizePlate(value);
  if (!plate) return 'Enter the number plate.';
  if (!isRegistryPlate(plate)) return `"${plate}" is not an Indian plate. Use the form KA05MG1909 or 22BH6543C.`;
  return '';
}

export const phoneProblem = (value) => (!value.trim() || PHONE.test(value.replace(/[\s()-]/g, '')) ? '' : 'Use 7 to 15 digits, optionally starting with +.');

/** A real calendar day written YYYY-MM-DD ("2026-02-30" is refused). */
export function dayProblem(value, label) {
  if (!value) return '';
  if (!DAY.test(value)) return `${label} must be a date like 2026-12-31.`;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? '' : `${label} is not a real date.`;
}

/**
 * Every problem with one CSV row (field -> message; empty when the row is fine). Category and
 * status may be written in any case ("Resident"); returns them lower-cased in `vehicle`.
 * @param {Record<string, string>} values  plate, owner_name, flat, phone, category, status,
 *        valid_from, valid_until, notes (all text, '' when empty)
 */
export function checkVehicleRow(values) {
  const vehicle = {
    plate: normalizePlate(values.plate ?? ''),
    owner_name: (values.owner_name ?? '').trim(),
    flat: (values.flat ?? '').trim(),
    phone: (values.phone ?? '').trim(),
    category: (values.category ?? '').trim().toLowerCase(),
    status: (values.status ?? '').trim().toLowerCase() || 'allowed',
    valid_from: (values.valid_from ?? '').trim(),
    valid_until: (values.valid_until ?? '').trim(),
    notes: (values.notes ?? '').trim(),
  };
  const problems = {};
  const add = (field, message) => {
    if (message && !problems[field]) problems[field] = message;
  };
  add('plate', plateProblem(values.plate ?? ''));
  add('owner_name', vehicle.owner_name ? '' : 'Owner name is missing.');
  add('owner_name', vehicle.owner_name.length > 80 ? 'Owner name is longer than 80 characters.' : '');
  add('flat', vehicle.flat.length > 20 ? 'Flat is longer than 20 characters.' : '');
  add('phone', phoneProblem(vehicle.phone));
  add('category', CATEGORIES.includes(vehicle.category) ? '' : `Category must be one of ${CATEGORIES.join(', ')}.`);
  add('status', STATUSES.includes(vehicle.status) ? '' : 'Status must be allowed or blocked.');
  add('valid_from', dayProblem(vehicle.valid_from, 'Valid from'));
  add('valid_until', dayProblem(vehicle.valid_until, 'Valid until'));
  if (!problems.valid_from && !problems.valid_until && vehicle.valid_from && vehicle.valid_until && vehicle.valid_until < vehicle.valid_from) {
    add('valid_until', 'Valid until is before valid from.');
  }
  add('notes', vehicle.notes.length > 500 ? 'Notes are longer than 500 characters.' : '');
  return { problems, vehicle };
}
