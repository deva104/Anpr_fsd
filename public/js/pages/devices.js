// Devices page (plug and play): every gate lane and the input that feeds it, with when it
// was last heard from. Admins add devices, rename them, switch them off and on, rotate camera
// tokens and read the setup instructions; guards see the list only (the server refuses their
// changes with 403 anyway). The list stays current over the WebSocket, so a new camera's
// first read shows it as online here straight away.
import { api } from '../api.js';
import { initNav, setSiteName } from '../nav.js';
import { connectLive } from '../ws.js';
import {
  confirmDialog, deviceStatus, el, replaceKeepingFocus, setBusy, setClockOffset, timeEl, toast,
} from '../ui.js';
import { createDeviceForm, createSetupDialog } from './device-dialogs.js';

const SEEN_REFRESH_MS = 10_000; // "Online" turns into a plain time without a reload

const $ = (selector) => document.querySelector(selector);
const view = {
  body: $('#devices-body'),
  empty: $('#devices-empty'),
  loading: $('#devices-loading'),
  table: $('#devices-table'),
  add: $('#add-device'),
  readOnly: $('#read-only'),
  adminHeaders: document.querySelectorAll('.devices-table .col-token, .devices-table .col-actions'),
};

const state = {
  devices: new Map(),  // id -> device, in id order
  usesToken: new Map(), // adapter type -> true / false (admins only, from /api/adapters)
  isAdmin: false,
  clockOffset: 0,      // server clock minus browser clock, in seconds
};
const serverNow = () => Date.now() / 1000 + state.clockOffset;

/* ---------- Loading ---------- */

async function load() {
  setBusy(view.table, true);
  try {
    const reply = await api('/api/devices');
    state.clockOffset = reply.now - Date.now() / 1000;
    setClockOffset(state.clockOffset);
    state.devices = new Map(reply.devices.map((device) => [device.id, device]));
    render();
  } finally {
    setBusy(view.table, false);
    view.loading.hidden = true;
  }
}

function reload() {
  load().catch((err) => toast(`Could not load devices: ${err.message}`, { kind: 'error' }));
}

/* ---------- Rendering ---------- */

function lastSeen(device) {
  const { status } = deviceStatus(device, serverNow());
  // The dot is decoration; "Online" and the time are the information.
  return [
    el('span', { className: 'dot', dataset: { status }, 'aria-hidden': 'true' }),
    status === 'online' ? 'Online, ' : null,
    timeEl(device.last_seen_at),
  ];
}

function enabledBadge(device) {
  return device.enabled
    ? el('span', { className: 'badge', dataset: { decision: 'allowed' } }, 'Enabled')
    : el('span', { className: 'badge', dataset: { decision: 'unknown' } }, 'Disabled');
}

function tokenText(device) {
  if (!state.usesToken.get(device.adapter_type)) return el('span', { className: 'muted' }, 'Not needed');
  if (!device.token_hint) return el('span', { className: 'muted' }, 'None');
  // Enough to check which token a camera has, without showing the token.
  return el('span', { className: 'mono', title: 'Last 4 characters of the token' }, `...${device.token_hint}`);
}

const actionButton = (action, label, ariaLabel, className = null) =>
  el('button', { type: 'button', className, dataset: { action }, 'aria-label': ariaLabel }, label);

function deviceRow(device) {
  const cells = [
    el('td', {}, el('strong', {}, device.name)),
    el('td', { className: 'col-type' }, device.adapter_label),
    el('td', {}, device.direction),
    el('td', { className: 'seen' }, lastSeen(device)),
    el('td', {}, enabledBadge(device)),
  ];
  if (state.isAdmin) {
    cells.push(
      el('td', { className: 'col-token' }, tokenText(device)),
      el('td', { className: 'col-actions' },
        el('div', { className: 'row-actions' },
          actionButton('edit', 'Edit', `Edit ${device.name}`),
          actionButton('setup', 'Setup', `Setup instructions for ${device.name}`),
          state.usesToken.get(device.adapter_type) ? actionButton('rotate', 'Rotate token', `New token for ${device.name}`) : null,
          device.enabled
            ? actionButton('toggle', 'Disable', `Disable ${device.name}`, 'danger')
            : actionButton('toggle', 'Enable', `Enable ${device.name}`, 'approve'))),
    );
  }
  return el('tr', { dataset: { deviceId: device.id, enabled: String(device.enabled) } }, cells);
}

function render() {
  replaceKeepingFocus(view.body, [...state.devices.values()].map(deviceRow), 'deviceId');
  view.empty.hidden = state.devices.size > 0;
  view.empty.replaceChildren(...(state.isAdmin
    ? ['No devices yet. ', el('button', { type: 'button', onclick: () => form.open() }, 'Add the first device')]
    : ['No devices yet. An admin adds them on this page.']));
}

const rowOf = (id) => view.body.querySelector(`tr[data-device-id="${Number(id)}"]`);

