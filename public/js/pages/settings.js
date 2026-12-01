// Settings page (admins): the live settings, grouped, each with its range, default and last
// change. The fields are built from GET /api/settings, so the server's list (src/settings.js)
// is the only place a setting, its label or its range is written. Only changed values are
// sent; the server checks them again and audits each as old -> new.
import { api } from '../api.js';
import { initNav, setSiteName } from '../nav.js';
import { el, setBusy, showErrors, timeText, toast } from '../ui.js';

const $ = (selector) => document.querySelector(selector);
const form = $('#settings-form');
const view = { fields: $('#settings-fields'), save: $('#settings-save'), status: $('#settings-status') };

const UNIT_LABEL = { '%': 'per cent', s: 'seconds', min: 'minutes', days: 'days' };

let items = [];          // the settings as the server described them
const byKey = new Map(); // key -> setting

const idOf = (key) => `s-${key}`;

/** "50 to 99 per cent. Default 85. Changed by admin, 5 min ago." */
function hintText(setting) {
  const parts = [setting.hint];
  if (setting.type === 'int') parts.push(`${setting.min} to ${setting.max}${setting.unit ? ` ${UNIT_LABEL[setting.unit] ?? setting.unit}` : ''}.`);
  const fallback = setting.type === 'choice' ? setting.choices.find(([value]) => value === setting.default)?.[1] : setting.default;
  parts.push(`Default: ${fallback}.`);
  if (setting.updatedAt) parts.push(`Changed by ${setting.updatedByName ?? 'an admin'}, ${timeText(setting.updatedAt)}.`);
  return parts.join(' ');
}

function control(setting) {
  const common = {
    id: idOf(setting.key), name: setting.key, required: true,
    'aria-describedby': `${idOf(setting.key)}-hint ${idOf(setting.key)}-error`,
  };
  if (setting.type === 'choice') {
    return el('select', common, setting.choices.map(([value, label]) => el('option', { value }, label)));
  }
  if (setting.type === 'int') {
    return el('input', { ...common, type: 'number', inputmode: 'numeric', min: setting.min, max: setting.max, step: 1, className: 'num-input' });
  }
  return el('input', { ...common, type: 'text', maxlength: setting.maxLength, spellcheck: 'false' });
}

function field(setting) {
  const unit = setting.unit ? el('span', { className: 'muted' }, ` (${UNIT_LABEL[setting.unit] ?? setting.unit})`) : null;
  return el('div', { className: 'field', dataset: { key: setting.key } },
    el('label', { for: idOf(setting.key) }, setting.label, unit),
    control(setting),
    el('span', { className: 'hint', id: `${idOf(setting.key)}-hint` }, hintText(setting)),
    el('span', { className: 'field-error', id: `${idOf(setting.key)}-error` }));
}

/** One fieldset per group, in the server's order. */
function render() {
  const groups = new Map();
  for (const setting of items) {
    if (!groups.has(setting.group)) groups.set(setting.group, []);
    groups.get(setting.group).push(setting);
  }
  view.fields.replaceChildren(...[...groups].map(([group, settings]) => el('fieldset', { className: 'settings-group' },
    el('legend', {}, group), settings.map(field))));
  for (const setting of items) form.elements[setting.key].value = String(setting.value);
}

/** The same checks as the server, so most mistakes are shown before anything is sent. */
function problemWith(setting, raw) {
  if (setting.type === 'int') {
    const value = /^-?\d+$/.test(raw.trim()) ? Number(raw) : NaN;
    return Number.isInteger(value) && value >= setting.min && value <= setting.max
      ? '' : `${setting.label} must be a whole number from ${setting.min} to ${setting.max}.`;
  }
  if (setting.type === 'text') {
    if (!raw.trim()) return `Enter a ${setting.label.toLowerCase()}.`;
    if (raw.trim().length > setting.maxLength) return `${setting.label} must be at most ${setting.maxLength} characters.`;
  }
  return '';
}

/** Only what differs from the saved value, so the audit log shows exactly what changed. */
function changedValues() {
  const changed = {};
  for (const setting of items) {
    const raw = form.elements[setting.key].value;
    const value = setting.type === 'int' ? raw.trim() : setting.type === 'text' ? raw.trim() : raw;
    if (value !== String(setting.value)) changed[setting.key] = value;
  }
  return changed;
}

function show(value, setting) {
  return setting.type === 'choice' ? setting.choices.find(([v]) => v === value)?.[1] ?? value : String(value);
}

form.addEventListener('input', (event) => {
  const setting = byKey.get(event.target.name);
  if (setting && event.target.getAttribute('aria-invalid') === 'true') {
    const errors = Object.fromEntries(items.map((s) => [s.key, problemWith(s, form.elements[s.key].value)]));
    showErrors(form, errors, { focus: false });
  }
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  view.status.textContent = '';
  const errors = Object.fromEntries(items.map((setting) => [setting.key, problemWith(setting, form.elements[setting.key].value)]));
  if (!showErrors(form, errors)) return;
  const values = changedValues();
  if (Object.keys(values).length === 0) {
    view.status.textContent = 'Nothing to save: every value is as it was.';
    return;
  }
  view.save.disabled = true;
  try {
    const reply = await api('/api/settings', { method: 'PUT', body: { values } });
    load(reply.items);
    const said = reply.changes.map(({ key, from, to }) => {
      const setting = byKey.get(key);
      return `${setting.label} ${show(from, setting)} to ${show(to, setting)}`;
    });
    view.status.textContent = `Saved: ${said.join('; ')}. It applies now.`;
    setSiteName(byKey.get('siteName')?.value);
  } catch (err) {
    if (err.status === 401) return;
    // The server lists every problem; field-level ones go under their fields.
    const serverErrors = err.data?.errors ?? { [err.data?.field && form.elements[err.data.field] ? err.data.field : '']: err.message };
    showErrors(form, serverErrors);
  } finally {
    view.save.disabled = false;
  }
});

function load(list) {
  items = list;
  byKey.clear();
  for (const setting of items) byKey.set(setting.key, setting);
  render();
}

async function start() {
  await initNav();
  setBusy(view.fields, true);
  try {
    const { items: list } = await api('/api/settings');
    load(list);
    view.save.disabled = false;
  } catch (err) {
    if (err.status === 403) view.fields.replaceChildren(el('p', { className: 'empty' }, 'Only an admin can see the settings.'));
    else if (err.status !== 401) view.fields.replaceChildren(el('p', { className: 'empty' }, `Could not load the settings: ${err.message}`));
  } finally {
    setBusy(view.fields, false);
  }
}

start().catch((err) => {
  if (err.status !== 401) toast(`Could not start the Settings page: ${err.message}`, { kind: 'error' });
});
