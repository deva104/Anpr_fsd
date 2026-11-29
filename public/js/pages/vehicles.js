// Vehicles page: search the registry, and (admins only) add, edit, block / allow and
// delete vehicles. Guards see the same list without the buttons; the server refuses their
// changes with 403 anyway, so hiding the buttons is only for a tidy page.
import { api } from '../api.js';
import { initNav } from '../nav.js';
import { badge, confirmDialog, debounce, el, formatDate, plateBox, toast } from '../ui.js';
import { createVehicleForm } from './vehicle-form.js';

const SEARCH_DELAY_MS = 250;
const CATEGORY_LABEL = { resident: 'Resident', staff: 'Staff', visitor: 'Visitor', delivery: 'Delivery' };

const $ = (selector) => document.querySelector(selector);
const view = {
  search: $('#search'),
  count: $('#count'),
  body: $('#vehicles-body'),
  empty: $('#vehicles-empty'),
  add: $('#add-vehicle'),
  readOnly: $('#read-only'),
  actionsHeader: $('.vehicles-table .col-actions'),
};

const state = {
  vehicles: new Map(), // id -> vehicle, in the order the server sent them (by plate)
  total: 0,
  limit: 0,
  now: 0,              // server clock when the list was loaded, for "pass expired"
  isAdmin: false,
};

/* ---------- Loading ---------- */

let latestRequest = 0; // replies to older searches that arrive late are ignored

async function load() {
  const request = ++latestRequest;
  const q = view.search.value.trim();
  const reply = await api(`/api/vehicles?${new URLSearchParams(q ? { q } : {})}`);
  if (request !== latestRequest) return;
  state.vehicles = new Map(reply.items.map((vehicle) => [vehicle.id, vehicle]));
  state.total = reply.total;
  state.limit = reply.limit;
  state.now = reply.now;
  render();
}

function reload() {
  load().catch((err) => toast(`Could not load vehicles: ${err.message}`, { kind: 'error' }));
}

/** Keep the search in the address bar, so a reload or a shared link shows the same list. */
function rememberSearch() {
  const url = new URL(location.href);
  const q = view.search.value.trim();
  if (q) url.searchParams.set('q', q);
  else url.searchParams.delete('q');
  history.replaceState(null, '', url);
}

/* ---------- Rendering ---------- */

/** Pass dates, judged by the server's clock like the gate does. */
function passCell({ valid_from: from, valid_until: until }) {
  if (until !== null && state.now > until) {
    return [badge('expired'), ` ${formatDate(until)}`];
  }
  if (from !== null && state.now < from) {
    return [el('span', { className: 'badge', dataset: { decision: 'review' } }, 'Not yet valid'), ` from ${formatDate(from)}`];
  }
  if (until !== null) return `Until ${formatDate(until)}`;
  return el('span', { className: 'muted' }, 'No end date');
}

function vehicleRow(vehicle) {
  const cells = [
    el('td', {}, plateBox(vehicle.plate)),
    el('td', { className: 'col-owner' }, vehicle.owner_name),
    el('td', {}, vehicle.flat ?? ''),
    el('td', { className: 'col-category' }, CATEGORY_LABEL[vehicle.category] ?? vehicle.category),
    el('td', {}, badge(vehicle.status)),
    el('td', { className: 'pass' }, passCell(vehicle)),
    el('td', { className: 'col-phone' }, vehicle.phone ?? ''),
    // The full note is in the tooltip when the cell is cut short.
    el('td', { className: 'col-notes', title: vehicle.notes ?? null }, vehicle.notes ?? ''),
  ];
  if (state.isAdmin) {
    const blocked = vehicle.status === 'blocked';
    cells.push(el('td', { className: 'col-actions' },
      el('div', { className: 'row-actions' },
        el('button', { type: 'button', dataset: { action: 'edit' }, 'aria-label': `Edit ${vehicle.plate}` }, 'Edit'),
        el('button', {
          type: 'button',
          className: blocked ? 'approve' : 'danger',
          dataset: { action: 'toggle' },
          'aria-label': `${blocked ? 'Allow' : 'Block'} ${vehicle.plate}`,
        }, blocked ? 'Allow' : 'Block'),
        el('button', { type: 'button', className: 'danger', dataset: { action: 'delete' }, 'aria-label': `Delete ${vehicle.plate}` }, 'Delete'))));
  }
  return el('tr', { dataset: { vehicleId: vehicle.id } }, cells);
}

