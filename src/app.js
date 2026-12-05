// Builds the Express app from its dependencies. Kept apart from server.js so tests can run
// the real routes against an in-memory database on a random port.
import express from 'express';
import cookieParser from 'cookie-parser';
import config from './config.js';
import { nowSeconds } from './db.js';
import { createAuditLog } from './audit.js';
import { createAttemptLimiter } from './ratelimit.js';
import { mountAdapters } from './adapters/index.js';
import { createAuthRouter } from './routes/auth.js';
import { createAuditRouter } from './routes/audit.js';
import { createDevicesRouter } from './routes/devices.js';
import { createEventsRouter, createSnapshotsRouter, EXPORT_MAX_ROWS } from './routes/events.js';
import { createLookupRouter } from './routes/lookup.js';
import { createPresenceRouter } from './routes/presence.js';
import { createProfileRouter } from './routes/profile.js';
import { createAlerts } from './alerts.js';
import { createPresence } from './pipeline/presence.js';
import { createStatsRouter } from './routes/stats.js';
import { createSettingsRouter } from './routes/settings.js';
import { createPassesRouter } from './routes/passes.js';
import { createReportsRouter } from './routes/reports.js';
import { createPasses } from './passes.js';
import { createUsersRouter } from './routes/users.js';
import { createVehiclesRouter } from './routes/vehicles.js';
import { createSettings } from './settings.js';

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {(event: object) => object} deps.ingest        from createIngest()
 * @param {{ getState: Function }} deps.gate              from createGate()
 * @param {{ take: (key: string) => boolean }} deps.ingestLimiter
 * @param {(type: string, data: object) => void} [deps.broadcast]  live updates to browsers
 * @param {{ disconnectSession: Function, disconnectUser: Function }} [deps.hub]  WebSocket hub: ends sockets
 * @param {object} [deps.loginLimiter]                   tests pass one with a fake clock
 * @param {number} [deps.ingestMaxBytes]
 * @param {string} [deps.snapshotDir]
 * @param {(message: string) => void} [deps.log]
 * @param {() => number} [deps.now]                       clock for "today" in stats and export names
 * @param {number} [deps.exportMaxRows]                   largest CSV export
 * @param {object} [deps.presence]                        from createPresence(); shared with ingest
 * @param {object} [deps.alerts]                          from createAlerts(); shared with ingest
 * @param {object} [deps.settings]                        from createSettings(); shared with ingest, gate, overstay
 * @param {object} [deps.passes]                          from createPasses(); shared with ingest
 * @param {(changes: object[]) => void} [deps.onSettingsSaved]  run after an admin saves settings
 */
export function createApp({
  db,
  ingest,
  gate,
  ingestLimiter,
  broadcast = () => {},
  hub,
  loginLimiter = createAttemptLimiter({ maxAttempts: config.loginMaxFailures, windowMs: config.loginWindowSeconds * 1000 }),
  ingestMaxBytes = config.ingestMaxBytes,
  snapshotDir = config.snapshotDir,
  log = console.warn,
  now = nowSeconds,
  exportMaxRows = EXPORT_MAX_ROWS,
  presence = createPresence({ db }),
  alerts = createAlerts({ db, broadcast, now }),
  settings = createSettings({ db }),
  passes = createPasses({ db, broadcast, now }),
  onSettingsSaved,
}) {
  const app = express();
  app.disable('x-powered-by');
  app.locals.db = db; // for requireLogin
  app.use(securityHeaders);
  app.use(cookieParser());

  const audit = createAuditLog(db);
  const startedAt = nowSeconds();

  // "ok" means the database answers a query, not only that the process is alive.
  app.get('/api/health', (req, res) => {
    try {
      db.prepare('SELECT 1').get();
    } catch {
      return res.status(503).json({ error: 'database unavailable' });
    }
    const time = nowSeconds();
    res.json({ status: 'ok', db: 'ok', time, uptimeSeconds: time - startedAt });
  });

  // Camera and simulator inputs. Each adapter reads its own body (JSON, form, multipart).
  mountAdapters(app, { db, ingest, limiter: ingestLimiter, maxBytes: ingestMaxBytes, broadcast, log });

  app.use('/api/auth', createAuthRouter({ db, audit, loginLimiter, hub, settings }));
  app.use('/api/users', createUsersRouter({ db, audit, hub, now }));
  app.use('/api/settings', createSettingsRouter({ settings, audit, broadcast, onSaved: onSettingsSaved }));
  app.use('/api/audit', createAuditRouter({ audit }));
  app.use('/api/events', createEventsRouter({ db, audit, gate, broadcast, now, exportMaxRows, presence, passes }));
  app.use('/api/passes', createPassesRouter({ passes, audit }));
  app.use('/api/stats', createStatsRouter({ db, now, settings }));
  app.use('/api/reports', createReportsRouter({ db, now, settings }));
  app.use('/api/lookup', createLookupRouter({ db, now }));
  app.use('/api', createPresenceRouter({ db, alerts, audit, now, settings }));
  app.use('/api', createProfileRouter({ db, now }));
  app.use('/api/vehicles', createVehiclesRouter({ db, audit }));
  app.use('/api', createDevicesRouter({ db, gate, audit, broadcast }));
  app.use('/snapshots', createSnapshotsRouter({ snapshotDir }));

  app.use(express.static(config.publicDir));

  // Unknown API paths get JSON, not the static file server's HTML 404 page.
  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  // Any other unknown address: a person's browser gets the 404 page in the normal page shell,
  // anything else (a camera, a script) gets JSON.
  app.use((req, res) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && req.accepts(['html', 'json']) === 'html') {
      return res.status(404).sendFile('404.html', { root: config.publicDir });
    }
    res.status(404).json({ error: 'not found' });
  });

  // Last-resort error handler: JSON only, and never a stack trace to the client.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.expose ? err.message : 'internal server error' });
  });

  return app;
}

// The pages only load their own scripts, styles and images, and talk only to this server.
// If an XSS bug ever slipped in, the browser would still refuse to run injected inline
// scripts or send data elsewhere. Pages never use inline <script> or style="" attributes.
function securityHeaders(req, res, next) {
  const host = req.headers.host ?? '';
  res.set({
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      // 'self' does not cover ws:// in every browser, so the WebSocket origin is listed too.
      `connect-src 'self' ws://${host} wss://${host}`,
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
  });
  next();
}
