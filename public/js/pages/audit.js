// Audit log page (admins): who did what and when, newest first, paged. The page number is
// kept in the address bar like the History page. Each entry's stored details (JSON) are
// turned into a readable sentence here; all of it is inserted as text, never as HTML.
import { api } from '../api.js';
import { initNav } from '../nav.js';
import { el, formatDate, formatTime, setBusy, timeEl, toast } from '../ui.js';

const PAGE_SIZE = 50;

const $ = (selector) => document.querySelector(selector);
const view = {
  body: $('#audit-body'),
  empty: $('#audit-empty'),
  summary: $('#summary'),
  table: $('#audit-table'),
  pager: $('#pager'),
  pageInfo: $('#page-info'),
};

const ACTION_LABEL = {
  'auth.login': 'Logged in',
  'auth.login_failed': 'Failed login',
  'auth.logout': 'Logged out',
  'vehicle.create': 'Added vehicle',
  'vehicle.update': 'Changed vehicle',
  'vehicle.delete': 'Deleted vehicle',
  'device.create': 'Added device',
  'device.update': 'Changed device',
  'device.rotate_token': 'New device token',
  'event.resolve': 'Resolved event',
  'events.export': 'Exported CSV',
  'event.note': 'Added note',
  'gate.manual_open': 'Opened gate by hand',
  'alert.ack': 'Acknowledged alert',
  'auth.password_change': 'Changed own password',
  'auth.sign_out_everywhere': 'Signed out everywhere',
  'user.create': 'Added user',
  'user.deactivate': 'Deactivated user',
  'user.reactivate': 'Reactivated user',
  'user.role_change': 'Changed user role',
  'user.reset_password': 'Reset password',
  'settings.update': 'Changed settings',
  'vehicle.import': 'Imported vehicles',
  'pass.create': 'Created pass',
  'pass.cancel': 'Cancelled pass',
};

const PASS_TYPE = { guest: 'guest', cab: 'cab', delivery: 'delivery', service: 'service' };

// Setting keys as the Settings page names them.
const SETTING_LABEL = {
  siteName: 'Site name',
  confAuto: 'Auto-approve confidence',
  debounceSeconds: 'Debounce seconds',
  gateOpenSeconds: 'Gate open seconds',
  exitPolicy: 'Exit policy',
  visitorSlots: 'Visitor slots',
  visitorMaxMinutes: 'Visitor max minutes',
  deliveryMaxMinutes: 'Delivery max minutes',
  eventRetentionDays: 'Event retention days',
  snapshotRetentionDays: 'Snapshot retention days',
};

// Pass dates are stored as epoch seconds; show them as days, like the Vehicles page.
const DATE_FIELDS = new Set(['valid_from', 'valid_until']);

function show(field, value) {
  if (value === null || value === '') return '(none)';
  return DATE_FIELDS.has(field) && typeof value === 'number' ? formatDate(value) : String(value);
}

/** "status: allowed -> blocked; valid_until: (none) -> 31 Dec 2026" */
function describeChanges(changes = {}) {
  return Object.entries(changes)
    .map(([field, [before, after]]) => `${field}: ${show(field, before)} -> ${show(field, after)}`)
    .join('; ');
}

