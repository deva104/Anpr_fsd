// A day-of-week by hour heatmap drawn with the Canvas 2D API: no library, no animation.
// One hue (the page's accent colour) in four strengths; an empty hour is plain. Each cell
// also shows its count when there is room, and a legend below gives the ranges, so the
// colour is never the only way to read it (the page also has the numbers as a table).

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const LEVELS = 4;
const ALPHA = [0, 0.18, 0.42, 0.68, 1];

/** '#1f4fa8' -> 'rgba(31, 79, 168, a)'. */
function withAlpha(hex, alpha) {
  const value = Number.parseInt(hex.replace('#', ''), 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

/** Strength 0 (no reads) to 4 (the busiest quarter). */
export function level(count, max) {
  return count === 0 || max === 0 ? 0 : Math.min(LEVELS, Math.ceil((count / max) * LEVELS));
}

/** The counts each strength stands for, for the legend: [[1, 3], [4, 6], ...]; empty ones left out. */
export function levelRanges(max) {
  const ranges = [];
  for (let k = 1; k <= LEVELS; k += 1) {
    const low = Math.floor(((k - 1) * max) / LEVELS) + 1;
    const high = Math.floor((k * max) / LEVELS);
    if (low <= high) ranges.push({ level: k, low, high });
  }
  return ranges;
}

/**
 * @param {HTMLCanvasElement} canvas  sized by CSS
 * @param {{ rows: string[], counts: number[][] }} data  one row per weekday, 24 hours each
 */
export function drawHeatmap(canvas, { rows, counts }) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width === 0 || height === 0) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const colour = { text: cssVar('--text'), muted: cssVar('--muted'), grid: cssVar('--border'), accent: cssVar('--accent'), panel: cssVar('--panel') };
  const font = cssVar('--font');
  const max = Math.max(0, ...counts.flat());

  const left = 34;
  const top = 16;
  const cellWidth = (width - left - 2) / 24;

  // The legend is laid out first: on a narrow screen it wraps onto more lines, and the grid
  // gives up the height it needs.
  ctx.font = `11px ${font}`;
  const items = [{ strength: 0, text: 'No reads' },
    ...levelRanges(max).map(({ level: strength, low, high }) => ({ strength, text: low === high ? `${low}` : `${low}-${high}` }))];
  const lines = [[]];
  let used = 0;
  for (const item of items) {
    const itemWidth = 18 + ctx.measureText(item.text).width + 14;
    if (used + itemWidth > width - 4 && lines.at(-1).length) {
      lines.push([]);
      used = 0;
    }
    lines.at(-1).push(item);
    used += itemWidth;
  }
  const legendHeight = lines.length * 20 + 6;
  const cellHeight = Math.max(12, (height - top - legendHeight - 6) / rows.length);

  // Hour labels along the top: every hour if they fit, else every 3rd.
  ctx.font = `10px ${font}`;
  ctx.fillStyle = colour.muted;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  const every = cellWidth >= 20 ? 1 : cellWidth >= 9 ? 3 : 6;
  for (let hour = 0; hour < 24; hour += every) {
    ctx.fillText(String(hour).padStart(2, '0'), left + cellWidth * hour + cellWidth / 2, top - 3);
  }

  rows.forEach((label, row) => {
    const y = top + row * cellHeight;
    ctx.font = `11px ${font}`;
    ctx.fillStyle = colour.muted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, left - 6, y + cellHeight / 2);
    counts[row].forEach((count, hour) => {
      const x = left + hour * cellWidth;
      const strength = level(count, max);
      ctx.fillStyle = strength === 0 ? colour.panel : withAlpha(colour.accent, ALPHA[strength]);
      ctx.fillRect(x, y, cellWidth, cellHeight);
      ctx.strokeStyle = colour.grid;
      ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(cellWidth), Math.round(cellHeight));
      // The number itself, when the cell is wide enough to hold it.
      if (count > 0 && cellWidth >= 18 && cellHeight >= 14) {
        ctx.font = `10px ${font}`;
        ctx.fillStyle = strength >= 3 ? '#ffffff' : colour.text;
        ctx.textAlign = 'center';
        ctx.fillText(String(count), x + cellWidth / 2, y + cellHeight / 2);
      }
    });
  });

  // Legend: "No reads", then each strength with the counts it stands for.
  ctx.font = `11px ${font}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  lines.forEach((line, index) => {
    const y = top + rows.length * cellHeight + 10 + index * 20;
    let x = lines.length > 1 ? 2 : left;
    for (const { strength, text } of line) {
      ctx.fillStyle = strength === 0 ? colour.panel : withAlpha(colour.accent, ALPHA[strength]);
      ctx.fillRect(x, y, 14, 14);
      ctx.strokeStyle = colour.grid;
      ctx.strokeRect(x + 0.5, y + 0.5, 13, 13);
      ctx.fillStyle = colour.muted;
      ctx.fillText(text, x + 18, y + 7);
      x += 18 + ctx.measureText(text).width + 14;
    }
  });
}
