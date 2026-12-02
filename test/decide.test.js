import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, levenshtein } from '../src/pipeline/decide.js';
import { gateActionFor } from '../src/pipeline/gate.js';

const NOW = 1_800_000_000;
const DAY = 86_400;
const OPTIONS = { confAuto: 85 };

function vehicle(id, plate, extra = {}) {
  return { id, plate, category: 'resident', status: 'allowed', valid_from: null, valid_until: null, ...extra };
}

const REGISTRY = [
  vehicle(1, 'KA05MG1909'),
  vehicle(2, 'MH12AB1234', { status: 'blocked' }),
  vehicle(3, 'MH14XY7777', { category: 'visitor', valid_from: NOW - 3 * DAY, valid_until: NOW - DAY }),
  vehicle(4, 'MH12CD5678', { category: 'staff' }),
  vehicle(5, 'MH01DE3344', { category: 'delivery', valid_from: NOW + DAY, valid_until: NOW + 30 * DAY }),
  // Two plates one edit apart from each other, for the ambiguous rule.
  vehicle(6, 'KA03NB2468'),
  vehicle(7, 'KA03NB2469'),
];

const read = (plate, confidence = 98) => ({ plate, confidence, now: NOW });

test('levenshtein counts single-character edits', () => {
  assert.equal(levenshtein('KA05MG1909', 'KA05MG1909'), 0);
  assert.equal(levenshtein('KA05MG1909', 'KA05MG19G9'), 1); // substitution
  assert.equal(levenshtein('KA05MG1909', 'KA05MG909'), 1);  // deletion
  assert.equal(levenshtein('KA05MG1909', 'KA05MG19099'), 1); // insertion
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(levenshtein('', 'ABC'), 3);
  assert.equal(levenshtein('ABC', ''), 3);
});

test('rule 1: exact match on a blocked vehicle is blocked', () => {
  assert.deepEqual(decide(read('MH12AB1234'), REGISTRY, OPTIONS), { decision: 'blocked', reason: 'Blocked vehicle', vehicleId: 2, passId: null });
});

test('rule 1 wins over low confidence and over an expired pass', () => {
  assert.equal(decide(read('MH12AB1234', 40), REGISTRY, OPTIONS).decision, 'blocked');
  const blockedAndExpired = [vehicle(9, 'GJ01AA0001', { status: 'blocked', valid_until: NOW - DAY })];
  assert.equal(decide(read('GJ01AA0001'), blockedAndExpired, OPTIONS).decision, 'blocked');
});

test('rule 2: a pass that has ended is expired', () => {
  assert.deepEqual(decide(read('MH14XY7777'), REGISTRY, OPTIONS), { decision: 'expired', reason: 'Pass expired', vehicleId: 3, passId: null });
});

test('rule 2: a pass that has not started yet is also expired', () => {
  assert.deepEqual(decide(read('MH01DE3344'), REGISTRY, OPTIONS), { decision: 'expired', reason: 'Pass not yet valid', vehicleId: 5, passId: null });
});

test('rule 2: a pass is valid up to and including its last second', () => {
  const pass = [vehicle(9, 'GJ01AA0001', { category: 'visitor', valid_from: NOW, valid_until: NOW })];
  assert.equal(decide(read('GJ01AA0001'), pass, OPTIONS).decision, 'allowed');
});

test('rule 2 wins over low confidence', () => {
  assert.equal(decide(read('MH14XY7777', 50), REGISTRY, OPTIONS).decision, 'expired');
});

test('rule 3: exact match below the confidence threshold goes to review', () => {
  assert.deepEqual(decide(read('KA05MG1909', 60), REGISTRY, OPTIONS), { decision: 'review', reason: 'Low confidence (60)', vehicleId: 1, passId: null });
  assert.equal(decide(read('KA05MG1909', 84), REGISTRY, OPTIONS).decision, 'review');
});

