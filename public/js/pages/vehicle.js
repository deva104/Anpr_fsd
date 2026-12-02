// Vehicle profile page (vehicle.html?plate=KA05MG1909): everything about one plate, from
// GET /api/profile/:plate. Works for unregistered plates too: then it says so, and an admin
// can register the plate from here. The timeline page is kept in the address (&page=2).
import { api } from '../api.js';
import { initNav } from '../nav.js';
import { normalizePlate } from '../plates.js';
import {
  badge, el, formatDate, formatPlate, plateBox, setBusy, timeEl, toast,
} from '../ui.js';
import { createVehicleForm } from './vehicle-form.js';

const CATEGORY = { resident: 'Resident', staff: 'Staff', visitor: 'Visitor', delivery: 'Delivery' };

const $ = (selector) => document.querySelector(selector);
const view = {
  crumb: $('#crumb-plate'),
  title: $('#profile-title'),
  head: $('#profile-head'),
  body: $('#profile-body'),
  figures: $('#figures'),
  visitsTable: $('#visits-table'),
  visits: $('#visits-body'),
  visitsEmpty: $('#visits-empty'),
  timelineTable: $('#timeline-table'),
  timeline: $('#timeline-body'),
  timelineEmpty: $('#timeline-empty'),
  timelineSummary: $('#timeline-summary'),
  pager: $('#pager'),
  pageInfo: $('#page-info'),
};

const params = new URLSearchParams(location.search);
const plate = normalizePlate(params.get('plate') ?? '');
let page = Math.max(1, Number.parseInt(params.get('page'), 10) || 1);
let lastPage = 1;
let isAdmin = false;
let vehicleForm = null;

