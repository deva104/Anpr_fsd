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

// A one-off pass (Phase 15) names the flat the car is going to.
const PASS_REASON = {
  guest: (flat) => `Visitor pass: guest of ${flat}`,
  cab: (flat) => `Cab pass: for ${flat}`,
  delivery: (flat) => `Delivery pass: for ${flat}`,
  service: (flat) => `Service pass: for ${flat}`,
};

/** "Visitor pass: guest of A-503". */
export const passReason = (pass) => (PASS_REASON[pass.type] ?? PASS_REASON.guest)(pass.host_flat);

/**
 * Can this pass let the car through right now? Inside its window, not cancelled, and (for an
 * entry) with a use left. Leaving never uses up a pass, so an "allow once" guest can drive out.
 */
export function passUsable(pass, now, direction = 'IN') {
  if (pass.cancelled_at !== null || now < pass.valid_from || now > pass.valid_until) return false;
  return direction === 'OUT' || pass.uses_allowed === null || pass.uses_count < pass.uses_allowed;
}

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
 * @param {{ plate: string, confidence: number, now: number, direction?: 'IN'|'OUT' }} read
 *        normalised plate, 0-100, epoch seconds; direction only matters for pass uses
 * @param {Array<{ id: number, plate: string, category: string, status: string,
 *                 valid_from: number|null, valid_until: number|null }>} vehicles
 *        registered vehicles to compare against (the caller may pre-filter by plate length)
 * @param {{ confAuto: number }} options  minimum confidence to open the gate without a guard
 * @param {Array<{ id: number, plate: string, type: string, host_flat: string, valid_from: number,
 *                 valid_until: number, uses_allowed: number|null, uses_count: number,
 *                 cancelled_at: number|null }>} [passes]  visitor passes (Phase 15), same pre-filter
 * @returns {{ decision: string, reason: string, vehicleId: number|null, passId: number|null }}
 *        vehicleId / passId is the matched vehicle or pass, or for "possible misread" the suggested one.
 */
export function decide({ plate, confidence, now, direction = 'IN' }, vehicles, { confAuto }, passes = []) {
  const exact = vehicles.find((v) => v.plate === plate);

  // A blocked or expired registered vehicle wins over any pass: rules 1-4 come first.
  if (exact) {
    const result = (decision, reason) => ({ decision, reason, vehicleId: exact.id, passId: null });
    if (exact.status === 'blocked') return result('blocked', 'Blocked vehicle');                         // rule 1
    if (exact.valid_until !== null && now > exact.valid_until) return result('expired', 'Pass expired'); // rule 2
    if (exact.valid_from !== null && now < exact.valid_from) return result('expired', 'Pass not yet valid');
    if (confidence < confAuto) return result('review', `Low confidence (${confidence})`);                // rule 3
    return result('allowed', ALLOWED_REASON[exact.category] ?? 'Registered vehicle');                    // rule 4
  }

  // Rule 4b: a visitor pass for this plate. A pass that ended or was cancelled no longer counts:
  // an old pass must not make a returning car "expired" (which keeps the barrier down).
  const live = passes.filter((p) => p.plate === plate && p.cancelled_at === null && now <= p.valid_until);
  if (live.length > 0) {
    const pass = (decision, reason, p) => ({ decision, reason, vehicleId: null, passId: p.id });
    const usable = live.find((p) => passUsable(p, now, direction));
    if (usable) {
      // Like a registered car, an unsure read waits for a guard rather than open the gate.
      if (confidence < confAuto) return pass('review', `Low confidence (${confidence}); ${passReason(usable)}`, usable);
      return pass('allowed', passReason(usable), usable);
    }
    const started = live.find((p) => now >= p.valid_from);
    if (started) return pass('expired', 'Pass already used', started);
    const next = live.reduce((a, b) => (b.valid_from < a.valid_from ? b : a));
    return pass('expired', 'Pass not yet valid', next);
  }

  if (plate.length >= MISREAD_MIN_LENGTH) {
    // Registered plates and the plates of passes in use now; a plate with both counts once.
    const registered = new Set(vehicles.map((v) => v.plate));
    const candidates = [
      ...vehicles.map((v) => ({ plate: v.plate, vehicle: v })),
      ...passes.filter((p) => passUsable(p, now) && !registered.has(p.plate)).map((p) => ({ plate: p.plate, pass: p })),
    ];
    const near = [...new Map(candidates.filter((c) => levenshtein(c.plate, plate) === 1).map((c) => [c.plate, c])).values()];
    if (near.length === 1) {                                                                           // rule 5
      const [match] = near;
      // The guard must know when the suggested car is one that should never come in.
      const warning = match.vehicle?.status === 'blocked' ? ' (blocked vehicle)' : match.pass ? ' (visitor pass)' : '';
      return {
        decision: 'review', reason: `Possible misread of ${match.plate}${warning}`,
        vehicleId: match.vehicle?.id ?? null, passId: match.pass?.id ?? null,
      };
    }
    if (near.length > 1) {                                                                             // rule 6
      return { decision: 'review', reason: `Ambiguous: matches ${near.length} vehicles`, vehicleId: null, passId: null };
    }
  }

  return { decision: 'unknown', reason: 'Not registered', vehicleId: null, passId: null };             // rule 7
}
