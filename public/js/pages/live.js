// Live Gate page: gate lanes, alerts, latest vehicle (with notes), who is inside now, live
// feed, review queue, alarm, simulator, vehicle lookup, manual gate open, gate log and
// keyboard shortcuts.
// Data is loaded once over HTTP, then kept current by WebSocket messages; after a reconnect
// everything is loaded again, because messages sent while offline are not replayed.
import { api } from '../api.js';
import { connectLive } from '../ws.js';
import { initNav, setSiteName } from '../nav.js';
import { createAlarm } from '../alarm.js';
import { getPref, onPrefChange, setPref } from '../prefs.js';
import {
  DECISION_LABEL, announce, badge, confirmDialog, debounce, deviceStatus, el, formatPlate, plateBox, plateLink,
  replaceKeepingFocus, setBusy, setClockOffset, showErrors, timeEl, toast,
} from '../ui.js';
import { initSimulator } from './live-simulator.js';
import { initTodayStats } from './live-stats.js';
import { initShortcuts } from './live-shortcuts.js';
import { initLookup } from './live-lookup.js';
import { initManualOpen } from './live-manual-open.js';
import { initBackgroundAwareness } from './live-background.js';
import { initGateLog } from './live-gatelog.js';
import { createVehicleForm } from './vehicle-form.js';
import { initAlerts } from './live-alerts.js';
import { initInside } from './live-inside.js';

const FEED_SIZE = 25;
const QUEUE_SIZE = 50;
const NEEDS_GUARD = new Set(['review', 'unknown', 'expired']);
const WAITING_LONG_SECONDS = 60;
// The admin can register the plate of a read the gate did not know (or nearly knew).
const CAN_REGISTER = new Set(['unknown', 'review']);

const state = {
  events: new Map(),   // id -> event, for everything currently on screen
  feed: [],            // event ids, newest first
  queue: [],           // ids of events awaiting a guard, longest wait first
  queueTotal: 0,       // the queue can be longer than what is listed
  devices: new Map(),  // id -> device
  barriers: new Map(), // device id -> { state, since, eventId }
  shownId: null,       // event in the "Latest vehicle" panel
  clockOffset: 0,      // server clock minus browser clock, in seconds
  isAdmin: false,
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
  queueMore: $('#queue-more'),
  mute: $('#mute'),
  announce: $('#announce'),
  feedTable: $('#feed-table'),
  notes: $('#notes'),
  notesList: $('#notes-list'),
  notesEmpty: $('#notes-empty'),
  noteForm: $('#note-form'),
};

const alarm = createAlarm();
const serverNow = () => Date.now() / 1000 + state.clockOffset;
const isPending = (event) => NEEDS_GUARD.has(event.decision) && event.resolved_action === null;
const byNewest = (a, b) => {
  const x = state.events.get(a);
  const y = state.events.get(b);
  return y.received_at - x.received_at || y.id - x.id;
};
const byOldest = (a, b) => -byNewest(a, b);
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
  // Longest wait first: a new read joins the end, if the 50 shown have room for it.
  state.queue = pendingNow
    ? unique([...state.queue, event.id]).sort(byOldest).slice(0, QUEUE_SIZE)
    : state.queue.filter((id) => id !== event.id);

  forgetUnused();
}

const QUEUE_URL = `/api/events?pending=1&order=oldest&size=${QUEUE_SIZE}`;

/**
 * After items leave the queue, show the next waiting ones (only the 50 longest-waiting are
 * loaded). Events this tab already holds are kept as they are: they may be newer than the reply.
 */
async function refillQueue() {
  const queue = await api(QUEUE_URL);
  for (const event of queue.items) if (!state.events.has(event.id)) state.events.set(event.id, event);
  state.queue = unique([...state.queue, ...queue.items.map((e) => e.id)])
    .filter((id) => isPending(state.events.get(id)))
    .sort(byOldest)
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
    api(QUEUE_URL),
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
    .sort(byOldest)
    .slice(0, QUEUE_SIZE);
  state.queueTotal = Math.max(queue.total, state.queue.length);
  if (!state.events.has(state.shownId)) state.shownId = state.feed[0] ?? null;

  simulator.setDevices(devices);
  forgetUnused();
  buildLanes();
  renderAll();
  for (const node of [view.lanes, view.feedTable, view.queue, view.latest]) setBusy(node, false);
}

/* ---------- Rendering ---------- */

