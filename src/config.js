// All tunable settings in one place. Values come from the environment, with .env as a
// fallback for local development. Bad values stop the app at startup instead of
// causing odd behaviour later.
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Built-in .env loader (no dotenv dependency). Real environment variables take
// precedence, so a deployment can override a value without editing the file.
const envFile = resolve(rootDir, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

function intEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

// Relative paths are resolved from the project folder, not from wherever node was started.
function pathEnv(name, fallback) {
  const value = process.env[name]?.trim() || fallback;
  return isAbsolute(value) ? value : resolve(rootDir, value);
}

const isProduction = process.env.NODE_ENV === 'production';

let jwtSecret = process.env.JWT_SECRET?.trim();
if (!jwtSecret) {
  if (isProduction) throw new Error('JWT_SECRET must be set in production');
  jwtSecret = randomBytes(32).toString('hex');
  console.warn('[config] JWT_SECRET is not set: using a random one, so logins reset on every restart. See .env.example.');
}

const config = Object.freeze({
  isProduction,
  rootDir,
  publicDir: resolve(rootDir, 'public'),
  port: intEnv('PORT', 3000, 1, 65535),
  jwtSecret,
  dbPath: pathEnv('DB_PATH', 'data/gate.db'),
  snapshotDir: pathEnv('SNAPSHOT_DIR', 'data/snapshots'),
  debounceSeconds: intEnv('DEBOUNCE_SECONDS', 30, 0, 3600),
  confAuto: intEnv('CONF_AUTO', 85, 0, 100),
  gateOpenSeconds: intEnv('GATE_OPEN_SECONDS', 5, 1, 300),
  ingestMaxBytes: intEnv('INGEST_MAX_BYTES', 5 * 1024 * 1024, 1024, 50 * 1024 * 1024),
  ingestRatePerSecond: intEnv('INGEST_RATE_PER_SECOND', 20, 1, 1000),
  // Fixed by design rather than configurable: 5 failed logins per username per 10 minutes.
  loginMaxFailures: 5,
  loginWindowSeconds: 10 * 60,
});

export default config;
