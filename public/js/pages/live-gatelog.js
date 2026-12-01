// Gate log on the Live Gate page: the last 10 things the barriers were told to do, who or
// what decided, and why (GET /api/gate/log). Refetched after each gate:command message.
import { api } from '../api.js';
import { debounce, el, plateLink, replaceKeepingFocus, setBusy, timeEl, toast } from '../ui.js';

const LOG_SIZE = 10;
const COMMAND = { open: 'Opened', deny: 'Kept closed' };
const TRIGGER = { auto: 'automatic', guard: 'guard decision', manual: 'opened by hand' };

function row(command) {
  // Automatic and guard commands follow a read (show its plate); a manual open has a reason.
  const what = command.trigger === 'manual'
    ? el('span', {}, command.reason ?? '')
    : command.plate ? plateLink(command.plate) : '';
  return el('tr', { dataset: { id: command.id } },
    el('td', {}, timeEl(command.created_at)),
    el('td', {}, command.device_name),
    el('td', {}, el('strong', {}, COMMAND[command.action] ?? command.action), el('span', { className: 'muted small' }, ` (${TRIGGER[command.trigger] ?? command.trigger})`)),
    el('td', {}, command.username ?? el('span', { className: 'muted' }, 'gate')),
    el('td', {}, what));
}

/**
 * @param {{ body: HTMLElement, table: HTMLTableElement, empty: HTMLElement }} view
 * @returns {{ refresh: () => Promise<void>, refreshSoon: () => void }}
 */
export function initGateLog({ body, table, empty }) {
  async function refresh() {
    setBusy(table, true);
    try {
      const { items } = await api(`/api/gate/log?limit=${LOG_SIZE}`);
      replaceKeepingFocus(body, items.map(row));
      empty.hidden = items.length > 0;
    } catch (err) {
      if (err.status !== 401) toast(`Could not load the gate log: ${err.message}`, { kind: 'error' });
    } finally {
      setBusy(table, false);
    }
  }
  return { refresh, refreshSoon: debounce(refresh, 300) };
}
