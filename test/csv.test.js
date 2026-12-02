// The hand-written CSV parser of the vehicle import (public/js/csv.js; no DOM, so Node runs it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CsvError, csvObjects, parseCsv } from '../public/js/csv.js';

const fields = (text) => parseCsv(text).map((record) => record.fields);

test('plain fields, LF and CRLF, and no trailing line break', () => {
  assert.deepEqual(fields('a,b,c\n1,2,3\n'), [['a', 'b', 'c'], ['1', '2', '3']]);
  assert.deepEqual(fields('a,b\r\n1,2\r\n'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(fields('a,b\r\n1,2'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(fields('a,b\r1,2'), [['a', 'b'], ['1', '2']], 'old Mac line ends');
});

test('quotes: commas, escaped quotes and line breaks inside a quoted field', () => {
  assert.deepEqual(fields('plate,owner\nKA05MG1909,"Harale, D."\n'), [['plate', 'owner'], ['KA05MG1909', 'Harale, D.']]);
  assert.deepEqual(fields('note\n"She said ""hi"""\n'), [['note'], ['She said "hi"']]);
  assert.deepEqual(fields('note,x\n"two\r\nlines",y\n'), [['note', 'x'], ['two\r\nlines', 'y']]);
  assert.deepEqual(fields('a,b,c\n"",,""\n'), [['a', 'b', 'c'], ['', '', '']]);
});

test('the byte order mark Excel writes is dropped', () => {
  assert.deepEqual(fields('﻿plate,owner\nKA05MG1909,X\n')[0], ['plate', 'owner']);
});

test('blank lines are skipped, and each record keeps the line it started on', () => {
  const records = parseCsv('a,b\n\n1,"x\ny"\n\n2,z\n');
  assert.deepEqual(records.map((r) => [r.line, r.fields]), [[1, ['a', 'b']], [3, ['1', 'x\ny']], [6, ['2', 'z']]]);
});

test('broken quoting is reported with its line', () => {
  assert.throws(() => parseCsv('a\n"never closed\n'), (err) => err instanceof CsvError && err.line === 2);
  assert.throws(() => parseCsv('a,b\n"x"y,z\n'), (err) => err instanceof CsvError && /after a closing quote/.test(err.message));
});

test('csvObjects keys each row by the header, trimmed and lower-cased', () => {
  const { header, rows } = csvObjects('Plate , OWNER_NAME\nka05mg1909 , D. Harale\nMH12AB1234\n');
  assert.deepEqual(header, ['plate', 'owner_name']);
  assert.deepEqual(rows.map((r) => [r.line, r.values]), [
    [2, { plate: 'ka05mg1909', owner_name: 'D. Harale' }],
    [3, { plate: 'MH12AB1234', owner_name: '' }],
  ]);
  assert.deepEqual(csvObjects(''), { header: [], rows: [] });
});

test('done-when: a 20-row CSV with 3 bad rows is flagged on exactly those 3 (the import preview checks)', async () => {
  const { readFileSync } = await import('node:fs');
  const { checkVehicleRow } = await import('../public/js/vehicle-rules.js');
  const text = readFileSync(new URL('./fixtures/vehicles-20-rows-3-bad.csv', import.meta.url), 'utf8');
  const { rows } = csvObjects(text);
  assert.equal(rows.length, 20);
  // The preview also marks a plate that is registered already (KA05MG1909 in the seed).
  const registered = new Set(['KA05MG1909']);
  const bad = rows.filter(({ values }) => {
    const { problems, vehicle } = checkVehicleRow(values);
    return Object.keys(problems).length > 0 || registered.has(vehicle.plate);
  }).map((row) => row.line);
  assert.deepEqual(bad, [5, 9, 12]);
  // Quoted commas survive, and "Resident" in capitals is accepted.
  assert.equal(rows[1].values.owner_name, 'Joshi, A.');
  assert.equal(checkVehicleRow(rows[2].values).vehicle.category, 'resident');
});
