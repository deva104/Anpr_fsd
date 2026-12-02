// "Inside now" on the Live Gate page: every car whose entry was recorded and that has not
// left yet, longest stay first (GET /api/presence). Refetched when reads or decisions
// arrive; the time-inside counters and "Overstay" labels update every second in place.
import { api } from '../api.js';
import { debounce, el, formatTime, plateLink, replaceKeepingFocus, setBusy, timeEl, toast } from '../ui.js';

const CATEGORY = { resident: 'Resident', staff: 'Staff', visitor: 'Visitor', delivery: 'Delivery' };
const WHY = { time: 'over the time limit', pass: 'pass ended' };

/** "0:45", "1:05:09", "2 days 3 h". */
function insideFor(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  if (days) return `${days} day${days === 1 ? '' : 's'} ${hours} h`;
  const minutes = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
}

/**
 * @param {{ table: HTMLTableElement, body: HTMLElement, empty: HTMLElement, summary: HTMLElement,
 *           now: () => number }} view   now: the server's clock, in seconds
 * @returns {{ refresh: () => Promise<void>, refreshSoon: () => void, tick: () => void }}
 */
export function initInside({ table, body, empty, summary, now }) {
  function row(stay) {
    // Registered owner, else the visitor pass it came in on, else unknown.
    const passWho = stay.pass_id ? `${stay.pass_visitor ? `${stay.pass_visitor}, ` : ''}pass for ${stay.pass_flat}` : null;
    const who = stay.owner_name
      ? (stay.flat ? `${stay.owner_name}, ${stay.flat}` : stay.owner_name)
      : passWho ?? el('span', { className: 'muted' }, 'Visitor (not registered)');
    return el('tr', { dataset: { plate: stay.plate, limitAt: stay.limit_at ?? '', why: stay.overstay_why ?? (stay.limit_at ? 'time' : '') } },
      el('td', {}, plateLink(stay.plate)),
      el('td', {}, who),
      el('td', {}, CATEGORY[stay.stay_category] ?? stay.stay_category),
      el('td', {}, timeEl(stay.entered_at)),
      el('td', { className: 'num' }, el('span', { className: 'inside-for', dataset: { since: stay.entered_at } }, insideFor(now() - stay.entered_at))),
      el('td', {}, stay.valid_until ? formatTime(stay.valid_until) : el('span', { className: 'muted' }, 'No end')),
      // Written out, not only coloured: "Overstay (pass ended)".
      el('td', {}, el('strong', { className: 'overstay', hidden: !stay.overstay }, `Overstay (${WHY[stay.overstay_why] ?? WHY.time})`)));
  }

  function renderSummary({ total, visitors, visitorSlots }) {
    const slots = visitorSlots ? ` · ${visitors} / ${visitorSlots} visitor slots` : '';
    summary.textContent = `${total} inside (${visitors} visitor${visitors === 1 ? '' : 's'}${slots})`;
  }

  async function refresh() {
    setBusy(table, true);
    try {
      const reply = await api('/api/presence');
      // Keyed by plate, so keyboard focus stays on the same row's link after a refresh.
      replaceKeepingFocus(body, reply.items.map(row), 'plate');
      empty.hidden = reply.items.length > 0;
      renderSummary(reply.summary);
    } catch (err) {
      if (err.status !== 401) toast(`Could not load who is inside: ${err.message}`, { kind: 'error' });
    } finally {
      setBusy(table, false);
    }
  }

  return {
    refresh,
    refreshSoon: debounce(refresh, 400),
    /** Once a second: time inside counts up; a stay that passes its limit gets its label. */
    tick() {
      const time = now();
      for (const tr of body.rows) {
        const counter = tr.querySelector('.inside-for');
        if (counter) counter.textContent = insideFor(time - Number(counter.dataset.since));
        const limitAt = Number(tr.dataset.limitAt);
        const label = tr.querySelector('.overstay');
        if (label && limitAt && time >= limitAt) label.hidden = false;
      }
    },
  };
}
