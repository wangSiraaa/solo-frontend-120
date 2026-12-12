/**
 * Cold-open shell: fetch only the overview (main-span groups), render small
 * summary cards, and lazy-load the drawing toolkit + series on demand when the
 * operator enters the workbench.
 */

const $ = (id) => document.getElementById(id);

const state = {
  overview: null,
  thresholds: { peak: 1800, trough: 700, unit: 'kN' },
  seriesCache: new Map(),
  activeGroup: null,
  view: null,
  toolkit: null,
  workbenchLoaded: false,
  dragActive: false,
  pendingReleaseIndex: null,
};

const statusPill = (() => {
  const el = $('pill-load');
  return {
    set(text, cls) {
      el.textContent = text;
      el.className = `pill ${cls || ''}`.trim();
    },
  };
})();

async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = body.error;
    throw err;
  }
  return body;
}

// ---------------------------------------------------------------------------
// Cold-open overview (main span only).
// ---------------------------------------------------------------------------
async function loadOverview() {
  statusPill.set('正在加载主跨概览…', '');
  const overview = await fetchJson('/api/overview');
  state.overview = overview;
  state.thresholds = overview.thresholds;
  renderOverview(overview);
  statusPill.set(
    `主跨概览就绪 · ${overview.seriesLength.toLocaleString()} 点/索组 · 阈值 ${overview.thresholds.peak}${overview.thresholds.unit}`,
    'ok',
  );
}

function renderOverview(overview) {
  const grid = $('overview-grid');
  grid.textContent = '';
  const main = overview.spans.find((s) => s.role === 'main') || overview.spans[0];
  for (const g of main.groups) {
    const card = document.createElement('div');
    card.className = 'overview-card';
    const peak = g.stats.max;
    const trough = g.stats.min;
    card.innerHTML = `
      <div class="oc-title"><strong>${g.label}</strong><span>${g.groupCode}</span></div>
      <div class="oc-stats">
        <span>索数 <b>${g.cableCount}</b></span>
        <span>采样 <b>${g.count.toLocaleString()}</b></span>
        <span>峰值 <b style="color:var(--peak)">${Math.round(peak)}</b></span>
        <span>谷值 <b style="color:var(--trough)">${Math.round(trough)}</b></span>
        <span>超限峰 <b>${g.stats.peakCount}</b></span>
        <span>失稳谷 <b>${g.stats.troughCount}</b></span>
      </div>`;
    grid.appendChild(card);
  }
}

// ---------------------------------------------------------------------------
// Workbench (lazy).
// ---------------------------------------------------------------------------
async function enterWorkbench() {
  if (state.workbenchLoaded) return;
  statusPill.set('正在按需加载抽稀绘图套件…', 'warn');
  const [{ ReplayView }] = await Promise.all([import('/chart-core.js')]);
  state.toolkit = { ReplayView };

  $('overview-panel').hidden = true;
  $('workbench-panel').hidden = false;

  const spans = state.overview.spans;
  const allGroups = spans.flatMap((s) => s.groups);
  state.activeGroup = allGroups[0]?.groupCode || null;

  state.view = new ReplayView({
    chartCanvas: $('chart-canvas'),
    scrubCanvas: $('scrubber-canvas'),
    thresholds: state.thresholds,
    onCursor: onCursorUpdate,
  });

  renderGroupTabs(allGroups);
  renderLegend();
  wireControls();

  state.workbenchLoaded = true;
  if (state.activeGroup) await selectGroup(state.activeGroup);
  statusPill.set('回放工作台就绪 · 拖动时间游标回放', 'ok');
  requestAnimationFrame(() => state.view.render(true));
}

function renderGroupTabs(groups) {
  const tabs = $('group-tabs');
  tabs.textContent = '';
  for (const g of groups) {
    const btn = document.createElement('button');
    btn.className = 'group-tab';
    btn.type = 'button';
    btn.role = 'tab';
    btn.dataset.group = g.groupCode;
    btn.textContent = g.label;
    btn.addEventListener('click', () => selectGroup(g.groupCode));
    tabs.appendChild(btn);
  }
}

function renderLegend() {
  const legend = $('threshold-legend');
  legend.innerHTML = `
    <span><span class="legend-dot peak"></span>超限尖峰 ≥ ${state.thresholds.peak}</span>
    <span><span class="legend-dot trough"></span>失稳谷值 ≤ ${state.thresholds.trough}</span>
    <span><span class="legend-line"></span>断索红线</span>`;
}

async function fetchSeries(groupCode) {
  if (state.seriesCache.has(groupCode)) return state.seriesCache.get(groupCode);
  const data = await fetchJson(`/api/series/${encodeURIComponent(groupCode)}`);
  const series = {
    count: data.count,
    t0: data.t0,
    dt: data.dt,
    values: Float64Array.from(data.values),
    extremes: data.extremes,
    stats: data.stats,
  };
  state.seriesCache.set(groupCode, series);
  return series;
}

async function selectGroup(groupCode) {
  if (state.activeGroup === groupCode && state.view.series) return;
  state.activeGroup = groupCode;
  for (const btn of document.querySelectorAll('.group-tab')) {
    btn.classList.toggle('active', btn.dataset.group === groupCode);
    btn.setAttribute('aria-selected', btn.dataset.group === groupCode ? 'true' : 'false');
  }
  const series = await fetchSeries(groupCode);
  state.view.setSeries(series);
  // Reset to full view + cursor at start.
  $('time-slider').value = '0';
  setZoomFromSlider(0);
  state.view.render(true);
}

