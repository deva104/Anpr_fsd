// The gate decision. A pure function: same inputs, same answer, no database or clock
// access, so every rule can be unit-tested directly.

// Below this length almost any plate is one edit away from some registered plate,
// so "possible misread" would fire constantly.
const MISREAD_MIN_LENGTH = 6;

const ALLOWED_REASON = {
  resident: 'Registered resident',
  staff: 'Registered staff',
  visitor: 'Visitor pass',
  delivery: 'Delivery pass',
};

/** Edit distance: the fewest single-character inserts, deletes or swaps turning a into b. */
export function levenshtein(a, b) {
  // Two rows of the classic dynamic-programming table are enough.
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, substitution);
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * Decide what to do with one plate read. Rules are checked in order; the first match wins.
 *
 * @param {{ plate: string, confidence: number, now: number }} read  normalised plate, 0-100, epoch seconds
 * @param {Array<{ id: number, plate: string, category: string, status: string,
 *                 valid_from: number|null, valid_until: number|null }>} vehicles
 *        registered vehicles to compare against (the caller may pre-filter by plate length)
 * @param {{ confAuto: number }} options  minimum confidence to open the gate without a guard
 * @returns {{ decision: string, reason: string, vehicleId: number|null }}
 *        vehicleId is the matched vehicle, or for "possible misread" the suggested one.
 */
export function decide({ plate, confidence, now }, vehicles, { confAuto }) {
  const exact = vehicles.find((v) => v.plate === plate);

  if (exact) {
    const result = (decision, reason) => ({ decision, reason, vehicleId: exact.id });
    if (exact.status === 'blocked') return result('blocked', 'Blocked vehicle');                         // rule 1
    if (exact.valid_until !== null && now > exact.valid_until) return result('expired', 'Pass expired'); // rule 2
    if (exact.valid_from !== null && now < exact.valid_from) return result('expired', 'Pass not yet valid');
    if (confidence < confAuto) return result('review', `Low confidence (${confidence})`);                // rule 3
    return result('allowed', ALLOWED_REASON[exact.category] ?? 'Registered vehicle');                    // rule 4
  }

  if (plate.length >= MISREAD_MIN_LENGTH) {
    const near = vehicles.filter((v) => levenshtein(v.plate, plate) === 1);
    if (near.length === 1) {                                                                           // rule 5
      const [match] = near;
      // The guard must know when the suggested car is one that should never come in.
      const warning = match.status === 'blocked' ? ' (blocked vehicle)' : '';
      return { decision: 'review', reason: `Possible misread of ${match.plate}${warning}`, vehicleId: match.id };
    }
    if (near.length > 1) {                                                                             // rule 6
      return { decision: 'review', reason: `Ambiguous: matches ${near.length} vehicles`, vehicleId: null };
    }
  }

  return { decision: 'unknown', reason: 'Not registered', vehicleId: null };                           // rule 7
}
