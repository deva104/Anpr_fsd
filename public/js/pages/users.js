// Users page (admins): every account with its role, status and last login; add a user with a
// temporary password; reset a password (the new one is shown once, with Copy); deactivate or
// reactivate; switch between guard and admin. Your own row has no buttons: you cannot lock
// yourself out, and your own password is changed on the Account page.
import { api } from '../api.js';
import { initNav } from '../nav.js';
import { hidePasswords, passwordProblem, wireShowPasswordButtons } from '../passwords.js';
import { confirmDialog, el, replaceKeepingFocus, setBusy, showErrors, timeEl, toast } from '../ui.js';

const $ = (selector) => document.querySelector(selector);
const view = {
  add: $('#add-user'),
  body: $('#users-body'),
  table: $('#users-table'),
  empty: $('#users-empty'),
  status: $('#users-status'),
  userDialog: $('#user-dialog'),
  userForm: $('#user-form'),
  passwordDialog: $('#password-dialog'),
};

const ROLE_LABEL = { admin: 'Admin', guard: 'Guard' };
const USERNAME_PATTERN = /^[a-z0-9._-]{3,32}$/; // the server's rule (src/routes/users.js)

let me = null;          // my user id: my row gets no buttons
const users = new Map(); // id -> user, for the confirm messages

/* ---------- The table ---------- */

function actionButton(action, label, user, extra = {}) {
  // The visible word plus the username, so each button's name says which user it acts on.
  return el('button', { type: 'button', dataset: { action }, 'aria-label': `${label} ${user.username}`, ...extra }, label);
}

function row(user) {
  const self = user.id === me;
  const status = [el('strong', {}, user.active ? 'Active' : 'Inactive')];
  if (user.must_change_password) status.push(el('span', { className: 'muted small' }, ' · temporary password'));
  const actions = self
    ? el('a', { href: '/account.html' }, 'Your account')
    : el('div', { className: 'row-actions' },
      actionButton('reset', 'Reset password', user),
      user.active ? actionButton('deactivate', 'Deactivate', user, { className: 'danger' }) : actionButton('reactivate', 'Reactivate', user),
      actionButton('role', user.role === 'admin' ? 'Make guard' : 'Make admin', user));
  return el('tr', { dataset: { id: user.id, active: String(user.active) } },
    el('th', { scope: 'row' }, user.username, self ? el('span', { className: 'muted small' }, ' (you)') : null),
    el('td', {}, ROLE_LABEL[user.role] ?? user.role),
    el('td', {}, status),
    el('td', {}, user.last_login_at ? timeEl(user.last_login_at) : el('span', { className: 'muted' }, 'Never')),
    el('td', { className: 'col-actions' }, actions));
}

async function load() {
  setBusy(view.table, true);
  try {
    const reply = await api('/api/users');
    me = reply.me;
    users.clear();
    for (const user of reply.items) users.set(user.id, user);
    replaceKeepingFocus(view.body, reply.items.map(row));
    view.empty.hidden = reply.items.length > 0;
  } catch (err) {
    if (err.status === 403) view.status.textContent = 'Only an admin can see the users.';
    else if (err.status !== 401) view.status.textContent = `Could not load the users: ${err.message}`;
  } finally {
    setBusy(view.table, false);
  }
}

/* ---------- Row buttons (one listener for the table) ---------- */

const ASK = {
  reset: (user) => [`Reset the password of ${user.username}? They are signed out everywhere now and must choose a new password at their next sign-in.`, 'Reset password'],
  deactivate: (user) => [`Deactivate ${user.username}? They are signed out everywhere and cannot sign in until an admin reactivates the account.`, 'Deactivate'],
  reactivate: (user) => [`Reactivate ${user.username}? They can sign in again with their current password.`, 'Reactivate'],
  role: (user) => [user.role === 'admin'
    ? `Make ${user.username} a guard? They are signed out and sign in again without admin pages.`
    : `Make ${user.username} an admin? They are signed out and sign in again with admin rights: users, settings, devices and exports.`,
  user.role === 'admin' ? 'Make guard' : 'Make admin'],
};

