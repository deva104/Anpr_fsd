// Login page: send the form, show errors inline, then go back to the page that sent us here.
import { api } from '../api.js';

const form = document.querySelector('#login-form');
const errorBox = document.querySelector('#login-error');
const submit = form.querySelector('button[type="submit"]');

/** Where to go after logging in: the ?next= page, but only if it is on this site. */
function nextPage() {
  const next = new URLSearchParams(location.search).get('next');
  if (!next) return '/';
  // "//evil.example" or "https://evil.example" would leave the site (an open redirect).
  const target = new URL(next, location.origin);
  return target.origin === location.origin && target.pathname !== '/login.html' ? target.pathname + target.search : '/';
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

// Already logged in (for example from another tab)? Skip the form.
api('/api/auth/me', { redirectOn401: false })
  .then(() => location.replace(nextPage()))
  .catch(() => {});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  const { username, password } = Object.fromEntries(new FormData(form));
  submit.disabled = true;
  try {
    await api('/api/auth/login', { method: 'POST', body: { username, password }, redirectOn401: false });
    location.assign(nextPage());
  } catch (err) {
    showError(err.status === 401 ? 'Wrong username or password.' : err.message);
    form.elements.password.value = '';
    form.elements.password.focus();
  } finally {
    submit.disabled = false;
  }
});
