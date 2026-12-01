// The barrier. For now it is simulated: an "open" command marks the barrier open and a timer
// closes it again. A real relay or barrier controller would be driven from command().
import config from '../config.js';
import { nowSeconds } from '../db.js';

/** Which command a decision triggers automatically. null = wait for a guard. */
export function gateActionFor(decision) {
  if (decision === 'allowed') return 'open';
  if (decision === 'blocked' || decision === 'expired') return 'deny';
  return null; // review, unknown
}

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {(type: string, data: object) => void} [deps.broadcast]  sends to every browser
 * @param {number | (() => number)} [deps.openMs]  how long the barrier stays open; a function is
 *        asked on every open (the server passes the live "Gate open seconds" setting)
 * @param {() => number} [deps.now]  clock in epoch seconds (tests pass a fake one)
 */
export function createGate({ db, broadcast = () => {}, openMs = config.gateOpenSeconds * 1000, now = nowSeconds }) {
  const openFor = typeof openMs === 'function' ? openMs : () => openMs;
  const insertCommand = db.prepare(`
    INSERT INTO gate_commands (event_id, device_id, action, trigger, user_id, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);

  // One barrier per device (lane). Kept in memory only: after a restart every barrier is closed.
  const barriers = new Map(); // deviceId -> { state, since, eventId, timer }

  function stateOf(deviceId) {
    const { state, since, eventId } = barriers.get(deviceId) ?? { state: 'closed', since: null, eventId: null };
    return { deviceId, state, since, eventId };
  }

  function setBarrier(deviceId, state, eventId, timer) {
    barriers.set(deviceId, { state, since: now(), eventId, timer });
    broadcast('gate:state', stateOf(deviceId));
  }

  function open(deviceId, eventId) {
    // A second car while the barrier is still up restarts the countdown.
    const current = barriers.get(deviceId);
    if (current?.timer) clearTimeout(current.timer);
    const timer = setTimeout(() => setBarrier(deviceId, 'closed', null, null), openFor());
    timer.unref(); // a pending close must not keep the process (or a test run) alive
    setBarrier(deviceId, 'open', eventId, timer);
  }

  /**
   * Record and carry out a gate command.
   * @param {{ eventId?: number|null, deviceId: number, action: 'open'|'deny',
   *           trigger: 'auto'|'guard'|'manual', userId?: number|null, reason?: string|null }} command
   *        reason: why a guard opened the gate by hand (trigger 'manual')
   */
  function command({ eventId = null, deviceId, action, trigger, userId = null, reason = null }) {
    const createdAt = now();
    const id = Number(insertCommand.run(eventId, deviceId, action, trigger, userId, reason, createdAt).lastInsertRowid);
    const record = { id, eventId, deviceId, action, trigger, userId, reason, createdAt };
    broadcast('gate:command', record);
    // "deny" keeps the barrier down; it is recorded so the guard sees the refusal.
    if (action === 'open') open(deviceId, eventId);
    return record;
  }

  /** State of every barrier that has been used since startup (others are closed). */
  function getState() {
    return [...barriers.keys()].map(stateOf);
  }

  /** Cancel pending close timers (server shutdown, end of a test). */
  function stop() {
    for (const barrier of barriers.values()) clearTimeout(barrier.timer);
  }

  return { command, getState, stateOf, stop };
}
