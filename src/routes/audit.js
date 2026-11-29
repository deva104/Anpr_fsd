// GET /api/audit?page=&size=   (admin)
import express from 'express';
import { requireLogin, requireRole } from '../auth.js';

const DEFAULT_SIZE = 50;
const MAX_SIZE = 200;

/** A whole number from the query string within [min, max], the fallback if absent, or null if invalid. */
export function queryInt(value, fallback, min, max) {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  return number >= min && number <= max ? number : null;
}

export function createAuditRouter({ audit }) {
  const router = express.Router();

  router.get('/', requireLogin, requireRole('admin'), (req, res) => {
    const pageNumber = queryInt(req.query.page, 1, 1, 1_000_000);
    const size = queryInt(req.query.size, DEFAULT_SIZE, 1, MAX_SIZE);
    if (pageNumber === null || size === null) {
      return res.status(400).json({ error: `page must be 1 or more and size 1 to ${MAX_SIZE}` });
    }
    res.json(audit.list({ pageNumber, size }));
  });

  return router;
}
