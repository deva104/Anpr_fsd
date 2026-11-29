import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePlate, checkPlateRead, normalizeConfidence, normalizeDirection, isRegistryPlate,
} from '../src/pipeline/normalize.js';
import { ValidationError } from '../src/pipeline/errors.js';

test('normalizePlate upper-cases and keeps only letters and digits', () => {
  const cases = [
    ['KA05MG1909', 'KA05MG1909'],
    ['ka05mg1909', 'KA05MG1909'],
    ['KA 05 MG 1909', 'KA05MG1909'],
    ['KA-05-MG-1909', 'KA05MG1909'],
    ['  mh.12.ab.1234 ', 'MH12AB1234'],
    ['KA05MG1909\n', 'KA05MG1909'],
    ['IND KA05MG1909', 'INDKA05MG1909'],
    ['KA05MG1909✓', 'KA05MG1909'],
    ['१२KA05', 'KA05'],            // Devanagari digits are not ASCII digits
    ['ıKA05MG1909', 'KA05MG1909'],  // dotless i is dropped, not turned into "I"
    ['', ''],
  ];
  for (const [raw, expected] of cases) assert.equal(normalizePlate(raw), expected, `input ${JSON.stringify(raw)}`);
});

test('normalizePlate returns an empty string for non-text input', () => {
  for (const value of [null, undefined, 1234, {}, ['KA05']]) assert.equal(normalizePlate(value), '');
});

test('checkPlateRead accepts 4 to 12 characters after cleaning', () => {
  assert.equal(checkPlateRead('ab-12'), 'AB12');
  assert.equal(checkPlateRead('KA05MG1909AB'), 'KA05MG1909AB');
  assert.equal(checkPlateRead(' ka 05 mg 1909 '), 'KA05MG1909');
});

test('checkPlateRead rejects reads that cannot be a plate', () => {
  const bad = ['AB1', '!!!', '', '- - -', 'KA05MG1909ABC', 'x'.repeat(65), 42, null, undefined];
  for (const value of bad) {
    assert.throws(() => checkPlateRead(value), ValidationError, `input ${JSON.stringify(value)}`);
  }
});

test('normalizeConfidence clamps to 0-100 and rounds', () => {
  assert.equal(normalizeConfidence(97), 97);
  assert.equal(normalizeConfidence(150), 100);
  assert.equal(normalizeConfidence(-5), 0);
  assert.equal(normalizeConfidence(84.4), 84);
  assert.equal(normalizeConfidence(84.5), 85);
  assert.equal(normalizeConfidence('88'), 88);
  assert.equal(normalizeConfidence(' 60 '), 60);
});

test('normalizeConfidence rejects non-numbers', () => {
  for (const value of ['abc', '', '  ', null, undefined, NaN, Infinity, true, {}]) {
    assert.throws(() => normalizeConfidence(value), ValidationError, `input ${String(value)}`);
  }
});

test('normalizeDirection accepts IN/OUT in any case, null means "use the device"', () => {
  assert.equal(normalizeDirection('IN'), 'IN');
  assert.equal(normalizeDirection('out'), 'OUT');
  assert.equal(normalizeDirection(' In '), 'IN');
  assert.equal(normalizeDirection(null), null);
  assert.equal(normalizeDirection(undefined), null);
  assert.equal(normalizeDirection(''), null);
  assert.throws(() => normalizeDirection('sideways'), ValidationError);
  assert.throws(() => normalizeDirection(1), ValidationError);
});

test('isRegistryPlate checks Indian standard and BH-series formats', () => {
  for (const plate of ['KA05MG1909', 'MH12AB1234', 'DL3CAB1234', 'KA1A1234', 'MH011234', '22BH6543C', '21BH0001AA']) {
    assert.equal(isRegistryPlate(plate), true, plate);
  }
  for (const plate of ['KA05MG19G9', 'MH12AB12345', 'K05MG1909', 'KA05MGXY1909', '22BH6543', '22BH6543ABC', 'ka05mg1909', '']) {
    assert.equal(isRegistryPlate(plate), false, plate);
  }
});
