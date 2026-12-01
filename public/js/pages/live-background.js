// Keeping a guard aware of the gate while this tab is in the background:
//   - the tab title starts with "(N)", the number of reads waiting for a guard;
//   - the favicon gets a red dot while N > 0 (drawn on a <canvas>, no image files);
//   - after "Desktop alerts" is switched on (and the browser allows it), a blocked or review
//     read raises a system notification, but only while this tab is hidden.
import { formatPlate, toast } from '../ui.js';

const ALERTS_KEY = 'gate.desktopAlerts';
const NOTIFY = { blocked: 'Blocked vehicle', review: 'Review needed' };
const ICON_SIZE = 32;

/** The favicon: a plain barrier (a striped bar on a post), plus a red dot when reads wait. */
function drawIcon(withDot) {
  const canvas = document.createElement('canvas');
  canvas.width = ICON_SIZE;
  canvas.height = ICON_SIZE;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#1f4fa8';                 // the accent: the post
  ctx.fillRect(3, 10, 6, 20);
  ctx.fillStyle = '#1c2024';                 // the bar, with white stripes
  ctx.fillRect(3, 12, 27, 7);
  ctx.fillStyle = '#ffffff';
  for (const x of [11, 19, 27]) ctx.fillRect(x, 13, 3, 5);
  if (withDot) {
    ctx.fillStyle = '#ffffff';               // a white ring keeps the dot visible on dark tabs
    ctx.beginPath();
    ctx.arc(24, 8, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#d0281b';
    ctx.beginPath();
    ctx.arc(24, 8, 6, 0, Math.PI * 2);
    ctx.fill();
  }
  return canvas.toDataURL('image/png');
}

function alertsWanted() {
  try {
    return localStorage.getItem(ALERTS_KEY) === '1';
  } catch {
    return false;
  }
}

function saveAlertsWanted(on) {
  try {
    localStorage.setItem(ALERTS_KEY, on ? '1' : '0');
  } catch {
    // Not saved: it still applies until the page is reloaded.
  }
}

/**
 * @param {{ alertsButton: HTMLButtonElement, onNotificationClick: (eventId: number) => void }} options
 * @returns {{ setPending: (count: number) => void, notifyRead: (event: object) => void }}
 */
export function initBackgroundAwareness({ alertsButton, onNotificationClick }) {
  const baseTitle = document.title;
  const icon = document.querySelector('link[rel="icon"]');
  const icons = { plain: drawIcon(false), dot: drawIcon(true) };
  let shownDot = null;
  const supported = 'Notification' in window;

  const alertsOn = () => supported && alertsWanted() && Notification.permission === 'granted';

  function renderButton() {
    const on = alertsOn();
    alertsButton.setAttribute('aria-pressed', String(on));
    alertsButton.textContent = on ? 'Desktop alerts: on' : 'Enable desktop alerts';
  }

  alertsButton.addEventListener('click', async () => {
    if (!supported) {
      toast('This browser cannot show desktop alerts.', { kind: 'warn' });
      return;
    }
    if (alertsOn()) {
      saveAlertsWanted(false);
      renderButton();
      toast('Desktop alerts off.');
      return;
    }
    const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (permission === 'granted') {
      saveAlertsWanted(true);
      toast('Desktop alerts on: blocked and review reads raise one while this tab is in the background.');
    } else {
      toast('The browser blocks notifications for this site. Allow them in the site settings, then try again.', { kind: 'warn' });
    }
    renderButton();
  });
  renderButton();

  return {
    /** The "(N)" in the tab title and the favicon dot. */
    setPending(count) {
      document.title = count > 0 ? `(${count}) ${baseTitle}` : baseTitle;
      const dot = count > 0;
      if (icon && dot !== shownDot) {
        icon.href = dot ? icons.dot : icons.plain;
        shownDot = dot;
      }
    },

    /** A system notification for a read a guard must act on, only while this tab is hidden. */
    notifyRead(event) {
      if (!NOTIFY[event.decision] || !document.hidden || !alertsOn()) return;
      const notification = new Notification(`${NOTIFY[event.decision]}: ${formatPlate(event.plate)}`, {
        body: `${event.reason ?? ''} · ${event.device_name}`,
        tag: `gate-event-${event.id}`, // a repeat of the same event replaces, never stacks
      });
      notification.addEventListener('click', () => {
        window.focus();
        onNotificationClick(event.id);
        notification.close();
      });
    },
  };
}
