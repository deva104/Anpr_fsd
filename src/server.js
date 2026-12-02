// Entry point: opens the database, wires the pipeline together and starts listening.
import { mkdirSync } from 'node:fs';
import config from './config.js';
import { closeDb, getDb } from './db.js';
import { createApp } from './app.js';
import { createGate } from './pipeline/gate.js';
import { createIngest } from './pipeline/ingest.js';
import { createOverstayWatch } from './pipeline/overstay.js';
import { createPresence } from './pipeline/presence.js';
import { createAlerts } from './alerts.js';
import { createSettings } from './settings.js';
import { createPasses } from './passes.js';
import { createTokenBucket } from './ratelimit.js';
import { createHub } from './ws.js';

const db = getDb();
mkdirSync(config.snapshotDir, { recursive: true });

// The live settings (.env values as defaults, Settings page values on top). One object is
// shared by everything that reads them, so a saved change applies everywhere at once.
const settings = createSettings({ db });
// The hub exists before the HTTP server, because the gate and pipeline need broadcast().
const hub = createHub({ db });
const gate = createGate({ db, broadcast: hub.broadcast, openMs: () => settings.get('gateOpenSeconds') * 1000 });
const presence = createPresence({ db });
const alerts = createAlerts({ db, broadcast: hub.broadcast });
const passes = createPasses({ db, broadcast: hub.broadcast });
const ingest = createIngest({ db, gate, broadcast: hub.broadcast, presence, alerts, settings, passes });
// Every 60 s: who has been inside too long (visitor and delivery limits, ended passes).
const overstay = createOverstayWatch({ db, alerts, settings });
overstay.start();
const ingestLimiter = createTokenBucket({
  capacity: config.ingestRatePerSecond,
  refillPerSecond: config.ingestRatePerSecond,
});

const app = createApp({
  db, ingest, gate, ingestLimiter, broadcast: hub.broadcast, hub, presence, alerts, settings, passes,
  // New limits apply now, not at the next minute's check.
  onSettingsSaved: () => overstay.check(),
});

const server = app.listen(config.port, () => {
  console.log(`Gate Console listening on http://localhost:${config.port}`);
  console.log(`Database: ${config.dbPath}`);
});

hub.attach(server);

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${config.port} is already in use. Set PORT in .env or stop the other process.`);
  else console.error(err);
  process.exit(1);
});

// Close the database cleanly so the WAL file is checkpointed on Ctrl+C.
function shutdown() {
  gate.stop();
  overstay.stop();
  hub.close();
  server.close(() => {
    closeDb();
    process.exit(0);
  });
  // Keep-alive connections can hold close() open; do not hang forever.
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