view.body.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const user = users.get(Number(button.closest('tr').dataset.id));
  const { action } = button.dataset;
  const [question, confirmLabel] = ASK[action](user);
  if (!(await confirmDialog(question, { confirmLabel, danger: action !== 'reactivate' }))) return;

  button.disabled = true;
  try {
    if (action === 'reset') {
      const reply = await api(`/api/users/${user.id}/reset-password`, { method: 'POST' });
      showTemporaryPassword(reply.user.username, reply.password);
      view.status.textContent = `${user.username}'s password was reset. Their sessions have ended.`;
    } else {
      const body = action === 'role' ? { role: user.role === 'admin' ? 'guard' : 'admin' } : { active: action === 'reactivate' };
      const reply = await api(`/api/users/${user.id}`, { method: 'PATCH', body });
      view.status.textContent = action === 'role'
        ? `${user.username} is now ${reply.user.role === 'admin' ? 'an admin' : 'a guard'}. Their sessions have ended.`
        : `${user.username} is ${reply.user.active ? 'active again' : 'deactivated and signed out everywhere'}.`;
    }
    await load();
  } catch (err) {
    if (err.status !== 401) toast(`Could not change ${user.username}: ${err.message}`, { kind: 'error' });
  } finally {
    button.disabled = false; // the row was redrawn after a success; this matters only after an error
  }
});

/* ---------- Add user ---------- */

const form = view.userForm;
const CHECKS = {
  username: (value) => {
    if (!value.trim()) return 'Enter a username.';
    return USERNAME_PATTERN.test(value.trim()) ? '' : 'Use 3 to 32 lowercase letters, digits, dots, dashes or underscores in the username.';
  },
  role: (value) => (value ? '' : 'Choose a role.'),
  password: (value) => (value
    ? passwordProblem(value, { username: form.elements.username.value.trim() })
    : 'Enter a temporary password of at least 10 characters.'),
};
let errors = {};

const values = () => ({
  username: form.elements.username.value.trim(),
  role: form.elements.role.value,
  password: form.elements.password.value,
});

function check(name) {
  errors = { ...errors, [name]: CHECKS[name](values()[name]) };
  delete errors[''];
  showErrors(form, errors, { focus: false });
}

// Once a field has been marked, it is re-checked as the person types, so the message goes
// away as soon as it is fixed; nothing is marked before the first Save.
form.addEventListener('input', (event) => {
  const { name } = event.target;
  if (name && event.target.getAttribute('aria-invalid') === 'true') check(name);
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const body = values();
  errors = Object.fromEntries(Object.keys(CHECKS).map((name) => [name, CHECKS[name](body[name])]));
  if (!showErrors(form, errors)) return;
  const save = $('#user-save');
  save.disabled = true;
  try {
    const reply = await api('/api/users', { method: 'POST', body });
    view.userDialog.close();
    view.status.textContent = `${reply.user.username} added as ${reply.user.role === 'admin' ? 'an admin' : 'a guard'}. Give them the temporary password; they choose their own at first sign-in.`;
    await load();
  } catch (err) {
    const field = err.data?.field && form.elements[err.data.field] ? err.data.field : '';
    errors = { [field]: err.message };
    showErrors(form, errors);
  } finally {
    save.disabled = false;
  }
});

view.add.addEventListener('click', () => {
  form.reset();
  errors = {};
  showErrors(form, errors, { focus: false });
  view.userDialog.showModal();
});
$('#user-cancel').addEventListener('click', () => view.userDialog.close());
// Whatever was typed is not left showing, or in the box, once the dialog is closed.
view.userDialog.addEventListener('close', () => {
  hidePasswords(view.userDialog);
  form.elements.password.value = '';
});
wireShowPasswordButtons(view.userDialog);

/* ---------- The temporary password, shown once ---------- */

const tempField = $('#temp-password');
const copyStatus = $('#temp-copy-status');

function showTemporaryPassword(username, password) {
  $('#password-dialog-text').textContent = `New temporary password for ${username}:`;
  tempField.value = password;
  copyStatus.textContent = '';
  view.passwordDialog.showModal();
  tempField.focus();
  tempField.select();
}

$('#temp-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(tempField.value);
    copyStatus.textContent = 'Copied.';
  } catch {
    // Clipboard not allowed (plain HTTP on another machine): leave it selected for Ctrl+C.
    tempField.focus();
    tempField.select();
    copyStatus.textContent = 'This browser blocked copying. The password is selected: press Ctrl+C.';
  }
});
$('#password-done').addEventListener('click', () => view.passwordDialog.close());
// Gone from the page once the dialog closes.
view.passwordDialog.addEventListener('close', () => {
  tempField.value = '';
});

async function start() {
  await initNav();
  await load();
}

start().catch((err) => {
  if (err.status !== 401) toast(`Could not start the Users page: ${err.message}`, { kind: 'error' });
});
