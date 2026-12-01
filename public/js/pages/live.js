// Live Gate page: gate lanes, latest vehicle, live feed, review queue, alarm and simulator.
// Data is loaded once over HTTP, then kept current by WebSocket messages; after a reconnect
// everything is loaded again, because messages sent while offline are not replayed.
import { api } from '../api.js';
import { connectLive } from '../ws.js';
import { initNav } from '../nav.js';
import { createAlarm } from '../alarm.js';
import {
  DECISION_LABEL, announce, badge, confirmDialog, debounce, deviceStatus, el, formatPlate, plateBox,
  replaceKeepingFocus, setBusy, setClockOffset, timeEl, toast,
} from '../ui.js';
import { initSimulator } from './live-simulator.js';
import { initTodayStats } from './live-stats.js';

const FEED_SIZE = 25;
const QUEUE_SIZE = 50;
const NEEDS_GUARD = new Set(['review', 'unknown', 'expired']);

const state = {
  events: new Map(),   // id -> event, for everything currently on screen
  feed: [],            // event ids, newest first
  queue: [],           // ids of events awaiting a guard, newest first
  queueTotal: 0,       // the queue can be longer than what is listed
  devices: new Map(),  // id -> device
  barriers: new Map(), // device id -> { state, since, eventId }
  shownId: null,       // event in the "Latest vehicle" panel
  clockOffset: 0,      // server clock minus browser clock, in seconds
};

const $ = (selector) => document.querySelector(selector);
const view = {
  lanes: $('#lanes'),
  conn: $('#conn'),
  latest: $('#latest-body'),
  feed: $('#feed-body'),
  queue: $('#queue'),
  queueEmpty: $('#queue-empty'),
  queueCount: $('#review-count'),
  mute: $('#mute'),
  announce: $('#announce'),
  feedTable: $('#feed-table'),
};

const alarm = createAlarm();
const serverNow = () => Date.now() / 1000 + state.clockOffset;
const isPending = (event) => NEEDS_GUARD.has(event.decision) && event.resolved_action === null;
const byNewest = (a, b) => {
  const x = state.events.get(a);
  const y = state.events.get(b);
  return y.received_at - x.received_at || y.id - x.id;
};
const unique = (ids) => [...new Set(ids)];

/* ---------- State changes ---------- */

/**
 * Store an event (new or changed) and keep the feed, queue and queue count consistent.
 * justResolved: the event was waiting for a guard until a moment ago. Needed when this tab
 * never loaded it (beyond the first 50 in the queue), so the count still goes down.
 */
function applyEvent(event, { isNew = false, justResolved = false } = {}) {
  const before = state.events.get(event.id);
  // An update to an event we never saw: assume its pending state did not change, unless it
  // was just resolved, which only ever happens to a waiting event.
  const wasPending = before ? isPending(before) : justResolved || (!isNew && isPending(event));
  state.events.set(event.id, event);

  if (isNew || state.feed.includes(event.id)) {
    state.feed = unique([event.id, ...state.feed]).sort(byNewest).slice(0, FEED_SIZE);
  }

  const pendingNow = isPending(event);
  if (pendingNow && !wasPending) state.queueTotal += 1;
  if (!pendingNow && wasPending) state.queueTotal = Math.max(0, state.queueTotal - 1);
  state.queue = pendingNow
    ? unique([event.id, ...state.queue]).sort(byNewest).slice(0, QUEUE_SIZE)
    : state.queue.filter((id) => id !== event.id);

  forgetUnused();
}

/**
 * After items leave the queue, show the next waiting ones (only the newest 50 are loaded).
 * Events this tab already holds are kept as they are: they may be newer than the reply.
 */
async function refillQueue() {
  const queue = await api(`/api/events?pending=1&size=${QUEUE_SIZE}`);
  for (const event of queue.items) if (!state.events.has(event.id)) state.events.set(event.id, event);
  state.queue = unique([...state.queue, ...queue.items.map((e) => e.id)])
    .filter((id) => isPending(state.events.get(id)))
    .sort(byNewest)
    .slice(0, QUEUE_SIZE);
  state.queueTotal = Math.max(queue.total, state.queue.length);
  forgetUnused();
  renderQueue();
}
const refillQueueSoon = debounce(() => {
  refillQueue().catch((err) => toast(`Could not reload the review queue: ${err.message}`, { kind: 'error' }));
}, 300);
const queueNeedsRefill = () => state.queue.length < Math.min(QUEUE_SIZE, state.queueTotal);