test('rule 4: exact match at or above the threshold is allowed, reason by category', () => {
  assert.deepEqual(decide(read('KA05MG1909'), REGISTRY, OPTIONS), { decision: 'allowed', reason: 'Registered resident', vehicleId: 1, passId: null });
  assert.equal(decide(read('KA05MG1909', 85), REGISTRY, OPTIONS).decision, 'allowed');
  assert.equal(decide(read('MH12CD5678'), REGISTRY, OPTIONS).reason, 'Registered staff');
  assert.equal(decide(read('GJ01AA0001'), [vehicle(9, 'GJ01AA0001', { category: 'visitor' })], OPTIONS).reason, 'Visitor pass');
  assert.equal(decide(read('GJ01AA0001'), [vehicle(9, 'GJ01AA0001', { category: 'delivery' })], OPTIONS).reason, 'Delivery pass');
});

test('rule 4 respects a custom threshold', () => {
  assert.equal(decide(read('KA05MG1909', 70), REGISTRY, { confAuto: 60 }).decision, 'allowed');
});

test('rule 5: exactly one plate one edit away is a possible misread', () => {
  assert.deepEqual(decide(read('KA05MG19G9', 70), REGISTRY, OPTIONS), {
    decision: 'review', reason: 'Possible misread of KA05MG1909', vehicleId: 1, passId: null,
  });
  // Missing and extra characters count as one edit too.
  assert.equal(decide(read('KA05MG909'), REGISTRY, OPTIONS).reason, 'Possible misread of KA05MG1909');
  assert.equal(decide(read('KA05MG19090'), REGISTRY, OPTIONS).reason, 'Possible misread of KA05MG1909');
});

test('rule 5 applies even at high confidence', () => {
  assert.equal(decide(read('KA05MG19G9', 99), REGISTRY, OPTIONS).decision, 'review');
});

test('rule 5 flags when the suggested vehicle is blocked', () => {
  assert.deepEqual(decide(read('MH12AB1284'), REGISTRY, OPTIONS), {
    decision: 'review', reason: 'Possible misread of MH12AB1234 (blocked vehicle)', vehicleId: 2, passId: null,
  });
});

test('rule 5 is skipped for plates shorter than 6 characters', () => {
  const shortRegistry = [vehicle(9, 'AB1234'), vehicle(10, 'AB12')];
  assert.equal(decide(read('AB123'), shortRegistry, OPTIONS).decision, 'unknown');
  assert.equal(decide(read('AB124'), shortRegistry, OPTIONS).decision, 'unknown');
  assert.equal(decide(read('AB1235'), shortRegistry, OPTIONS).decision, 'review'); // 6 characters: checked
});

test('rule 6: more than one plate one edit away is ambiguous', () => {
  assert.deepEqual(decide(read('KA03NB2467'), REGISTRY, OPTIONS), {
    decision: 'review', reason: 'Ambiguous: matches 2 vehicles', vehicleId: null, passId: null,
  });
});

test('rule 6 does not apply to an exact match that has a neighbour', () => {
  assert.equal(decide(read('KA03NB2468'), REGISTRY, OPTIONS).decision, 'allowed');
});

test('rule 7: anything else is unknown', () => {
  assert.deepEqual(decide(read('GJ01ZZ0001'), REGISTRY, OPTIONS), { decision: 'unknown', reason: 'Not registered', vehicleId: null, passId: null });
  assert.equal(decide(read('KA05MG1909'), [], OPTIONS).decision, 'unknown');
  // Two edits away is not a misread.
  assert.equal(decide(read('KA05MG19GG'), REGISTRY, OPTIONS).decision, 'unknown');
});

test('gate actions follow the decision table', () => {
  assert.equal(gateActionFor('allowed'), 'open');
  assert.equal(gateActionFor('blocked'), 'deny');
  assert.equal(gateActionFor('expired'), 'deny');
  assert.equal(gateActionFor('review'), null);
  assert.equal(gateActionFor('unknown'), null);
});
