// Live settings: values an admin changes on the Settings page without a restart.
// The .env values (config.js) are the defaults; a value saved on the page wins. All values
// are kept in memory, so the pipeline, the gate and the overstay timer read a setting with
// no database query, and a saved change applies to the very next read.
import config from './config.js';
import { nowSeconds, transaction } from './db.js';

/**
 * Every editable setting, in the order the page shows them.
 * type 'int' has min and max; 'choice' has choices [value, label]; 'text' has maxLength.
 */
export const SETTINGS = Object.freeze([
  {
    key: 'siteName', group: 'Site', label: 'Site name', type: 'text', maxLength: 60,
    hint: 'Shown in the header of every page.',
  },
  {
    key: 'confAuto', group: 'Gate decisions', label: 'Auto-approve confidence', type: 'int', min: 50, max: 99, unit: '%',
    hint: 'A registered plate read at least this sure opens the gate by itself; a less sure read waits for a guard.',
  },
  {
    key: 'debounceSeconds', group: 'Gate decisions', label: 'Debounce seconds', type: 'int', min: 0, max: 120, unit: 's',
    hint: 'The same plate on the same lane within this time counts as one vehicle. 0 turns this off.',
  },
  {
    key: 'gateOpenSeconds', group: 'Gate decisions', label: 'Gate open seconds', type: 'int', min: 2, max: 30, unit: 's',
    hint: 'How long the barrier stays up after it opens.',
  },
  {
    key: 'exitPolicy', group: 'Gate decisions', label: 'Exit policy', type: 'choice',
    choices: [['open_all', 'Let every car out (blocked cars raise an alert)'], ['same_as_entry', 'Use the entry rules on exit lanes too']],
    hint: 'What an exit lane does with a blocked car, an expired pass or an unknown plate.',
  },
  {
    key: 'visitorSlots', group: 'Inside and overstay', label: 'Visitor slots', type: 'int', min: 0, max: 10_000,
    hint: 'Visitor parking spaces, shown on the Live Gate page. 0 hides the count.',
  },
  {
    key: 'visitorMaxMinutes', group: 'Inside and overstay', label: 'Visitor max minutes', type: 'int', min: 1, max: 7 * 24 * 60, unit: 'min',
    hint: 'A visitor (or an unregistered car let in) inside longer than this raises an overstay alert.',
  },
  {
    key: 'deliveryMaxMinutes', group: 'Inside and overstay', label: 'Delivery max minutes', type: 'int', min: 1, max: 7 * 24 * 60, unit: 'min',
    hint: 'The same for deliveries.',
  },
  {
    key: 'eventRetentionDays', group: 'Data retention', label: 'Event retention days', type: 'int', min: 1, max: 3650, unit: 'days',
    hint: 'How long reads and visits are kept. The purge that uses this is added in a later phase.',
  },
  {
    key: 'snapshotRetentionDays', group: 'Data retention', label: 'Snapshot retention days', type: 'int', min: 1, max: 3650, unit: 'days',
    hint: 'How long camera images are kept. Used by the same purge.',
  },
]);

const BY_KEY = new Map(SETTINGS.map((setting) => [setting.key, setting]));
export const SETTING_KEYS = Object.freeze(SETTINGS.map(({ key }) => key));

/** The defaults: the .env values (or config.js's own defaults). */
export function defaultsFromConfig(cfg = config) {
  return Object.fromEntries(SETTING_KEYS.map((key) => [key, cfg[key]]));
}

// No control characters (a newline or tab) in a name shown in the header.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Check one value. Numbers may arrive as text (a form field) or as numbers.
 * @returns {{ value: string|number } | { error: string }}
 */
