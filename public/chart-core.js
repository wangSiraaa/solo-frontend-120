/**
 * Downsampling & drawing toolkit (抽稀绘图套件).
 *
 * Loaded on demand only when the operator enters the replay workbench, so the
 * cold-open payload stays small.
 *
 * Fidelity strategy: *equal-width bucket envelope* (等宽分桶包络法). Every
 * visible pixel column maps to a time bucket; for each bucket we plot the true
 * min and max sample. This mathematically guarantees that no preset over-limit
 * peak or instability trough can evaporate at any zoom level. Preset extremes
 * are additionally pinned as explicit markers using the exact same x-mapping as
 * the axis ticks, so markers and ticks stay pixel-aligned across zoom/group
 * changes.
 *
 * Zero-drift strategy: all rendering is driven by `this.targetIndex`, which is
 * updated synchronously on every drag tick. Renders are coalesced into one rAF
 * and always read the *current* target (never a captured snapshot), and every
 * release commits synchronously and cancels any pending frame guarded by an
 * epoch counter. A stale queued render can therefore never drag the pinned
 * cursor back.
 */

const PAD = { l: 56, r: 14, t: 16, b: 26 };

function nice(v) {
  return Math.round(v * 10) / 10;
}

export class ReplayView {
  /**
   * @param {object} opts
   * @param {HTMLCanvasElement} opts.chartCanvas
   * @param {HTMLCanvasElement} opts.scrubCanvas
   * @param {{peak:number,trough:number,unit:string}} opts.thresholds
   * @param {(index:number)=>void} opts.onCursor
   */
  constructor({ chartCanvas, scrubCanvas, thresholds, onCursor }) {
    this.chart = chartCanvas;
    this.scrub = scrubCanvas;
    this.ctx = chartCanvas.getContext('2d');
    this.sctx = scrubCanvas.getContext('2d');
    this.thresholds = thresholds;
    this.onCursor = onCursor || (() => {});

    this.series = null; // { values:Float64Array, extremes:[], count, t0, dt }
    this.window = { start: 0, end: 1 }; // visible index range (inclusive start, inclusive end)
    this.targetIndex = 0; // latest drag target (source of truth during drag)
    this.committedIndex = 0; // pinned index after release
    this.epoch = 0; // bumped on commit to invalidate stale frames
    this._raf = 0;
    this._rafEpoch = 0;

    // Reusable scratch buffers to keep per-frame allocations at zero.
    this._bucketMax = new Float64Array(4096);
    this._bucketMin = new Float64Array(4096);
    this._bucketX = new Float64Array(4096);
    this._rows = new Float64Array(4096);

    // Offscreen cache for the scrubber's static layer (envelope + extremes +
    // thresholds). Rebuilt only when the series, size or DPR changes, so a fast
    // drag never re-scans all 30k points per frame.
    this._scrubStatic = null;
    this._scrubKey = '';

    this._dpr = 1;
    this._sizeChart();
    this._sizeScrub();

    this._onResize = () => {
      this._sizeChart();
      this._sizeScrub();
      this.render(true);
    };
    window.addEventListener('resize', this._onResize, { passive: true });
  }

  destroy() {
    window.removeEventListener('resize', this._onResize);
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
  }

