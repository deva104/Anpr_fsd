// History page: every gate event, filtered and paged, newest first. The filters live in the
// address bar (URLSearchParams) under the same names as the API's query parameters, so one
// object builds both the page address and the API request, and a filtered view can be
// bookmarked or shared. Admins can download the same filtered list as a CSV file for Excel.
import { api, goToLogin } from '../api.js';
import { initNav, setPrintContext } from '../nav.js';
import { badge, debounce, el, formatTime, plateLink, setBusy, showErrors, timeEl, toast } from '../ui.js';

const FILTERS = ['plate', 'decision', 'device', 'from', 'to', 'pending'];
const PAGE_SIZES = [25, 50, 100];
const DEFAULT_SIZE = 50;
const TYPING_DELAY_MS = 400;
const NEEDS_GUARD = new Set(['review', 'unknown', 'expired']);

const $ = (selector) => document.querySelector(selector);
const view = {
  form: $('#filters'),
  table: $('#history-table'),
  body: $('#history-body'),
  empty: $('#history-empty'),
  summary: $('#summary'),
  pager: $('#pager'),
  pageInfo: $('#page-info'),
  size: $('#page-size'),
  exportButton: $('#export'),
};

let current = readUrl(); // the filters and page being shown
let lastPage = 1;

/* ---------- Address bar <-> filters ---------- */

/** The filters and page from the address bar, with anything invalid replaced by a default. */
function readUrl() {
  const params = new URLSearchParams(location.search);
  const query = Object.fromEntries(FILTERS.map((key) => [key, params.get(key) ?? '']));
  const page = Number.parseInt(params.get('page'), 10);
  const size = Number.parseInt(params.get('size'), 10);
  return { ...query, page: page > 0 ? page : 1, size: PAGE_SIZES.includes(size) ? size : DEFAULT_SIZE };
}

/** Query string with the filters that are set; page and size only when not the default. */
function toParams({ page, size, ...filters }, { paging = true } = {}) {
  const params = new URLSearchParams();
  for (const key of FILTERS) if (filters[key]) params.set(key, filters[key]);
  if (paging && page > 1) params.set('page', String(page));
  if (paging && size !== DEFAULT_SIZE) params.set('size', String(size));
  return params;
}

function fillForm(query) {
  const { elements } = view.form;
  for (const key of ['plate', 'decision', 'from', 'to']) elements[key].value = query[key];
  // A device from a bookmark that is not in the list still shows, by number.
  if (query.device && ![...elements.device.options].some((option) => option.value === query.device)) {
    elements.device.append(el('option', { value: query.device }, `Device #${query.device}`));
  }
  elements.device.value = query.device;
  elements.pending.checked = query.pending === '1';
  view.size.value = String(query.size);
  checkRange({ focus: false });
}

function readForm() {
  const { elements } = view.form;
  return {
    plate: elements.plate.value.trim(),
    decision: elements.decision.value,
    device: elements.device.value,
    from: elements.from.value,
    to: elements.to.value,
    pending: elements.pending.checked ? '1' : '',
  };
}

/**
 * "To" before "From" can match nothing: say so in the error summary instead of asking the
 * server. Focus moves to the summary only on Apply, not while a date is being picked.
 */
function checkRange({ focus = true } = {}) {
  const { from, to } = view.form.elements;
  // 'YYYY-MM-DD' strings compare in date order.
  const message = from.value && to.value && to.value < from.value ? '"To" must not be before "From".' : '';
  return showErrors(view.form, { to: message }, { focus });
}

/** Show `current`: write it to the address bar (a new history entry unless replace) and load. */
function go({ replace = false } = {}) {
  const query = toParams(current).toString();
  const url = `${location.pathname}${query ? `?${query}` : ''}`;
  if (url !== `${location.pathname}${location.search}`) {
    if (replace) history.replaceState(null, '', url);
    else history.pushState(null, '', url);
  }
  load();
}

/** New filters always start again at page 1. */
function applyFilters({ replace = false, focusProblems = true } = {}) {
  if (!checkRange({ focus: focusProblems })) return;
  current = { ...readForm(), page: 1, size: current.size };
  go({ replace });
}