function render() {
  const rows = [...state.vehicles.values()].map(vehicleRow);
  view.body.replaceChildren(...rows);

  const q = view.search.value.trim();
  view.empty.hidden = rows.length > 0;
  view.empty.textContent = q ? `No vehicle matches "${q}".` : 'No vehicles registered yet.';

  const shown = rows.length;
  if (state.total > shown) view.count.textContent = `Showing the first ${shown} of ${state.total}. Search to narrow the list.`;
  else if (q) view.count.textContent = `${shown} matching`;
  else view.count.textContent = `${shown} registered`;
}

/* ---------- Actions (admins) ---------- */

async function toggleStatus(vehicle) {
  const status = vehicle.status === 'blocked' ? 'allowed' : 'blocked';
  if (status === 'blocked') {
    const sure = await confirmDialog(`Block ${vehicle.plate} (${vehicle.owner_name})? The gate will refuse it and sound the alarm.`,
      { confirmLabel: 'Block', danger: true });
    if (!sure) return;
  }
  const { vehicle: saved } = await api(`/api/vehicles/${vehicle.id}`, { method: 'PUT', body: { status } });
  state.vehicles.set(saved.id, saved);
  render();
  toast(`${saved.plate} is now ${saved.status}.`);
}

async function deleteVehicle(vehicle) {
  const sure = await confirmDialog(
    `Delete ${vehicle.plate} (${vehicle.owner_name}) from the registry? Its past gate events stay in the history.`,
    { confirmLabel: 'Delete', danger: true });
  if (!sure) return;
  await api(`/api/vehicles/${vehicle.id}`, { method: 'DELETE' });
  state.vehicles.delete(vehicle.id);
  state.total -= 1;
  render();
  toast(`${vehicle.plate} deleted.`);
}

let form = null;
const ACTIONS = {
  edit: (vehicle) => form.open(vehicle),
  toggle: toggleStatus,
  delete: deleteVehicle,
};

// Event delegation: one listener for every button in the table, however often it is redrawn.
view.body.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const vehicle = state.vehicles.get(Number(button.closest('tr').dataset.vehicleId));
  if (!vehicle) return;
  try {
    await ACTIONS[button.dataset.action](vehicle);
  } catch (err) {
    toast(err.status === 404 ? 'That vehicle was already deleted.' : `Could not save: ${err.message}`, { kind: 'error' });
    if (err.status === 404) reload();
  }
});

/* ---------- Start ---------- */

async function start() {
  const user = await initNav();
  state.isAdmin = user.role === 'admin';
  view.add.hidden = !state.isAdmin;
  view.actionsHeader.hidden = !state.isAdmin;
  view.readOnly.hidden = state.isAdmin;

  if (state.isAdmin) {
    form = createVehicleForm({
      dialog: $('#vehicle-dialog'),
      onSaved(vehicle, { isNew }) {
        toast(isNew ? `${vehicle.plate} added.` : `${vehicle.plate} saved.`);
        reload(); // the list is sorted and filtered by the server
      },
    });
    view.add.addEventListener('click', () => form.open());
  }

  view.search.value = new URLSearchParams(location.search).get('q') ?? '';
  const searchSoon = debounce(() => {
    rememberSearch();
    reload();
  }, SEARCH_DELAY_MS);
  view.search.addEventListener('input', searchSoon);
  $('#search-form').addEventListener('submit', (event) => {
    event.preventDefault(); // Enter searches at once instead of reloading the page
    rememberSearch();
    reload();
  });

  await load();
}

start().catch((err) => {
  if (err.status !== 401) toast(`Could not start the Vehicles page: ${err.message}`, { kind: 'error' });
});