/** Drop events that are no longer in the feed, the queue or the latest panel. */
function forgetUnused() {
  const keep = new Set([...state.feed, ...state.queue, state.shownId]);
  for (const id of state.events.keys()) if (!keep.has(id)) state.events.delete(id);
}

function markDeviceSeen(deviceId, at) {
  const device = state.devices.get(deviceId);
  if (device && (device.last_seen_at ?? 0) < at) device.last_seen_at = at;
}

async function loadAll() {
  for (const node of [view.lanes, view.feedTable, view.queue, view.latest]) setBusy(node, true);
  const [{ devices }, gate, feed, queue] = await Promise.all([
    api('/api/devices'),
    api('/api/gate/state'),
    api(`/api/events?size=${FEED_SIZE}`),
    api(`/api/events?pending=1&size=${QUEUE_SIZE}`),
  ]);
  state.clockOffset = gate.now - Date.now() / 1000;
  setClockOffset(state.clockOffset); // "2 min ago" by the server's clock
  state.devices = new Map(devices.map((device) => [device.id, device]));
  state.barriers = new Map(gate.barriers.map((barrier) => [barrier.deviceId, barrier]));

  // Merge rather than replace: a message that arrived while this was loading must stay.
  for (const event of [...feed.items, ...queue.items]) state.events.set(event.id, event);
  state.feed = unique([...feed.items.map((e) => e.id), ...state.feed]).sort(byNewest).slice(0, FEED_SIZE);
  state.queue = unique([...queue.items.map((e) => e.id), ...state.queue])
    .filter((id) => isPending(state.events.get(id)))
    .sort(byNewest)
    .slice(0, QUEUE_SIZE);
  state.queueTotal = Math.max(queue.total, state.queue.length);
  if (!state.events.has(state.shownId)) state.shownId = state.feed[0] ?? null;

  simulator.setDevices(devices);
  forgetUnused();
  renderAll();
  for (const node of [view.lanes, view.feedTable, view.queue, view.latest]) setBusy(node, false);
}

/* ---------- Rendering ---------- */

function renderLanes() {
  const now = serverNow();
  view.lanes.replaceChildren(...[...state.devices.values()].map((device) => {
    const barrier = state.barriers.get(device.id);
    const open = barrier?.state === 'open';
    const { status, text: statusText } = deviceStatus(device, now);
    // The dot is a quick visual cue only; the status is also written out (colour is never
    // the only signal).
    return el('li', { className: 'lane', dataset: { gate: open ? 'open' : 'closed' } },
      el('span', { className: 'dot', dataset: { status }, 'aria-hidden': 'true' }),
      el('strong', {}, device.name),
      el('span', { className: 'muted' }, device.direction),
      el('span', { className: 'status-text' }, statusText),
      el('span', { className: 'gate-text' }, open ? `Gate open · ${Math.max(0, Math.floor(now - barrier.since))} s` : 'Gate closed'));
  }));
}

function ownerText(event) {
  return event.flat ? `${event.owner_name}, flat ${event.flat}` : event.owner_name;
}

/** "No reads yet" with a button that takes keyboard focus straight to the simulator. */
function goToSimulatorButton() {
  return el('button', {
    type: 'button',
    onclick: () => {
      const first = document.querySelector('#presets button') ?? document.querySelector('#sim-plate');
      first?.scrollIntoView({ block: 'center' });
      first?.focus({ preventScroll: true });
    },
  }, 'Go to the simulator');
}

