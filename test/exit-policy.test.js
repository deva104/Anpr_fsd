// The exit rules on their own (a pure function): never trap a car inside.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyExitPolicy } from '../src/pipeline/exit-policy.js';

const verdict = (decision, reason = 'r') => ({ decision, reason, vehicleId: 7 });
const out = (inside = false, policy = 'open_all') => ({ direction: 'OUT', inside, plate: 'MH12AB1234', policy });

test('entry lanes and same_as_entry keep the usual gate action', () => {
  for (const context of [{ direction: 'IN', inside: false, plate: 'X', policy: 'open_all' }, out(false, 'same_as_entry')]) {
    assert.equal(applyExitPolicy(verdict('allowed'), context).gateAction, 'open');
    assert.equal(applyExitPolicy(verdict('blocked'), context).gateAction, 'deny');
    assert.equal(applyExitPolicy(verdict('expired'), context).gateAction, 'deny');
    assert.equal(applyExitPolicy(verdict('review'), context).gateAction, null);
    assert.equal(applyExitPolicy(verdict('unknown'), context).decision, 'unknown');
    assert.equal(applyExitPolicy(verdict('blocked'), context).alert, null);
  }
});

test('open_all: a blocked car leaves with its decision kept and an alert raised', () => {
  assert.deepEqual(applyExitPolicy(verdict('blocked', 'Blocked vehicle'), out()), {
    decision: 'blocked', reason: 'Blocked vehicle', vehicleId: 7, gateAction: 'open', alert: 'Blocked vehicle MH12AB1234 left',
  });
});

test('open_all: an expired pass never stops a visitor from leaving', () => {
  const result = applyExitPolicy(verdict('expired', 'Pass expired'), out());
  assert.deepEqual([result.decision, result.reason, result.gateAction, result.alert], ['expired', 'Pass expired', 'open', null]);
});

test('open_all: a car with a recorded entry is let out; an unknown one without goes to review', () => {
  for (const decision of ['unknown', 'review']) {
    const result = applyExitPolicy(verdict(decision), out(true));
    assert.deepEqual([result.decision, result.gateAction], ['allowed', 'open'], decision);
  }
  assert.deepEqual(applyExitPolicy(verdict('unknown', 'Not registered'), out(false)),
    { decision: 'review', reason: 'Exit without recorded entry', vehicleId: 7, gateAction: null, alert: null });
  // A possible misread with no entry stays a question for the guard, as on entry.
  assert.deepEqual([applyExitPolicy(verdict('review'), out(false)).decision, applyExitPolicy(verdict('review'), out(false)).gateAction], ['review', null]);
  assert.equal(applyExitPolicy(verdict('allowed'), out(false)).gateAction, 'open');
});
