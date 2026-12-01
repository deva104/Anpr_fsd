// Per-browser preferences, kept in localStorage: they belong to this browser (the gate PC,
// a guard's phone), not to the user account. Live Gate reads them, and the Account page
// shows all four in one place. The keys are the ones Live Gate has always used, so nothing
// anyone set before is lost.

/** name -> where it is stored and how. Each is on or off. */
const PREFS = {
  // Stored as "muted", the opposite of the switch: '1' means no sound.
  alarm: { key: 'gate.alarmMuted', read: (value) => value !== '1', write: (on) => (on ? '0' : '1') },
  shortcuts: { key: 'gate.shortcuts', read: (value) => value !== '0', write: (on) => (on ? '1' : '0') },
  announce: { key: 'gate.announce', read: (value) => value !== '0', write: (on) => (on ? '1' : '0') },
  // Off until asked for: the browser must also allow notifications.
  desktopAlerts: { key: 'gate.desktopAlerts', read: (value) => value === '1', write: (on) => (on ? '1' : '0') },
};

export const PREF_NAMES = Object.freeze(Object.keys(PREFS));

// localStorage can throw (blocked storage, some private windows). A choice made then still
// applies to this page until it is reloaded; it is just not remembered.
const unsaved = new Map();

function pref(name) {
  const found = PREFS[name];
  if (!found) throw new Error(`unknown preference "${name}"`);
  return found;
}

/** Is this preference on? */
export function getPref(name) {
  const { key, read } = pref(name);
  let value;
  try {
    value = localStorage.getItem(key);
  } catch {
    value = unsaved.get(name) ?? null;
  }
  return read(value);
}

/** Turn it on or off. Returns false when the browser would not remember it. */
export function setPref(name, on) {
  const { key, write } = pref(name);
  try {
    localStorage.setItem(key, write(on));
    return true;
  } catch {
    unsaved.set(name, write(on));
    return false;
  }
}

/**
 * Run listener(on) when another tab changes this preference (the Account page while Live
 * Gate is open). The browser fires "storage" only in the other tabs, never the one that saved.
 */
export function onPrefChange(name, listener) {
  const { key } = pref(name);
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) listener(getPref(name)); // null: storage was cleared
  });
}
