// Login page: check the form, send it, show problems in the error summary, then go back to
// the page that sent us here.
import { api } from '../api.js';
import { showErrors } from '../ui.js';

const form = document.querySelector('#login-form');
const submit = form.querySelector('button[type="submit"]');

/** Where to go after logging in: the ?next= page, but only if it is on this site. */
function nextPage() {
  const next = new URLSearchParams(location.search).get('next');
  if (!next) return '/';
  // "//evil.example" or "https://evil.example" would leave the site (an open redirect).
  const target = new URL(next, location.origin);
  return target.origin === location.origin && target.pathname !== '/login.html' ? target.pathname + target.search : '/';
}

// Already logged in (for example from another tab)? Skip the form.
api('/api/auth/me', { redirectOn401: false })
  .then(() => location.replace(nextPage()))
  .catch(() => {});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const { username, password } = Object.fromEntries(new FormData(form));
  const errors = {};
  if (!username.trim()) errors.username = 'Enter your username.';
  if (!password) errors.password = 'Enter your password.';
  if (!showErrors(form, errors)) return;

  submit.disabled = true;
  try {
    const { user } = await api('/api/auth/login', { method: 'POST', body: { username, password }, redirectOn401: false });
    // A temporary password (new account or reset): choose a real one before anything else.
    location.assign(user.mustChangePassword ? '/account.html' : nextPage());
  } catch (err) {
    form.elements.password.value = '';
    // 401 does not say which of the two was wrong, on purpose; 429 is the rate limit.
    showErrors(form, { '': err.status === 401 ? 'Wrong username or password. Check both and try again.' : err.message });
  } finally {
    submit.disabled = false;
  }
});
