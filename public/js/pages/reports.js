// Reports page (guards and admins, read only): pick a range (Today, Last 7 days, This month,
// Custom; kept in the address bar so a report can be bookmarked), then one request to
// /api/reports fills the cards, the day-by-hour heatmap, the reads-per-day chart, frequent
// unregistered plates (with Register, Create pass and Block) and device health. The shift
// summary below is the guard handover; it prints on its own.
import { api } from '../api.js';
import { drawBarChart } from '../chart.js';
import { drawHeatmap } from '../heatmap.js';
import { initNav, setPrintContext } from '../nav.js';
import { el, formatPlate, plateLink, setBusy, showErrors, timeEl, toast } from '../ui.js';
import { createVehicleForm } from './vehicle-form.js';

const $ = (selector) => document.querySelector(selector);
const rangeForm = $('#range-form');
const shiftForm = $('#shift-form');

const ADAPTER = { manual: 'Simulator', 'generic-http': 'Generic HTTP camera', tsinglink: 'Tsinglink camera' };
const WEEKDAY_NAMES = { Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday' };

let report = null;
let isAdmin = false;
let vehicleForm = null;

/* ---------- Dates (India time) ---------- */

const isoDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
const longDay = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const shortDay = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const clock = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

const today = () => isoDay.format(new Date());
const asDate = (day) => new Date(`${day}T00:00:00Z`); // a calendar day, formatted in UTC so it never shifts
const addDays = (day, n) => new Date(asDate(day).getTime() + n * 86_400_000).toISOString().slice(0, 10);
const dayText = (day) => longDay.format(asDate(day));
const rangeText = ({ from, to }) => (from === to ? dayText(from) : `${dayText(from)} to ${dayText(to)}`);

/** The days a preset means, ending today. */
function presetRange(preset) {
  const end = today();
  if (preset === '7d') return { from: addDays(end, -6), to: end };
  if (preset === 'month') return { from: `${end.slice(0, 8)}01`, to: end };
  return { from: end, to: end };
}

/** "42 s", "1 min 40 s", "35 min", "2 h 5 min". */
function duration(seconds) {
  if (seconds === null) return null;
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 10 && seconds % 60) return `${minutes} min ${seconds % 60} s`;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/* ---------- The range: form <-> address bar ---------- */

function rangeFromUrl() {
  const params = new URLSearchParams(location.search);
  const preset = params.get('preset');
  if (preset === 'custom' && params.get('from') && params.get('to')) {
    return { preset, from: params.get('from'), to: params.get('to') };
  }
  const known = ['today', '7d', 'month'].includes(preset) ? preset : 'today';
  return { preset: known, ...presetRange(known) };
}

function showRangeInForm({ preset, from, to }) {
  rangeForm.elements.preset.value = preset;
  rangeForm.elements.from.value = from;
  rangeForm.elements.to.value = to;
  $('#range-custom').hidden = preset !== 'custom';
}

function pushRange(range) {
  const params = range.preset === 'custom' ? { preset: 'custom', from: range.from, to: range.to } : { preset: range.preset };
  history.pushState(null, '', `?${new URLSearchParams(params)}`);
  load(range);
}

rangeForm.addEventListener('change', (event) => {
  if (event.target.name !== 'preset') return;
  const preset = event.target.value;
  $('#range-custom').hidden = preset !== 'custom';
  if (preset !== 'custom') pushRange({ preset, ...presetRange(preset) });
  else rangeForm.elements.from.focus();
});

rangeForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const { from, to } = rangeForm.elements;
  const errors = {
    from: from.value ? '' : 'Choose the first day.',
    to: !to.value ? 'Choose the last day.' : from.value && to.value < from.value ? 'The last day must not be before the first.' : '',
  };
  if (!showErrors(rangeForm, errors)) return;
  pushRange({ preset: 'custom', from: from.value, to: to.value });
});

window.addEventListener('popstate', () => {
  const range = rangeFromUrl();
  showRangeInForm(range);
  load(range);
});

/* ---------- Cards ---------- */

function card(label, value, note) {
  return el('li', {}, el('div', { className: 'stat report-card' },
    el('span', { className: 'stat-value' }, value),
    el('span', { className: 'stat-label' }, label),
    note ? el('span', { className: 'stat-note' }, note) : null));
}