/** One readable line per kind of entry; anything unknown falls back to key: value pairs. */
const DESCRIBE = {
  'auth.login': (d) => `from ${d.ip}`,
  'auth.login_failed': (d) => `from ${d.ip}${d.locked ? '; account locked for 10 minutes' : ''}`,
  'auth.logout': () => '',
  'vehicle.create': (d) => `${d.plate} (${d.owner_name}, ${d.category}, ${d.status})`,
  'vehicle.update': (d) => `${d.plate}: ${describeChanges(d.changes)}`,
  'vehicle.delete': (d) => `${d.plate} (${d.owner_name})`,
  'device.create': (d) => `${d.name} (${d.adapter_type}, ${d.direction})`,
  'device.update': (d) => `${d.name}: ${describeChanges(d.changes)}`,
  'device.rotate_token': (d) => `${d.name}: new token ending ...${d.token_hint}`,
  'event.resolve': (d, entry) => `${d.action === 'approve' ? 'Approved' : 'Denied'} ${d.plate} (${d.decision}), event #${entry.entity_id}`,
  'event.note': (d, entry) => `${d.plate}, event #${entry.entity_id}: "${d.text}"`,
  'gate.manual_open': (d) => `${d.device}: ${d.reason}`,
  'alert.ack': (d) => d.message,
  'auth.password_change': (d) => `from ${d.ip}; other sessions ended`,
  'auth.sign_out_everywhere': (d) => `from ${d.ip}; every session ended`,
  'user.create': (d) => `${d.username} (${d.role}), with a temporary password`,
  'user.deactivate': (d) => `${d.username}; signed out everywhere`,
  'user.reactivate': (d) => d.username,
  'user.role_change': (d) => `${d.username}: ${d.from} -> ${d.to}; signed out everywhere`,
  'user.reset_password': (d) => `${d.username}: new temporary password; signed out everywhere`,
  'vehicle.import': (d) => `${d.added} added, ${d.skipped} skipped, of ${d.file_rows ?? d.rows} rows in the file`,
  'pass.create': (d) => `${d.plate}: ${PASS_TYPE[d.type] ?? d.type} for ${d.host_flat}, ${formatTime(d.valid_from)} to ${formatTime(d.valid_until)}${d.uses_allowed === 1 ? ', one entry' : ''}`,
  'pass.cancel': (d) => `${d.plate} (${d.host_flat})`,
  'settings.update': (d) => Object.entries(d.changes ?? {})
    .map(([key, [before, after]]) => `${SETTING_LABEL[key] ?? key}: ${before} -> ${after}`)
    .join('; '),
  'events.export': (d) => {
    const filters = Object.entries(d.filters ?? {}).map(([key, value]) => `${key}=${value}`).join(', ');
    return `${d.rows} events${filters ? `, filters: ${filters}` : ', no filters'}`;
  },
};

function describe(entry) {
  const details = entry.details ?? {};
  try {
    const known = DESCRIBE[entry.action];
    if (known) return known(details, entry);
  } catch {
    // Older or unexpected details: fall through to the plain listing.
  }
  return Object.entries(details).map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`).join(', ');
}

function entryRow(entry) {
  return el('tr', {},
    el('td', { className: 'col-time' }, timeEl(entry.created_at)),
    el('td', {}, entry.username ?? (entry.user_id === null ? 'system' : `user #${entry.user_id}`)),
    el('td', {}, ACTION_LABEL[entry.action] ?? entry.action),
    el('td', { className: 'col-details' }, describe(entry)));
}

/* ---------- Paging (page number in the address bar) ---------- */

const pageFromUrl = () => Math.max(1, Number.parseInt(new URLSearchParams(location.search).get('page'), 10) || 1);
let page = pageFromUrl();
let lastPage = 1;

function setPage(next, { replace = false } = {}) {
  page = next;
  const url = page > 1 ? `?page=${page}` : location.pathname;
  if (replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
  load();
}

async function load() {
  setBusy(view.table, true);
  view.summary.textContent = 'Loading…';
  try {
    const reply = await api(`/api/audit?page=${page}&size=${PAGE_SIZE}`);
    setBusy(view.table, false);
    lastPage = Math.max(1, Math.ceil(reply.total / reply.size));
    if (page > lastPage) {
      setPage(lastPage, { replace: true });
      return;
    }
    view.body.replaceChildren(...reply.items.map(entryRow));
    view.empty.hidden = reply.items.length > 0;
    const first = (page - 1) * reply.size + 1;
    view.summary.textContent = reply.total ? `Showing ${first}-${first + reply.items.length - 1} of ${reply.total} entries.` : '';
    view.pager.hidden = reply.total <= reply.size;
    view.pageInfo.textContent = `Page ${page} of ${lastPage}`;
    for (const button of view.pager.querySelectorAll('button[data-page]')) {
      const back = button.dataset.page === 'first' || button.dataset.page === 'prev';
      button.disabled = back ? page <= 1 : page >= lastPage;
    }
  } catch (err) {
    setBusy(view.table, false);
    if (err.status === 401) return;
    view.summary.textContent = err.status === 403 ? 'Only an admin can see the audit log.' : `Could not load the audit log: ${err.message}`;
  }
}

// Event delegation: one listener for the four page buttons.
view.pager.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-page]');
  if (!button || button.disabled) return;
  setPage({ first: 1, prev: page - 1, next: page + 1, last: lastPage }[button.dataset.page]);
});

window.addEventListener('popstate', () => {
  page = pageFromUrl();
  load();
});

async function start() {
  await initNav();
  await load();
}

start().catch((err) => {
  if (err.status !== 401) toast(`Could not start the Audit log page: ${err.message}`, { kind: 'error' });
});