function renderLatest() {
  const event = state.events.get(state.shownId);
  if (!event) {
    view.latest.replaceChildren(el('p', { className: 'empty' }, 'No reads yet. Use the simulator to send one.', goToSimulatorButton()));
    return;
  }

  const banner = el('div', { className: 'banner', dataset: { decision: event.decision } },
    el('span', { className: 'decision' }, DECISION_LABEL[event.decision] ?? event.decision),
    event.reason ?? '');

  // A "possible misread" links the suggested vehicle, whose plate differs from the read.
  const rows = event.vehicle_id !== null && event.vehicle_plate !== event.plate
    ? [['Possible match', `${event.vehicle_plate}, ${ownerText(event)}`]]
    : [['Owner', event.owner_name ? ownerText(event) : 'Not registered']];
  rows.push(
    ['Confidence', `${event.confidence}%`],
    ['Device', `${event.device_name} (${event.direction})`],
    ['Time', timeEl(event.received_at)],
    ['Source', event.source_user_id !== null ? 'Manual entry' : 'Camera'],
    ['Event', `#${event.id}`],
  );
  if (event.resolved_action) {
    const by = event.resolved_by_name ? ` by ${event.resolved_by_name}` : '';
    rows.push(['Resolved', [`${event.resolved_action === 'approve' ? 'Approved' : 'Denied'}${by}, `, timeEl(event.resolved_at)]]);
  }
  const details = el('dl', { className: 'details' }, rows.flatMap(([term, value]) => [el('dt', {}, term), el('dd', {}, value)]));

  const images = [];
  if (event.image_full) {
    images.push(el('img', { src: `/snapshots/${encodeURIComponent(event.image_full)}`, alt: `Camera image of ${event.plate}` }));
  }
  if (event.image_plate) {
    images.push(el('img', { src: `/snapshots/${encodeURIComponent(event.image_plate)}`, alt: `Plate crop of ${event.plate}`, className: 'plate-crop' }));
  }
  const media = images.length
    ? el('div', { className: 'snapshots' }, images)
    : el('p', { className: 'no-image' }, event.source_user_id !== null ? 'No image (manual entry)' : 'No image (the camera sent none)');

  view.latest.replaceChildren(banner, el('div', { className: 'latest-main' }, plateBox(event.plate, { large: true }), details), media);
}

function renderFeed() {
  if (state.feed.length === 0) {
    view.feed.replaceChildren(el('tr', {}, el('td', { colspan: 6, className: 'empty' },
      'No reads yet. Use the simulator to send one.', goToSimulatorButton())));
    return;
  }
  replaceKeepingFocus(view.feed, state.feed.map((id) => {
    const event = state.events.get(id);
    return el('tr', { dataset: { id }, tabindex: 0, 'aria-current': id === state.shownId ? 'true' : null },
      el('td', {}, timeEl(event.received_at)),
      el('td', {}, plateBox(event.plate)),
      el('td', {}, badge(event.decision)),
      el('td', { className: 'col-reason' }, event.reason ?? ''),
      el('td', { className: 'col-device' }, event.device_name),
      el('td', { className: 'num' }, event.confidence));
  }));
}

function renderQueue() {
  view.queueCount.textContent = `(${state.queueTotal})`;
  view.queueEmpty.hidden = state.queue.length > 0;
  replaceKeepingFocus(view.queue, state.queue.map((id) => {
    const event = state.events.get(id);
    return el('li', { dataset: { id }, tabindex: 0, 'aria-current': id === state.shownId ? 'true' : null },
      plateBox(event.plate),
      el('span', { className: 'reason' }, badge(event.decision), ' ', event.reason ?? '', el('br'),
        el('span', { className: 'muted small' }, timeEl(event.received_at), ` · ${event.device_name}`)),
      // The plate in each name tells a screen-reader user which car the button is for.
      el('span', { className: 'actions' },
        el('button', { type: 'button', className: 'approve guard-action', dataset: { action: 'approve' }, 'aria-label': `Approve ${event.plate}` }, 'Approve'),
        el('button', { type: 'button', className: 'danger guard-action', dataset: { action: 'deny' }, 'aria-label': `Deny ${event.plate}` }, 'Deny')));
  }));
}

/** Mark the shown event in the feed and queue without rebuilding them (keeps keyboard focus). */
function markShown() {
  for (const item of [...view.feed.querySelectorAll('tr[data-id]'), ...view.queue.querySelectorAll('li[data-id]')]) {
    if (Number(item.dataset.id) === state.shownId) item.setAttribute('aria-current', 'true');
    else item.removeAttribute('aria-current');
  }
}

function renderAll() {
  renderLanes();
  renderLatest();
  renderFeed();
  renderQueue();
}

function renderMute() {
  view.mute.setAttribute('aria-pressed', String(alarm.isMuted()));
}

/* ---------- Screen-reader announcements ---------- */

// Only reads a guard must act on are announced, at most one every 2 s; a burst becomes the
// newest read plus "N more need attention". The toggle is saved for this browser.
const ANNOUNCE_KEY = 'gate.announce';
const ANNOUNCE_GAP_MS = 2000;
const ANNOUNCED = new Set(['blocked', 'review', 'unknown']);
const announcer = { lastAt: 0, pending: null, skipped: 0, timer: null };

function announcementsOn() {
  try {
    return localStorage.getItem(ANNOUNCE_KEY) !== '0';
  } catch {
    return true; // storage blocked: keep the default
  }
}

function renderAnnounce() {
  view.announce.setAttribute('aria-pressed', String(announcementsOn()));
}

