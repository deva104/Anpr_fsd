// Entry point: opens the database, wires the pipeline together and starts listening.
import { mkdirSync } from 'node:fs';
import config from './config.js';
import { closeDb, getDb } from './db.js';
import { createApp } from './app.js';
import { createGate } from './pipeline/gate.js';
import { createIngest } from './pipeline/ingest.js';
import { createTokenBucket } from './ratelimit.js';

const db = getDb();
mkdirSync(config.snapshotDir, { recursive: true });

// Phase 4 replaces this with the WebSocket hub. Until then, print what browsers would receive.
function broadcast(type, data) {
  if (type === 'event:new' || type === 'event:updated') console.log(`[${type}] #${data.id} ${data.plate} ${data.decision} (${data.reason})`);
  else if (type === 'gate:command') console.log(`[${type}] ${data.action} device ${data.deviceId} (${data.trigger})`);
}

const gate = createGate({ db, broadcast });
const ingest = createIngest({ db, gate, broadcast });
const ingestLimiter = createTokenBucket({
  capacity: config.ingestRatePerSecond,
  refillPerSecond: config.ingestRatePerSecond,
});

const app = createApp({ db, ingest, ingestLimiter });

const server = app.listen(config.port, () => {
  console.log(`Gate Console listening on http://localhost:${config.port}`);
  console.log(`Database: ${config.dbPath}`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${config.port} is already in use. Set PORT in .env or stop the other process.`);
  else console.error(err);
  process.exit(1);
});

// Close the database cleanly so the WAL file is checkpointed on Ctrl+C.
function shutdown() {
  gate.stop();
  server.close(() => {
    closeDb();
    process.exit(0);
  });
  // Keep-alive connections can hold close() open; do not hang forever.
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
