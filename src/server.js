// HTTP entry point. Later phases mount the API routes, ingest adapters and WebSocket here.
import { mkdirSync } from 'node:fs';
import express from 'express';
import config from './config.js';
import { closeDb, getDb, nowSeconds } from './db.js';

const db = getDb();
mkdirSync(config.snapshotDir, { recursive: true });

const app = express();
app.disable('x-powered-by');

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

app.use(express.static(config.publicDir));

// Unknown API paths get JSON, not the static file server's HTML 404 page.
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'not found' });
});

// Last-resort error handler: JSON only, and never a stack trace to the client.
app.use((err, req, res, next) => {
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error(err);
  if (res.headersSent) return next(err);
  res.status(status).json({ error: err.expose ? err.message : 'internal server error' });
});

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
  server.close(() => {
    closeDb();
    process.exit(0);
  });
  // Keep-alive connections can hold close() open; do not hang forever.
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
