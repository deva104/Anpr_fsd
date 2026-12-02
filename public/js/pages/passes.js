// Visitor passes page (guards and admins): make a pass in a few clicks (quick time presets,
// type, plate checked as you type, "allow once"), see Active, Upcoming and Ended passes,
// cancel one, and copy a ready-to-send message for the guest. Live Gate links here with
// ?new=1&plate=... to open the dialog filled in from an unknown or review read.
import { api } from '../api.js';
import { initNav } from '../nav.js';
import { normalizePlate } from '../plates.js';
import { confirmDialog, el, formatPlate, plateLink, setBusy, showErrors, toast } from '../ui.js';
import { plateProblem } from '../vehicle-rules.js';
import { connectLive } from '../ws.js';

const HOUR = 3600;
const MAX_WINDOW = 7 * 24 * HOUR;
const IST_OFFSET = 330 * 60; // India Standard Time, UTC+05:30, no daylight saving

const TYPE_LABEL = { guest: 'Guest', cab: 'Cab', delivery: 'Delivery', service: 'Service' };
// The words in the message for the guest: "guest of A-503", "cab for A-503".
const FOR_WORDS = { guest: 'guest of', cab: 'cab for', delivery: 'delivery for', service: 'service visit for' };

const $ = (selector) => document.querySelector(selector);
const form = $('#pass-form');
const dialog = $('#pass-dialog');
const view = {
  status: $('#passes-status'),
  custom: $('#p-custom'),
  window: $('#p-window'),
  save: $('#pass-save'),
};
const LISTS = ['active', 'upcoming', 'ended'].map((name) => ({
  name,
  table: $(`#${name}-table`),
  body: $(`#${name}-body`),
  empty: $(`#${name}-empty`),
  count: $(`#${name}-count`),
}));

const passes = new Map(); // id -> pass, for the row buttons

/* ---------- India-time dates ---------- */

const dayFormat = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
const timeFormat = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = (epoch) => dayFormat.format(new Date(epoch * 1000));
const time = (epoch) => timeFormat.format(new Date(epoch * 1000));

/** "1 Dec 18:00-21:00", or "1 Dec 18:00 to 2 Dec 21:00" across midnight. */
function windowText(from, until) {
  return day(from) === day(until) ? `${day(from)} ${time(from)}-${time(until)}` : `${day(from)} ${time(from)} to ${day(until)} ${time(until)}`;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Midnight at the start of the India day that contains `epoch`. */
function istMidnight(epoch) {
  return Math.floor((epoch + IST_OFFSET) / 86400) * 86400 - IST_OFFSET;
}

/** A datetime-local value ("2026-12-01T18:00") read as India time; null if empty or odd. */
function fromLocalInput(value) {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!parts) return null;
  const [, y, mo, d, h, mi] = parts.map(Number);
  return Date.UTC(y, mo - 1, d, h, mi) / 1000 - IST_OFFSET;
}

/** The other way: an epoch as a datetime-local value in India time. */
function toLocalInput(epoch) {
  return new Date((epoch + IST_OFFSET) * 1000).toISOString().slice(0, 16);
}

/** The window a preset means, from the time it is chosen. */
function presetWindow(preset, now = nowSeconds()) {
  const start = now - (now % 60); // on the minute
  const midnight = istMidnight(now);
  if (preset === 'next2h') return { from: start, until: start + 2 * HOUR };
  if (preset === 'today') return { from: start, until: midnight + 24 * HOUR - 60 }; // until 23:59
  if (preset === 'tomorrow') return { from: midnight + 24 * HOUR + 9 * HOUR, until: midnight + 24 * HOUR + 21 * HOUR };
  return { from: fromLocalInput(form.elements.valid_from.value), until: fromLocalInput(form.elements.valid_until.value) };
}

/* ---------- The lists ---------- */

function usesText(pass) {
  if (pass.uses_allowed === null) return pass.uses_count === 1 ? '1 entry' : `${pass.uses_count} entries`;
  return `${pass.uses_count} of ${pass.uses_allowed}`;
}

function endedText(pass) {
  if (pass.status === 'cancelled') return `Cancelled by ${pass.cancelled_by_name ?? 'someone'}`;
  if (pass.status === 'used') return 'Used';
  return 'Expired';
}

function forCell(pass) {
  return el('td', {}, pass.host_flat, pass.visitor_name ? el('span', { className: 'muted small' }, ` · ${pass.visitor_name}`) : null);
}

