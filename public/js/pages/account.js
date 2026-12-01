// Account page (everyone): change your password with a live checklist of the rules, see
// your last 10 sign-ins, sign out everywhere, and this browser's Live Gate preferences.
// A user signed in with a temporary password is sent here and kept here until it is changed.
import { api } from '../api.js';
import { initNav } from '../nav.js';
import { PREF_NAMES, getPref, onPrefChange, setPref } from '../prefs.js';
import { hidePasswords, passwordProblem, passwordRules, renderChecklist, wireShowPasswordButtons } from '../passwords.js';
import { confirmDialog, el, setBusy, showErrors, timeEl, toast } from '../ui.js';

const $ = (selector) => document.querySelector(selector);
const form = $('#password-form');
const view = {
  forced: $('#forced'),
  currentLabel: $('#current-label'),
  rules: $('#new-rules'),
  status: $('#password-status'),
  save: $('#password-save'),
  loginsTable: $('#logins-table'),
  loginsBody: $('#logins-body'),
  loginsEmpty: $('#logins-empty'),
  prefs: $('#prefs'),
  prefsStatus: $('#prefs-status'),
};

let user = null;

/* ---------- Change password ---------- */

const values = () => ({
  currentPassword: form.elements.currentPassword.value,
  newPassword: form.elements.newPassword.value,
  confirmPassword: form.elements.confirmPassword.value,
});

const context = () => {
  const { currentPassword, confirmPassword } = values();
  return { username: user?.username ?? '', current: currentPassword, confirm: confirmPassword };
};

// The checklist follows every key press; the error summary only appears on Change password.
function updateChecklist() {
  renderChecklist(view.rules, passwordRules(values().newPassword, context()));
}

function problems() {
  const { currentPassword, newPassword, confirmPassword } = values();
  const { username, current } = context();
  return {
    currentPassword: currentPassword ? '' : `Enter your ${user?.mustChangePassword ? 'temporary' : 'current'} password.`,
    newPassword: passwordProblem(newPassword, { username, current }),
    confirmPassword: confirmPassword === newPassword ? '' : 'Type the same new password again.',
  };
}

form.addEventListener('input', (event) => {
  updateChecklist();
  // A field already marked as wrong is re-checked as it is fixed.
  if (event.target.getAttribute('aria-invalid') === 'true') showErrors(form, problems(), { focus: false });
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  view.status.textContent = '';
  if (!showErrors(form, problems())) return;
  const { currentPassword, newPassword } = values();
  view.save.disabled = true;
  try {
    await api('/api/auth/password', { method: 'POST', body: { currentPassword, newPassword } });
    form.reset();
    hidePasswords(form);
    updateChecklist();
    if (user.mustChangePassword) {
      // The rest of the app is open now.
      location.assign('/');
      return;
    }
    view.status.textContent = 'Password changed. You are signed out on every other computer and phone.';
    loadLogins();
  } catch (err) {
    if (err.status === 401) return;
    const field = err.data?.field && form.elements[err.data.field] ? err.data.field : '';
    showErrors(form, { [field]: err.message });
  } finally {
    view.save.disabled = false;
  }
});

wireShowPasswordButtons(form);

/* ---------- Recent sign-ins ---------- */

function loginRow(login) {
  const result = login.ok ? 'Signed in' : `Wrong password${login.locked ? ' (locked for 10 minutes)' : ''}`;
  return el('tr', { dataset: { ok: String(login.ok) } },
    el('td', {}, timeEl(login.at)),
    el('td', {}, login.ok ? result : el('strong', {}, result)),
    el('td', { className: 'mono small' }, login.ip ?? 'unknown'));
}

async function loadLogins() {
  setBusy(view.loginsTable, true);
  try {
    const { items } = await api('/api/auth/logins');
    view.loginsBody.replaceChildren(...items.map(loginRow));
    view.loginsEmpty.hidden = items.length > 0;
  } catch (err) {
    if (err.status !== 401) toast(`Could not load your sign-ins: ${err.message}`, { kind: 'error' });
  } finally {
    setBusy(view.loginsTable, false);
  }
}

/* ---------- Sign out everywhere ---------- */

$('#sign-out-everywhere').addEventListener('click', async () => {
  const ok = await confirmDialog(
    'Sign out everywhere? Every session of your account ends now, this one included. You can sign in again straight away.',
    { confirmLabel: 'Sign out everywhere', danger: true },
  );
  if (!ok) return;
  try {
    await api('/api/auth/sign-out-everywhere', { method: 'POST' });
  } catch (err) {
    if (err.status !== 401) {
      toast(`Could not sign out everywhere: ${err.message}`, { kind: 'error' });
      return;
    }
  }
  location.assign('/login.html');
});

/* ---------- This browser's preferences ---------- */

const box = (name) => view.prefs.querySelector(`input[name="${name}"]`);

function renderPrefs() {
  for (const name of PREF_NAMES) box(name).checked = getPref(name);
}

view.prefs.addEventListener('change', async (event) => {
  const { name, checked } = event.target;
  if (!PREF_NAMES.includes(name)) return;
  // Desktop alerts need the browser's permission too; ask now, while the person is clicking.
  if (name === 'desktopAlerts' && checked) {
    if (!('Notification' in window)) {
      event.target.checked = false;
      view.prefsStatus.textContent = 'This browser cannot show desktop alerts.';
      return;
    }
    const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (permission !== 'granted') {
      event.target.checked = false;
      view.prefsStatus.textContent = 'The browser blocks notifications for this site. Allow them in the site settings, then tick this again.';
      return;
    }
  }
  const saved = setPref(name, checked);
  const label = event.target.closest('label').textContent.trim();
  view.prefsStatus.textContent = saved
    ? `${label}: ${checked ? 'on' : 'off'}. Saved for this browser.`
    : `${label}: ${checked ? 'on' : 'off'}, for this page only: this browser does not allow saving it.`;
});

// Changed on the Live Gate page in another tab: show it here as well.
for (const name of PREF_NAMES) onPrefChange(name, renderPrefs);

/* ---------- Start ---------- */

async function start() {
  user = await initNav();
  if (user.mustChangePassword) {
    view.forced.hidden = false;
    view.currentLabel.textContent = 'Temporary password';
    form.elements.currentPassword.focus();
  }
  renderPrefs();
  updateChecklist();
  await loadLogins();
}

start().catch((err) => {
  if (err.status !== 401) toast(`Could not start the Account page: ${err.message}`, { kind: 'error' });
});