/** "KA05MG1909" -> "KA 05 MG 1909"; a misread such as KA05MG19G9 -> "KA 05 MG 19G9". */
function spokenPlate(plate) {
  const formatted = formatPlate(plate);
  if (formatted !== plate) return formatted;
  const parts = /^([A-Z]{2})(\d{1,2})([A-Z]{1,3})(.+)$/.exec(plate);
  return parts ? parts.slice(1).join(' ') : plate;
}

function announcementFor(event) {
  // Plates inside the reason ("Possible misread of KA05MG1909") are spaced out too.
  const reason = (event.reason ?? '').replace(/\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,12}\b/g, spokenPlate);
  const lowerReason = reason.charAt(0).toLowerCase() + reason.slice(1);
  const plate = spokenPlate(event.plate);
  if (event.decision === 'blocked') return `Blocked vehicle: ${plate}${event.owner_name ? `, ${event.owner_name}` : ''}`;
  if (event.decision === 'review') return `Review needed: ${plate}, ${lowerReason}`;
  return `Unknown vehicle: ${plate}, ${lowerReason || 'not registered'}`;
}

function flushAnnouncement() {
  announcer.timer = null;
  if (!announcer.pending) return;
  const { skipped } = announcer;
  const more = skipped ? ` ${skipped} more ${skipped === 1 ? 'needs' : 'need'} attention.` : '';
  announce(`${announcer.pending}.${more}`);
  announcer.lastAt = Date.now();
  announcer.pending = null;
  announcer.skipped = 0;
}

function announceRead(event) {
  if (!ANNOUNCED.has(event.decision) || !announcementsOn()) return;
  if (announcer.pending) announcer.skipped += 1;
  announcer.pending = announcementFor(event);
  const wait = announcer.lastAt + ANNOUNCE_GAP_MS - Date.now();
  if (wait <= 0) flushAnnouncement();
  else announcer.timer ??= setTimeout(flushAnnouncement, wait);
}

view.announce.addEventListener('click', () => {
  const on = !announcementsOn();
  try {
    localStorage.setItem(ANNOUNCE_KEY, on ? '1' : '0');
  } catch {
    // Not saved: it still applies until the page is reloaded.
  }
  renderAnnounce();
  toast(on ? 'Screen-reader announcements on.' : 'Screen-reader announcements off.');
});

/* ---------- Actions ---------- */

async function show(id) {
  if (!state.events.has(id)) {
    try {
      const { event } = await api(`/api/events/${id}`);
      state.events.set(event.id, event);
    } catch (err) {
      toast(`Could not load event #${id}: ${err.message}`, { kind: 'error' });
      return;
    }
  }
  state.shownId = id;
  renderLatest();
  markShown();
}

async function resolve(id, action) {
  const event = state.events.get(id);
  const question = action === 'approve' ? `Open the gate for ${event.plate}?` : `Deny entry to ${event.plate}?`;
  const confirmed = await confirmDialog(question, { confirmLabel: action === 'approve' ? 'Approve' : 'Deny', danger: action === 'deny' });
  if (!confirmed) return;
  try {
    const reply = await api(`/api/events/${id}/resolve`, { method: 'PATCH', body: { action } });
    // Every other tab updates from the event:resolved message; this one uses the reply too,
    // so it is right even if its WebSocket is reconnecting at this moment.
    onResolved(reply.event);
  } catch (err) {
    // 409 with the event: another guard was quicker; show their decision here.
    if (err.status === 409 && err.data?.event) onResolved(err.data.event);
    toast(`Could not ${action} ${event.plate}: ${err.message}`, { kind: err.status === 409 ? 'warn' : 'error' });
  }
}

// Event ids whose resolution this tab has already counted. The clicking tab gets the same
// resolution twice (its own reply and the broadcast), and the event may already have been
// dropped from memory by then, so the id is remembered here instead.
const countedResolutions = new Set();

/** A resolved event, from this tab's own reply or another tab's event:resolved message. */
function onResolved(event) {
  if (countedResolutions.has(event.id)) {
    if (state.events.has(event.id)) state.events.set(event.id, event);
  } else {
    countedResolutions.add(event.id);
    applyEvent(event, { justResolved: true });
  }
  renderAll();
  if (queueNeedsRefill()) refillQueueSoon();
}

function soundAlarm(event) {
  if (alarm.beep() || alarm.isMuted()) return;
  toast(`Blocked vehicle ${event.plate}. Click anywhere on this page once to allow the alarm sound.`, { kind: 'warn', ms: 8000 });
}