function row(pass, list) {
  const cells = [
    el('td', {}, plateLink(pass.plate)),
    forCell(pass),
    el('td', {}, TYPE_LABEL[pass.type] ?? pass.type),
    el('td', {}, windowText(pass.valid_from, pass.valid_until)),
    el('td', {}, usesText(pass)),
  ];
  if (list === 'ended') {
    cells.push(el('td', {}, endedText(pass)));
  } else {
    const plate = formatPlate(pass.plate);
    cells.push(el('td', { className: 'col-actions' }, el('div', { className: 'row-actions' },
      el('button', { type: 'button', dataset: { action: 'copy' }, 'aria-label': `Copy message for ${plate}` }, 'Copy message'),
      el('button', { type: 'button', className: 'danger', dataset: { action: 'cancel' }, 'aria-label': `Cancel pass for ${plate}` }, 'Cancel'))));
  }
  return el('tr', { dataset: { id: pass.id } }, cells);
}

async function load() {
  for (const list of LISTS) setBusy(list.table, true);
  try {
    const reply = await api('/api/passes');
    passes.clear();
    for (const list of LISTS) {
      const items = reply[list.name];
      for (const pass of items) passes.set(pass.id, pass);
      list.body.replaceChildren(...items.map((pass) => row(pass, list.name)));
      list.empty.hidden = items.length > 0;
      if (list.count) list.count.textContent = `(${items.length})`;
    }
  } catch (err) {
    if (err.status !== 401) toast(`Could not load the passes: ${err.message}`, { kind: 'error' });
  } finally {
    for (const list of LISTS) setBusy(list.table, false);
  }
}

/* ---------- Copy message and Cancel (one listener for the page) ---------- */

/** "Gate pass: GJ 01 ZZ 0001, guest of A-503, valid 1 Dec 18:00-21:00. Your number plate ..." */
function passMessage(pass) {
  const once = pass.uses_allowed === 1 ? ' It is good for one entry.' : '';
  return `Gate pass: ${formatPlate(pass.plate)}, ${FOR_WORDS[pass.type] ?? 'guest of'} ${pass.host_flat}, `
    + `valid ${windowText(pass.valid_from, pass.valid_until)}. Your number plate is read at the gate; no need to stop.${once}`;
}

$('main').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const pass = passes.get(Number(button.closest('tr').dataset.id));
  if (!pass) return;
  if (button.dataset.action === 'copy') {
    const message = passMessage(pass);
    try {
      await navigator.clipboard.writeText(message);
      view.status.textContent = `Copied: ${message}`;
    } catch {
      // Clipboard blocked (plain HTTP on another machine): show the text to copy by hand.
      view.status.textContent = `Copying is blocked in this browser. The message: ${message}`;
    }
    return;
  }
  const ok = await confirmDialog(`Cancel the pass for ${formatPlate(pass.plate)} (${pass.host_flat})? The gate stops letting it in at once.`,
    { confirmLabel: 'Cancel pass', cancelLabel: 'Keep it', danger: true });
  if (!ok) return;
  try {
    await api(`/api/passes/${pass.id}/cancel`, { method: 'POST' });
    view.status.textContent = `The pass for ${formatPlate(pass.plate)} is cancelled.`;
  } catch (err) {
    if (err.status !== 401) toast(`Could not cancel: ${err.message}`, { kind: 'error' });
  }
  await load();
});

/* ---------- New pass ---------- */

let errors = {};

function values() {
  const { from, until } = presetWindow(form.elements.when.value);
  return {
    plate: form.elements.plate.value,
    type: form.elements.type.value,
    host_flat: form.elements.host_flat.value.trim(),
    visitor_name: form.elements.visitor_name.value.trim(),
    valid_from: from,
    valid_until: until,
    allow_once: form.elements.allow_once.checked,
    note: form.elements.note.value.trim(),
  };
}

function problems() {
  const v = values();
  const custom = form.elements.when.value === 'custom';
  const found = {
    plate: plateProblem(v.plate),
    type: v.type ? '' : 'Choose a type.',
    host_flat: v.host_flat ? '' : 'Enter the flat the visitor is going to.',
  };
  if (custom) {
    found.valid_from = v.valid_from === null ? 'Enter when the pass starts.' : '';
    found.valid_until = v.valid_until === null ? 'Enter when the pass ends.' : '';
  }
  if (v.valid_from !== null && v.valid_until !== null) {
    const field = custom ? 'valid_until' : 'when';
    if (v.valid_until <= v.valid_from) found[field] = 'The pass must end after it starts.';
    else if (v.valid_until - v.valid_from > MAX_WINDOW) found[field] = 'A pass can last at most 7 days.';
    else if (v.valid_until <= nowSeconds()) found[field] = 'That time has already passed.';
  }
  return found;
}

