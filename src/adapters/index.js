// Adapter registry. Every input source (the simulator, each camera type) is one adapter
// file. To add a camera type: create src/adapters/<type>.js (start from _template.js),
// import it here and add it to ADAPTERS. Nothing else in the app needs to change.
import express from 'express';
import multer from 'multer';
import config from '../config.js';
import { nowSeconds } from '../db.js';
import { hashDeviceToken, userFromRequest } from '../auth.js';
import { DeviceAuthError, PipelineError } from '../pipeline/errors.js';
import manual from './manual.js';
import genericHttp from './generic-http.js';
import tsinglink from './tsinglink.js';

const ADAPTERS = [manual, genericHttp, tsinglink];

const REQUIRED_FUNCTIONS = ['authenticate', 'parse', 'respond', 'setupInstructions'];

// Checked at startup, so a half-written adapter fails loudly instead of on its first request.
function checkAdapter(adapter) {
  if (typeof adapter?.type !== 'string' || !adapter.type) throw new Error('adapter is missing a type');
  if (typeof adapter.label !== 'string') throw new Error(`adapter ${adapter.type} is missing a label`);
  for (const name of REQUIRED_FUNCTIONS) {
    if (typeof adapter[name] !== 'function') throw new Error(`adapter ${adapter.type} is missing ${name}()`);
  }
  if (!Array.isArray(adapter.routes) || adapter.routes.length === 0) throw new Error(`adapter ${adapter.type} has no routes`);
  if (typeof adapter.usesToken !== 'boolean') throw new Error(`adapter ${adapter.type} must say usesToken: true or false`);
}

const registry = new Map(); // type -> adapter
for (const adapter of ADAPTERS) {
  checkAdapter(adapter);
  if (registry.has(adapter.type)) throw new Error(`two adapters use the type "${adapter.type}"`);
  registry.set(adapter.type, adapter);
}

export function getAdapter(type) {
  return registry.get(type) ?? null;
}

/**
 * A device row as the API and the browsers see it: never the token hash, the token's last
 * 4 characters only for admins (to tell which token a camera has), and the adapter's label.
 */
export function publicDevice(row, { withTokenHint = false } = {}) {
  const device = {
    id: row.id,
    name: row.name,
    adapter_type: row.adapter_type,
    // A device whose adapter file was removed still lists, but can no longer send reads.
    adapter_label: getAdapter(row.adapter_type)?.label ?? `${row.adapter_type} (not installed)`,
    direction: row.direction,
    enabled: Boolean(row.enabled),
    last_seen_at: row.last_seen_at ?? null,
    created_at: row.created_at,
  };
  if (withTokenHint) device.token_hint = row.token_hint ?? null;
  return device;
}

/** Type and label of every registered adapter, for the Devices page. */
export function listAdapters() {
  return [...registry.values()].map(({ type, label, usesToken }) => ({ type, label, usesToken }));
}

/**
 * The URL a camera of this type posts to: the adapter's own cameraUrl() if it has one (a
 * camera with a separate token box), else its first route with a :token placeholder, filled
 * in. null for adapters without one (manual entry).
 */
export function ingestUrl(adapter, baseUrl, token) {
  if (typeof adapter.cameraUrl === 'function') return adapter.cameraUrl(baseUrl, token);
  const route = adapter.routes.find(({ path }) => path.includes(':token'));
  return route ? `${baseUrl}${route.path.replace(':token', token)}` : null;
}

/**
 * Mount every adapter's routes. Each request goes:
 *   read body -> authenticate -> rate limit -> parse -> ingest() per event -> respond
 *
 * @param {import('express').Express} app
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {(event: object) => object} deps.ingest       from createIngest()
 * @param {{ take: (key: string) => boolean }} deps.limiter  per-device token bucket
 * @param {number} [deps.maxBytes]                      largest accepted request body
 * @param {(type: string, data: object) => void} [deps.broadcast]  live updates to browsers
 * @param {(message: string) => void} [deps.log]
 */