/** "4 h 5 min", "35 min", "42 s" (a short stay, as in a demo, still shows its length). */
function duration(seconds) {
  if (seconds === null || seconds === undefined) return null;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return `${Math.max(0, Math.round(seconds))} s`;
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes} min`;
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

const dl = (rows) => rows.flatMap(([term, value]) => [el('dt', {}, term), el('dd', {}, value)]);

function passText(vehicle) {
  if (!vehicle.valid_from && !vehicle.valid_until) return 'No end date';
  const parts = [];
  if (vehicle.valid_from) parts.push(`from ${formatDate(vehicle.valid_from)}`);
  if (vehicle.valid_until) parts.push(`until ${formatDate(vehicle.valid_until)}`);
  return `Valid ${parts.join(' ')}`;
}

function renderHead({ vehicle }) {
  if (!vehicle) {
    const register = isAdmin
      ? el('button', { type: 'button', className: 'primary', onclick: () => vehicleForm.open(null, { plate }) }, `Add vehicle ${formatPlate(plate)}`)
      : el('span', { className: 'muted' }, 'An admin can register it on the Vehicles page.');
    // A guest expected today needs a pass, not a registry entry: anyone can make one.
    const pass = el('a', { className: 'button-link', href: `/passes.html?${new URLSearchParams({ new: '1', plate })}` }, `Create pass for ${formatPlate(plate)}`);
    view.body.replaceChildren(el('div', { className: 'profile-main' }, plateBox(plate, { large: true }),
      el('div', {}, el('p', {}, el('strong', {}, 'Not registered.'), ' The gate treats this plate as unknown unless it has a visitor pass.'),
        el('p', { className: 'latest-actions' }, pass, register))));
    return;
  }
  view.body.replaceChildren(el('div', { className: 'profile-main' }, plateBox(plate, { large: true }),
    el('dl', { className: 'details' }, dl([
      ['Owner', vehicle.owner_name],
      ['Flat', vehicle.flat ?? el('span', { className: 'muted' }, 'None')],
      ['Category', CATEGORY[vehicle.category] ?? vehicle.category],
      ['Status', badge(vehicle.status === 'blocked' ? 'blocked' : 'allowed')],
      ['Pass', passText(vehicle)],
      ['Phone', vehicle.phone ? el('a', { href: `tel:${vehicle.phone}` }, vehicle.phone) : el('span', { className: 'muted' }, 'Not given')],
    ]))));
}

function renderFigures({ figures, inside }) {
  view.figures.replaceChildren(...dl([
    // timeEl reads "now", "5 min ago" or a clock time, so "entered" fits all three.
    ['Currently inside', inside ? ['Yes, entered ', timeEl(inside.entered_at), ` (${inside.device_name})`] : 'No'],
    ['First seen', figures.first_seen ? timeEl(figures.first_seen) : 'Never'],
    ['Last seen', figures.last_seen ? timeEl(figures.last_seen) : 'Never'],
    ['Visits, last 30 days', String(figures.visits_30d)],
    ['Average time inside, last 30 days', duration(figures.average_inside_s) ?? 'No complete visits yet'],
    ['Reads in total', String(figures.reads)],
  ]));
}

function renderVisits({ visits }) {
  view.visits.replaceChildren(...visits.map((visit) => el('tr', {},
    el('td', {}, visit.entered_at ? timeEl(visit.entered_at) : el('span', { className: 'muted' }, 'No entry recorded')),
    el('td', {}, visit.exited_at ? timeEl(visit.exited_at) : el('span', { className: 'muted' }, 'No exit recorded')),
    el('td', { className: 'num' }, duration(visit.duration_s) ?? el('span', { className: 'muted' }, 'Unknown')))));
  view.visitsEmpty.hidden = visits.length > 0;
  setBusy(view.visitsTable, false);
}

function guardText(event) {
  if (!event.resolved_action) return '';
  const verb = event.resolved_action === 'approve' ? 'Approved' : 'Denied';
  return event.resolved_by_name ? `${verb} by ${event.resolved_by_name}` : verb;
}

function notesCell(event) {
  if (!event.notes?.length) return '';
  return el('ul', { className: 'cell-notes' }, event.notes.map((note) => el('li', {}, note.text,
    el('span', { className: 'muted small' }, ` (${note.username ?? 'someone'})`))));
}

function renderTimeline({ timeline }) {
  lastPage = Math.max(1, Math.ceil(timeline.total / timeline.size));
  view.timeline.replaceChildren(...timeline.items.map((event) => el('tr', {},
    el('td', {}, timeEl(event.received_at)),
    el('td', {}, event.direction === 'IN' ? 'In' : 'Out'),
    el('td', {}, badge(event.decision)),
    el('td', { className: 'col-reason' }, event.reason ?? ''),
    el('td', {}, event.device_name),
    el('td', {}, guardText(event)),
    el('td', {}, notesCell(event)),
    el('td', {}, event.image_full
      ? el('a', { href: `/snapshots/${encodeURIComponent(event.image_full)}`, target: '_blank', rel: 'noopener' }, 'View')
      : ''))));
  view.timelineEmpty.hidden = timeline.items.length > 0;
  view.timelineSummary.textContent = timeline.total ? `${timeline.total} read${timeline.total === 1 ? '' : 's'}, newest first` : '';
  view.pager.hidden = timeline.total <= timeline.size;
  view.pageInfo.textContent = `Page ${timeline.page} of ${lastPage}`;
  view.pager.querySelector('[data-page="prev"]').disabled = timeline.page <= 1;
  view.pager.querySelector('[data-page="next"]').disabled = timeline.page >= lastPage;
  setBusy(view.timelineTable, false);
}

async function load() {
  setBusy(view.timelineTable, true);
  const profile = await api(`/api/profile/${encodeURIComponent(plate)}?page=${page}`);
  renderHead(profile);
  renderFigures(profile);
  renderVisits(profile);
  renderTimeline(profile);
  setBusy(view.head, false);
}

// Event delegation for the two page buttons; the page number goes into the address.
view.pager.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-page]');
  if (!button || button.disabled) return;
  page += button.dataset.page === 'next' ? 1 : -1;
  const url = new URL(location.href);
  url.searchParams.set('page', String(page));
  history.pushState(null, '', url);
  load().catch((err) => toast(`Could not load the timeline: ${err.message}`, { kind: 'error' }));
});
window.addEventListener('popstate', () => {
  page = Math.max(1, Number.parseInt(new URLSearchParams(location.search).get('page'), 10) || 1);
  load().catch(() => {});
});

async function start() {
  const user = await initNav();
  isAdmin = user.role === 'admin';
  if (plate.length < 4) {
    view.title.textContent = 'Vehicle profile';
    view.body.replaceChildren(el('p', { className: 'empty' }, 'No plate given. Use "Find a plate" at the top of the page.'));
    setBusy(view.head, false);
    return;
  }
  const shown = formatPlate(plate);
  view.title.textContent = shown;
  view.crumb.textContent = shown;
  document.title = `${shown} · Gate Console`;
  if (isAdmin) {
    vehicleForm = createVehicleForm({
      onSaved: (vehicle) => {
        toast(`${vehicle.plate} added.`);
        load().catch(() => {});
      },
    });
  }
  await load();
}

start().catch((err) => {
  if (err.status === 401) return;
  view.body.replaceChildren(el('p', { className: 'empty' }, err.status === 400 ? err.message : `Could not load this profile: ${err.message}`));
  setBusy(view.head, false);
});