/** The window in words under the presets, so the guard sees exactly what they chose. */
function showWindow() {
  const custom = form.elements.when.value === 'custom';
  view.custom.hidden = !custom;
  const { from, until } = presetWindow(form.elements.when.value);
  view.window.textContent = from !== null && until !== null && until > from ? `Valid ${windowText(from, until)}.` : '';
}

let lastPreset = 'next2h'; // the preset chosen before Custom
form.addEventListener('change', (event) => {
  if (event.target.name === 'when') {
    // Custom starts from the preset that was chosen just before, ready to adjust.
    if (event.target.value === 'custom') {
      const { from, until } = presetWindow(lastPreset);
      form.elements.valid_from.value = toLocalInput(from);
      form.elements.valid_until.value = toLocalInput(until);
    } else {
      lastPreset = event.target.value;
    }
  }
  showWindow();
});

form.addEventListener('input', (event) => {
  const { name } = event.target;
  if (name === 'valid_from' || name === 'valid_until') showWindow();
  // A field already marked as wrong is re-checked on every key, so the message goes as soon
  // as it is fixed. (A new problem is only shown on leaving the box: no nagging mid-word.)
  if (event.target.getAttribute('aria-invalid') === 'true') {
    errors = { ...errors, ...pick(problems(), name) };
    showErrors(form, errors, { focus: false });
  }
  if (name === 'plate') {
    const plate = normalizePlate(event.target.value);
    $('#p-plate-hint').textContent = plate && !plateProblem(plate) ? `Reads as ${formatPlate(plate)}.` : 'Like GJ01ZZ0001. Spaces and dashes are ignored.';
  }
});

const pick = (all, name) => (name in all ? { [name]: all[name] } : { [name]: '' });

// Leaving the plate box checks it, while the dialog is still open (Cancel must not nag).
form.elements.plate.addEventListener('change', (event) => {
  if (!dialog.open || !event.target.value.trim()) return;
  errors = { ...errors, ...pick(problems(), 'plate') };
  showErrors(form, errors, { focus: false });
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errors = problems();
  if (!showErrors(form, errors)) return;
  const body = values();
  body.plate = normalizePlate(body.plate);
  view.save.disabled = true;
  try {
    const { pass } = await api('/api/passes', { method: 'POST', body });
    dialog.close();
    view.status.textContent = `Pass created: ${formatPlate(pass.plate)}, ${pass.host_flat}, valid ${windowText(pass.valid_from, pass.valid_until)}. Use Copy message to send it to the guest.`;
    await load();
  } catch (err) {
    if (err.status === 401) return;
    const field = err.data?.field && form.elements[err.data.field] ? err.data.field : '';
    // A server problem with the time of a preset belongs to the "When" choice.
    const target = (field === 'valid_from' || field === 'valid_until') && form.elements.when.value !== 'custom' ? 'when' : field;
    errors = { [target]: err.message };
    showErrors(form, errors);
  } finally {
    view.save.disabled = false;
  }
});

function openDialog({ plate = '' } = {}) {
  form.reset();
  lastPreset = 'next2h';
  errors = {};
  showErrors(form, errors, { focus: false });
  form.elements.plate.value = plate;
  $('#p-plate-hint').textContent = plate && !plateProblem(plate) ? `Reads as ${formatPlate(normalizePlate(plate))}.` : 'Like GJ01ZZ0001. Spaces and dashes are ignored.';
  showWindow();
  dialog.showModal();
  // With the plate known (from Live Gate), the next thing to fill in is the flat.
  (plate ? form.elements.host_flat : form.elements.plate).focus();
}

$('#new-pass').addEventListener('click', () => openDialog());
$('#pass-cancel').addEventListener('click', () => dialog.close());

async function start() {
  await initNav();
  await load();
  const live = connectLive();
  live.on('pass:changed', load);
  live.on('open', ({ reconnected }) => {
    if (reconnected) load();
  });
  // From Live Gate: /passes.html?new=1&plate=GJ01ZZ0001 opens the dialog filled in.
  const params = new URLSearchParams(location.search);
  if (params.get('new') === '1') {
    history.replaceState(null, '', location.pathname); // a reload does not open it again
    openDialog({ plate: normalizePlate(params.get('plate') ?? '') });
  }
}

start().catch((err) => {
  if (err.status !== 401) toast(`Could not start the Passes page: ${err.message}`, { kind: 'error' });
});