/**
 * Store a new or changed device and redraw only its row. Heartbeats arrive every few
 * seconds, and redrawing the whole table would take keyboard focus off the buttons.
 */
function upsert(device) {
  const merged = { ...state.devices.get(device.id), ...device };
  state.devices.set(device.id, merged);
  const row = deviceRow(merged);
  const old = rowOf(device.id);
  if (!old) {
    view.body.append(row);
    view.empty.hidden = true;
    return;
  }
  const focused = old.contains(document.activeElement) ? document.activeElement.dataset.action : null;
  old.replaceWith(row);
  if (focused) row.querySelector(`[data-action="${focused}"]`)?.focus();
}

/** Update only the "Last seen" cells. */
function refreshSeen() {
  for (const device of state.devices.values()) {
    rowOf(device.id)?.querySelector('.seen').replaceChildren(...lastSeen(device));
  }
}

/* ---------- Actions (admins) ---------- */

let form = null;
let setupDialog = null;

async function toggleEnabled(device) {
  const enabled = !device.enabled;
  if (!enabled) {
    const sure = await confirmDialog(
      `Disable ${device.name}? Its reads are refused until it is enabled again, and it leaves the Gate simulator's list.`,
      { confirmLabel: 'Disable', danger: true });
    if (!sure) return;
  }
  const { device: saved } = await api(`/api/devices/${device.id}`, { method: 'PUT', body: { enabled } });
  upsert(saved);
  toast(`${saved.name} is ${saved.enabled ? 'enabled' : 'disabled'}.`);
}

async function rotateToken(device) {
  const sure = await confirmDialog(
    `Give ${device.name} a new token? The current one stops working at once, so the camera cannot send reads until you enter the new URL or token in it.`,
    { confirmLabel: 'Rotate token', danger: true });
  if (!sure) return;
  const reply = await api(`/api/devices/${device.id}/rotate-token`, { method: 'POST' });
  upsert(reply.device);
  setupDialog.show({ title: `New token for ${reply.device.name}`, url: reply.url, token: reply.token, setup: reply.setup });
}

async function showSetup(device) {
  const reply = await api(`/api/devices/${device.id}/setup`);
  setupDialog.show({
    title: `Setup for ${reply.device.name}`,
    url: reply.url,
    token: null,
    setup: reply.setup,
    tokenHidden: Boolean(state.usesToken.get(device.adapter_type)),
  });
}

const ACTIONS = {
  edit: (device) => form.open(device),
  setup: showSetup,
  rotate: rotateToken,
  toggle: toggleEnabled,
};

// Event delegation: one listener for every button in the table, however often rows are redrawn.
view.body.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const device = state.devices.get(Number(button.closest('tr').dataset.deviceId));
  if (!device) return;
  try {
    await ACTIONS[button.dataset.action](device);
  } catch (err) {
    toast(err.status === 404 ? 'That device no longer exists.' : `Could not do that: ${err.message}`, { kind: 'error' });
    if (err.status === 404) reload();
  }
});

function onSaved(reply, { isNew }) {
  upsert(reply.device);
  if (isNew) {
    setupDialog.show({ title: `${reply.device.name} is ready`, url: reply.url, token: reply.token, setup: reply.setup });
  } else {
    toast(`${reply.device.name} saved.`);
  }
}

/* ---------- Live updates ---------- */

function listen(live) {
  // Sent when any admin adds or changes a device, and on camera heartbeats.
  live.on('device:status', upsert);
  live.on('settings:updated', ({ values }) => setSiteName(values.siteName));
  live.on('event:new', (event) => {
    const device = state.devices.get(event.device_id);
    if (device && (device.last_seen_at ?? 0) < event.received_at) upsert({ ...device, last_seen_at: event.received_at });
  });
  // Messages sent while disconnected are lost, so load the list again after a reconnect.
  live.on('open', ({ reconnected }) => {
    if (reconnected) reload();
  });
}

/* ---------- Start ---------- */

async function start() {
  const user = await initNav();
  state.isAdmin = user.role === 'admin';
  view.add.hidden = !state.isAdmin;
  view.readOnly.hidden = state.isAdmin;
  for (const header of view.adminHeaders) header.hidden = !state.isAdmin;

  if (state.isAdmin) {
    const { adapters } = await api('/api/adapters');
    state.usesToken = new Map(adapters.map(({ type, usesToken }) => [type, usesToken]));
    form = createDeviceForm({ dialog: $('#device-dialog'), onSaved });
    form.setAdapters(adapters);
    setupDialog = createSetupDialog($('#setup-dialog'));
    view.add.addEventListener('click', () => form.open());
  }

  await load();
  listen(connectLive());
  setInterval(refreshSeen, SEEN_REFRESH_MS);
}

start().catch((err) => {
  // 401: not logged in, and api() is already taking the browser to the login page.
  if (err.status !== 401) toast(`Could not start the Devices page: ${err.message}`, { kind: 'error' });
});
