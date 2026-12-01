// Live updates to browsers over WebSocket (path /ws). Server -> browser only; every message
// is JSON { type, data }: event:new, event:updated, event:resolved, event:note, gate:command,
// gate:state, device:status, alert:new, alert:ack, settings:updated.
import { WebSocket, WebSocketServer } from 'ws';
import { SESSION_COOKIE, parseCookies, verifySession } from './auth.js';

/** Close code telling the browser its session is over: go to the login page, do not reconnect. */
export const CLOSE_SESSION_ENDED = 4001;

/**
 * Created before the HTTP server exists (the pipeline needs broadcast() first), then
 * attached to it with attach(server).
 *
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {string} [deps.path]
 * @param {number} [deps.heartbeatMs]  how often to ping clients and re-check their session
 * @param {(message: string) => void} [deps.log]
 */
export function createHub({ db, path = '/ws', heartbeatMs = 30_000, log = console.warn }) {
  // Browsers never need to send more than a tiny message; anything bigger is dropped.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const clients = new Map(); // socket -> { token, userId, alive }
  let heartbeat = null;

  function refuse(socket, status, text) {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  // The WebSocket handshake is an HTTP request that never reaches Express, so it is
  // authenticated here from the same session cookie the pages use.
  function onUpgrade(req, socket, head) {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname !== path) return refuse(socket, 404, 'Not Found');

    // Browsers always send Origin on a WebSocket handshake. A different site's page must not
    // open a socket with the guard's cookie (the SameSite cookie already prevents it; this
    // is a second lock). Non-browser clients send no Origin and rely on the cookie alone.
    const origin = req.headers.origin;
    if (origin !== undefined && !sameHost(origin, req.headers.host)) return refuse(socket, 403, 'Forbidden');

    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const session = verifySession(token, db);
    if (!session) {
      log(`[ws] refused connection without a valid session from ${req.socket.remoteAddress}`);
      return refuse(socket, 401, 'Unauthorized');
    }
    // A temporary password must be changed before live plates are shown.
    if (session.user.mustChangePassword) return refuse(socket, 403, 'Forbidden');

    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.set(ws, { token, userId: session.user.id, alive: true });
      ws.on('pong', () => {
        const client = clients.get(ws);
        if (client) client.alive = true;
      });
      ws.on('close', () => clients.delete(ws));
      // Without a listener an oversized or malformed frame would crash the process.
      ws.on('error', () => ws.terminate());
    });
  }

  // Every heartbeat: drop sockets that did not answer the last ping (a laptop that slept,
  // a cable pulled out), and close those whose session expired or whose user was disabled.
  function checkClients() {
    for (const [ws, client] of clients) {
      if (!client.alive) {
        ws.terminate();
        clients.delete(ws);
      } else if (!verifySession(client.token, db)) {
        ws.close(CLOSE_SESSION_ENDED, 'session ended');
      } else {
        client.alive = false;
        ws.ping();
      }
    }
  }

  return {
    attach(server) {
      server.on('upgrade', onUpgrade);
      heartbeat = setInterval(checkClients, heartbeatMs);
      heartbeat.unref();
    },

    /** Send one message to every connected browser. */
    broadcast(type, data) {
      const message = JSON.stringify({ type, data });
      for (const ws of clients.keys()) {
        if (ws.readyState === WebSocket.OPEN) ws.send(message);
      }
    },

    /** Close every socket opened with this session token (used on logout). */
    disconnectSession(token) {
      for (const [ws, client] of clients) {
        if (client.token === token) ws.close(CLOSE_SESSION_ENDED, 'logged out');
      }
    },

    /**
     * Close every socket of one user, at once rather than at the next heartbeat (password
     * change or reset, deactivation, role change, "Sign out everywhere"). A browser whose
     * cookie is still good, such as the one that changed its own password, reconnects.
     */
    disconnectUser(userId) {
      for (const [ws, client] of clients) {
        if (client.userId === userId) ws.close(CLOSE_SESSION_ENDED, 'session ended');
      }
    },

    clientCount: () => clients.size,

    close() {
      clearInterval(heartbeat);
      for (const ws of clients.keys()) ws.terminate();
      clients.clear();
      wss.close();
    },
  };
}

function sameHost(origin, host) {
  try {
    return new URL(origin).host === host;
  } catch {
    return false; // "null" (a file:// page) or garbage
  }
}