export function mountAdapters(app, {
  db, ingest, limiter, maxBytes = config.ingestMaxBytes, broadcast = () => {}, log = console.warn,
}) {
  const DEVICE_COLUMNS = 'id, name, adapter_type, direction, enabled, last_seen_at, created_at';
  const sql = {
    byToken: db.prepare(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE token_hash = ? AND adapter_type = ?`),
    byId: db.prepare(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE id = ?`),
    touch: db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?'),
  };

  // What adapters may use to authenticate a request. Disabled devices are returned too;
  // the shared handler below refuses them, so no adapter can forget to.
  const ctx = {
    deviceByToken(token, adapterType) {
      if (typeof token !== 'string' || token === '') return null;
      return sql.byToken.get(hashDeviceToken(token), adapterType) ?? null;
    },
    deviceById(id) {
      return Number.isInteger(id) ? sql.byId.get(id) ?? null : null;
    },
    userFromRequest: (req) => userFromRequest(req, db),
  };

  for (const adapter of registry.values()) {
    for (const route of adapter.routes) {
      const handle = async (req, res) => {
        let device;
        try {
          device = await adapter.authenticate(req, ctx);
          if (!device) throw new DeviceAuthError('bad token');
          if (!device.enabled) throw new DeviceAuthError('device is disabled');
        } catch (err) {
          // Logged with the route pattern, never the real URL: that would put the token in the log.
          if (err instanceof PipelineError && err.status === 401) {
            log(`[ingest] 401 on ${adapter.type} ${route.path} from ${req.ip}: ${err.message}`);
          }
          return adapter.respond(res, describeFailure(err));
        }

        if (!limiter.take(`${adapter.type}:${device.id}`)) {
          res.set('Retry-After', '1');
          return adapter.respond(res, { httpStatus: 429, error: 'rate limit exceeded' });
        }

        try {
          const events = await adapter.parse(req, device);
          // A heartbeat carries no read but still shows the device is alive. (For reads the
          // browsers learn the same from event:new, so no extra message is needed.)
          if (events.length === 0) {
            const seenAt = nowSeconds();
            sql.touch.run(seenAt, device.id);
            broadcast('device:status', publicDevice({ ...device, last_seen_at: seenAt }));
          }
          const results = events.map((event) => ingest(event));
          adapter.respond(res, { httpStatus: 200, results });
        } catch (err) {
          adapter.respond(res, describeFailure(err));
        }
      };

      // Body errors (too large, bad JSON, bad multipart) land here, still in the adapter's reply format.
      const bodyError = (err, req, res, next) => {
        if (res.headersSent) return next(err);
        adapter.respond(res, describeFailure(err, { duringBodyRead: true, fileFields: fileFieldsOf(route) }));
      };

      app[route.method](route.path, ...bodyReaders(route, maxBytes), handle, bodyError);
    }
  }
}

// The multipart file fields a route accepts. upload: true means generic-http's two; a route
// may name its own, e.g. { fileFields: [{ name: 'image', maxCount: 4 }] } for a camera that
// sends every snapshot under the same field name.
const DEFAULT_FILE_FIELDS = [{ name: 'image', maxCount: 1 }, { name: 'plateImage', maxCount: 1 }];
const fileFieldsOf = (route) => route.upload?.fileFields ?? DEFAULT_FILE_FIELDS;

function bodyReaders(route, maxBytes) {
  const readers = [rejectOversizedBody(maxBytes), express.json({ limit: maxBytes })];
  if (route.upload) {
    const fileFields = fileFieldsOf(route);
    readers.push(
      express.urlencoded({ extended: false, limit: maxBytes, parameterLimit: 50 }),
      multer({
        storage: multer.memoryStorage(), // images go to the pipeline as buffers; it picks the file names
        limits: {
          fileSize: maxBytes, fieldSize: maxBytes, fields: 30,
          files: fileFields.reduce((sum, field) => sum + field.maxCount, 0),
        },
      }).fields(fileFields),
    );
  }
  return readers;
}

// The JSON parser enforces its own limit, but multer only limits each file. Checking the
// declared length first caps the whole body for any content type.
function rejectOversizedBody(maxBytes) {
  return (req, res, next) => {
    const length = Number(req.get('content-length'));
    if (!(length > maxBytes)) return next();
    // Read the upload to the end before replying, so the camera gets the 413 rather than
    // a connection reset halfway through sending.
    req.resume();
    req.once('end', () => next(Object.assign(new Error('body too large'), { status: 413 })));
  };
}

/** Turn any error into the { httpStatus, error } outcome adapters reply with. */
function describeFailure(err, { duringBodyRead = false, fileFields = DEFAULT_FILE_FIELDS } = {}) {
  if (err instanceof PipelineError) return { httpStatus: err.status, error: err.message };
  if (err.status === 413 || err.code === 'LIMIT_FILE_SIZE' || err.code === 'LIMIT_FIELD_VALUE') {
    return { httpStatus: 413, error: 'body too large' };
  }
  if (err.type === 'entity.parse.failed') return { httpStatus: 400, error: 'invalid JSON' };
  if (err instanceof multer.MulterError) {
    const names = fileFields.map(({ name }) => `"${name}"`).join(' or ');
    const error = err.code === 'LIMIT_UNEXPECTED_FILE'
      ? `unexpected file field "${err.field}" (use ${names}, as many as the route allows)`
      : err.message;
    return { httpStatus: 400, error };
  }
  if (duringBodyRead) return { httpStatus: 400, error: 'could not read the request body' };
  console.error(err);
  return { httpStatus: 500, error: 'internal error' };
}