function renderCards({ cards }) {
  const rate = cards.automationRate === null ? 'No reads' : `${Math.round(cards.automationRate * 100)}%`;
  $('#cards').replaceChildren(
    card('Reads', String(cards.reads), `${cards.uniquePlates} different plate${cards.uniquePlates === 1 ? '' : 's'}`),
    card('Decided by the gate', rate, cards.reads ? `${cards.automated} of ${cards.reads} with no guard needed` : 'no reads in the range'),
    card('Median wait for a guard', duration(cards.medianResolveSeconds) ?? 'None', 'from the read to the guard\'s decision'),
    card('Median visitor stay', duration(cards.medianVisitorStaySeconds) ?? 'None', 'finished visitor stays'),
    card('Overstays', String(cards.overstays), 'alerts raised'),
    card('Manual opens', String(cards.manualOpens), 'gate opened by hand'),
  );
  setBusy($('#cards'), false);
}

/* ---------- Heatmap and daily chart ---------- */

function renderHeatmap({ heatmap }) {
  const canvas = $('#heatmap');
  drawHeatmap(canvas, { rows: heatmap.weekdays, counts: heatmap.counts });
  let best = { count: 0, day: 0, hour: 0 };
  heatmap.counts.forEach((hours, day) => hours.forEach((count, hour) => {
    if (count > best.count) best = { count, day, hour };
  }));
  const hourText = (hour) => `${String(hour).padStart(2, '0')}:00-${String((hour + 1) % 24).padStart(2, '0')}:00`;
  const finding = best.count === 0
    ? 'No reads in this range'
    : `Busiest: ${WEEKDAY_NAMES[heatmap.weekdays[best.day]]} ${hourText(best.hour)}, ${best.count} read${best.count === 1 ? '' : 's'}`;
  $('#heatmap-summary').textContent = `${finding}.`;
  canvas.setAttribute('aria-label', `Reads by day of week and hour: ${finding}. The table below the chart has every hour.`);

  $('#heatmap-head').replaceChildren(el('th', { scope: 'col' }, 'Day'),
    ...Array.from({ length: 24 }, (_, hour) => el('th', { scope: 'col', className: 'num' }, String(hour).padStart(2, '0'))),
    el('th', { scope: 'col', className: 'num' }, 'Total'));
  $('#heatmap-body').replaceChildren(...heatmap.counts.map((hours, day) => el('tr', {},
    el('th', { scope: 'row' }, WEEKDAY_NAMES[heatmap.weekdays[day]]),
    ...hours.map((count) => el('td', { className: 'num' }, String(count))),
    el('td', { className: 'num' }, String(hours.reduce((a, b) => a + b, 0))))));
  setBusy($('#heatmap-table'), false);
}

function renderDaily({ daily }) {
  const canvas = $('#daily-chart');
  drawBarChart(canvas, { values: daily.map((d) => d.reads), labels: daily.map((d) => shortDay.format(asDate(d.day))) });
  const total = daily.reduce((sum, d) => sum + d.reads, 0);
  const busiest = daily.reduce((a, b) => (b.reads > a.reads ? b : a), daily[0]);
  const finding = total === 0 ? 'No reads in this range' : `Busiest day ${dayText(busiest.day)}, ${busiest.reads} read${busiest.reads === 1 ? '' : 's'}`;
  $('#daily-summary').textContent = total === 0 ? `${finding}.` : `${total} reads over ${daily.length} day${daily.length === 1 ? '' : 's'}. ${finding}.`;
  canvas.setAttribute('aria-label', `Reads per day: ${finding}. The table below the chart has every day.`);
  $('#daily-body').replaceChildren(...daily.map((d) => el('tr', {},
    el('th', { scope: 'row' }, dayText(d.day)), el('td', { className: 'num' }, String(d.reads)))));
  setBusy($('#daily-table'), false);
}

function redrawCharts() {
  if (!report) return;
  drawHeatmap($('#heatmap'), { rows: report.heatmap.weekdays, counts: report.heatmap.counts });
  drawBarChart($('#daily-chart'), { values: report.daily.map((d) => d.reads), labels: report.daily.map((d) => shortDay.format(asDate(d.day))) });
}

/* ---------- Frequent unregistered plates ---------- */

