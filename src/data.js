/**
 * Deterministic, boot-time cable-tension dataset for the cross-sea cable-stayed bridge.
 *
 * Everything here is computed in memory when the server starts. No data file is
 * ever written to disk. The same seed always produces the same series, including
 * the embedded over-limit peaks (尖峰) and instability troughs (骤降谷值).
 */

export const SERIES_LENGTH = 30000; // 三万点高频回放序列
export const SAMPLE_DT_MS = 900; // 0.9 s sampling -> 7.5 h night window
export const SERIES_T0_MS = Date.UTC(2024, 8, 15, 20, 0, 0); // 20:00 UTC start
export const PEAK_THRESHOLD = 1800; // 断索红线 (kN)
export const TROUGH_THRESHOLD = 700; // 失稳松弛谷线 (kN)
export const UNIT = 'kN';

const BASE_MEAN = 1150;
const HARD_LOW = 770;
const HARD_HIGH = 1730;

// Fractions of the night at which deterministic extremes are pinned.
const PEAK_FRACS = [0.03, 0.095, 0.16, 0.225, 0.29, 0.355, 0.47, 0.545, 0.62, 0.73, 0.85, 0.955];
const TROUGH_FRACS = [0.055, 0.125, 0.195, 0.26, 0.325, 0.42, 0.5, 0.585, 0.68, 0.79, 0.9];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Build the deterministic extreme schedule for one group. */
function buildExtremeSchedule(groupIndex) {
  const extremes = [];
  const used = new Set();
  let cursor = 0;

  const pushUnique = (fraction, kind, value) => {
    let idx = Math.round(fraction * (SERIES_LENGTH - 1)) + (((groupIndex * 13 + cursor * 7) % 41) - 20);
    idx = clamp(idx, 1, SERIES_LENGTH - 2);
    let guard = 0;
    while (used.has(idx) && guard++ < 400) {
      idx = clamp(idx + 1, 1, SERIES_LENGTH - 2);
    }
    used.add(idx);
    cursor += 1;
    extremes.push({ index: idx, kind, value });
  };

  PEAK_FRACS.forEach((f, k) => {
    const value = 1860 + ((groupIndex * 131 + k * 97) % 420); // 1860..2279 kN
    pushUnique(f, 'peak', value);
  });
  TROUGH_FRACS.forEach((f, k) => {
    const value = 430 + ((groupIndex * 71 + k * 53) % 230); // 430..659 kN
    pushUnique(f, 'trough', value);
  });

  extremes.sort((a, b) => a.index - b.index);
  return extremes;
}

function buildSeries(groupIndex) {
  const rng = mulberry32((0x9e3779b9 ^ Math.imul(groupIndex + 1, 2654435761)) >>> 0);
  const phase1 = rng() * Math.PI * 2;
  const phase2 = rng() * Math.PI * 2;
  const phase3 = rng() * Math.PI * 2;

  const extremes = buildExtremeSchedule(groupIndex);
  const extremeIndexSet = new Set(extremes.map((e) => e.index));
  const values = new Float64Array(SERIES_LENGTH);

  for (let i = 0; i < SERIES_LENGTH; i += 1) {
    const slow = 140 * Math.sin((i / 2200) * Math.PI * 2 + phase1);
    const medium = 58 * Math.sin((i / 173) * Math.PI * 2 + phase2);
    const fast = 26 * Math.sin((i / 37) * Math.PI * 2 + phase3);
    const noise = (rng() - 0.5) * 20;
    values[i] = clamp(BASE_MEAN + slow + medium + fast + noise, HARD_LOW, HARD_HIGH);
  }

  // Stamp the preset extremes and gentle shoulders so they read as spikes.
  for (const ex of extremes) {
    values[ex.index] = ex.value;
    const shoulder = ex.kind === 'peak' ? 1440 : 920;
    for (const nb of [ex.index - 1, ex.index + 1]) {
      if (nb < 0 || nb >= SERIES_LENGTH || extremeIndexSet.has(nb)) continue;
      if (ex.kind === 'peak') {
        values[nb] = Math.min(1774, Math.max(values[nb], shoulder + ((ex.index + nb) % 90)));
      } else {
        values[nb] = Math.max(736, Math.min(values[nb], shoulder - ((ex.index + nb) % 80)));
      }
    }
  }

  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (let i = 0; i < SERIES_LENGTH; i += 1) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }

  const extremeList = extremes.map((e) => ({
    index: e.index,
    time: SERIES_T0_MS + e.index * SAMPLE_DT_MS,
    value: e.value,
    kind: e.kind,
  }));

  return {
    count: SERIES_LENGTH,
    t0: SERIES_T0_MS,
    dt: SAMPLE_DT_MS,
    values,
    extremes: extremeList,
    stats: {
      min,
      max,
      mean: sum / SERIES_LENGTH,
      peakCount: extremes.filter((e) => e.kind === 'peak').length,
      troughCount: extremes.filter((e) => e.kind === 'trough').length,
    },
  };
}

const SPAN_DEFS = [
  {
    spanCode: 'MS',
    spanNo: 'K12+300',
    name: '主跨',
    role: 'main',
    gate: { open: true, diversionLanes: 6 },
    groups: [
      { groupCode: 'MS-A1', label: '主跨 A1 索组', cableCount: 24 },
      { groupCode: 'MS-B1', label: '主跨 B1 索组', cableCount: 24 },
      { groupCode: 'MS-C1', label: '主跨 C1 索组', cableCount: 20 },
    ],
  },
  {
    spanCode: 'AS-N',
    spanNo: 'K11+400',
    name: '北邻跨',
    role: 'adjacent',
    gate: { open: true, diversionLanes: 4 },
    groups: [{ groupCode: 'AS-N1', label: '北邻跨 N1 索组', cableCount: 16 }],
  },
  {
    spanCode: 'AS-S',
    spanNo: 'K13+200',
    name: '南邻跨',
    role: 'adjacent',
    gate: { open: true, diversionLanes: 3 },
    groups: [{ groupCode: 'AS-S1', label: '南邻跨 S1 索组', cableCount: 16 }],
  },
];

/**
 * Build the full in-memory dataset.
 * @returns {{ spans: Array, groupsById: Map, groupOrder: string[], generatedAt: number, thresholds: object, totalSamples: number }}
 */
export function buildDataset() {
  const groupsById = new Map();
  const groupOrder = [];
  let groupIndex = 0;

  const spans = SPAN_DEFS.map((def) => {
    const groups = def.groups.map((g) => {
      const series = buildSeries(groupIndex);
      const group = {
        groupId: g.groupCode,
        groupCode: g.groupCode,
        label: g.label,
        cableCount: g.cableCount,
        spanCode: def.spanCode,
        spanNo: def.spanNo,
        spanName: def.name,
        spanRole: def.role,
        series,
      };
      groupsById.set(group.groupId, group);
      groupOrder.push(group.groupId);
      groupIndex += 1;
      return group;
    });

    return {
      spanCode: def.spanCode,
      spanNo: def.spanNo,
      name: def.name,
      role: def.role,
      gate: { ...def.gate },
      groups,
    };
  });

  return {
    spans,
    groupsById,
    groupOrder,
    thresholds: {
      peak: PEAK_THRESHOLD,
      trough: TROUGH_THRESHOLD,
      unit: UNIT,
    },
    seriesLength: SERIES_LENGTH,
    totalSamples: groupOrder.length * SERIES_LENGTH,
    generatedAt: Date.now(),
  };
}
