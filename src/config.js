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

function textEnv(name, fallback, maxLength) {
  const value = process.env[name]?.trim() || fallback;
  if (value.length > maxLength) throw new Error(`${name} must be at most ${maxLength} characters`);
  return value;
}

function choiceEnv(name, fallback, choices) {
  const value = process.env[name]?.trim() || fallback;
  if (!choices.includes(value)) throw new Error(`${name} must be one of ${choices.join(', ')}, got "${value}"`);
  return value;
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
  ingestMaxBytes: intEnv('INGEST_MAX_BYTES', 5 * 1024 * 1024, 1024, 50 * 1024 * 1024),
  ingestRatePerSecond: intEnv('INGEST_RATE_PER_SECOND', 20, 1, 1000),
  // The defaults of the live settings (src/settings.js). An admin can change each one on the
  // Settings page without a restart; a value saved there wins over the one here. The ranges
  // are the Settings page's, so a default is always a value the page would accept.
  siteName: textEnv('SITE_NAME', 'Gate Console', 60),
  confAuto: intEnv('CONF_AUTO', 85, 50, 99),
  debounceSeconds: intEnv('DEBOUNCE_SECONDS', 30, 0, 120),
  gateOpenSeconds: intEnv('GATE_OPEN_SECONDS', 5, 2, 30),
  // open_all: an exit lane always lets a car out, even a blocked one or an expired pass
  // (never trap a car inside); same_as_entry: exits use the entry rules.
  exitPolicy: choiceEnv('EXIT_POLICY', 'open_all', ['open_all', 'same_as_entry']),
  visitorSlots: intEnv('VISITOR_SLOTS', 10, 0, 10_000),
  visitorMaxMinutes: intEnv('VISITOR_MAX_MINUTES', 240, 1, 7 * 24 * 60),
  deliveryMaxMinutes: intEnv('DELIVERY_MAX_MINUTES', 30, 1, 7 * 24 * 60),
  // Used by the privacy purge (Phase 17).
  eventRetentionDays: intEnv('EVENT_RETENTION_DAYS', 90, 1, 3650),
  snapshotRetentionDays: intEnv('SNAPSHOT_RETENTION_DAYS', 30, 1, 3650),
  // Fixed by design rather than configurable: 5 failed logins per username per 10 minutes.
  loginMaxFailures: 5,
  loginWindowSeconds: 10 * 60,
});

export default config;