/**
 * One lane per device, each with its own "Open gate" button. Built once (and again when a
 * device is added or changed); the every-second update below only changes text, so the
 * buttons keep keyboard focus.
 */
function buildLanes() {
  replaceKeepingFocus(view.lanes, [...state.devices.values()].map((device) => el('li', { className: 'lane', dataset: { deviceId: device.id } },
    // The dot is a quick visual cue only; the status is also written out (colour is never
    // the only signal).
    el('span', { className: 'dot', 'aria-hidden': 'true' }),
    el('strong', {}, device.name),
    el('span', { className: 'muted' }, device.direction),
    el('span', { className: 'status-text' }),
    el('span', { className: 'gate-text' }),
    el('button', { type: 'button', className: 'guard-action', dataset: { action: 'open-gate' }, 'aria-label': `Open gate: ${device.name}` }, 'Open gate'))),
  'deviceId');
  updateLanes();
}

/** Status text, the "Gate open · N s" counter and the dot, updated in place. */
function updateLanes() {
  const now = serverNow();
  for (const lane of view.lanes.children) {
    const device = state.devices.get(Number(lane.dataset.deviceId));
    if (!device) continue;
    const barrier = state.barriers.get(device.id);
    const open = barrier?.state === 'open';
    const { status, text } = deviceStatus(device, now);
    lane.dataset.gate = open ? 'open' : 'closed';
    lane.querySelector('.dot').dataset.status = status;
    lane.querySelector('.status-text').textContent = text;
    lane.querySelector('.gate-text').textContent = open ? `Gate open · ${Math.max(0, Math.floor(now - barrier.since))} s` : 'Gate closed';
  }
}

/** "0:45", "12:03", "1:02:45"; a day or more is "2 days". */
function waitingFor(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  if (total >= 86_400) {
    const days = Math.floor(total / 86_400);
    return `${days} day${days === 1 ? '' : 's'}`;
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
}

/** Every queue item's "Waiting 0:45", and its "Waiting long" label after 60 s. Text only. */
function updateWaiting() {
  const now = serverNow();
  for (const counter of view.queue.querySelectorAll('.waiting[data-since]')) {
    const waited = now - Number(counter.dataset.since);
    counter.textContent = `Waiting ${waitingFor(waited)}`;
    counter.nextElementSibling.hidden = waited < WAITING_LONG_SECONDS;
  }
}

/** Once a second: lane counters, device status and the queue's waiting times. */
function tick() {
  updateLanes();
  updateWaiting();
  inside?.tick();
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
    view.notes.hidden = true;
    return;
  }

  const banner = el('div', { className: 'banner', dataset: { decision: event.decision } },
    el('span', { className: 'decision' }, DECISION_LABEL[event.decision] ?? event.decision),
    event.reason ?? '');

  // A "possible misread" links the suggested vehicle (or pass), whose plate differs from the read.
  const passText = () => [event.pass_flat, event.pass_visitor].filter(Boolean).join(' · ');
  let rows;
  if (event.vehicle_id !== null && event.vehicle_plate !== event.plate) rows = [['Possible match', `${event.vehicle_plate}, ${ownerText(event)}`]];
  else if (event.pass_id !== null && event.pass_plate !== event.plate) rows = [['Possible match', `${event.pass_plate}, pass for ${passText()}`]];
  else if (event.pass_id !== null) rows = [['Visitor pass', passText()]];
  else rows = [['Owner', event.owner_name ? ownerText(event) : 'Not registered']];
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

  // From a read the gate did not know: any guard can make a visitor pass for it (opening the
  // Passes page with the plate filled in), and an admin can register it. Not for a
  // low-confidence read of a plate that is registered or on a pass already.
  const known = event.vehicle_plate === event.plate || event.pass_plate === event.plate;
  const actions = CAN_REGISTER.has(event.decision) && !known
    ? el('p', { className: 'latest-actions' },
      el('a', { className: 'button-link', href: `/passes.html?${new URLSearchParams({ new: '1', plate: event.plate })}` },
        `Create pass for ${formatPlate(event.plate)}`),
      state.isAdmin
        ? el('button', { type: 'button', onclick: () => vehicleForm.open(null, { plate: event.plate }) }, `Add vehicle ${formatPlate(event.plate)}`)
        : null)
    : null;

  // replaceChildren() would write a null as the text "null", so leave out what is not there.
  view.latest.replaceChildren(...[banner, el('div', { className: 'latest-main' }, plateLink(event.plate, { large: true }), details), actions, media]
    .filter(Boolean));
  renderNotes(event);
}

