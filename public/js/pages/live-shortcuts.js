// Keyboard shortcuts on the Live Gate page. They follow WCAG 2.1.4 (character key
// shortcuts): they only act when the cursor is not in a text field or an open dialog, and
// the switch in the help dialog turns them all off (saved for this browser). The help dialog
// also opens from the "Keyboard shortcuts" button and from the footer link (/#shortcuts).
import { toast } from '../ui.js';

const STORAGE_KEY = 'gate.shortcuts';
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'tel', 'url', 'password', 'number', 'date', 'time', 'datetime-local', 'month', 'week']);

/** Typing here must never trigger a shortcut: text boxes, lists, editable areas. */
function isTypingIn(element) {
  if (!element) return false;
  if (element.isContentEditable || element.closest('textarea, select')) return true;
  return element.tagName === 'INPUT' && TEXT_INPUT_TYPES.has(element.type);
}

function shortcutsOn() {
  try {
    return localStorage.getItem(STORAGE_KEY) !== '0';
  } catch {
    return true; // storage blocked: keep the default
  }
}

/**
 * @param {object} options
 * @param {HTMLDialogElement} options.dialog          the help dialog
 * @param {HTMLButtonElement} options.switchButton    role="switch" inside it
 * @param {HTMLButtonElement[]} options.openers       buttons that open the help
 * @param {Record<string, () => void>} options.actions next, previous, approve, deny, lookup, manualOpen, mute
 */
export function initShortcuts({ dialog, switchButton, openers, actions }) {
  const KEYS = {
    j: actions.next,
    k: actions.previous,
    a: actions.approve,
    d: actions.deny,
    '/': actions.lookup,
    o: actions.manualOpen,
    m: actions.mute,
    '?': openHelp,
  };

  function renderSwitch() {
    const on = shortcutsOn();
    switchButton.setAttribute('aria-checked', String(on));
    switchButton.textContent = `Keyboard shortcuts: ${on ? 'on' : 'off'}`;
  }

  function openHelp() {
    renderSwitch();
    if (!dialog.open) dialog.showModal();
  }

  switchButton.addEventListener('click', () => {
    const on = !shortcutsOn();
    try {
      localStorage.setItem(STORAGE_KEY, on ? '1' : '0');
    } catch {
      // Not saved: it still applies until the page is reloaded.
    }
    renderSwitch();
    toast(on ? 'Keyboard shortcuts on.' : 'Keyboard shortcuts off. Use the buttons, or turn them on again here.');
  });
  dialog.querySelector('#shortcuts-close').addEventListener('click', () => dialog.close());
  for (const button of openers) button.addEventListener('click', openHelp);

  // The footer link "/#shortcuts" lands here, or changes the hash while already here.
  const openFromHash = () => {
    if (location.hash === '#shortcuts') {
      openHelp();
      history.replaceState(null, '', location.pathname + location.search);
    }
  };
  window.addEventListener('hashchange', openFromHash);
  openFromHash();

  document.addEventListener('keydown', (event) => {
    if (!shortcutsOn() || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (isTypingIn(event.target) || document.querySelector('dialog[open]')) return;
    const action = KEYS[event.key.length === 1 ? event.key.toLowerCase() : ''];
    if (!action) return;
    event.preventDefault(); // "/" would otherwise start the browser's quick find
    action();
  });
}