/** After the simulator sends a read: make sure its event is shown even if the socket is down. */
async function onSimulatorResult(reply) {
  if (!Number.isInteger(reply.eventId)) return;
  if (reply.status === 'debounced') {
    // The existing event may have just been improved; reload it so the panel is current.
    try {
      const { event } = await api(`/api/events/${reply.eventId}`);
      applyEvent(event);
    } catch {
      // shown from what we already have
    }
  }
  await show(reply.eventId);
}

/* ---------- Wiring ---------- */

// One listener per list (event delegation), however many rows they hold.
view.feed.addEventListener('click', (event) => {
  const row = event.target.closest('tr[data-id]');
  if (row) show(Number(row.dataset.id));
});
view.queue.addEventListener('click', (event) => {
  const item = event.target.closest('li[data-id]');
  if (!item) return;
  const button = event.target.closest('button[data-action]');
  if (button) resolve(Number(item.dataset.id), button.dataset.action);
  else show(Number(item.dataset.id));
});
for (const list of [view.feed, view.queue]) {
  list.addEventListener('keydown', (event) => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('[data-id]')) {
      event.preventDefault();
      show(Number(event.target.dataset.id));
    }
  });
}

view.mute.addEventListener('click', () => {
  alarm.setMuted(!alarm.isMuted());
  renderMute();
});

/** Keep the page current from WebSocket messages. */
function listen(live) {
  live.on('status', ({ state: connection, retryInMs }) => {
    view.conn.dataset.state = connection;
    view.conn.textContent = {
      connecting: 'Connecting...',
      live: 'Live',
      reconnecting: `Connection lost, retrying in ${Math.round((retryInMs ?? 0) / 1000)} s`,
    }[connection];
  });

  // Every (re)connect: load again, since nothing sent while disconnected is replayed.
  live.on('open', ({ reconnected }) => {
    loadAll().catch((err) => toast(`Could not reload the gate data: ${err.message}`, { kind: 'error' }));
    if (reconnected) todayStats.refresh(); // the first time, start() has just loaded them
  });

  // Any change to an event can change today's numbers; refetched once per burst of reads.
  for (const type of ['event:new', 'event:updated', 'event:resolved']) live.on(type, () => todayStats.refreshSoon());

  live.on('event:new', (event) => {
    applyEvent(event, { isNew: true });
    state.shownId = event.id;
    markDeviceSeen(event.device_id, event.received_at);
    renderAll();
    if (event.decision === 'blocked') soundAlarm(event);
    announceRead(event);
  });

  live.on('event:updated', (event) => {
    const before = state.events.get(event.id)?.decision;
    applyEvent(event);
    renderAll();
    if (event.decision === 'blocked' && before !== 'blocked') soundAlarm(event);
    if (event.decision !== before) announceRead(event);
  });

  live.on('event:resolved', onResolved);

  live.on('gate:state', (barrier) => {
    state.barriers.set(barrier.deviceId, barrier);
    renderLanes();
  });

  // Sent for heartbeats and whenever an admin adds or changes a device, always with the
  // whole device, so a lane added on the Devices page appears here at once.
  live.on('device:status', (device) => {
    const before = state.devices.get(device.id);
    state.devices.set(device.id, { ...before, ...device });
    // A heartbeat only moves last_seen_at. Rebuilding the simulator's device list then
    // would close the list if a guard had it open, so only do it when the list changes.
    const listChanged = !before || ['name', 'direction', 'enabled'].some((key) => before[key] !== device[key]);
    if (listChanged) simulator.setDevices([...state.devices.values()]);
    renderLanes();
  });
}

let simulator = null;
let todayStats = null;

async function start() {
  await initNav();
  simulator = initSimulator({ root: $('#simulator'), onResult: onSimulatorResult });
  todayStats = initTodayStats({ cards: $('#stats'), canvas: $('#hourly-chart'), summary: $('#chart-summary'), table: $('#hourly-table') });
  renderMute();
  renderAnnounce();
  renderAll();
  loadAll().catch((err) => toast(`Could not load the gate data: ${err.message}`, { kind: 'error' }));
  todayStats.refresh();
  listen(connectLive());
  // "Gate open · N s" counts up, and devices fade to idle when they go quiet.
  setInterval(renderLanes, 1000);
}

start().catch((err) => {
  // 401: not logged in, and api() is already taking the browser to the login page.
  if (err.status !== 401) toast(`Could not start the Live Gate page: ${err.message}`, { kind: 'error' });
});