  _sizeCanvas(canvas, ctx) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h, dpr };
  }

  _sizeChart() {
    this._chartSize = this._sizeCanvas(this.chart, this.ctx);
    this._dpr = this._chartSize.dpr;
  }

  _sizeScrub() {
    this._scrubSize = this._sizeCanvas(this.scrub, this.sctx);
  }

  setSeries(series) {
    this.series = series;
    this._seriesToken = (this._seriesToken || 0) + 1;
    this._scrubKey = ''; // invalidate cached scrubber layer for the new series
    this.targetIndex = 0;
    this.committedIndex = 0;
    this.setWindow(0, series.count - 1, true);
  }

  setWindow(start, end, immediate) {
    if (!this.series) return;
    const n = this.series.count;
    let s = Math.max(0, Math.min(n - 1, Math.floor(start)));
    let e = Math.max(0, Math.min(n - 1, Math.ceil(end)));
    if (e - s < 1) e = Math.min(n - 1, s + 1);
    if (e <= s) s = Math.max(0, e - 1);
    this.window.start = s;
    this.window.end = e;
    // Keep the cursor within the visible window.
    if (this.targetIndex < s) this.targetIndex = s;
    if (this.targetIndex > e) this.targetIndex = e;
    this.requestRender();
    if (immediate) this.render(true);
    else this.renderScrubber();
  }

  // ---- x mapping shared by ticks, curvedata and extreme markers ----
  _plotRect() {
    const { w, h } = this._chartSize;
    return {
      x: PAD.l,
      y: PAD.t,
      w: Math.max(1, w - PAD.l - PAD.r),
      h: Math.max(1, h - PAD.t - PAD.b),
    };
  }

  xForIndex(idx) {
    const { start, end } = this.window;
    const plot = this._plotRect();
    const span = end - start || 1;
    return plot.x + ((idx - start) / span) * plot.w;
  }

  indexForX(px) {
    const { start, end } = this.window;
    const plot = this._plotRect();
    const span = end - start || 1;
    const idx = start + ((px - plot.x) / plot.w) * span;
    return Math.max(start, Math.min(end, idx));
  }

  // ---- interaction ----
  setTargetIndex(idx, commit) {
    if (!this.series) return;
    const n = this.series.count;
    const clamped = Math.max(this.window.start, Math.min(this.window.end, Math.round(idx)));
    this.targetIndex = Math.max(0, Math.min(n - 1, clamped));
    this.onCursor(this.targetIndex);
    if (commit) {
      this.commit();
    } else {
      this.requestRender();
    }
  }

  /** Pin the cursor to the latest target and flush a synchronous frame. */
  commit() {
    this.committedIndex = this.targetIndex;
    this.epoch += 1;
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
    }
    this.onCursor(this.committedIndex);
    this.render(true);
  }

  requestRender() {
    if (this._raf) return; // coalesce: one frame renders the freshest target
    const epoch = this.epoch;
    this._rafEpoch = epoch;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      // If a commit happened after this frame was queued, a newer synchronous
      // render already won — drop this stale frame.
      if (epoch !== this.epoch) return;
      this.render(false);
    });
  }

  render(immediate) {
    if (!this.series) return;
    this._drawChart();
    this._drawScrubber();
    if (immediate) return;
  }

  renderScrubber() {
    if (!this.series) return;
    this._drawScrubber();
  }

  // ---- envelope computation (equal-width bucket min/max) ----
  _envelope(nBuckets, start, end) {
    const values = this.series.values;
    const mins = this._bucketMin;
    const maxs = this._bucketMax;
    for (let b = 0; b < nBuckets; b += 1) {
      mins[b] = Infinity;
      maxs[b] = -Infinity;
    }
    const span = end - start || 1;
    for (let i = start; i <= end; i += 1) {
      let b = Math.floor(((i - start) / span) * nBuckets);
      if (b >= nBuckets) b = nBuckets - 1;
      const v = values[i];
      if (v < mins[b]) mins[b] = v;
      if (v > maxs[b]) maxs[b] = v;
    }
    return { mins, maxs };
  }

  _yDomain() {
    const { start, end } = this.window;
    const values = this.series.values;
    let min = Infinity;
    let max = -Infinity;
    // Include thresholds so their guides remain visible.
    min = Math.min(min, this.thresholds.trough);
    max = Math.max(max, this.thresholds.peak);
    // Sample stride keeps this O(width) even on full 30k windows.
    const stride = Math.max(1, Math.floor((end - start) / 2000));
    for (let i = start; i <= end; i += stride) {
      const v = values[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    // ensure the exact extreme edges are considered
    if (values[start] < min) min = values[start];
    if (values[start] > max) max = values[start];
    if (values[end] < min) min = values[end];
    if (values[end] > max) max = values[end];
    for (const ex of this.series.extremes) {
      if (ex.index < start || ex.index > end) continue;
      if (ex.value < min) min = ex.value;
      if (ex.value > max) max = ex.value;
    }
    const pad = Math.max(30, (max - min) * 0.08);
    return { min: min - pad, max: max + pad };
  }

  yForValue(v, dom) {
    const plot = this._plotRect();
    return plot.y + (1 - (v - dom.min) / (dom.max - dom.min || 1)) * plot.h;
  }

  // ---- chart drawing ----
  _drawChart() {
    const ctx = this.ctx;
    const { w, h } = this._chartSize;
    const plot = this._plotRect();
    ctx.clearRect(0, 0, w, h);

    // Plot background + grid.
    ctx.fillStyle = '#0a1428';
    ctx.fillRect(plot.x, plot.y, plot.w, plot.h);

    const dom = this._yDomain();

    // Y grid + threshold guides.
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(38,53,79,0.9)';
    ctx.beginPath();
    for (let g = 0; g <= 4; g += 1) {
      const y = plot.y + (plot.h * g) / 4;
      ctx.moveTo(plot.x, y);
      ctx.lineTo(plot.x + plot.w, y);
    }
    ctx.stroke();

    this._drawYLabels(dom);

    // Threshold band guides.
    this._drawThresholdLine(this.thresholds.peak, dom, '#fb7185');
    this._drawThresholdLine(this.thresholds.trough, dom, '#fbbf24');

    // Envelope columns.
    const nBuckets = Math.max(16, Math.min(2048, Math.floor(plot.w)));
    const { mins, maxs } = this._envelope(nBuckets, this.window.start, this.window.end);
    const bw = plot.w / nBuckets;

    ctx.save();
    ctx.beginPath();
    ctx.rect(plot.x, plot.y, plot.w, plot.h);
    ctx.clip();

    ctx.strokeStyle = 'rgba(56,189,248,0.9)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let b = 0; b < nBuckets; b += 1) {
      if (mins[b] === Infinity) continue;
      const x = plot.x + b * bw + bw / 2;
      const y1 = this.yForValue(maxs[b], dom);
      const y2 = this.yForValue(mins[b], dom);
      ctx.moveTo(x, y1);
      ctx.lineTo(x, y2);
    }
    ctx.stroke();

    // Extreme markers pinned with the same x-mapping as the ticks.
    const win = this.window;
    for (const ex of this.series.extremes) {
      if (ex.index < win.start || ex.index > win.end) continue;
      const x = this.xForIndex(ex.index);
      const y = this.yForValue(ex.value, dom);
      this._drawMarker(ctx, x, y, ex.kind);
    }

    // Cursor (committed pin).
    const cx = this.xForIndex(this.targetIndex);
    ctx.strokeStyle = '#e7eefc';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(cx, plot.y);
    ctx.lineTo(cx, plot.y + plot.h);
    ctx.stroke();
    ctx.setLineDash([]);

    const cursorVal = this.series.values[this.targetIndex];
    const cy = this.yForValue(cursorVal, dom);
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(cx, cy, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // X ticks with matching mapping.
    this._drawXTicks();
  }

  _drawMarker(ctx, x, y, kind) {
    const isPeak = kind === 'peak';
    ctx.fillStyle = isPeak ? '#fb7185' : '#fbbf24';
    ctx.strokeStyle = '#0a1428';
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (isPeak) {
      // upward triangle
      ctx.moveTo(x, y - 5);
      ctx.lineTo(x - 4, y + 3);
      ctx.lineTo(x + 4, y + 3);
    } else {
      // downward triangle
      ctx.moveTo(x, y + 5);
      ctx.lineTo(x - 4, y - 3);
      ctx.lineTo(x + 4, y - 3);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  _drawThresholdLine(value, dom, color) {
    const plot = this._plotRect();
    const y = this.yForValue(value, dom);
    if (y < plot.y || y > plot.y + plot.h) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.5;
    ctx.setLineDash([6, 5]);
    ctx.beginPath();
    ctx.moveTo(plot.x, y);
    ctx.lineTo(plot.x + plot.w, y);
    ctx.stroke();
    ctx.restore();
  }

  _drawYLabels(dom) {
    const ctx = this.ctx;
    const plot = this._plotRect();
    ctx.fillStyle = '#8ea3c4';
    ctx.font = '11px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let g = 0; g <= 4; g += 1) {
      const val = dom.max - ((dom.max - dom.min) * g) / 4;
      const y = plot.y + (plot.h * g) / 4;
      ctx.fillText(`${Math.round(val)}`, plot.x - 8, y);
    }
    ctx.save();
    ctx.translate(14, plot.y + plot.h / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#8ea3c4';
    ctx.fillText(this.thresholds.unit || 'kN', 0, 0);
    ctx.restore();
  }

  _drawXTicks() {
    const ctx = this.ctx;
    const plot = this._plotRect();
    const { start, end } = this.window;
    const ticks = Math.max(2, Math.min(7, Math.floor(plot.w / 120)));
    ctx.fillStyle = '#8ea3c4';
    ctx.font = '11px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.strokeStyle = 'rgba(38,53,79,0.9)';
    ctx.lineWidth = 1;

    for (let t = 0; t <= ticks; t += 1) {
      const idx = start + ((end - start) * t) / ticks;
      const x = this.xForIndex(idx);
      ctx.beginPath();
      ctx.moveTo(x, plot.y + plot.h);
      ctx.lineTo(x, plot.y + plot.h + 4);
      ctx.stroke();
      const time = this.series.t0 + Math.round(idx) * this.series.dt;
      ctx.fillText(formatClock(time, true), x, plot.y + plot.h + 7);
    }
  }

  // ---- scrubber (thumbnail overview) ----
  _buildScrubStatic(w, h) {
    const s = this.series;
    const dpr = this._scrubSize.dpr;
    const padL = 6;
    const padR = 6;
    const plotW = Math.max(1, w - padL - padR);
    const top = 8;
    const bottom = h - 8;
    const plotH = bottom - top;

    // Full-series min/max domain.
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < s.count; i += 1) {
      const v = s.values[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const yOf = (v) => top + (1 - (v - min) / (max - min || 1)) * plotH;

    const nBuckets = Math.max(16, Math.min(2048, Math.floor(plotW)));
    const rows = this._rows;
    for (let b = 0; b < nBuckets; b += 1) {
      rows[b * 2] = Infinity;
      rows[b * 2 + 1] = -Infinity;
    }
    for (let i = 0; i < s.count; i += 1) {
      let b = Math.floor((i / s.count) * nBuckets);
      if (b >= nBuckets) b = nBuckets - 1;
      const v = s.values[i];
      if (v < rows[b * 2]) rows[b * 2] = v;
      if (v > rows[b * 2 + 1]) rows[b * 2 + 1] = v;
    }

    const off = document.createElement('canvas');
    off.width = Math.round(w * dpr);
    off.height = Math.round(h * dpr);
    const octx = off.getContext('2d');
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    octx.fillStyle = '#0a1428';
    octx.fillRect(0, 0, w, h);

    const bw = plotW / nBuckets;
    octx.strokeStyle = 'rgba(56,189,248,0.55)';
    octx.lineWidth = 1;
    octx.beginPath();
    for (let b = 0; b < nBuckets; b += 1) {
      const lo = rows[b * 2];
      const hi = rows[b * 2 + 1];
      if (lo === Infinity) continue;
      const x = padL + b * bw + bw / 2;
      octx.moveTo(x, yOf(hi));
      octx.lineTo(x, yOf(lo));
    }
    octx.stroke();

    // Threshold lines.
    for (const [val, color] of [
      [this.thresholds.peak, 'rgba(251,113,133,0.6)'],
      [this.thresholds.trough, 'rgba(251,191,36,0.6)'],
    ]) {
      const y = yOf(val);
      octx.strokeStyle = color;
      octx.setLineDash([4, 4]);
      octx.beginPath();
      octx.moveTo(padL, y);
      octx.lineTo(padL + plotW, y);
      octx.stroke();
      octx.setLineDash([]);
    }

    // All preset extremes pinned across the whole series (never sampled away).
    const xOfIdx = (idx) => padL + (idx / (s.count - 1 || 1)) * plotW;
    for (const ex of s.extremes) {
      const x = xOfIdx(ex.index);
      const y = yOf(ex.value);
      octx.fillStyle = ex.kind === 'peak' ? '#fb7185' : '#fbbf24';
      octx.beginPath();
      if (ex.kind === 'peak') {
        octx.moveTo(x, y - 3.5);
        octx.lineTo(x - 3, y + 2);
        octx.lineTo(x + 3, y + 2);
      } else {
        octx.moveTo(x, y + 3.5);
        octx.lineTo(x - 3, y - 2);
        octx.lineTo(x + 3, y - 2);
      }
      octx.closePath();
      octx.fill();
    }

    this._scrubStatic = off;
    this._scrubGeom = { w, h, top, bottom, plotH, padL, plotW };
  }

  _drawScrubber() {
    const ctx = this.sctx;
    const { w, h } = this._scrubSize;
    const key = `${this.series?.count}|${this._seriesToken}|${w}x${h}|${this._scrubSize.dpr}`;
    if (!this._scrubStatic || key !== this._scrubKey) {
      this._buildScrubStatic(w, h);
      this._scrubKey = key;
    }

    // Blit the cached static layer, then overlay the cheap dynamic bits.
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(this._scrubStatic, 0, 0, w, h);

    const s = this.series;
    const { top, bottom, plotH, padL, plotW } = this._scrubGeom;
    const xOfIdx = (idx) => padL + (idx / (s.count - 1 || 1)) * plotW;

    // Visible-window viewport rectangle.
    const vx1 = xOfIdx(this.window.start);
    const vx2 = xOfIdx(this.window.end);
    ctx.fillStyle = 'rgba(56,189,248,0.12)';
    ctx.fillRect(vx1, top, Math.max(2, vx2 - vx1), plotH);
    ctx.strokeStyle = 'rgba(56,189,248,0.8)';
    ctx.strokeRect(vx1 + 0.5, top + 0.5, Math.max(2, vx2 - vx1) - 1, plotH - 1);

    // Cursor on thumbnail.
    const cx = xOfIdx(this.targetIndex);
    ctx.strokeStyle = '#e7eefc';
    ctx.beginPath();
    ctx.moveTo(cx, top);
    ctx.lineTo(cx, bottom);
    ctx.stroke();
  }
}

const pad2 = (n) => String(n).padStart(2, '0');

/** Format an epoch-ms timestamp as UTC clock (deterministic across machines). */
export function formatClock(ms, withSeconds) {
  const d = new Date(ms);
  const hh = pad2(d.getUTCHours());
  const mm = pad2(d.getUTCMinutes());
  const ss = pad2(d.getUTCSeconds());
  return withSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
}

export { nice };
