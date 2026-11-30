// DOM helpers shared by every page. Server data is only ever inserted as text (text nodes
// and textContent), never parsed as HTML, so a plate or name can never inject markup.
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

/** Coloured decision label. */
export function badge(decision) {
  return el('span', { className: 'badge', dataset: { decision } }, DECISION_LABEL[decision] ?? decision);
}

/** A number plate drawn like an Indian one: white, black border, blue "IND" strip. */
export function plateBox(plate, { large = false } = {}) {
  return el('span', { className: large ? 'plate plate-large' : 'plate', role: 'img', 'aria-label': `Number plate ${plate}` },
    el('span', { className: 'plate-ind', 'aria-hidden': 'true' }, 'IND'),
    el('span', { className: 'plate-text', 'aria-hidden': 'true' }, formatPlate(plate)));
}

// Every time is shown in India time, whatever the viewing computer's time zone.
const ZONE = 'Asia/Kolkata';
const timeOnly = new Intl.DateTimeFormat('en-IN', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const dateAndTime = new Intl.DateTimeFormat('en-IN', {
  timeZone: ZONE, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const dayOf = new Intl.DateTimeFormat('en-IN', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const dateOnly = new Intl.DateTimeFormat('en-IN', { timeZone: ZONE, day: 'numeric', month: 'short', year: 'numeric' });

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

/** A device counts as online for this long after its last read or heartbeat. */
export const ONLINE_WITHIN_SECONDS = 120;

/**
 * A device's status dot: { status: 'disabled' | 'online' | 'idle', text }.
 * nowSeconds is the server's clock, so a browser with a wrong clock still shows it right.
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

let toastRegion = null;

/** A short message in the corner, removed after a few seconds. kind: 'info' | 'warn' | 'error'. */
export function toast(message, { kind = 'info', ms = 4500 } = {}) {
  toastRegion ??= document.body.appendChild(el('div', { className: 'toasts', role: 'status', 'aria-live': 'polite' }));
  const item = el('p', { className: 'toast', dataset: { kind } }, message);
  toastRegion.append(item);
  setTimeout(() => item.remove(), ms);
}

/**
 * Ask a yes/no question in a native modal <dialog>. Resolves true for confirm, false for
 * cancel or Escape. Focus starts on Cancel, so a stray Enter never confirms by accident.
 */
export function confirmDialog(message, { confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false } = {}) {
  return new Promise((resolve) => {
    const dialog = el('dialog', {},
      el('form', { method: 'dialog' },
        el('p', {}, message),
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
