// Exit rules (a pure function, like decide.js): what an OUT lane does with a read.
//
// The entry rules (decide.js) protect the gate from cars that should not come in. On the way
// out the risk is the opposite: a car must never be trapped inside. With the policy
// "open_all" (the default):
//   allowed                      -> open
//   blocked                      -> open, keep the decision, raise "Blocked vehicle X left"
//   expired (a visitor's pass)   -> open, keep the decision: an ended pass never stops a
//                                   visitor from leaving
//   review / unknown, inside     -> open as allowed: the car's entry was recorded
//   unknown, not inside          -> review: "Exit without recorded entry"
//   review (misread, low conf.), not inside -> review, as on entry
// With "same_as_entry", or on an IN lane, the decision stands and the gate does what it
// always did (gateActionFor).
import { gateActionFor } from './gate.js';

export const EXIT_POLICIES = ['open_all', 'same_as_entry'];

/**
 * @param {{ decision: string, reason: string, vehicleId: number|null }} verdict  from decide()
 * @param {{ direction: 'IN'|'OUT', inside: boolean, plate: string, policy: string }} context
 *        inside: the plate has a recorded entry (presence)
 * @returns {{ decision: string, reason: string, vehicleId: number|null,
 *             gateAction: 'open'|'deny'|null, alert: string|null }}
 */
export function applyExitPolicy(verdict, { direction, inside, plate, policy }) {
  const standard = { ...verdict, gateAction: gateActionFor(verdict.decision), alert: null };
  if (direction !== 'OUT' || policy !== 'open_all') return standard;

  switch (verdict.decision) {
    case 'allowed':
      return standard;
    case 'blocked':
      return { ...standard, gateAction: 'open', alert: `Blocked vehicle ${plate} left` };
    case 'expired':
      return { ...standard, gateAction: 'open' };
    default: // review or unknown
      if (inside) return { ...verdict, decision: 'allowed', reason: 'Leaving: entry was recorded', gateAction: 'open', alert: null };
      if (verdict.decision === 'unknown') {
        return { ...verdict, decision: 'review', reason: 'Exit without recorded entry', gateAction: null, alert: null };
      }
      return standard;
  }
}
