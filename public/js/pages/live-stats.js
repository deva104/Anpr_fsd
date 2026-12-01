// Today's numbers on the Live Gate page: the stat cards and the hourly bar chart.
// They come from the server (GET /api/stats/today) instead of being counted in the browser,
// so they stay right when a repeat read changes a decision, after a reconnect, and at
// midnight. Each card links to the History page with the filter that gives the same number.
import { api } from '../api.js';
import { drawBarChart } from '../chart.js';
import { debounce, el, setBusy, toast } from '../ui.js';

const REFRESH_DELAY_MS = 400;   // a burst of reads causes one refetch, not one per read
const TICK_MS = 60_000;         // move the "now" mark to the next hour, notice midnight
const HOUR_LABELS = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0'));

const historyLink = (params) => `/history.html?${new URLSearchParams(params)}`;

// One entry per card. `tone` colours the number by the decision it counts.
const CARDS = [
  {
    label: 'Entries today',
    value: (s) => s.counts.total,
    note: (s) => `${s.counts.entries} in, ${s.counts.exits} out`,
    href: (s) => historyLink({ from: s.day, to: s.day }),
  },
  { label: 'Allowed', tone: 'allowed', value: (s) => s.counts.allowed, href: (s) => historyLink({ from: s.day, to: s.day, decision: 'allowed' }) },
  { label: 'Unknown', tone: 'unknown', value: (s) => s.counts.unknown, href: (s) => historyLink({ from: s.day, to: s.day, decision: 'unknown' }) },
  { label: 'Blocked', tone: 'blocked', value: (s) => s.counts.blocked, href: (s) => historyLink({ from: s.day, to: s.day, decision: 'blocked' }) },
  {
    label: 'Inside now',
    value: (s) => s.inside.total,
    note: (s) => {
      const { visitors, visitorSlots } = s.inside;
      const slots = visitorSlots ? `, ${visitors} / ${visitorSlots} visitor slots` : '';
      return `${visitors} visitor${visitors === 1 ? '' : 's'}${slots}`;
    },
    href: () => '#inside',
  },
  {
    label: 'Awaiting review',
    tone: 'review',
    value: (s) => s.pending,
    note: () => 'any day, not resolved',
    href: () => historyLink({ pending: '1' }),
  },
];

const hourRange = (hour) => `${HOUR_LABELS[hour]}:00-${HOUR_LABELS[(hour + 1) % 24]}:00`;

/**
 * @param {{ cards: HTMLElement, canvas: HTMLCanvasElement, summary: HTMLElement, table: HTMLTableElement }} view
 *        table: the "Show as table" alternative to the chart, with the same 24 numbers
 * @returns {{ refresh: () => Promise<void>, refreshSoon: () => void }}  neither throws; errors become a toast
 */
export function initTodayStats({ cards, canvas, summary, table }) {
  // Closure state: the latest reply and the server-minus-browser clock difference.
  let stats = null;
  let clockOffset = 0;
  const serverNow = () => Date.now() / 1000 + clockOffset;

  function currentHour() {
    const hour = Math.floor((serverNow() - stats.from) / 3600);
    return hour >= 0 && hour < 24 ? hour : -1;
  }

  function renderCards() {
    setBusy(cards, false);
    cards.replaceChildren(...CARDS.map((card) => el('li', {},
      el('a', { className: 'stat', href: card.href(stats), dataset: card.tone ? { tone: card.tone } : {} },
        el('span', { className: 'stat-value' }, String(card.value(stats))),
        el('span', { className: 'stat-label' }, card.label),
        card.note ? el('span', { className: 'stat-note' }, card.note(stats)) : null))));
  }

  function renderChart() {
    if (!stats) return;
    const { hourly } = stats;
    drawBarChart(canvas, { values: hourly, labels: HOUR_LABELS, highlight: currentHour() });

    // The main finding, as text: under the chart, and as the chart's accessible name.
    const total = hourly.reduce((sum, n) => sum + n, 0);
    const busiest = hourly.indexOf(Math.max(...hourly));
    const finding = total === 0
      ? 'No vehicles yet today'
      : `Busiest hour ${hourRange(busiest)}, ${hourly[busiest]} ${hourly[busiest] === 1 ? 'entry' : 'entries'}`;
    summary.textContent = total === 0 ? `${finding}.` : `${total} today. ${finding}.`;
    canvas.setAttribute('aria-label', `Vehicles per hour today: ${finding}. The table below the chart has every hour.`);
    renderTable();
  }

  /** The chart's numbers as a table, inside "Show as table". */
  function renderTable() {
    const now = currentHour();
    table.tBodies[0].replaceChildren(...stats.hourly.map((n, hour) => el('tr', {},
      el('th', { scope: 'row' }, hourRange(hour), hour === now ? ' (now)' : ''),
      el('td', { className: 'num' }, String(n)))));
    setBusy(table, false);
  }

  async function refresh() {
    stats = await api('/api/stats/today');
    clockOffset = stats.now - Date.now() / 1000;
    renderCards();
    renderChart();
  }

  const refreshSafely = () => refresh().catch((err) => {
    if (err.status !== 401) toast(`Could not load today's numbers: ${err.message}`, { kind: 'error' });
  });

  // Redraw at the new width when the window or layout changes; drawing is instant, no animation.
  new ResizeObserver(renderChart).observe(canvas);

  setInterval(() => {
    if (!stats) return;
    if (serverNow() >= stats.to) refreshSafely(); // midnight: a new day starts at zero
    else renderChart();                           // keep the "now" mark on the current hour
  }, TICK_MS);

  return { refresh: refreshSafely, refreshSoon: debounce(refreshSafely, REFRESH_DELAY_MS) };
}
