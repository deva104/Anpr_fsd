// Live updates: a WebSocket to /ws that reconnects by itself, plus a small event emitter
// so pages can subscribe to message types: live.on('event:new', (event) => ...).
import { api, goToLogin } from './api.js';

const SESSION_ENDED = 4001;          // the server closed the socket because of logout or expiry
const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 10_000;

/** A minimal event emitter. Listeners are kept in a Map of Sets, one Set per event type. */
export function createEmitter() {
  const listeners = new Map();

  function off(type, listener) {
    listeners.get(type)?.delete(listener);
  }

  function on(type, listener) {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(listener);
    return () => off(type, listener); // call the returned function to unsubscribe
  }

  function emit(type, data) {
    for (const listener of listeners.get(type) ?? []) {
      try {
        listener(data);
      } catch (err) {
        console.error(`listener for ${type} failed`, err); // one broken listener must not stop the others
      }
    }
  }

  return { on, off, emit };
}

/**
 * Connect to the live feed. Emits:
 *   'status'  { state: 'connecting' | 'live' | 'reconnecting', retryInMs? }
 *   'open'    { reconnected }  (refetch data on every open: messages sent while offline are lost)
 *   and every server message type, e.g. 'event:new', with its data.
 * Retries after 1 s, 2 s, 4 s, 8 s, then every 10 s.
 */
export function connectLive(path = '/ws') {
  const live = createEmitter();
  let failures = 0;
  let connectedBefore = false;

  function connect() {
    live.emit('status', { state: 'connecting' });
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${scheme}://${location.host}${path}`);

    socket.addEventListener('open', () => {
      failures = 0;
      live.emit('status', { state: 'live' });
      live.emit('open', { reconnected: connectedBefore });
      connectedBefore = true;
    });

    socket.addEventListener('message', (message) => {
      let parsed;
      try {
        parsed = JSON.parse(message.data);
      } catch {
        return;
      }
      if (typeof parsed?.type === 'string') live.emit(parsed.type, parsed.data);
    });

    socket.addEventListener('close', (event) => {
      if (event.code === SESSION_ENDED) {
        goToLogin();
        return;
      }
      const retryInMs = Math.min(FIRST_RETRY_MS * 2 ** failures, MAX_RETRY_MS);
      failures += 1;
      live.emit('status', { state: 'reconnecting', retryInMs });
      setTimeout(retry, retryInMs);
    });
  }

  // A refused handshake (expired session) looks like any network failure from the browser,
  // so ask the API first: a 401 there sends the user to the login page instead of retrying.
  async function retry() {
    try {
      await api('/api/auth/me');
    } catch (err) {
      if (err.status === 401) return;
      // Server unreachable: try the socket anyway; its close event schedules the next retry.
    }
    connect();
  }

  connect();
  return live;
}
