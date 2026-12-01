// DOM helpers shared by every page. Server data is only ever inserted as text (text nodes
// and textContent), never parsed as HTML, so a plate or name can never inject markup.
// This module also sets up what every page needs once: the live regions for toasts and
// screen-reader announcements, the offline banner, and a handler for unexpected errors.
import { formatPlate } from './plates.js';

export { formatPlate };

/**
 * Create an element: el('td', { className: 'num' }, 'text', childNode, ...).
 * attrs: className, dataset {...}, on<event> functions, booleans (true adds the attribute),
 * everything else becomes an attribute. Children may be strings, numbers or nodes.
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (name.startsWith('on')) {
      // Only real functions: an "onclick" string would be code built from text.
      if (typeof value === 'function') node.addEventListener(name.slice(2), value);
    } else if (name === 'className') {
      node.className = value;
    } else if (name === 'dataset') {
      Object.assign(node.dataset, value);
    } else {
      node.setAttribute(name, value === true ? '' : String(value));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export const DECISION_LABEL = Object.freeze({
  allowed: 'Allowed',
  blocked: 'Blocked',
  expired: 'Expired',
  review: 'Review',
  unknown: 'Unknown',
});

/** Coloured decision label. The word is always there: colour is never the only signal. */
export function badge(decision) {
  return el('span', { className: 'badge', dataset: { decision } }, DECISION_LABEL[decision] ?? decision);
}

/** A number plate drawn like an Indian one: white, black border, blue "IND" strip. */
export function plateBox(plate, { large = false } = {}) {
  return el('span', { className: large ? 'plate plate-large' : 'plate', role: 'img', 'aria-label': `Number plate ${plate}` },
    el('span', { className: 'plate-ind', 'aria-hidden': 'true' }, 'IND'),
    el('span', { className: 'plate-text', 'aria-hidden': 'true' }, formatPlate(plate)));
}

/** The profile page of a plate (vehicle.html), registered or not. */
export const profileUrl = (plate) => `/vehicle.html?${new URLSearchParams({ plate })}`;

/** A plate box that is a link to the plate's profile. */
export function plateLink(plate, options = {}) {
  return el('a', { className: 'plate-link', href: profileUrl(plate), 'aria-label': `${plate}: open its profile` },
    plateBox(plate, options));
}

/* ---------- Dates and times (always India time) ---------- */

