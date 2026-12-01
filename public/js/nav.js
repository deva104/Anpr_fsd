// The page shell: who is logged in, the current page marked (aria-current="page"),
// admin-only links hidden for guards, the logout button, and the sticky header's height.
// The shell's markup (skip link, header, nav, main, footer) is written in each HTML page,
// so it works before any script runs; frontend-rules.test.js checks every page has it.
import { api } from './api.js';

const samePage = (a, b) => a.replace(/\/index\.html$/, '/') === b.replace(/\/index\.html$/, '/');

/**
 * Keep --header-height equal to the sticky header's height. The stylesheet uses it for
 * scroll-padding-top, so an element that gets focus never ends up hidden under the header
 * (WCAG 2.4.11). On narrow or very short screens the header is not sticky: then it is 0.
 */
function trackHeaderHeight(header) {
  const update = () => {
    const sticky = getComputedStyle(header).position === 'sticky';
    document.documentElement.style.setProperty('--header-height', sticky ? `${header.offsetHeight}px` : '0px');
  };
  new ResizeObserver(update).observe(header);
  window.addEventListener('resize', update);
  update();
}

function markCurrentPage(header) {
  for (const link of header.querySelectorAll('nav a')) {
    if (samePage(new URL(link.href).pathname, location.pathname)) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

/**
 * Fill in the header. Resolves with the logged-in user; sends the browser to login if there
 * is none. With { optional: true } (the 404 page) it resolves null instead of redirecting.
 */
export async function initNav({ optional = false } = {}) {
  const header = document.querySelector('.site-header');
  trackHeaderHeight(header);
  markCurrentPage(header);

  let user = null;
  try {
    ({ user } = await api('/api/auth/me', { redirectOn401: !optional }));
  } catch (err) {
    if (optional && err.status === 401) {
      header.querySelector('.user-box').hidden = true;
      return null;
    }
    throw err;
  }

  for (const link of header.querySelectorAll('nav a')) {
    // Hiding is for tidiness only; the server refuses admin routes to guards (403) anyway.
    if ('adminOnly' in link.dataset && user.role !== 'admin') link.closest('li').hidden = true;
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
