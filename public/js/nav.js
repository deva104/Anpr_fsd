// The page shell: who is logged in (a link to the Account page), the site name, the current
// page marked (aria-current="page"), admin-only links hidden for guards, the logout button,
// the sticky header's height, the header's plate search (every page except login), and the
// detour to the Account page while a temporary password is in use.
// The shell's markup (skip link, header, nav, main, footer) is written in each HTML page,
// so it works before any script runs; frontend-rules.test.js checks every page has it.
import { api } from './api.js';
import { normalizePlate } from './plates.js';
import { el, formatTime, plateBox, profileUrl, showErrors } from './ui.js';

const samePage = (a, b) => a.replace(/\/index\.html$/, '/') === b.replace(/\/index\.html$/, '/');

/** The site name in the header (Settings page). Pages call it again on settings:updated. */
export function setSiteName(name) {
  const brand = document.querySelector('.site-header .brand');
  if (brand && typeof name === 'string' && name.trim()) brand.textContent = name;
}

/* ---------- Print header (every page) ---------- */

// A printed page has no screen header (print CSS hides it), so it gets its own: the site
// name, the page, what it shows (a report's range, History's filters) and when it was
// printed. Shown only in print; filled in again just before each print.
const printTime = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
let printContext = '';

function printHeader() {
  let header = document.querySelector('.print-header');
  if (!header) {
    header = el('div', { className: 'print-header', 'aria-hidden': 'true' },
      el('p', { className: 'print-title' }), el('p', { className: 'print-context' }), el('p', { className: 'print-time' }));
    document.querySelector('main')?.before(header);
  }
  return header;
}

function fillPrintHeader() {
  const header = printHeader();
  const site = document.querySelector('.site-header .brand')?.textContent.trim() || 'Gate Console';
  const page = document.querySelector('main h1')?.textContent.trim() || document.title.replace(/ · .*$/, '');
  header.querySelector('.print-title').textContent = `${site} · ${page}`;
  header.querySelector('.print-context').textContent = printContext;
  header.querySelector('.print-time').textContent = `Printed ${printTime.format(new Date())} (India time)`;
}

/** What the printed page shows, e.g. "Range: 1 Dec 2026 to 7 Dec 2026". */
export function setPrintContext(text) {
  printContext = text;
  fillPrintHeader();
}

window.addEventListener('beforeprint', fillPrintHeader);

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

/**
 * The header search: type a plate (or part of one) and press Enter. An exact match opens its
 * profile straight away; otherwise the matches are listed under the header, in a live
 * region, as plain links. No autocomplete: nothing moves while you type.
 */
function initGlobalSearch(header) {
  const form = header.querySelector('.global-search');
  const results = header.querySelector('.global-results');
  if (!form || !results) return;
  const input = form.elements.plate;

  const close = () => results.replaceChildren();
  const match = (item) => el('li', {},
    el('a', { href: profileUrl(item.plate) }, plateBox(item.plate),
      el('span', {}, item.registered ? ` ${item.owner_name}${item.flat ? `, ${item.flat}` : ''}` : ' Not registered'),
      el('span', { className: 'muted small' }, item.last_seen_at ? ` · last seen ${formatTime(item.last_seen_at)}` : ' · not seen in 30 days')));
  const section = (title, items) => [el('h2', {}, title), el('ul', {}, items.map(match))];

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const query = normalizePlate(input.value);
    if (!showErrors(form, { plate: query.length >= 2 ? '' : 'Type at least 2 letters or digits of a plate.' })) return;
    results.replaceChildren(el('p', {}, 'Searching…'));
    try {
      const reply = await api(`/api/search?${new URLSearchParams({ q: query })}`);
      if (reply.exact) {
        location.assign(profileUrl(reply.exact.plate));
        return;
      }
      const parts = [];
      if (reply.near.length) parts.push(...section('Did you mean', reply.near));
      if (reply.suffix.length) parts.push(...section(`Plates ending in ${query}`, reply.suffix));
      if (parts.length === 0) parts.push(el('p', {}, `No plate matches "${query}" in the registry or the last 30 days of reads.`));
      results.replaceChildren(...parts, el('button', { type: 'button', onclick: () => { close(); input.focus(); } }, 'Close results'));
    } catch (err) {
      if (err.status !== 401) results.replaceChildren(el('p', {}, `Could not search: ${err.message}`));
    }
  });
  // Esc closes the results, from the box (focus stays there after a search) or from a link
  // in the list. While results are open it does only that, so the typed plate is kept; with
  // nothing open, Esc in the box clears it as a search box normally does.
  const closeOnEscape = (event) => {
    if (event.key !== 'Escape' || !results.hasChildNodes()) return;
    event.preventDefault();
    close();
    input.focus();
  };
  input.addEventListener('keydown', closeOnEscape);
  results.addEventListener('keydown', closeOnEscape);
}

function markCurrentPage(header) {
  for (const link of header.querySelectorAll('nav a, .user-box a')) {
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
  let site = null;
  try {
    ({ user, site } = await api('/api/auth/me', { redirectOn401: !optional }));
  } catch (err) {
    if (optional && err.status === 401) {
      header.querySelector('.user-box').hidden = true;
      return null;
    }
    throw err;
  }

  // A temporary password (a new account, or one an admin reset) must be changed first. The
  // server refuses everything else anyway (403); this saves a page full of errors. The page's
  // own code waits here for good, so it never starts.
  if (user.mustChangePassword && location.pathname !== '/account.html') {
    location.replace('/account.html');
    return new Promise(() => {});
  }

  setSiteName(site?.name);
  initGlobalSearch(header);
  for (const link of header.querySelectorAll('nav a')) {
    // Hiding is for tidiness only; the server refuses admin routes to guards (403) anyway.
    if ('adminOnly' in link.dataset && user.role !== 'admin') link.closest('li').hidden = true;
  }

  // The name is the link to the Account page; the hidden words say where it goes.
  header.querySelector('[data-user]').replaceChildren(
    `${user.username} (${user.role})`,
    el('span', { className: 'visually-hidden' }, ', your account'));
  header.querySelector('[data-logout]').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } finally {
      location.assign('/login.html');
    }
  });

  return user;
}
