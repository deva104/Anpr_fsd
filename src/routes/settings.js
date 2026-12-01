// Live settings (admin only):
//   GET /api/settings   each setting with its rules, current value, default and last change
//   PUT /api/settings   { values: { key: value, ... } }: checked, saved, audited as old -> new,
//                       and broadcast as settings:updated so open pages pick them up
import express from 'express';
import { AUDIT } from '../audit.js';
import { requireLogin, requireRole } from '../auth.js';

/**
 * @param {object} deps
 * @param {ReturnType<import('../settings.js').createSettings>} deps.settings
 * @param {{ write: Function }} deps.audit
 * @param {(type: string, data: object) => void} [deps.broadcast]
 * @param {(changes: object[]) => void} [deps.onSaved]  e.g. run the overstay check with new limits
 */
export function createSettingsRouter({ settings, audit, broadcast = () => {}, onSaved = () => {} }) {
  const router = express.Router();
  router.use(requireLogin, requireRole('admin'));

  router.get('/', (req, res) => {
    res.json({ items: settings.describe() });
  });

  router.put('/', express.json({ limit: '4kb' }), (req, res) => {
    const values = req.body?.values;
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      return res.status(400).json({ error: 'Send { values: { setting: value } }.' });
    }
    const { errors, changes } = settings.update(values, req.user.id);
    const problems = Object.entries(errors);
    if (problems.length > 0) {
      // Every problem at once, so the form can mark each field; field names the first.
      const [[field, error]] = problems;
      return res.status(400).json({ error, field, errors });
    }
    if (changes.length > 0) {
      audit.write({
        userId: req.user.id, action: AUDIT.SETTINGS_UPDATE, entity: 'settings',
        details: { changes: Object.fromEntries(changes.map(({ key, from, to }) => [key, [from, to]])) },
      });
      broadcast('settings:updated', { values: settings.all(), changed: changes.map(({ key }) => key) });
      onSaved(changes);
    }
    res.json({ items: settings.describe(), changes });
  });

  return router;
}