// ---------------------------------------------------------------------------
// Controls.
// ---------------------------------------------------------------------------
function wireControls() {
  const slider = $('time-slider');
  const zoom = $('zoom-slider');
  const canvas = $('chart-canvas');

  const maxIdxOf = () => (state.view.series ? state.view.series.count - 1 : 0);
  slider.max = String(maxIdxOf());

  const applySlider = () => {
    const idx = Number(slider.value);
    state.view.setTargetIndex(idx, false);
    updateReadout(idx);
  };

  slider.addEventListener('input', () => {
    state.dragActive = true;
    applySlider();
  });
  slider.addEventListener('change', () => {
    state.dragActive = false;
    applySlider();
    state.view.commit();
    finalizeReadout();
  });

  // Pointer drag directly on the chart for a natural scrub feel.
  let dragging = false;
  const scrubTo = (clientX) => {
    const rect = canvas.getBoundingClientRect();
    const px = clientX - rect.left;
    const idx = state.view.indexForX(px);
    slider.value = String(Math.round(idx));
    state.view.setTargetIndex(idx, false);
    updateReadout(Math.round(idx));
  };
  canvas.addEventListener('pointerdown', (e) => {
    dragging = true;
    canvas.setPointerCapture(e.pointerId);
    scrubTo(e.clientX);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    scrubTo(e.clientX);
  });
  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    state.view.commit();
    finalizeReadout();
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  // Zoom: right slider spans full range -> narrow time window.
  zoom.addEventListener('input', () => {
    setZoomFromSlider(Number(zoom.value));
  });
}

function setZoomFromSlider(raw) {
  if (!state.view || !state.view.series) return;
  const n = state.view.series.count;
  const t = Math.max(0, Math.min(1, raw / 1000));
  // window size shrinks from full to ~400 samples.
  const minSpan = Math.min(400, n - 1);
  const span = Math.round(n - 1 - (n - 1 - minSpan) * t);
  // Center window on the current cursor, clamped.
  const center = state.view.targetIndex || 0;
  let start = Math.round(center - span / 2);
  let end = start + span;
  if (start < 0) {
    start = 0;
    end = span;
  }
  if (end > n - 1) {
    end = n - 1;
    start = Math.max(0, end - span);
  }
  state.view.setWindow(start, end);
  $('zoom-label').textContent = span >= n - 1 ? '全程' : `${span.toLocaleString()} 点`;
  // keep slider and cursor consistent with the new window
  $('time-slider').min = String(state.view.window.start);
  $('time-slider').max = String(state.view.window.end);
  $('time-slider').value = String(state.view.targetIndex);
}

function onCursorUpdate(idx) {
  updateReadout(idx);
}

let _lastReadout = { time: '', value: '', flag: '' };
function flagFor(value) {
  if (value >= state.thresholds.peak) return { kind: 'peak', label: '超限尖峰' };
  if (value <= state.thresholds.trough) return { kind: 'trough', label: '失稳谷值' };
  return { kind: 'safe', label: '正常' };
}

function updateReadout(idx) {
  const view = state.view;
  if (!view || !view.series) return;
  const i = Math.max(0, Math.min(view.series.count - 1, Math.round(idx)));
  const value = view.series.values[i];
  const timeMs = view.series.t0 + i * view.series.dt;
  const timeText = formatClock(timeMs, true);
  const valueText = `${value.toFixed(1)} ${state.thresholds.unit}`;
  const flag = flagFor(value);

  $('ro-target').textContent = `目标 #${i}`;
  $('ro-pinned').textContent = `已钉 #${view.committedIndex}`;
  $('ro-throttle').textContent = state.dragActive ? '拖拽中…' : '空闲';
  $('ro-time').textContent = timeText;
  $('ro-value').textContent = valueText;
  const flagEl = $('ro-flag');
  flagEl.textContent = flag.label;
  flagEl.className = `ro-flag ${flag.kind}`;
  _lastReadout = { time: timeText, value: valueText, flag: flag.kind };
}

function finalizeReadout() {
  // After commit, pin readouts to the committed index.
  if (!state.view) return;
  updateReadout(state.view.committedIndex);
  $('ro-throttle').textContent = '空闲';
}

function formatClock(ms, withSeconds) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const d = new Date(ms);
  const hh = pad2(d.getUTCHours());
  const mm = pad2(d.getUTCMinutes());
  const ss = pad2(d.getUTCSeconds());
  return withSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
}

// ---------------------------------------------------------------------------
// Boot.
// ---------------------------------------------------------------------------
$('enter-workbench').addEventListener('click', () => {
  enterWorkbench().catch((err) => {
    statusPill.set(`加载失败：${err.message}`, 'danger');
  });
});

loadOverview().catch((err) => {
  statusPill.set(`概览加载失败：${err.message}`, 'danger');
});

// Expose a tiny hook for automated fidelity checks.
window.__cableReplay = {
  state,
  async enterWorkbench() {
    await enterWorkbench();
    return true;
  },
  getView() {
    return state.view;
  },
};
