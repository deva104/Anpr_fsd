// A small CSV parser, written by hand (no library), for the vehicle import. It follows
// RFC 4180 and what Excel and Google Sheets actually save:
//   - fields separated by commas, records by CRLF or LF (a lone CR too);
//   - a field in double quotes may hold commas, line breaks and "" for one quote;
//   - a UTF-8 byte order mark at the start (Excel adds one) is dropped;
//   - a blank line at the end, or between records, is skipped.
// No DOM use here, so Node runs its unit tests (test/csv.test.js).

const BOM = '﻿';

export class CsvError extends Error {
  /** line: 1-based line where the problem starts. */
  constructor(message, line) {
    super(`${message} (line ${line})`);
    this.line = line;
  }
}

/**
 * Parse CSV text into records (arrays of strings), each with the line it started on.
 * @param {string} text
 * @returns {Array<{ line: number, fields: string[] }>}
 * @throws {CsvError} on a quote that is never closed, or text straight after a closing quote
 */
export function parseCsv(text) {
  const input = text.startsWith(BOM) ? text.slice(1) : text;
  const records = [];
  let fields = [];
  let field = '';
  let line = 1;          // the line we are on now
  let recordLine = 1;    // the line the current record started on
  let i = 0;

  const endField = () => {
    fields.push(field);
    field = '';
  };
  const endRecord = () => {
    endField();
    // A blank line (one empty field) is not a record.
    if (!(fields.length === 1 && fields[0] === '')) records.push({ line: recordLine, fields });
    fields = [];
  };

  while (i < input.length) {
    const char = input[i];
    if (char === '"' && field === '') {
      // A quoted field: read up to the closing quote; "" inside is one quote.
      const startLine = line;
      i += 1;
      for (;;) {
        if (i >= input.length) throw new CsvError('A quoted field is never closed', startLine);
        const c = input[i];
        if (c === '"') {
          if (input[i + 1] === '"') {
            field += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (c === '\n' || (c === '\r' && input[i + 1] !== '\n')) line += 1;
        field += c;
        i += 1;
      }
      // After the closing quote only a separator or the end of the record may follow.
      const next = input[i];
      if (next !== undefined && next !== ',' && next !== '\n' && next !== '\r') {
        throw new CsvError('Text after a closing quote; put the whole field in quotes', line);
      }
      continue;
    }
    if (char === ',') {
      endField();
      i += 1;
      continue;
    }
    if (char === '\r' || char === '\n') {
      endRecord();
      i += char === '\r' && input[i + 1] === '\n' ? 2 : 1;
      line += 1;
      recordLine = line;
      continue;
    }
    field += char;
    i += 1;
  }
  // The last record, unless the text ended with a line break.
  if (field !== '' || fields.length > 0) endRecord();
  return records;
}

/**
 * Turn records into objects keyed by the header row (names trimmed and lower-cased).
 * @returns {{ header: string[], rows: Array<{ line: number, values: Record<string, string> }> }}
 */
export function csvObjects(text) {
  const [head, ...rest] = parseCsv(text);
  if (!head) return { header: [], rows: [] };
  const header = head.fields.map((name) => name.trim().toLowerCase());
  const rows = rest.map(({ line, fields }) => ({
    line,
    values: Object.fromEntries(header.map((name, index) => [name, (fields[index] ?? '').trim()])),
    extra: fields.length > header.length,
  }));
  return { header, rows };
}
