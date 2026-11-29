// Gate simulator presets. Each one is a read sent through the normal ingest pipeline; the
// expected results rely on the seed data (npm run seed).

export const SCENARIOS = Object.freeze([
  { id: 'resident', label: 'Resident car', plate: 'KA05MG1909', confidence: 98, expect: 'allowed, gate opens' },
  { id: 'blocked', label: 'Blocked vehicle', plate: 'MH12AB1234', confidence: 97, expect: 'blocked + alarm' },
  { id: 'expired', label: 'Expired visitor pass', plate: 'MH14XY7777', confidence: 95, expect: 'expired' },
  { id: 'unknown', label: 'Unknown visitor', plate: 'GJ01ZZ0001', confidence: 96, expect: 'unknown' },
  { id: 'misread', label: 'Misread plate', plate: 'KA05MG19G9', confidence: 70, expect: 'review: possible misread' },
  { id: 'low-confidence', label: 'Low-confidence read', plate: 'KA05MG1909', confidence: 60, expect: 'review' },
  // The same car seen twice by the camera: the second read is merged into the first.
  { id: 'repeat', label: 'Repeat read', plate: 'KA05MG1909', confidence: 98, repeat: 2, gapMs: 1000, expect: 'one event (debounced)' },
]);

// Registered plates from the seed, so "Random vehicle" is a realistic mix.
const REGISTERED = ['KA05MG1909', 'MH12AB1234', 'MH14XY7777', 'MH12CD5678', 'MH12PQ4321', 'MH14GH9087', 'KA03NB2468', 'KA51AC7319', '22BH6543C', 'MH01DE3344', 'MH12EF0909'];
const STATES = ['MH', 'KA', 'GJ', 'DL', 'TN', 'KL', 'TS', 'GA'];
const LETTERS = 'ABCDEFGHJKLMNPRSTUVWXYZ';

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const digits = (count) => Array.from({ length: count }, () => Math.floor(Math.random() * 10)).join('');

/** About half registered, half random unregistered plates, with a confidence of 60-99. */
export function randomVehicle() {
  const plate = Math.random() < 0.5
    ? pick(REGISTERED)
    : `${pick(STATES)}${digits(2)}${pick(LETTERS)}${pick(LETTERS)}${digits(4)}`;
  return { plate, confidence: 60 + Math.floor(Math.random() * 40) };
}
