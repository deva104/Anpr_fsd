// The page header: who is logged in, the current page marked, admin-only links hidden for
// guards, and the logout button. The header markup itself is written in each HTML page.
import { api } from './api.js';

const samePage = (a, b) => a.replace(/\/index\.html$/, '/') === b.replace(/\/index\.html$/, '/');

/** Fill in the header. Resolves with the logged-in user; sends the browser to login if there is none. */
export async function initNav() {
  const { user } = await api('/api/auth/me');
  const header = document.querySelector('.site-header');

  for (const link of header.querySelectorAll('nav a')) {
    // Hiding is for tidiness only; the server refuses admin routes to guards (403) anyway.
    if ('adminOnly' in link.dataset && user.role !== 'admin') link.closest('li').hidden = true;
    if (samePage(new URL(link.href).pathname, location.pathname)) link.setAttribute('aria-current', 'page');
  }

  header.querySelector('[data-user]').textContent = `${user.username} (${user.role})`;
  header.querySelector('[data-logout]').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } finally {
      location.assign('/login.html');
    }
  });

  return user;
}
