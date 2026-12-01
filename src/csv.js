// CSV that Excel opens correctly: UTF-8 with a byte order mark (without it Excel guesses the
// Windows code page and garbles any non-ASCII name), comma separated, CRLF line ends, and a
// field quoted when it holds a comma, quote or line break (RFC 4180).

/** Put first in the file: tells Excel the text is UTF-8. */
export const UTF8_BOM = '﻿';

// A cell starting with one of these is evaluated as a formula by Excel ("CSV injection"):
// a plate read or name like =HYPERLINK(...) must stay plain text, so it gets a leading '.
const FORMULA_START = /^[=+\-@\t\r]/;

/** One value as a CSV field. Numbers stay numbers; null and undefined become empty. */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let text = String(value);
  if (FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** One line of the file, CRLF included. */
export function csvRow(values) {
  return `${values.map(csvCell).join(',')}\r\n`;
}