const ZONE = 'Asia/Kolkata';
const timeOnly = new Intl.DateTimeFormat('en-IN', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const dateAndTime = new Intl.DateTimeFormat('en-IN', {
  timeZone: ZONE, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const fullDateTime = new Intl.DateTimeFormat('en-IN', {
  timeZone: ZONE, weekday: 'short', day: 'numeric', month: 'long', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const dayOf = new Intl.DateTimeFormat('en-IN', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const dateOnly = new Intl.DateTimeFormat('en-IN', { timeZone: ZONE, day: 'numeric', month: 'short', year: 'numeric' });
const relative = new Intl.RelativeTimeFormat('en-IN', { numeric: 'auto', style: 'short' });

/** Epoch seconds -> "14:05:09" for today, "28 Nov 2026, 14:05:09" for other days. */
export function formatTime(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return '';
  const date = new Date(epochSeconds * 1000);
  return dayOf.format(date) === dayOf.format(new Date()) ? timeOnly.format(date) : dateAndTime.format(date);
}

/** Epoch seconds -> "29 Nov 2026" (India time). */
export function formatDate(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return '';
  return dateOnly.format(new Date(epochSeconds * 1000));
}

/** Epoch seconds -> "2026-11-29", the India-time day, as an <input type="date"> value. */
export function toDateInput(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return '';
  const parts = Object.fromEntries(dayOf.formatToParts(new Date(epochSeconds * 1000)).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// Server clock minus browser clock, in seconds. Pages that learn the server time set it, so
// "2 min ago" is right even on a computer whose clock is wrong.
let clockOffset = 0;
const RELATIVE_FOR_SECONDS = 60 * 60;
const TIME_REFRESH_MS = 30_000;
let timeTimer = null;

export function setClockOffset(seconds) {
  clockOffset = seconds;
  refreshTimes();
}

/** "now" and "2 min ago" for the last hour; after that the clock time ("28 Nov 2026, 14:05:09" on other days). */
export function timeText(epochSeconds) {
  const age = Date.now() / 1000 + clockOffset - epochSeconds;
  if (age < 60) return relative.format(0, 'second'); // also covers clocks a few seconds apart
  if (age < RELATIVE_FOR_SECONDS) return relative.format(-Math.floor(age / 60), 'minute');
  return formatTime(epochSeconds);
}

/**
 * <time datetime="2026-12-01T06:46:04.000Z" title="Tue, 1 December 2026, 12:16:04 IST">2 min ago</time>.
 * One shared 30-second timer keeps every such element on the page current.
 */
export function timeEl(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return el('span', { className: 'muted' }, 'Never');
  timeTimer ??= setInterval(refreshTimes, TIME_REFRESH_MS);
  const date = new Date(epochSeconds * 1000);
  return el('time', { datetime: date.toISOString(), title: `${fullDateTime.format(date)} IST`, dataset: { epoch: epochSeconds } },
    timeText(epochSeconds));
}

/** Update the text of every timeEl() on the page. */
export function refreshTimes() {
  for (const node of document.querySelectorAll('time[data-epoch]')) node.textContent = timeText(Number(node.dataset.epoch));
}

/* ---------- Devices ---------- */

/** A device counts as online for this long after its last read or heartbeat. */
export const ONLINE_WITHIN_SECONDS = 120;

/**
 * A device's status: { status: 'disabled' | 'online' | 'idle', text }. The text is always
 * shown next to the coloured dot. nowSeconds is the server's clock.
 */
export function deviceStatus(device, nowSeconds) {
  if (!device.enabled) return { status: 'disabled', text: 'disabled' };
  if (device.last_seen_at === null) return { status: 'idle', text: 'not seen yet' };
  if (nowSeconds - device.last_seen_at <= ONLINE_WITHIN_SECONDS) return { status: 'online', text: 'online' };
  return { status: 'idle', text: `last seen ${formatTime(device.last_seen_at)}` };
}

/**
 * Wrap fn so it runs only once calls stop for `ms` milliseconds (for search-as-you-type).
 * The timer lives in the closure, so each debounced function has its own.
 */
export function debounce(fn, ms) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

/**
 * Replace a table body's or list's rows without losing keyboard focus. Lists are redrawn
 * when data changes (a live update, a block, an edit); a keyboard user must stay where they
 * were. Focus returns to the same row (and the same button in it, by data-action). If that
 * row is gone, it goes to the row now in its place, so the next one is one key press away.
 * key: the data-* attribute that identifies a row ('id' for data-id, 'vehicleId', ...).
 */
export function replaceKeepingFocus(container, rows, key = 'id') {
  const active = document.activeElement;
  const inside = Boolean(active) && active !== container && container.contains(active);
  const attr = `data-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
  const row = inside ? active.closest(`[${attr}]`) : null;
  const oldIndex = row ? [...container.children].indexOf(row) : -1;
  const action = inside ? active.dataset.action ?? null : null;
  container.replaceChildren(...rows);
  if (!row) return;
  const all = container.querySelectorAll(`[${attr}]`);
  const again = [...all].find((node) => node.dataset[key] === row.dataset[key]) ?? all[Math.min(oldIndex, all.length - 1)];
  const target = again && action ? again.querySelector(`[data-action="${action}"]`) ?? again : again;
  target?.focus();
}

/** aria-busy on a table or list while it loads, so screen readers wait for the new rows. */
export function setBusy(element, busy) {
  element.setAttribute('aria-busy', busy ? 'true' : 'false');
}

/* ---------- Forms: the error summary ---------- */

let summaryCount = 0;

/**
 * The message under one field, or under a group of radio buttons sharing a name (one message
 * for the group, in the element with id "<name>-error", usually inside its fieldset). Its
 * "Error:" prefix is read out by screen readers, not shown.
 */
function setFieldError(controls, message) {
  const [first] = controls;
  const isGroup = first.type === 'radio';
  const id = isGroup ? `${first.name}-error` : `${first.id}-error`;
  let box = document.getElementById(id);
  if (!box && message) {
    box = el('span', { className: 'field-error', id });
    (isGroup ? first.closest('fieldset') : first.closest('.field') ?? first.parentElement)?.append(box);
  }
  for (const control of controls) {
    control.setCustomValidity?.(message);
    if (message) control.setAttribute('aria-invalid', 'true');
    else control.removeAttribute('aria-invalid');
    if (box) {
      const describedBy = (control.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
      if (!describedBy.includes(id)) control.setAttribute('aria-describedby', [...describedBy, id].join(' '));
    }
  }
  box?.replaceChildren(...(message ? [el('span', { className: 'visually-hidden' }, 'Error: '), message] : []));
}

/**
 * Show a form's problems in the error-summary pattern:
 *   - a "There is a problem" box at the top of the form, linking to each field;
 *   - the message under each field;
 *   - aria-invalid and aria-describedby on each invalid field;
 *   - focus moves to the box, so a keyboard or screen-reader user starts there.
 * errors maps a control's name to its message; the key '' is a problem with the whole form
 * (shown in the box without a link). An empty object clears everything.
 * Pass { focus: false } while the person is still typing, so focus stays where it is.
 * @returns {boolean} true when there are no errors
 */
export function showErrors(form, errors = {}, { focus = true } = {}) {
  // Controls grouped by name, in form order: a radio group is one field.
  const groups = new Map();
  for (const control of form.elements) {
    if (!control.name || !control.id) continue;
    if (!groups.has(control.name)) groups.set(control.name, []);
    groups.get(control.name).push(control);
  }
  for (const [name, controls] of groups) setFieldError(controls, errors[name] ?? '');

  // Form-level message first, then the fields in the order they appear in the form. A link
  // to a radio group goes to its first button.
  const items = [];
  if (errors['']) items.push(el('li', {}, errors['']));
  for (const [name, [first]] of groups) {
    if (errors[name]) items.push(el('li', {}, el('a', { href: `#${first.id}` }, errors[name])));
  }

  let summary = form.querySelector(':scope > .error-summary');
  if (items.length === 0) {
    summary?.remove();
    return true;
  }
  if (!summary) {
    summaryCount += 1;
    const titleId = `error-summary-title-${summaryCount}`;
    // Inside a dialog the dialog's own title is the h2, so the summary sits one level below.
    summary = el('div', { className: 'error-summary', tabindex: '-1', 'aria-labelledby': titleId },
      el(form.closest('dialog') ? 'h3' : 'h2', { id: titleId }, 'There is a problem'),
      el('ul'));
    // A summary link moves focus to its field (a plain #link would only scroll).
    summary.addEventListener('click', (event) => {
      const link = event.target.closest('a[href^="#"]');
      if (!link) return;
      event.preventDefault();
      const target = document.getElementById(link.getAttribute('href').slice(1));
      target?.closest('.field')?.scrollIntoView({ block: 'nearest' });
      target?.focus({ preventScroll: true });
    });
    form.prepend(summary);
  }
  summary.querySelector('ul').replaceChildren(...items);
  if (focus) summary.focus();
  return false;
}

/* ---------- Live regions: toasts, alerts, announcements ---------- */

// Created once, empty, when the page loads: screen readers only announce changes to live
// regions they already know about. Status messages are polite; errors interrupt (role=alert).
const statusRegion = el('div', { role: 'status', 'aria-live': 'polite' });
const alertRegion = el('div', { role: 'alert' });
const announcer = el('div', { className: 'visually-hidden', role: 'status', 'aria-live': 'polite' });
document.body.append(el('div', { className: 'toasts' }, statusRegion, alertRegion), announcer);

const KIND_LABEL = { error: 'Error: ', warn: 'Warning: ' };

/** A short message in the corner, removed after a few seconds. kind: 'info' | 'warn' | 'error'. */
export function toast(message, { kind = 'info', ms = 4500 } = {}) {
  const label = KIND_LABEL[kind];
  const item = el('p', { className: 'toast', dataset: { kind } }, label ? el('strong', {}, label) : null, message);
  (kind === 'error' ? alertRegion : statusRegion).append(item);
  setTimeout(() => item.remove(), kind === 'error' ? Math.max(ms, 8000) : ms);
}

/** Say something to screen-reader users only (the visible page already shows it). */
export function announce(message) {
  // Emptying first makes the same sentence announce again if it repeats.
  announcer.textContent = '';
  setTimeout(() => { announcer.textContent = message; }, 50);
}

/* ---------- Scrollable tables ---------- */

// A long table scrolls inside its .table-wrap. A keyboard user can only scroll it if the
// wrapper can take focus, so while (and only while) it really scrolls it becomes a named,
// focusable region; a short table adds no extra Tab stop.
function updateScroller(wrap) {
  const scrolls = wrap.scrollHeight > wrap.clientHeight + 1 || wrap.scrollWidth > wrap.clientWidth + 1;
  if (scrolls) {
    wrap.setAttribute('tabindex', '0');
    wrap.setAttribute('role', 'region');
    const caption = wrap.querySelector('caption')?.textContent.trim();
    wrap.setAttribute('aria-label', `${caption || 'Table'} (scrolls)`);
  } else {
    for (const name of ['tabindex', 'role', 'aria-label']) wrap.removeAttribute(name);
  }
}
const scrollerObserver = new ResizeObserver((entries) => {
  for (const entry of entries) updateScroller(entry.target.closest('.table-wrap'));
});
for (const wrap of document.querySelectorAll('.table-wrap')) {
  scrollerObserver.observe(wrap);
  const table = wrap.querySelector('table');
  if (table) scrollerObserver.observe(table); // rows added later change its size, not the wrapper's
}

/* ---------- Offline banner ---------- */

const offlineReasons = new Map(); // why we are offline -> message
const offlineBanner = el('p', { className: 'offline-banner', role: 'status', hidden: true });
const siteHeader = document.querySelector('.site-header');
if (siteHeader) siteHeader.after(offlineBanner);
else document.body.prepend(offlineBanner);

/** Show (message) or clear (null) one reason for the offline banner. */
export function setOffline(reason, message) {
  if (message) offlineReasons.set(reason, message);
  else offlineReasons.delete(reason);
  const [first] = offlineReasons.values();
  offlineBanner.replaceChildren(...(first ? [el('strong', {}, 'Offline: '), first] : []));
  offlineBanner.hidden = !first;
}

const BROWSER_OFFLINE = 'This computer has no network connection. The page catches up when it is back.';
window.addEventListener('offline', () => setOffline('browser', BROWSER_OFFLINE));
window.addEventListener('online', () => setOffline('browser', null));
if (!navigator.onLine) setOffline('browser', BROWSER_OFFLINE);

/* ---------- Errors nobody caught ---------- */

// A promise must never fail silently: anything no code handled is logged and shown.
window.addEventListener('unhandledrejection', (event) => {
  const err = event.reason;
  console.error('Unhandled promise rejection:', err);
  // 401: api() is already taking the browser to the login page.
  if (err?.status === 401) return;
  toast(`Something went wrong: ${err?.message ?? err}`, { kind: 'error' });
});
window.addEventListener('error', (event) => {
  // Browsers report this harmless layout notice as an error; it is not a fault.
  if (String(event.message).startsWith('ResizeObserver loop')) return;
  console.error('Uncaught error:', event.error ?? event.message);
  toast(`Something went wrong: ${event.message}`, { kind: 'error' });
});

/* ---------- Confirm dialog ---------- */

let dialogCount = 0;

/**
 * Ask a yes/no question in a native modal <dialog>. Resolves true for confirm, false for
 * cancel or Escape. Focus starts on Cancel, so a stray Enter never confirms by accident.
 */
export function confirmDialog(message, { confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false } = {}) {
  return new Promise((resolve) => {
    dialogCount += 1;
    const messageId = `confirm-message-${dialogCount}`;
    const dialog = el('dialog', { 'aria-labelledby': messageId },
      el('form', { method: 'dialog' },
        el('p', { id: messageId }, message),
        el('div', { className: 'actions' },
          el('button', { type: 'submit', value: 'cancel', autofocus: true }, cancelLabel),
          el('button', { type: 'submit', value: 'ok', className: danger ? 'danger' : 'primary' }, confirmLabel))));
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'ok');
      dialog.remove();
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}