function renderFrequent({ frequentUnregistered: rows, range }) {
  $('#frequent-body').replaceChildren(...rows.map((row) => {
    const plate = formatPlate(row.plate);
    const actions = [
      isAdmin ? el('button', { type: 'button', dataset: { action: 'register', plate: row.plate }, 'aria-label': `Register ${plate}` }, 'Register') : null,
      el('a', { className: 'button-link', href: `/passes.html?${new URLSearchParams({ new: '1', plate: row.plate })}`, 'aria-label': `Create pass for ${plate}` }, 'Create pass'),
      isAdmin ? el('button', { type: 'button', className: 'danger', dataset: { action: 'block', plate: row.plate, reads: row.reads }, 'aria-label': `Block ${plate}` }, 'Block') : null,
    ];
    return el('tr', {},
      el('td', {}, plateLink(row.plate)),
      el('td', { className: 'num' }, String(row.reads)),
      el('td', {}, timeEl(row.first_seen)),
      el('td', {}, timeEl(row.last_seen)),
      el('td', {}, row.has_pass ? 'Active pass' : el('span', { className: 'muted' }, 'None')),
      el('td', { className: 'col-actions' }, el('div', { className: 'row-actions' }, actions)));
  }));
  $('#frequent-empty').hidden = rows.length > 0;
  setBusy($('#frequent-table'), false);
  $('#frequent-body').dataset.range = rangeText(range);
}

// One listener for every Register and Block button. Both open the Add vehicle form filled
// in, so the admin sees exactly what is saved (Block: status Blocked, a note why).
$('#frequent-body').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button || !vehicleForm) return;
  const { action, plate, reads } = button.dataset;
  if (action === 'register') {
    vehicleForm.open(null, { plate });
    return;
  }
  vehicleForm.open(null, {
    plate,
    status: 'blocked',
    category: 'visitor',
    owner_name: 'Unknown (frequent unregistered plate)',
    notes: `Blocked from Reports: ${reads} reads, ${$('#frequent-body').dataset.range}.`,
  });
});

/* ---------- Device health ---------- */

function renderDevices({ devices, confAuto }) {
  const warnings = devices.filter((d) => d.warning);
  $('#device-warnings').replaceChildren(...warnings.map((d) => el('li', {}, el('strong', {}, 'Check: '), d.warning)));
  $('#health-body').replaceChildren(...devices.map((d) => el('tr', { dataset: { warn: String(Boolean(d.warning)) } },
    el('th', { scope: 'row' }, d.name, d.enabled ? null : el('span', { className: 'muted small' }, ' (disabled)')),
    el('td', {}, ADAPTER[d.adapter_type] ?? d.adapter_type),
    el('td', { className: 'num' }, String(d.reads)),
    el('td', { className: 'num' }, d.average_confidence === null ? '-' : `${d.average_confidence}%`),
    el('td', { className: 'num' }, d.reads ? `${Math.round(d.low_share * 100)}% (${d.low_confidence})` : '-'),
    el('td', {}, d.last_seen_at ? timeEl(d.last_seen_at) : el('span', { className: 'muted' }, 'Never')))));
  $('#health-note').textContent = `Low confidence means below ${confAuto}%, the Auto-approve confidence setting. `
    + 'A camera above 15% (with at least 5 reads) gets a check-it note.';
  setBusy($('#health-table'), false);
}

/* ---------- Loading a report ---------- */

let latest = 0;
async function load(range) {
  const request = ++latest;
  const busy = ['#cards', '#heatmap-table', '#daily-table', '#frequent-table', '#health-table'];
  for (const selector of busy) setBusy($(selector), true);
  $('#range-status').textContent = `Loading ${rangeText(range)}…`;
  try {
    const reply = await api(`/api/reports?${new URLSearchParams({ from: range.from, to: range.to })}`);
    if (request !== latest) return;
    report = reply;
    renderCards(reply);
    renderHeatmap(reply);
    renderDaily(reply);
    renderFrequent(reply);
    renderDevices(reply);
    $('#range-status').textContent = `Showing ${rangeText(reply.range)} (${reply.range.days} day${reply.range.days === 1 ? '' : 's'}).`;
    setPrintContext(`Range: ${rangeText(reply.range)}`);
  } catch (err) {
    if (err.status === 401 || request !== latest) return;
    $('#range-status').textContent = `Could not load the report: ${err.message}`;
    for (const selector of busy) setBusy($(selector), false);
  }
}

/* ---------- Shift summary ---------- */

const ALERT_LABEL = { overstay: 'Overstay', blocked_exit: 'Blocked vehicle left' };
const SHIFT_LABEL = { '06-14': '06:00-14:00', '14-22': '14:00-22:00', '22-06': '22:00-06:00' };
let shiftText = '';

function fillTable(id, rows, emptyId) {
  $(`#${id}`).tBodies[0].replaceChildren(...rows);
  $(`#${emptyId}`).hidden = rows.length > 0;
}

