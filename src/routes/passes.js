// Visitor passes (logged in: guards and admins both make them, as either may take the call):
//   GET  /api/passes              active, upcoming and the latest 50 ended
//   POST /api/passes              { plate, type, visitor_name, host_flat, valid_from, valid_until,
//                                   allow_once, note }  -> 201 { pass }
//   POST /api/passes/:id/cancel   an active or upcoming pass stops working at once
// Every change is audited and broadcast as pass:changed, so open Passes pages stay in step.
import express from 'express';
import { AUDIT } from '../audit.js';
import { requireLogin } from '../auth.js';
import { badRequest, FieldError } from './fields.js';
import { queryInt } from './query.js';

/**
 * @param {object} deps
 * @param {ReturnType<import('../passes.js').createPasses>} deps.passes
 * @param {{ write: Function }} deps.audit
 */
export function createPassesRouter({ passes, audit }) {
  const router = express.Router();
  router.use(requireLogin);

  router.get('/', (req, res) => {
    res.json(passes.list());
  });

  router.post('/', express.json({ limit: '4kb' }), (req, res) => {
    let pass;
    try {
      pass = passes.create(req.body, req.user.id);
    } catch (err) {
      if (err instanceof FieldError) return badRequest(res, err);
      throw err;
    }
    audit.write({
      userId: req.user.id, action: AUDIT.PASS_CREATE, entity: 'pass', entityId: pass.id,
      details: {
        plate: pass.plate, type: pass.type, host_flat: pass.host_flat,
        valid_from: pass.valid_from, valid_until: pass.valid_until, uses_allowed: pass.uses_allowed,
      },
    });
    res.status(201).json({ pass });
  });

  router.post('/:id/cancel', (req, res) => {
    const id = queryInt(req.params.id, null, 1, Number.MAX_SAFE_INTEGER);
    const existing = id === null ? null : passes.get(id);
    if (!existing) return res.status(404).json({ error: 'pass not found' });
    if (existing.status !== 'active' && existing.status !== 'upcoming') {
      return res.status(409).json({ error: `this pass has already ended (${existing.status})`, pass: existing });
    }
    const pass = passes.cancel(id, req.user.id);
    if (!pass) return res.status(409).json({ error: 'this pass was cancelled a moment ago', pass: passes.get(id) });
    audit.write({
      userId: req.user.id, action: AUDIT.PASS_CANCEL, entity: 'pass', entityId: id,
      details: { plate: pass.plate, host_flat: pass.host_flat },
    });
    res.json({ pass });
  });

  return router;
}
