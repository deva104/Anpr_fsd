// GET /api/events/export.csv: the History page's CSV download. It must open cleanly in Excel
// (BOM, CRLF, RFC 4180 quoting), never let a cell run as a formula, use the same filters as
// the list, and be for admins only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { csvCell, csvRow } from '../src/csv.js';
import { DEVICES, USERS, getJson, postJson, startTestServer } from './helpers.js';

/** A small RFC 4180 reader, to check the file the way a spreadsheet reads it. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\r' && text[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else {
      field += c;
    }
  }
  assert.equal(field + row.join(''), '', 'the file ends with CRLF');
  return rows;
}

async function download(url, headers = {}) {
  const response = await fetch(url, { headers });
  const bytes = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, bytes, text: bytes.toString('utf8') };
}

async function setup(t, options) {
  const s = await startTestServer(t, options);
  const admin = { Cookie: s.cookieFor(USERS.admin, 'admin') };
  const url = `${s.base}/api/events/export.csv`;
  // A name with a comma, quotes and non-ASCII letters, and a flat that looks like a formula.
  s.db.prepare(`INSERT INTO vehicles (plate, owner_name, flat, category, status, created_at)
                VALUES ('MH12CD5678', ?, '=1+1', 'staff', 'allowed', 0)`).run('Rao, "Anu" Śarmā');
  const camera = `${s.base}/ingest/http/${s.tokens.camera}`;
  const reads = [
    () => postJson(camera, { plate: 'KA05MG1909', confidence: 98 }),                    // 1 allowed
    () => postJson(camera, { plate: 'MH12CD5678', confidence: 97 }),                    // 2 allowed, tricky owner
    () => postJson(camera, { plate: '=HYPERLINK("x")', confidence: 91 }),               // 3 unknown, formula-like read
    () => postJson(`${s.base}/api/ingest/manual`, { deviceId: DEVICES.manual, plate: 'GJ01ZZ0001' },
      { Cookie: s.cookieFor(USERS.guard) }),                                            // 4 unknown, typed by guard
  ];
  for (const send of reads) {
    s.advance(60);
    assert.equal((await send()).body.status, 'ok');
  }
  s.db.prepare("UPDATE events SET resolved_action = 'deny', resolved_by = ?, resolved_at = ? WHERE id = 3")
    .run(USERS.admin, 1_800_000_000 + 600);
  return { s, admin, url };
}

test('csvCell quotes what needs quoting and defuses formulas', () => {
  assert.equal(csvCell('KA05MG1909'), 'KA05MG1909');
  assert.equal(csvCell('Rao, Anu'), '"Rao, Anu"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('two\nlines'), '"two\nlines"');
  for (const risky of ['=1+1', '+91', '-5', '@SUM(A1)', '\tx']) assert.equal(csvCell(risky), `'${risky}`, risky);
  assert.equal(csvCell('=A1,B1'), `"'=A1,B1"`); // defused first, then quoted
  assert.equal(csvCell(97), '97');
  assert.equal(csvCell(-5), '-5'); // a real number stays a number
  assert.equal(csvCell(null), '');
  assert.equal(csvRow(['a', 1, null]), 'a,1,\r\n');
});

test('the export opens in Excel: BOM, CRLF, a header and one row per event, newest first', async (t) => {
  const { s, admin, url } = await setup(t);
  const file = await download(url, admin);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(file.headers.get('content-disposition'), 'attachment; filename="gate-events_to_2027-01-15.csv"');
  assert.equal(file.headers.get('cache-control'), 'no-store');
  assert.deepEqual([...file.bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]); // UTF-8 byte order mark

  const [header, ...rows] = parseCsv(file.text.slice(1));
  assert.deepEqual(header, [
    'Event ID', 'Time (IST)', 'Device', 'Direction', 'Plate', 'Plate as read', 'Confidence', 'Decision', 'Reason',
    'Owner', 'Flat', 'Category', 'Guard action', 'Resolved by', 'Resolved at (IST)', 'Entered by', 'Camera time (IST)',
  ]);
  for (const row of rows) assert.equal(row.length, header.length);
  assert.deepEqual(rows.map((row) => row[0]), ['4', '3', '2', '1']);

  const byId = new Map(rows.map((row) => [row[0], Object.fromEntries(header.map((name, i) => [name, row[i]]))]));
  // START + 60 s is 15 Jan 2027, 13:31:00 in India.
  assert.equal(byId.get('1')['Time (IST)'], '2027-01-15 13:31:00');
  assert.deepEqual([byId.get('1').Decision, byId.get('1').Confidence, byId.get('1').Owner], ['allowed', '98', 'D. Harale']);
  assert.equal(byId.get('2').Owner, 'Rao, "Anu" Śarmā');
  assert.equal(byId.get('2').Flat, "'=1+1");
  assert.equal(byId.get('3')['Plate as read'], `'=HYPERLINK("x")`);
  assert.equal(byId.get('3').Plate, 'HYPERLINKX');
  assert.deepEqual([byId.get('3')['Guard action'], byId.get('3')['Resolved by'], byId.get('3')['Resolved at (IST)']],
    ['deny', 'admin', '2027-01-15 13:40:00']);
  assert.deepEqual([byId.get('4').Device, byId.get('4')['Entered by']], ['Manual gate', 'guard']);

  assert.deepEqual(s.audit().filter((a) => a.action === 'events.export').map((a) => [a.user_id, JSON.parse(a.details)]),
    [[USERS.admin, { filters: {}, rows: 4 }]]);
});

test('the export uses the list filters, ignores paging, and names the file after the dates', async (t) => {
  const { admin, url } = await setup(t);
  const file = await download(`${url}?decision=unknown&from=2027-01-15&to=2027-01-15&page=2&size=1`, admin);
  assert.equal(file.headers.get('content-disposition'), 'attachment; filename="gate-events_2027-01-15_to_2027-01-15.csv"');
  const [, ...rows] = parseCsv(file.text.slice(1));
  assert.deepEqual(rows.map((row) => row[0]), ['4', '3']);

  const one = parseCsv((await download(`${url}?plate=ka05`, admin)).text.slice(1));
  assert.deepEqual(one.slice(1).map((row) => row[0]), ['1']);
});

test('bad filters, too many rows, guards and anonymous users get JSON errors', async (t) => {
  const { s, admin, url } = await setup(t, { exportMaxRows: 3 });
  for (const query of ['decision=maybe', 'from=2027-01-16&to=2027-01-15', 'device=x']) {
    const reply = await getJson(`${url}?${query}`, admin);
    assert.equal(reply.status, 400, query);
    assert.equal(typeof reply.body.error, 'string');
  }
  const tooMany = await getJson(url, admin);
  assert.deepEqual([tooMany.status, tooMany.body], [400, { error: '4 events match; narrow the filters to at most 3 for one file' }]);
  assert.equal((await download(`${url}?decision=unknown`, admin)).status, 200);

  assert.deepEqual((await getJson(url, { Cookie: s.cookieFor(USERS.guard) })).body, { error: 'admin only' });
  assert.equal((await getJson(url)).status, 401);
  assert.equal(s.audit().filter((a) => a.action === 'events.export').length, 1);
});

test('the list rejects a date range that ends before it starts', async (t) => {
  const { admin, s } = await setup(t);
  const reply = await getJson(`${s.base}/api/events?from=2027-01-16&to=2027-01-15`, admin);
  assert.deepEqual([reply.status, reply.body], [400, { error: 'from must be before to' }]);
  assert.equal((await getJson(`${s.base}/api/events?from=2027-01-15&to=2027-01-15`, admin)).body.total, 4);
});
