// CSV bulk import on the Vehicles page (admins). The file is read and checked in the browser
// first: csv.js parses it, vehicle-rules.js checks every row with the same rules as the Add
// vehicle form, and duplicates are caught within the file and against the registry. The
// preview marks each row valid or invalid with the reason; only the valid rows are sent, and
// the server checks them all again before adding them in one transaction.
import { api } from '../api.js';
import { CsvError, csvObjects } from '../csv.js';
import { el, formatPlate, setBusy, toast } from '../ui.js';
import { checkVehicleRow } from '../vehicle-rules.js';

const MAX_ROWS = 2000;                  // the server's limit (IMPORT_MAX_ROWS)
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const REQUIRED = ['plate', 'owner_name', 'category'];
const KNOWN = new Set(['plate', 'owner_name', 'flat', 'phone', 'category', 'status', 'valid_from', 'valid_until', 'notes']);
const FIELD_ORDER = ['plate', 'owner_name', 'category', 'status', 'phone', 'flat', 'valid_from', 'valid_until', 'notes'];

/**
 * @param {{ button: HTMLButtonElement, dialog: HTMLDialogElement, onImported: () => void }} options
 */
export function initVehicleImport({ button, dialog, onImported }) {
  const $ = (selector) => dialog.querySelector(selector);
  const view = {
    file: $('#import-file'),
    drop: $('#drop-zone'),
    status: $('#import-status'),
    filter: $('#import-filter'),
    onlyProblems: $('#import-only-problems'),
    wrap: $('#import-wrap'),
    table: $('#import-table'),
    body: $('#import-body'),
    send: $('#import-send'),
  };

  let rows = [];            // { line, vehicle, problems: string[], result? }
  let registered = new Set();
  let imported = false;

  /* ---------- Checking the file ---------- */

  function checkRows(parsedRows) {
    const firstLine = new Map(); // plate -> the line it first appeared on
    return parsedRows.map(({ line, values, extra }) => {
      const { problems, vehicle } = checkVehicleRow(values);
      const messages = FIELD_ORDER.filter((field) => problems[field]).map((field) => problems[field]);
      if (extra) messages.push('More values than there are columns (a comma that should be in quotes?).');
      if (!problems.plate) {
        if (registered.has(vehicle.plate)) messages.push(`${vehicle.plate} is already registered.`);
        else if (firstLine.has(vehicle.plate)) messages.push(`${vehicle.plate} is also on line ${firstLine.get(vehicle.plate)}.`);
        else firstLine.set(vehicle.plate, line);
      }
      return { line, vehicle, problems: messages };
    });
  }

  async function readFile(file) {
    reset();
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      view.status.textContent = `${file.name} is larger than 2 MB. Split it into smaller files.`;
      return;
    }
    let parsed;
    try {
      parsed = csvObjects(await file.text());
    } catch (err) {
      view.status.textContent = err instanceof CsvError ? `${file.name} could not be read: ${err.message}.` : `Could not read ${file.name}: ${err.message}`;
      return;
    }
    const missing = REQUIRED.filter((name) => !parsed.header.includes(name));
    if (missing.length > 0) {
      view.status.textContent = `${file.name} has no ${missing.join(', ')} column. The first row must name the columns, as in the template.`;
      return;
    }
    if (parsed.rows.length === 0) {
      view.status.textContent = `${file.name} has a header row but no vehicles.`;
      return;
    }
    if (parsed.rows.length > MAX_ROWS) {
      view.status.textContent = `${file.name} has ${parsed.rows.length} rows; at most ${MAX_ROWS} can be imported at once.`;
      return;
    }
    rows = checkRows(parsed.rows);
    const unknown = parsed.header.filter((name) => name && !KNOWN.has(name));
    const bad = rows.filter((row) => row.problems.length > 0).length;
    const good = rows.length - bad;
    view.status.textContent = `${file.name}: ${rows.length} rows, ${good} valid, ${bad} with a problem.`
      + (unknown.length ? ` Ignored column${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}.` : '')
      + (good ? ` Press "Add ${good} vehicle${good === 1 ? '' : 's'}" to add the valid ones.` : ' Fix the file and choose it again.');
    view.send.textContent = good ? `Add ${good} vehicle${good === 1 ? '' : 's'}` : 'Add valid rows';
    view.send.disabled = good === 0;
    render();
  }

  /* ---------- The preview (and, after the import, the result) ---------- */

  function checkCell(row) {
    if (row.result) {
      return row.result.status === 'added'
        ? el('td', { className: 'import-ok' }, el('strong', {}, 'Added'))
        : el('td', { className: 'import-bad' }, el('strong', {}, 'Skipped: '), row.result.reason);
    }
    return row.problems.length === 0
      ? el('td', { className: 'import-ok' }, el('strong', {}, 'Valid'))
      : el('td', { className: 'import-bad' }, el('strong', {}, 'Invalid: '), row.problems.join(' '));
  }

  function render() {
    const onlyProblems = view.onlyProblems.checked;
    const shown = rows.filter((row) => !onlyProblems || row.problems.length > 0 || row.result?.status === 'skipped');
    view.body.replaceChildren(...shown.map((row) => el('tr', { dataset: { valid: String(row.problems.length === 0 && row.result?.status !== 'skipped') } },
      el('td', { className: 'num' }, row.line),
      el('td', { className: 'mono' }, row.vehicle.plate ? formatPlate(row.vehicle.plate) : el('span', { className: 'muted' }, '(none)')),
      el('td', {}, row.vehicle.owner_name),
      el('td', {}, row.vehicle.category),
      el('td', {}, row.vehicle.status),
      checkCell(row))));
    view.wrap.hidden = rows.length === 0;
    view.filter.hidden = rows.length === 0;
  }

  function reset() {
    rows = [];
    view.status.textContent = '';
    view.send.disabled = true;
    view.send.textContent = 'Add valid rows';
    view.onlyProblems.checked = false;
    render();
  }

  /* ---------- Sending ---------- */

  view.send.addEventListener('click', async () => {
    const good = rows.filter((row) => row.problems.length === 0 && !row.result);
    if (good.length === 0) return;
    view.send.disabled = true;
    setBusy(view.table, true);
    try {
      const reply = await api('/api/vehicles/import', {
        method: 'POST',
        body: { rows: good.map(({ line, vehicle }) => ({ line, ...vehicle })), file_rows: rows.length },
      });
      const byLine = new Map(reply.results.map((result) => [result.line, result]));
      for (const row of good) row.result = byLine.get(row.line);
      const invalid = rows.length - good.length;
      const skipped = reply.skipped + invalid;
      view.status.textContent = `${reply.added} added, ${skipped} skipped${skipped ? ' (see below)' : ''}.`;
      view.send.textContent = 'Added';
      imported = true;
      for (const row of rows) if (row.result?.status === 'added') registered.add(row.vehicle.plate);
      render();
    } catch (err) {
      if (err.status === 401) return;
      view.status.textContent = `Nothing was added: ${err.message}`;
      view.send.disabled = false;
    } finally {
      setBusy(view.table, false);
    }
  });

  /* ---------- Choosing or dropping a file ---------- */

  view.file.addEventListener('change', () => readFile(view.file.files[0]));
  view.onlyProblems.addEventListener('change', render);

  // Dropping is an extra; the file chooser is the way that always works.
  for (const type of ['dragenter', 'dragover']) {
    view.drop.addEventListener(type, (event) => {
      event.preventDefault();
      view.drop.dataset.over = 'true';
    });
  }
  view.drop.addEventListener('dragleave', () => delete view.drop.dataset.over);
  view.drop.addEventListener('drop', (event) => {
    event.preventDefault();
    delete view.drop.dataset.over;
    const [file] = event.dataTransfer?.files ?? [];
    view.file.value = ''; // the chooser shows no stale name
    readFile(file);
  });

  button.addEventListener('click', async () => {
    view.file.value = '';
    reset();
    imported = false;
    dialog.showModal();
    try {
      registered = new Set((await api('/api/vehicles/plates')).plates);
    } catch (err) {
      if (err.status !== 401) toast(`Could not load the registered plates; duplicates are still caught when adding: ${err.message}`, { kind: 'warn' });
    }
  });
  $('#import-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (imported) onImported();
  });
}