/** The notes under the latest read. The add-note form itself stays put (it is in the HTML). */
function renderNotes(event) {
  view.notes.hidden = false;
  const notes = event.notes ?? [];
  view.notesEmpty.hidden = notes.length > 0;
  view.notesList.replaceChildren(...notes.map((note) => el('li', {},
    el('span', {}, note.text),
    el('span', { className: 'muted small' }, ` (${note.username ?? 'someone'}, `, timeEl(note.created_at), ')'))));
}

/** True while a guard is busy in the latest panel or the queue: then a new read must not
 *  swap the car shown out from under them (it still appears in the feed and is announced). */
function guardIsWorking() {
  const active = document.activeElement;
  const inside = active && (view.queue.contains(active) || $('#latest').contains(active));
  return Boolean(inside || view.noteForm.elements.text.value.trim());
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
      el('td', {}, plateLink(event.plate)),
      el('td', {}, badge(event.decision)),
      el('td', { className: 'col-reason' }, event.reason ?? ''),
      el('td', { className: 'col-device' }, event.device_name),
      el('td', { className: 'num' }, event.confidence));
  }));
}

function renderQueue() {
  view.queueCount.textContent = `(${state.queueTotal})`;
  view.queueEmpty.hidden = state.queue.length > 0;
  // Only the 50 longest-waiting are listed: say how many newer ones wait behind them.
  const more = state.queueTotal - state.queue.length;
  view.queueMore.hidden = more <= 0;
  view.queueMore.textContent = `${more} more waiting (newer). They appear here as older ones are cleared.`;
  background.setPending(state.queueTotal);
  replaceKeepingFocus(view.queue, state.queue.map((id) => {
    const event = state.events.get(id);
    return el('li', { dataset: { id }, tabindex: 0, 'aria-current': id === state.shownId ? 'true' : null },
      plateLink(event.plate),
      el('span', { className: 'reason' }, badge(event.decision), ' ', event.reason ?? '', el('br'),
        el('span', { className: 'small' },
          el('span', { className: 'waiting', dataset: { since: event.received_at } }, 'Waiting'),
          // Shown after 60 s: in words, not only by colour.
          el('strong', { className: 'waiting-long', hidden: true }, ' Waiting long'),
          el('span', { className: 'muted' }, ` · ${event.device_name}`))),
      // The plate in each name tells a screen-reader user which car the button is for.
      el('span', { className: 'actions' },
        el('button', { type: 'button', className: 'approve guard-action', dataset: { action: 'approve' }, 'aria-label': `Approve ${event.plate}` }, 'Approve'),
        el('button', { type: 'button', className: 'danger guard-action', dataset: { action: 'deny' }, 'aria-label': `Deny ${event.plate}` }, 'Deny')));
  }));
  updateWaiting();
}

/** Mark the shown event in the feed and queue without rebuilding them (keeps keyboard focus). */
function markShown() {
  for (const item of [...view.feed.querySelectorAll('tr[data-id]'), ...view.queue.querySelectorAll('li[data-id]')]) {
    if (Number(item.dataset.id) === state.shownId) item.setAttribute('aria-current', 'true');
    else item.removeAttribute('aria-current');
  }
}

function renderAll() {
  updateLanes();
  renderLatest();
  renderFeed();
  renderQueue();
}

function renderMute() {
  view.mute.setAttribute('aria-pressed', String(alarm.isMuted()));
}

/* ---------- Screen-reader announcements ---------- */

// Only reads a guard must act on are announced, at most one every 2 s; a burst becomes the
// newest read plus "N more need attention". The toggle is saved for this browser (prefs.js).
const ANNOUNCE_GAP_MS = 2000;
const ANNOUNCED = new Set(['blocked', 'review', 'unknown']);
const announcer = { lastAt: 0, pending: null, skipped: 0, timer: null };