/* ---------- Loading and rendering ---------- */

let latestRequest = 0; // replies to older requests that arrive late are ignored

async function load() {
  const request = ++latestRequest;
  const params = toParams(current, { paging: false });
  params.set('page', String(current.page));
  params.set('size', String(current.size));
  setBusy(view.table, true);
  view.summary.textContent = 'Loading…';
  try {
    const reply = await api(`/api/events?${params}`);
    if (request !== latestRequest) return;
    setBusy(view.table, false);
    lastPage = Math.max(1, Math.ceil(reply.total / reply.size));
    if (current.page > lastPage) {
      // A bookmarked page that no longer exists: show the last one instead.
      current = { ...current, page: lastPage };
      go({ replace: true });
      return;
    }
    render(reply);
  } catch (err) {
    if (request !== latestRequest || err.status === 401) return;
    setBusy(view.table, false);
    view.body.replaceChildren();
    view.empty.hidden = true;
    view.pager.hidden = true;
    view.summary.textContent = err.status === 400
      ? `These filters cannot be used: ${err.message}.`
      : `Could not load events: ${err.message}`;
  }
}

function ownerCell(event) {
  if (!event.owner_name) return el('span', { className: 'muted' }, 'Not registered');
  return event.flat ? `${event.owner_name}, ${event.flat}` : event.owner_name;
}

function guardCell(event) {
  if (event.resolved_action) {
    const verb = event.resolved_action === 'approve' ? 'Approved' : 'Denied';
    return el('span', { title: formatTime(event.resolved_at) },
      event.resolved_by_name ? `${verb} by ${event.resolved_by_name}` : verb);
  }
  return NEEDS_GUARD.has(event.decision) ? el('span', { className: 'muted' }, 'Waiting') : '';
}

/** Guards' notes, folded away until opened: "2 notes". */
function notesCell(event) {
  const notes = event.notes ?? [];
  if (notes.length === 0) return '';
  return el('details', {},
    el('summary', {}, `${notes.length} note${notes.length === 1 ? '' : 's'}`),
    el('ul', {}, notes.map((note) => el('li', {}, note.text,
      el('span', { className: 'muted small' }, ` (${note.username ?? 'someone'}, `, timeEl(note.created_at), ')')))));
}

function imageCell(event) {
  const file = event.image_full ?? event.image_plate;
  if (!file) return '';
  return el('a', { href: `/snapshots/${encodeURIComponent(file)}`, target: '_blank', rel: 'noopener' }, 'View');
}

function eventRow(event) {
  return el('tr', {},
    el('td', { className: 'col-time' }, timeEl(event.received_at)),
    el('td', {}, plateLink(event.plate)),
    el('td', {}, badge(event.decision)),
    el('td', { className: 'col-reason' }, event.reason ?? ''),
    el('td', { className: 'col-owner' }, ownerCell(event)),
    el('td', { className: 'col-device' }, event.device_name, el('span', { className: 'muted' }, ` ${event.direction}`)),
    el('td', { className: 'num' }, String(event.confidence)),
    el('td', {}, guardCell(event)),
    el('td', { className: 'col-notes' }, notesCell(event)),
    el('td', { className: 'col-image' }, imageCell(event)));
}

/** The filters in words, for the printed page's header: "Decision: review · From 2026-12-01". */
function filtersText() {
  const { elements } = view.form;
  const parts = [];
  if (current.plate) parts.push(`Plate: ${current.plate}`);
  if (current.decision) parts.push(`Decision: ${current.decision}`);
  if (current.device) parts.push(`Device: ${elements.device.selectedOptions[0]?.textContent ?? current.device}`);
  if (current.from) parts.push(`From ${current.from}`);
  if (current.to) parts.push(`To ${current.to}`);
  if (current.pending === '1') parts.push('Only awaiting review');
  return parts.length ? parts.join(' · ') : 'All events';
}

