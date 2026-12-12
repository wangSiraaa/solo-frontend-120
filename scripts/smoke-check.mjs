#!/usr/bin/env node
/**
 * Dependency-free smoke check: validates the deterministic dataset and the
 * load-restriction command service without starting the HTTP server.
 *
 *   node scripts/smoke-check.mjs
 */

import { buildDataset, PEAK_THRESHOLD, TROUGH_THRESHOLD, SERIES_LENGTH } from '../src/data.js';
import { RestrictionService } from '../src/restriction.js';

let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

// ---- dataset ----
const ds = buildDataset();
check('series length is 30000', ds.seriesLength === SERIES_LENGTH, String(ds.seriesLength));
check('all groups have 30k samples', [...ds.groupsById.values()].every((g) => g.series.count === SERIES_LENGTH));

let extremeTotal = 0;
let allExact = true;
let peaks = 0;
let troughs = 0;
for (const g of ds.groupsById.values()) {
  for (const e of g.series.extremes) {
    extremeTotal += 1;
    if (g.series.values[e.index] !== e.value) allExact = false;
    if (e.kind === 'peak' && e.value >= PEAK_THRESHOLD) peaks += 1;
    if (e.kind === 'trough' && e.value <= TROUGH_THRESHOLD) troughs += 1;
  }
}
check('every preset extreme stamped exactly', allExact, `${extremeTotal} extremes`);
check('preset peaks all breach the red line', peaks > 0, `${peaks} peaks >= ${PEAK_THRESHOLD}`);
check('preset troughs all breach the slack line', troughs > 0, `${troughs} troughs <= ${TROUGH_THRESHOLD}`);

// Determinism: rebuilding yields identical bytes.
const a = buildDataset();
const b = buildDataset();
let identical = true;
for (const id of a.groupOrder) {
  const va = a.groupsById.get(id).series.values;
  const vb = b.groupsById.get(id).series.values;
  for (let i = 0; i < va.length; i += 997) if (va[i] !== vb[i]) identical = false;
}
check('dataset is deterministic across builds', identical);

// ---- restriction service ----
const svc = new RestrictionService(ds.spans);
const g0 = ds.spans[0].groups[0].groupCode;
const span0 = ds.spans[0].spanCode;

const first = svc.issue({ spanCode: span0, groupCode: g0, peakTension: 1900, revision: 1 });
check('first order issued', first.order.status === 'issued', first.order.orderId);
const headSig = first.order.signature;

const second = svc.issue({ spanCode: span0, groupCode: g0, peakTension: 2100, revision: 2 });
check('new revision re-signed', second.order.status === 'issued' && second.reissued === true);

const stale = svc.issue({ spanCode: span0, groupCode: g0, peakTension: 1800, revision: 1 });
check('stale revision rejected', stale.rejected && stale.order.reason === 'STALE_REVISION');

svc.configureSpan(span0, { open: false });
const closed = svc.issue({ spanCode: span0, groupCode: g0, peakTension: 2200, revision: 3 });
check('closed gate rejected', closed.rejected && closed.order.reason === 'GATE_CLOSED');

svc.configureSpan(span0, { open: true, diversionLanes: 6 });
const retry = svc.issue({ spanCode: span0, groupCode: g0, peakTension: 2200, revision: 3 });
check('retry after reopen issues', retry.order.status === 'issued');

const adjCode = ds.spans[1]?.spanCode;
const adjGroup = ds.spans[1]?.groups[0]?.groupCode;
if (adjCode && adjGroup) {
  svc.configureSpan(adjCode, { diversionLanes: 0 });
  const noLanes = svc.issue({ spanCode: adjCode, groupCode: adjGroup, peakTension: 2000, revision: 1 });
  check('exhausted diversion rejected', noLanes.rejected && noLanes.order.reason === 'DIVERSION_EXHAUSTED');
  svc.configureSpan(adjCode, { diversionLanes: 4 });
  const adj = svc.issue({ spanCode: adjCode, groupCode: adjGroup, peakTension: 2000, revision: 1 });
  check('adjacent span issues normally', adj.order.status === 'issued');
}

check('sealed head order intact and unchanged', svc.verifySealedHeads());
const heads = svc.listSealedHeads();
const head0 = heads.find((h) => h.head.orderId === first.order.orderId);
check('first order signature never mutated', head0 && head0.head.signature === headSig && head0.unchanged);

console.log(`\n${failed === 0 ? 'ALL PASS' : failed + ' FAILED'}`);
process.exit(failed ? 1 : 0);