const announcementsOn = () => getPref('announce');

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
  setPref('announce', on);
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
  const position = state.queue.indexOf(id);
  try {
    const reply = await api(`/api/events/${id}/resolve`, { method: 'PATCH', body: { action } });
    // Every other tab updates from the event:resolved message; this one uses the reply too,
    // so it is right even if its WebSocket is reconnecting at this moment.
    onResolved(reply.event);
    focusQueueAt(position);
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

/* ---------- Queue selection (keyboard) ---------- */

const queueItems = () => [...view.queue.querySelectorAll('li[data-id]')];

/** The selected queue item: the one with keyboard focus, else the one shown above. */
function selectedItem() {
  return document.activeElement?.closest?.('#queue li[data-id]')
    ?? view.queue.querySelector(`li[data-id="${Number(state.shownId)}"]`);
}

/** Select an item: focus it and show it in the latest-vehicle panel. */
function selectItem(item) {
  if (!item) return;
  item.focus();
  show(Number(item.dataset.id));
}

/**
 * After Approve or Deny: the next item takes the place of the one resolved; focus it. When
 * the queue is empty, focus its empty-state message, so focus is never lost.
 */
function focusQueueAt(position) {
  const items = queueItems();
  if (items.length === 0) {
    view.queueEmpty.focus();
    return;
  }
  selectItem(items[Math.min(Math.max(position, 0), items.length - 1)]);
}

function moveSelection(step) {
  const items = queueItems();
  if (items.length === 0) {
    toast('Nothing to review.');
    return;
  }
  const index = items.indexOf(selectedItem());
  const next = index === -1 ? (step > 0 ? 0 : items.length - 1) : Math.min(Math.max(index + step, 0), items.length - 1);
  selectItem(items[next]);
}

function resolveSelected(action) {
  const item = selectedItem();
  if (!item) {
    toast('Select an item in the review queue first: press J.', { kind: 'warn' });
    return;
  }
  resolve(Number(item.dataset.id), action);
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
  if (event.target.closest('a')) return; // a plate link opens the profile instead
  const row = event.target.closest('tr[data-id]');
  if (row) show(Number(row.dataset.id));
});
view.queue.addEventListener('click', (event) => {
  if (event.target.closest('a')) return; // a plate link opens the profile instead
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

view.mute.addEventListener('click', toggleMute);

function toggleMute() {
  alarm.setMuted(!alarm.isMuted());
  renderMute();
  toast(alarm.isMuted() ? 'Alarm muted.' : 'Alarm sound on.');
}

// "Open gate" on any lane: one listener for all of them.
view.lanes.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action="open-gate"]');
  if (button) manualOpen.open(Number(button.closest('li').dataset.deviceId));
});

// Add a note to the read shown above.
view.noteForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = view.noteForm.elements.text;
  const text = input.value.trim();
  const id = state.shownId;
  if (!showErrors(view.noteForm, { text: text ? '' : 'Type the note first.' })) return;
  try {
    const { note } = await api(`/api/events/${id}/notes`, { method: 'POST', body: { text } });
    addNote(id, note);
    input.value = '';
    toast('Note added.');
  } catch (err) {
    showErrors(view.noteForm, { text: err.message });
  }
});

/** A note, from this tab's reply or another tab's event:note message (added once). */
function addNote(eventId, note) {
  const event = state.events.get(eventId);
  if (!event) return;
  const notes = event.notes ?? [];
  if (notes.some((n) => n.id === note.id)) return;
  state.events.set(eventId, { ...event, notes: [...notes, note] });
  if (state.shownId === eventId) renderNotes(state.events.get(eventId));
}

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
    if (reconnected) {
      todayStats.refresh(); // the first time, start() has just loaded them
      gateLog.refresh();
      inside.refresh();
      alertsStrip.load().catch(() => {});
    }
  });

  // Any change to an event can change today's numbers and who is inside; each is refetched
  // once per burst of reads.
  for (const type of ['event:new', 'event:updated', 'event:resolved']) {
    live.on(type, () => {
      todayStats.refreshSoon();
      inside.refreshSoon();
    });
  }
  live.on('alert:new', (alert) => {
    alertsStrip.add(alert);
    inside.refreshSoon(); // an overstay label may have appeared
  });
  live.on('alert:ack', (alert) => alertsStrip.remove(alert));

  live.on('event:new', (event) => {
    applyEvent(event, { isNew: true });
    if (!guardIsWorking()) state.shownId = event.id;
    markDeviceSeen(event.device_id, event.received_at);
    renderAll();
    if (event.decision === 'blocked') soundAlarm(event);
    announceRead(event);
    background.notifyRead(event);
  });

  live.on('event:updated', (event) => {
    const before = state.events.get(event.id)?.decision;
    applyEvent(event);
    renderAll();
    if (event.decision === 'blocked' && before !== 'blocked') soundAlarm(event);
    if (event.decision !== before) {
      announceRead(event);
      background.notifyRead(event);
    }
  });

  live.on('event:note', ({ eventId, note }) => addNote(eventId, note));
  live.on('gate:command', () => gateLog.refreshSoon());

  live.on('event:resolved', onResolved);

  live.on('gate:state', (barrier) => {
    state.barriers.set(barrier.deviceId, barrier);
    updateLanes();
  });

  // Sent for heartbeats and whenever an admin adds or changes a device, always with the
  // whole device, so a lane added on the Devices page appears here at once.
  // An admin saved settings: the header name, and the visitor slots and overstay limits
  // behind the stat cards and the Inside now panel.
  live.on('settings:updated', ({ values }) => {
    setSiteName(values.siteName);
    todayStats.refreshSoon();
    inside.refreshSoon();
  });
  live.on('device:status', (device) => {
    const before = state.devices.get(device.id);
    state.devices.set(device.id, { ...before, ...device });
    // A heartbeat only moves last_seen_at. Rebuilding the simulator's device list then
    // would close the list if a guard had it open, so only do it when the list changes.
    const listChanged = !before || ['name', 'direction', 'enabled'].some((key) => before[key] !== device[key]);
    if (listChanged) {
      simulator.setDevices([...state.devices.values()]);
      buildLanes();
    } else {
      updateLanes();
    }
  });
}