function renderShift(summary) {
  const c = summary.counts;
  const pairs = [
    ['Reads', `${c.reads} (${c.entries} in, ${c.exits} out)`],
    ['Allowed', c.allowed], ['Blocked', c.blocked], ['Expired', c.expired],
    ['Review', c.review], ['Unknown', c.unknown],
    ['Still waiting for a guard', c.unresolved],
  ];
  // Each label and its number in one <div> (allowed in a <dl>), so a wrapping grid never parts them.
  $('#shift-counts').replaceChildren(...pairs.map(([term, value]) => el('div', {}, el('dt', {}, term), el('dd', {}, String(value)))));
  fillTable('shift-decisions', summary.decisions.map((d) => el('tr', {},
    el('th', { scope: 'row' }, d.username ?? 'someone'), el('td', { className: 'num' }, String(d.approved)), el('td', { className: 'num' }, String(d.denied)))),
  'shift-decisions-empty');
  fillTable('shift-opens', summary.manualOpens.map((m) => el('tr', {},
    el('td', {}, clock.format(new Date(m.at * 1000))), el('td', {}, m.device_name), el('td', {}, m.reason ?? ''), el('td', {}, m.username ?? ''))),
  'shift-opens-empty');
  fillTable('shift-notes', summary.notes.map((n) => el('tr', {},
    el('td', {}, clock.format(new Date(n.at * 1000))), el('td', {}, plateLink(n.plate)), el('td', { className: 'col-note' }, n.text), el('td', {}, n.username ?? ''))),
  'shift-notes-empty');
  fillTable('shift-alerts', summary.alerts.map((a) => el('tr', {},
    el('td', {}, clock.format(new Date(a.at * 1000))),
    el('td', { className: 'col-note' }, el('strong', {}, `${ALERT_LABEL[a.type] ?? a.type}: `), a.message),
    el('td', {}, a.ack_at ? `${a.ack_by_name ?? 'someone'}, ${clock.format(new Date(a.ack_at * 1000))}` : el('strong', {}, 'Not acknowledged')))),
  'shift-alerts-empty');
  $('#shift-body').hidden = false;
  shiftText = `Shift ${summary.shift.label}, starting ${dayText(summary.date)}`;
  $('#shift-status').textContent = `${shiftText}${summary.shift.endsInFuture ? ' (still running: the numbers grow until it ends)' : ''}.`;
}

async function loadShift(date, shift) {
  $('#shift-status').textContent = 'Loading…';
  try {
    const summary = await api(`/api/reports/shift?${new URLSearchParams(date ? { date, shift } : {})}`);
    shiftForm.elements.date.value = summary.date;
    shiftForm.elements.shift.value = summary.shift.id;
    renderShift(summary);
  } catch (err) {
    if (err.status === 401) return;
    if (err.data?.field === 'date') showErrors(shiftForm, { date: err.message });
    $('#shift-status').textContent = `Could not load the shift: ${err.message}`;
  }
}

shiftForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const { date, shift } = shiftForm.elements;
  if (!showErrors(shiftForm, { date: date.value ? '' : 'Choose the day the shift started.' })) return;
  loadShift(date.value, shift.value);
});

/* ---------- Printing ---------- */

$('#print-report').addEventListener('click', () => window.print());

// The shift summary prints alone: the class hides the rest of the page in print only.
$('#print-shift').addEventListener('click', () => {
  document.body.classList.add('print-shift-only');
  setPrintContext(`Shift summary · ${shiftText || `Shift ${SHIFT_LABEL[shiftForm.elements.shift.value]}`}`);
  window.print();
});
window.addEventListener('afterprint', () => {
  if (!document.body.classList.contains('print-shift-only')) return;
  document.body.classList.remove('print-shift-only');
  if (report) setPrintContext(`Range: ${rangeText(report.range)}`);
});

/* ---------- Start ---------- */

async function start() {
  const user = await initNav();
  isAdmin = user.role === 'admin';
  if (isAdmin) vehicleForm = createVehicleForm({ onSaved: () => load(rangeFromUrl()) });
  const range = rangeFromUrl();
  showRangeInForm(range);
  await Promise.all([load(range), loadShift()]);
  // Redraw at the new width when the layout changes; drawing is instant, no animation.
  const observer = new ResizeObserver(redrawCharts);
  observer.observe($('#heatmap'));
  observer.observe($('#daily-chart'));
}

start().catch((err) => {
  if (err.status !== 401) toast(`Could not start the Reports page: ${err.message}`, { kind: 'error' });
});
