/**
 * Load-restriction command service (限载指令服务).
 *
 * Consumes a finalized cable-tension alert carrying:
 *   - spanCode  桥跨号
 *   - groupCode 索组码
 *   - peakTension 峰值张力 (kN)
 *   - revision  修订代次
 *
 * It checks the traffic-restriction gate (闸机) and the diversion-lane
 * margin (分流车道余量) before issuing a restriction order:
 *   - gate locked            -> reject
 *   - diversion lanes gone   -> reject (quota exhausted)
 *   - adjacent span, gate open, spare lanes -> issue as normal
 *
 * Revision rules:
 *   - a newer alert revision re-signs a fresh order
 *   - a stale draft arriving late is rejected and changes nothing
 *   - the very first order of an alert is permanently sealed (never mutated)
 */

import { createHash } from 'node:crypto';

const MIN_LANES_FOR_PEAK = (peak) => {
  // Higher peak tension needs a wider diversion corridor.
  if (!Number.isFinite(peak)) return 1;
  const need = Math.ceil(peak / 900);
  return need < 1 ? 1 : need > 4 ? 4 : need;
};

function canonical(obj) {
  const keys = Object.keys(obj).sort();
  const parts = keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(obj[k])}`);
  return `{${parts.join(',')}}`;
}

function sign(order) {
  const { signature: _omit, ...rest } = order;
  return createHash('sha256').update(canonical(rest)).digest('hex').slice(0, 32);
}

function deepFreeze(cloneable) {
  const obj = JSON.parse(JSON.stringify(cloneable));
  const walk = (o) => {
    if (o && typeof o === 'object') {
      Object.values(o).forEach(walk);
      Object.freeze(o);
    }
    return o;
  };
  return walk(obj);
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export class RestrictionError extends Error {
  constructor(code, message, status = 409) {
    super(message || code);
    this.name = 'RestrictionError';
    this.code = code;
    this.status = status;
  }
}

export class RestrictionService {
  /**
   * @param {Array<{spanCode:string,name:string,role:string,gate:{open:boolean,diversionLanes:number}}>} spans
   */
  constructor(spans) {
    this.spans = new Map();
    for (const s of spans) {
      this.spans.set(s.spanCode, {
        spanCode: s.spanCode,
        name: s.name,
        role: s.role,
        gate: { open: !!s.gate.open, diversionLanes: Number(s.gate.diversionLanes) || 0 },
      });
    }

    // Per-alert state. Key = spanCode + ':' + groupCode
    this.alerts = new Map();
    // Append-only order log (orders are frozen once created).
    this.orderLog = [];
  }

  getSpanConfig(spanCode) {
    const s = this.spans.get(spanCode);
    return s ? clone(s) : null;
  }

  listSpanConfigs() {
    return Array.from(this.spans.values()).map((s) => clone(s));
  }

  /** Test / operator hook: adjust a span's gate and diversion-lane margin. */
  configureSpan(spanCode, patch = {}) {
    const s = this.spans.get(spanCode);
    if (!s) throw new RestrictionError('UNKNOWN_SPAN', `unknown span ${spanCode}`, 404);
    if (patch.gate && typeof patch.gate.open === 'boolean') s.gate.open = patch.gate.open;
    if (patch.gate && Number.isFinite(Number(patch.gate.diversionLanes))) {
      s.gate.diversionLanes = Math.max(0, Number(patch.gate.diversionLanes));
    }
    if (typeof patch.open === 'boolean') s.gate.open = patch.open;
    if (Number.isFinite(Number(patch.diversionLanes))) {
      s.gate.diversionLanes = Math.max(0, Number(patch.diversionLanes));
    }
    return clone(s);
  }

  _alertKey(spanCode, groupCode) {
    return `${spanCode}:${groupCode}`;
  }

  _alertState(spanCode, groupCode) {
    const key = this._alertKey(spanCode, groupCode);
    let st = this.alerts.get(key);
    if (!st) {
      st = {
        key,
        spanCode,
        groupCode,
        latestRevision: -Infinity,
        currentOrder: null,
        revisions: new Map(), // revision -> order
      };
      this.alerts.set(key, st);
    }
    return st;
  }

  /**
   * Issue (or re-issue) a restriction order for a finalized alert.
   * @returns {{order: object, reissued: boolean, rejected: boolean}}
   */
  issue(alert) {
    const { spanCode, groupCode, peakTension, revision } = alert || {};

    if (!spanCode || !groupCode) {
      throw new RestrictionError('INVALID_ALERT', 'spanCode and groupCode are required', 400);
    }
    if (!Number.isFinite(Number(peakTension))) {
      throw new RestrictionError('INVALID_ALERT', 'peakTension must be numeric', 400);
    }
    const rev = Number(revision);
    if (!Number.isFinite(rev)) {
      throw new RestrictionError('INVALID_ALERT', 'revision must be numeric', 400);
    }

    const span = this.spans.get(spanCode);
    if (!span) {
      throw new RestrictionError('UNKNOWN_SPAN', `unknown span ${spanCode}`, 404);
    }

    const st = this._alertState(spanCode, groupCode);

    // Late-arriving stale draft: reject, touch nothing.
    if (Number.isFinite(st.latestRevision) && rev < st.latestRevision) {
      return {
        rejected: true,
        reissued: false,
        order: {
          status: 'rejected',
          reason: 'STALE_REVISION',
          spanCode,
          groupCode,
          revision: rev,
          latestRevision: st.latestRevision,
        },
      };
    }

    // Exact same revision already *issued* -> idempotent, return existing.
    if (st.revisions.has(rev)) {
      return { rejected: false, reissued: false, order: clone(st.revisions.get(rev)) };
    }

    // Capacity checks against the *current* gate / lane margin.
    const gateOpen = span.gate.open;
    const lanesAvailable = span.gate.diversionLanes;
    const lanesNeeded = MIN_LANES_FOR_PEAK(Number(peakTension));

    let rejection = null;
    if (!gateOpen) {
      rejection = 'GATE_CLOSED';
    } else if (lanesAvailable <= 0 || lanesAvailable < lanesNeeded) {
      rejection = 'DIVERSION_EXHAUSTED';
    }

    const baseOrder = {
      orderId: `RO-${spanCode}-${groupCode}-r${rev}`,
      alertKey: st.key,
      spanCode,
      spanName: span.name,
      groupCode,
      peakTension: Number(peakTension),
      unit: 'kN',
      revision: rev,
      gateOpen,
      lanesAvailable,
      lanesNeeded,
      lanesAllocated: rejection ? 0 : Math.min(lanesAvailable, lanesNeeded),
      status: rejection ? 'rejected' : 'issued',
      reason: rejection || 'ISSUED',
      sealed: false,
      signedAt: new Date().toISOString(),
    };
    baseOrder.signature = sign(baseOrder);
    const order = deepFreeze(baseOrder);

    // A processed revision always advances the watermark so that an older
    // draft arriving afterwards is correctly classified as stale. Rejected
    // orders are logged but not cached as final, so a retry at the same
    // revision can succeed once the gate / lane margin recovers.
    if (rev > st.latestRevision) st.latestRevision = rev;
    this.orderLog.push(order);

    if (rejection) {
      return { rejected: true, reissued: false, order: clone(order) };
    }

    st.revisions.set(rev, order);
    st.currentOrder = order;

    // The first *issued* order for an alert becomes the sealed head order.
    if (!st.headOrder) {
      st.headOrder = order;
      // Record a frozen snapshot to prove it can never be mutated later.
      st.headSnapshot = canonical(order);
    }

    return { rejected: false, reissued: st.revisions.size > 1, order: clone(order) };
  }

  /** Full, clean snapshot of the append-only log (deep-cloned). */
  listOrders() {
    return this.orderLog.map((o) => clone(o));
  }

  /** Sealed head orders keyed by alert. */
  listSealedHeads() {
    const out = [];
    for (const st of this.alerts.values()) {
      if (st.headOrder) {
        out.push({
          alertKey: st.key,
          head: clone(st.headOrder),
          signatureIntact: sign(st.headOrder) === st.headOrder.signature,
          unchanged: canonical(st.headOrder) === st.headSnapshot,
        });
      }
    }
    return out;
  }

  /** Verify immutable head orders are untouched. */
  verifySealedHeads() {
    for (const st of this.alerts.values()) {
      if (!st.headOrder) continue;
      if (canonical(st.headOrder) !== st.headSnapshot) return false;
      if (sign(st.headOrder) !== st.headOrder.signature) return false;
    }
    return true;
  }

  getAlertOrders(spanCode, groupCode) {
    const st = this.alerts.get(this._alertKey(spanCode, groupCode));
    if (!st) return [];
    return Array.from(st.revisions.values())
      .sort((a, b) => a.revision - b.revision)
      .map((o) => clone(o));
  }
}
