// A bar chart drawn with the Canvas 2D API: no library and no animation. Colours and font
// come from the stylesheet's custom properties, so the chart matches the rest of the page.

/** A round gridline step giving about `ticks` lines up to max: 1, 2, 5, 10, 20, 50, ... */
export function niceStep(max, ticks = 4) {
  if (max <= ticks) return 1; // counts are whole numbers: never a 0.5 gridline
  const rough = max / ticks;
  const power = 10 ** Math.floor(Math.log10(rough));
  const scaled = rough / power;
  const factor = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10;
  return factor * power;
}

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// Show every k-th label on the x axis, k chosen so labels never touch.
const LABEL_EVERY = [1, 2, 3, 4, 6, 8, 12];
const MIN_LABEL_GAP_PX = 30;
const MIN_SLOT_FOR_VALUES_PX = 18;

/**
 * Draw (or redraw) the whole chart. The canvas is sized by CSS; its backing store is set to
 * that size times devicePixelRatio, so lines and text stay sharp on high-DPI screens.
 * @param {HTMLCanvasElement} canvas
 * @param {{ values: number[], labels: string[], highlight?: number }} data
 *        highlight: index of the bar to mark (the current hour), or -1
 */
export function drawBarChart(canvas, { values, labels, highlight = -1 }) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width === 0 || height === 0) return; // not on screen; drawn again once it has a size
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0); // from here on, draw in CSS pixels
  ctx.clearRect(0, 0, width, height);

  const colour = { text: cssVar('--text'), muted: cssVar('--muted'), grid: cssVar('--border'), axis: cssVar('--border-strong'), bar: cssVar('--accent') };
  const font = cssVar('--font');
  ctx.font = `11px ${font}`;

  // Y scale: whole steps up to the first gridline at or above the tallest bar.
  const max = Math.max(0, ...values);
  const step = niceStep(max);
  const top = Math.max(step, Math.ceil(max / step) * step);

  const plot = { left: Math.ceil(ctx.measureText(String(top)).width) + 10, right: width - 4, top: 14, bottom: height - 18 };
  const plotHeight = plot.bottom - plot.top;
  const yOf = (value) => plot.bottom - (value / top) * plotHeight;
  const crisp = (y) => Math.round(y) + 0.5; // a 1px line on a pixel row, not blurred across two

  // Horizontal gridlines with their values on the left.
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;
  for (let value = 0; value <= top; value += step) {
    const y = crisp(yOf(value));
    ctx.strokeStyle = value === 0 ? colour.axis : colour.grid;
    ctx.beginPath();
    ctx.moveTo(plot.left, y);
    ctx.lineTo(plot.right, y);
    ctx.stroke();
    ctx.fillStyle = colour.muted;
    ctx.fillText(String(value), plot.left - 6, y);
  }

  // Bars, each centred in its slot.
  const slot = (plot.right - plot.left) / values.length;
  const barWidth = Math.max(1, Math.floor(slot * 0.7));
  const every = LABEL_EVERY.find((k) => slot * k >= MIN_LABEL_GAP_PX) ?? values.length;
  ctx.textAlign = 'center';
  values.forEach((value, i) => {
    const centre = plot.left + slot * i + slot / 2;
    if (value > 0) {
      const y = yOf(value);
      ctx.fillStyle = colour.bar;
      ctx.fillRect(Math.round(centre - barWidth / 2), Math.round(y), barWidth, Math.round(plot.bottom - y));
      if (slot >= MIN_SLOT_FOR_VALUES_PX) {
        ctx.fillStyle = colour.text;
        ctx.textBaseline = 'bottom';
        ctx.fillText(String(value), centre, y - 2);
      }
    }
    const isHighlight = i === highlight;
    // The highlighted slot gets a short mark under the axis (its label may be one not shown).
    if (isHighlight) {
      ctx.fillStyle = colour.text;
      ctx.fillRect(Math.round(centre - barWidth / 2), plot.bottom + 1, barWidth, 2);
    }
    if (i % every === 0) {
      ctx.font = `${isHighlight ? '700 ' : ''}11px ${font}`;
      ctx.fillStyle = isHighlight ? colour.text : colour.muted;
      ctx.textBaseline = 'top';
      ctx.fillText(labels[i], centre, plot.bottom + 5);
      ctx.font = `11px ${font}`;
    }
  });
}
