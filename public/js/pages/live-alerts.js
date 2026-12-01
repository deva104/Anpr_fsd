// Alerts strip on the Live Gate page: open alerts (a car overstaying, a blocked car let out
// by an exit lane), each with an "Acknowledge" button. alert:new and alert:ack messages keep
// every open tab showing the same list.
import { api } from '../api.js';
import { el, plateLink, replaceKeepingFocus, setBusy, timeEl, toast } from '../ui.js';

const LABEL = { overstay: 'Overstay', blocked_exit: 'Blocked vehicle left' };

/**
 * @param {{ list: HTMLElement, empty: HTMLElement, count: HTMLElement, onNewAlert: (alert: object) => void }} view
 *        onNewAlert: tell the guard (the page announces it to screen readers)
 * @returns {{ load: () => Promise<void>, add: (alert: object) => void, remove: (alert: object) => void }}
 */
export function initAlerts({ list, empty, count, onNewAlert }) {
  const open = new Map(); // id -> alert, oldest first
  // Alerts this tab is acknowledging. Disabling the clicked button drops its focus, and the
  // alert:ack message may arrive before the reply, so remove() cannot rely on activeElement.
  const acking = new Set();

  function render() {
    replaceKeepingFocus(list, [...open.values()].map((alert) => el('li', { className: 'alert-item', dataset: { id: alert.id, type: alert.type } },
      el('strong', { className: 'alert-type' }, LABEL[alert.type] ?? alert.type),
      plateLink(alert.plate),
      el('span', { className: 'alert-message' }, alert.message),
      el('span', { className: 'muted small' }, timeEl(alert.created_at)),
      el('button', { type: 'button', className: 'guard-action', dataset: { action: 'ack' }, 'aria-label': `Acknowledge: ${alert.message}` }, 'Acknowledge'))));
    empty.hidden = open.size > 0;
    count.textContent = `(${open.size})`;
  }

  function remove(alert) {
    if (!open.delete(alert.id)) return;
    // The button that had focus is about to go: put focus on the next alert, or the list's
    // empty-state message, so it never falls back to the top of the page.
    const hadFocus = list.contains(document.activeElement) || acking.has(alert.id);
    const items = [...list.children];
    const index = items.findIndex((item) => Number(item.dataset.id) === alert.id);
    render();
    if (hadFocus) {
      const next = list.children[Math.min(index, list.children.length - 1)];
      (next?.querySelector('button') ?? empty).focus();
    }
  }

  // One listener for every Acknowledge button.
  list.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action="ack"]');
    if (!button) return;
    const id = Number(button.closest('li').dataset.id);
    acking.add(id);
    button.disabled = true;
    try {
      const { alert } = await api(`/api/alerts/${id}/ack`, { method: 'PATCH' });
      remove(alert);
    } catch (err) {
      // 409: another guard acknowledged it first; it is handled either way.
      if (err.status === 409 && err.data?.alert) {
        remove(err.data.alert);
        toast(`Already acknowledged by ${err.data.alert.ack_by_name ?? 'another user'}.`);
      } else {
        button.disabled = false;
        button.focus();
        toast(`Could not acknowledge: ${err.message}`, { kind: 'error' });
      }
    } finally {
      acking.delete(id);
    }
  });

  return {
    async load() {
      setBusy(list, true);
      try {
        const { items } = await api('/api/alerts');
        open.clear();
        for (const alert of items) open.set(alert.id, alert);
        render();
      } finally {
        setBusy(list, false);
      }
    },
    add(alert) {
      if (alert.ack_at || open.has(alert.id)) return;
      open.set(alert.id, alert);
      render();
      onNewAlert(alert);
    },
    remove,
  };
}