let simulator = null;
let todayStats = null;
let gateLog = null;
let lookup = null;
let manualOpen = null;
let vehicleForm = null;
let inside = null;
let alertsStrip = null;
// Title count and favicon from the start (before login is checked), so renderQueue can use it.
const background = initBackgroundAwareness({ alertsButton: $('#desktop-alerts'), onNotificationClick: (id) => show(id) });

async function start() {
  const user = await initNav();
  state.isAdmin = user.role === 'admin';
  simulator = initSimulator({ root: $('#simulator'), onResult: onSimulatorResult });
  todayStats = initTodayStats({ cards: $('#stats'), canvas: $('#hourly-chart'), summary: $('#chart-summary'), table: $('#hourly-table') });
  gateLog = initGateLog({ body: $('#gate-log-body'), table: $('#gate-log-table'), empty: $('#gate-log-empty') });
  inside = initInside({
    table: $('#inside-table'), body: $('#inside-body'), empty: $('#inside-empty'), summary: $('#inside-summary'), now: serverNow,
  });
  alertsStrip = initAlerts({
    list: $('#alerts-list'), empty: $('#alerts-empty'), count: $('#alerts-count'),
    onNewAlert: (alert) => {
      if (announcementsOn()) announce(`Alert: ${alert.message}.`);
    },
  });
  lookup = initLookup({ form: $('#lookup-form'), results: $('#lookup-results') });
  manualOpen = initManualOpen({ dialog: $('#open-dialog'), getDevices: () => [...state.devices.values()] });
  if (state.isAdmin) {
    vehicleForm = createVehicleForm({
      onSaved: (vehicle) => toast(`${vehicle.plate} added. The next read of it uses the registry.`),
    });
  }
  initShortcuts({
    dialog: $('#shortcuts-dialog'),
    switchButton: $('#shortcuts-switch'),
    openers: [$('#shortcuts-open')],
    actions: {
      next: () => moveSelection(1),
      previous: () => moveSelection(-1),
      approve: () => resolveSelected('approve'),
      deny: () => resolveSelected('deny'),
      lookup: () => lookup.focus(),
      // The lane of the selected queue item, if any: that is usually the car being let in.
      manualOpen: () => {
        const item = selectedItem();
        manualOpen.open(item ? state.events.get(Number(item.dataset.id))?.device_id ?? null : null);
      },
      mute: toggleMute,
    },
  });
  renderMute();
  renderAnnounce();
  // Changed on the Account page in another tab: show it here too.
  onPrefChange('alarm', renderMute);
  onPrefChange('announce', renderAnnounce);
  renderAll();
  loadAll().catch((err) => toast(`Could not load the gate data: ${err.message}`, { kind: 'error' }));
  todayStats.refresh();
  gateLog.refresh();
  inside.refresh();
  alertsStrip.load().catch((err) => toast(`Could not load the alerts: ${err.message}`, { kind: 'error' }));
  listen(connectLive());
  // "Gate open · N s" and "Waiting 0:45" count up; devices fade to idle when they go quiet.
  setInterval(tick, 1000);
}

start().catch((err) => {
  // 401: not logged in, and api() is already taking the browser to the login page.
  if (err.status !== 401) toast(`Could not start the Live Gate page: ${err.message}`, { kind: 'error' });
});
