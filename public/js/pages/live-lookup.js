// Vehicle lookup on the Live Gate page: a guard types the last 4 digits seen on a plate, or
// the whole plate, and sees who it belongs to (GET /api/lookup). Results are written into a
// polite live region, so a screen reader reads them once they arrive.
import { api } from '../api.js';
import { normalizePlate } from '../plates.js';
import { badge, el, formatDate, formatPlate, plateLink, setBusy, showErrors, timeEl } from '../ui.js';

const CATEGORY = { resident: 'Resident', staff: 'Staff', visitor: 'Visitor', delivery: 'Delivery' };

function passText(vehicle) {
  if (vehicle.pass === 'none') return 'No end date';
  if (vehicle.pass === 'expired') return `Expired ${formatDate(vehicle.valid_until)}`;
  if (vehicle.pass === 'not_yet') return `Not valid until ${formatDate(vehicle.valid_from)}`;
  return vehicle.valid_until ? `Valid until ${formatDate(vehicle.valid_until)}` : 'Valid';
}

/** One vehicle: plate, then its details as a definition list. */
function vehicleCard(vehicle) {
  const rows = [
    ['Owner', vehicle.flat ? `${vehicle.owner_name}, flat ${vehicle.flat}` : vehicle.owner_name],
    // A phone number is a tel: link, so a guard on a phone can call with one tap.
    ['Phone', vehicle.phone ? el('a', { href: `tel:${vehicle.phone}` }, vehicle.phone) : el('span', { className: 'muted' }, 'Not given')],
    ['Category', CATEGORY[vehicle.category] ?? vehicle.category],
    ['Status', badge(vehicle.status === 'blocked' ? 'blocked' : 'allowed')],
    ['Pass', passText(vehicle)],
    ['Last seen', vehicle.last_seen_at === null
      ? el('span', { className: 'muted' }, 'Never')
      : [timeEl(vehicle.last_seen_at), ` · ${vehicle.last_seen_device} (${vehicle.last_seen_direction})`]],
  ];
  return el('li', { className: 'lookup-card' },
    plateLink(vehicle.plate),
    el('dl', { className: 'details' }, rows.flatMap(([term, value]) => [el('dt', {}, term), el('dd', {}, value)])));
}

function section(title, vehicles) {
  return el('section', { className: 'lookup-section' },
    el('h3', {}, title),
    el('ul', { className: 'lookup-list' }, vehicles.map(vehicleCard)));
}

/**
 * @param {{ form: HTMLFormElement, results: HTMLElement }} view
 * @returns {{ focus: () => void }}
 */
export function initLookup({ form, results }) {
  const input = form.elements.q;
  let latest = 0; // a slow reply to an older lookup must not overwrite a newer one

  function render({ query, exact, suffix, suffixMore, near }) {
    const parts = [];
    if (exact) parts.push(section(`Registered: ${formatPlate(query)}`, [exact]));
    if (!exact && near.length) parts.push(section(`Did you mean ${near.length === 1 ? 'this vehicle' : 'one of these'}?`, near));
    if (suffix.length) {
      parts.push(section(`Plates ending in ${query}${suffixMore ? ' (first 20)' : ''}`, suffix));
    }
    if (parts.length === 0) {
      parts.push(el('p', { className: 'empty' },
        `No registered vehicle matches "${query}". Check the digits, or type the whole plate.`));
    }
    results.replaceChildren(...parts);
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const query = normalizePlate(input.value);
    if (!showErrors(form, { q: query.length >= 2 ? '' : 'Type at least the last 2 characters of the plate, or the whole plate.' })) return;
    const request = ++latest;
    setBusy(results, true);
    results.replaceChildren(el('p', { className: 'muted' }, 'Looking up…'));
    try {
      const reply = await api(`/api/lookup?${new URLSearchParams({ q: query })}`);
      if (request === latest) render(reply);
    } catch (err) {
      if (request !== latest || err.status === 401) return;
      if (err.data?.field === 'q') showErrors(form, { q: err.message });
      results.replaceChildren(el('p', { className: 'empty' }, `Could not look that up: ${err.message}`));
    } finally {
      if (request === latest) setBusy(results, false);
    }
  });

  return {
    /** The "/" shortcut: put the cursor in the box, ready to type. */
    focus() {
      input.scrollIntoView({ block: 'nearest' });
      input.focus({ preventScroll: true });
      input.select();
    },
  };
}