function render({ items, page, size, total }) {
  view.body.replaceChildren(...items.map(eventRow));
  view.empty.hidden = items.length > 0;
  const filtered = FILTERS.some((key) => current[key]);
  const first = (page - 1) * size + 1;
  view.summary.textContent = total === 0
    ? ''
    : `Showing ${first}-${first + items.length - 1} of ${total} ${filtered ? 'matching ' : ''}events.`;
  setPrintContext(`${filtersText()}. ${view.summary.textContent} Page ${page} of ${lastPage}.`);

  view.pager.hidden = total === 0;
  view.pageInfo.textContent = `Page ${page} of ${lastPage}`;
  for (const button of view.pager.querySelectorAll('button[data-page]')) {
    const back = button.dataset.page === 'first' || button.dataset.page === 'prev';
    button.disabled = back ? page <= 1 : page >= lastPage;
  }
}

/* ---------- CSV export (admins) ---------- */

/**
 * Download the current filters as CSV. Fetched rather than linked, so a refusal (too many
 * rows, session ended) shows as a message instead of a saved error page.
 */
async function exportCsv() {
  const button = view.exportButton;
  button.disabled = true;
  button.textContent = 'Preparing...';
  try {
    const response = await fetch(`/api/events/export.csv?${toParams(current, { paging: false })}`, { credentials: 'same-origin' });
    if (response.status === 401) {
      goToLogin();
      return;
    }
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.error ?? `${response.status} ${response.statusText}`);
    }
    // The server names the file after the dates; the name only ever holds digits and dashes.
    const name = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ?? 'gate-events.csv';
    const url = URL.createObjectURL(await response.blob());
    const link = el('a', { href: url, download: name, hidden: true });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000); // free the file's memory once the download has it
    toast(`Downloaded ${name}.`);
  } catch (err) {
    toast(`Could not export: ${err.message}`, { kind: 'error' });
  } finally {
    button.disabled = false;
    button.textContent = 'Export CSV';
  }
}

/* ---------- Events ---------- */

view.form.addEventListener('submit', (event) => {
  event.preventDefault(); // Apply (or Enter) filters at once instead of reloading the page
  applyFilters();
});

// Lists, dates and the checkbox apply as soon as they change; the plate applies once typing
// pauses, replacing the history entry so each keystroke does not become a Back step.
view.form.addEventListener('change', (event) => {
  if (event.target.name !== 'plate') applyFilters({ focusProblems: false });
});
const plateTyped = debounce(() => applyFilters({ replace: true, focusProblems: false }), TYPING_DELAY_MS);
view.form.elements.plate.addEventListener('input', plateTyped);

function clearFilters() {
  view.form.reset();
  applyFilters();
}
$('#clear').addEventListener('click', clearFilters);
// The empty state's button: clear, then put focus back at the top of the filters.
$('#empty-clear').addEventListener('click', () => {
  clearFilters();
  view.form.elements.plate.focus();
});

// Event delegation: one listener for the four page buttons.
view.pager.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-page]');
  if (!button || button.disabled) return;
  const page = { first: 1, prev: current.page - 1, next: current.page + 1, last: lastPage }[button.dataset.page];
  current = { ...current, page };
  go();
});

view.size.addEventListener('change', () => {
  current = { ...current, size: Number(view.size.value), page: 1 };
  go();
});

// Back and Forward move between filtered views: show what the address now says.
window.addEventListener('popstate', () => {
  current = readUrl();
  fillForm(current);
  load();
});

/* ---------- Start ---------- */

async function start() {
  const user = await initNav();
  if (user.role === 'admin') {
    view.exportButton.hidden = false;
    view.exportButton.addEventListener('click', exportCsv);
  }
  const { devices } = await api('/api/devices');
  view.form.elements.device.append(...devices.map((device) =>
    el('option', { value: String(device.id) }, `${device.name} (${device.direction})`)));
  fillForm(current);
  await load();
}

start().catch((err) => {
  // 401: not logged in, and api() is already taking the browser to the login page.
  if (err.status !== 401) toast(`Could not start the History page: ${err.message}`, { kind: 'error' });
});