export function parseSetting(key, raw) {
  const setting = BY_KEY.get(key);
  if (!setting) return { error: `unknown setting "${key}"` };
  if (setting.type === 'int') {
    const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
    const value = /^-?\d+$/.test(text) ? Number(text) : NaN;
    if (!Number.isSafeInteger(value) || value < setting.min || value > setting.max) {
      return { error: `${setting.label} must be a whole number from ${setting.min} to ${setting.max}.` };
    }
    return { value };
  }
  if (setting.type === 'choice') {
    if (!setting.choices.some(([value]) => value === raw)) return { error: `Choose one of the options for ${setting.label}.` };
    return { value: raw };
  }
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { error: `Enter a ${setting.label.toLowerCase()}.` };
  if (value.length > setting.maxLength) return { error: `${setting.label} must be at most ${setting.maxLength} characters.` };
  if (CONTROL_CHARS.test(value)) return { error: `${setting.label} cannot contain line breaks or tabs.` };
  return { value };
}

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {Record<string, any>} [deps.defaults]   tests pass fixed ones
 * @param {() => number} [deps.now]
 * @param {(message: string) => void} [deps.log]
 */
export function createSettings({ db, defaults = defaultsFromConfig(), now = nowSeconds, log = console.warn }) {
  const sql = {
    all: db.prepare(`SELECT s.key, s.value, s.updated_by, s.updated_at, u.username AS updated_by_name
                     FROM settings s LEFT JOIN users u ON u.id = s.updated_by`),
    save: db.prepare(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
                      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by,
                                                      updated_at = excluded.updated_at`),
  };

  const values = { ...defaults };
  const saved = new Map(); // key -> { updatedAt, updatedByName }, for "changed by ... on ..."

  for (const row of sql.all.all()) {
    const parsed = parseSetting(row.key, row.value);
    if ('error' in parsed) {
      // A row edited by hand (or a setting removed from this file): keep running on the default.
      log(`[settings] ignoring saved ${row.key}="${row.value}": ${parsed.error}`);
      continue;
    }
    values[row.key] = parsed.value;
    saved.set(row.key, { updatedAt: row.updated_at, updatedByName: row.updated_by_name });
  }

  function get(key) {
    if (!BY_KEY.has(key)) throw new Error(`unknown setting "${key}"`);
    return values[key];
  }

  return {
    get,

    /** Every current value, by key (sent to browsers in settings:updated). */
    all: () => ({ ...values }),

    /** What the Settings page shows: each setting with its rules, value, default and last change. */
    describe() {
      return SETTINGS.map((setting) => ({
        ...setting,
        value: values[setting.key],
        default: defaults[setting.key],
        updatedAt: saved.get(setting.key)?.updatedAt ?? null,
        updatedByName: saved.get(setting.key)?.updatedByName ?? null,
      }));
    },

    /**
     * Check and save the given values; only the ones that differ from the current value are
     * written. Nothing is saved if any value is wrong.
     * @param {Record<string, unknown>} input  key -> new value
     * @param {number} userId
     * @returns {{ errors: Record<string, string>, changes: Array<{ key: string, from: any, to: any }> }}
     */
    update(input, userId) {
      const errors = {};
      const changes = [];
      for (const [key, raw] of Object.entries(input)) {
        const parsed = parseSetting(key, raw);
        if ('error' in parsed) errors[key] = parsed.error;
        else if (parsed.value !== values[key]) changes.push({ key, from: values[key], to: parsed.value });
      }
      if (Object.keys(errors).length > 0) return { errors, changes: [] };

      const at = now();
      transaction(db, () => {
        for (const { key, to } of changes) sql.save.run(key, String(to), userId, at);
      });
      // Only after the commit, so memory never holds a value the database does not.
      const updatedByName = changes.length ? db.prepare('SELECT username FROM users WHERE id = ?').get(userId)?.username ?? null : null;
      for (const { key, to } of changes) {
        values[key] = to;
        saved.set(key, { updatedAt: at, updatedByName });
      }
      return { errors, changes };
    },
  };
}

/**
 * Fixed values with the same get(), for code that runs without the Settings page: unit
 * tests that pass a few values, and modules created without a settings object.
 */
export function staticSettings(overrides = {}) {
  const values = { ...defaultsFromConfig() };
  for (const [key, value] of Object.entries(overrides)) if (value !== undefined) values[key] = value;
  return {
    get(key) {
      if (!BY_KEY.has(key)) throw new Error(`unknown setting "${key}"`);
      return values[key];
    },
    all: () => ({ ...values }),
  };
}
