// Device-related routes. Phase 4: the list of input types. Device CRUD arrives in Phase 7.
import express from 'express';
import { requireLogin, requireRole } from '../auth.js';
import { listAdapters } from '../adapters/index.js';

export function createDevicesRouter() {
  const router = express.Router();

  // GET /api/adapters: the input types an admin can choose when adding a device.
  router.get('/adapters', requireLogin, requireRole('admin'), (req, res) => {
    res.json({ adapters: listAdapters() });
  });

  return router;
}
