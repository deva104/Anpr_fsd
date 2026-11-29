// Devices (the gate lanes) and their barriers. Device create/edit/rotate arrives in Phase 7.
import express from 'express';
import { requireLogin, requireRole } from '../auth.js';
import { nowSeconds } from '../db.js';
import { listAdapters } from '../adapters/index.js';

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {{ getState: () => Array<object> }} deps.gate  from createGate()
 */
export function createDevicesRouter({ db, gate }) {
  const router = express.Router();

  // GET /api/devices: every lane, for the status dots and the simulator's device list.
  // Token hashes and hints are never part of this list.
  const listDevices = db.prepare(`
    SELECT id, name, adapter_type, direction, enabled, last_seen_at, created_at
    FROM devices ORDER BY id`);
  router.get('/devices', requireLogin, (req, res) => {
    res.json({ devices: listDevices.all() });
  });

  // GET /api/adapters: the input types an admin can choose when adding a device.
  router.get('/adapters', requireLogin, requireRole('admin'), (req, res) => {
    res.json({ adapters: listAdapters() });
  });

  // GET /api/gate/state: barriers used since startup (others are closed). `now` lets the
  // browser count "open for N s" with the server's clock instead of its own.
  router.get('/gate/state', requireLogin, (req, res) => {
    res.json({ now: nowSeconds(), barriers: gate.getState() });
  });

  return router;
}
