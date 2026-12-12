/**
 * Single-machine cable-tension replay console + load-restriction command service.
 *
 * - Zero dependencies, zero build step.
 * - All 30k-point datasets are generated deterministically in memory at boot.
 * - Nothing is written to disk at runtime (no caches, no sqlite, no artifacts).
 */

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDataset } from './src/data.js';
import { RestrictionService, RestrictionError } from './src/restriction.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC_DIR = resolve(__dirname, 'public');
const PORT = Number(process.env.PORT) || 5170;
const HOST = process.env.HOST || '0.0.0.0';

const dataset = buildDataset();
const restriction = new RestrictionService(dataset.spans);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function sendError(res, err) {
  const status = err instanceof RestrictionError ? err.status : err.status || 500;
  sendJson(res, status, {
    error: err.code || 'INTERNAL_ERROR',
    message: err.message || 'internal error',
  });
}

async function readBody(req, limit = 1 << 20) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new RestrictionError('BODY_TOO_LARGE', 'request body too large', 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolveBody({});
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new RestrictionError('INVALID_JSON', 'invalid JSON body', 400));
      }
    });
    req.on('error', reject);
  });
}

function groupSummary(g) {
  return {
    groupId: g.groupId,
    groupCode: g.groupCode,
    label: g.label,
    cableCount: g.cableCount,
    spanCode: g.spanCode,
    spanNo: g.spanNo,
    spanName: g.spanName,
    spanRole: g.spanRole,
    count: g.series.count,
    stats: g.series.stats,
  };
}

function findGroup(groupCode) {
  for (const g of dataset.groupsById.values()) {
    if (g.groupCode === groupCode || g.groupId === groupCode) return g;
  }
  return null;
}

/** Compact serialization of the full (or range-sliced) series. */
function serializeSeries(g, from, to) {
  const n = g.series.count;
  let lo = Number.isFinite(from) ? Math.max(0, Math.floor(from)) : 0;
  let hi = Number.isFinite(to) ? Math.min(n - 1, Math.ceil(to)) : n - 1;
  if (hi < lo) [lo, hi] = [hi, lo];
  const slice = Array.from(g.series.values.subarray(lo, hi + 1));
  return {
    groupCode: g.groupCode,
    spanCode: g.spanCode,
    count: g.series.count,
    t0: g.series.t0,
    dt: g.series.dt,
    from: lo,
    to: hi,
    values: slice,
    extremes: g.series.extremes
      .filter((e) => e.index >= lo && e.index <= hi)
      .map((e) => ({ index: e.index, time: e.time, value: e.value, kind: e.kind })),
    stats: g.series.stats,
  };
}

const routes = {
  'GET /api/health': async (_req, res) => {
    sendJson(res, 200, {
      ok: true,
      generatedAt: dataset.generatedAt,
      seriesLength: dataset.seriesLength,
      groupCount: dataset.groupOrder.length,
      totalSamples: dataset.totalSamples,
      thresholds: dataset.thresholds,
    });
  },

  // Cold bootstrap: only span/group overview + thresholds, no series payload.
  'GET /api/overview': async (_req, res) => {
    sendJson(res, 200, {
      thresholds: dataset.thresholds,
      seriesLength: dataset.seriesLength,
      totalSamples: dataset.totalSamples,
      generatedAt: dataset.generatedAt,
      spans: dataset.spans.map((s) => ({
        spanCode: s.spanCode,
        spanNo: s.spanNo,
        name: s.name,
        role: s.role,
        groups: s.groups.map(groupSummary),
      })),
    });
  },

  'GET /api/restriction/spans': async (_req, res) => {
    sendJson(res, 200, { spans: restriction.listSpanConfigs() });
  },

  'GET /api/restriction/orders': async (_req, res) => {
    sendJson(res, 200, {
      orders: restriction.listOrders(),
      sealedHeads: restriction.listSealedHeads(),
      headsIntact: restriction.verifySealedHeads(),
    });
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    // ---- exact routes ----
    const exact = routes[`${req.method} ${pathname}`];
    if (exact) return await exact(req, res);

    // ---- series ----
    if (req.method === 'GET' && pathname.startsWith('/api/series/')) {
      const groupCode = decodeURIComponent(pathname.slice('/api/series/'.length));
      const g = findGroup(groupCode);
      if (!g) return sendJson(res, 404, { error: 'UNKNOWN_GROUP', message: `unknown group ${groupCode}` });
      const from = url.searchParams.has('from') ? Number(url.searchParams.get('from')) : undefined;
      const to = url.searchParams.has('to') ? Number(url.searchParams.get('to')) : undefined;
      return sendJson(res, 200, serializeSeries(g, from, to));
    }

    // ---- restriction: configure a span's gate / lane margin ----
    if (req.method === 'POST' && pathname === '/api/restriction/configure') {
      const body = await readBody(req);
      const spanCode = body.spanCode;
      if (!spanCode) throw new RestrictionError('INVALID_BODY', 'spanCode is required', 400);
      const updated = restriction.configureSpan(spanCode, body);
      return sendJson(res, 200, { span: updated });
    }

    // ---- restriction: issue / re-issue an order ----
    if (req.method === 'POST' && pathname === '/api/restriction/alerts') {
      const body = await readBody(req);
      const result = restriction.issue(body);
      const status = result.rejected ? 409 : 200;
      return sendJson(res, status, result);
    }

    // ---- restriction: per-alert order history ----
    if (req.method === 'GET' && pathname === '/api/restriction/alerts') {
      const spanCode = url.searchParams.get('spanCode');
      const groupCode = url.searchParams.get('groupCode');
      if (!spanCode || !groupCode) {
        throw new RestrictionError('INVALID_QUERY', 'spanCode and groupCode are required', 400);
      }
      return sendJson(res, 200, { orders: restriction.getAlertOrders(spanCode, groupCode) });
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'NOT_FOUND', message: `no route for ${pathname}` });
    }

    // ---- static files ----
    return await serveStatic(req, res, pathname);
  } catch (err) {
    return sendError(res, err);
  }
});

async function serveStatic(_req, res, pathname) {
  let rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  if (rel === '/' || rel === '\\' || rel === '.') rel = '/index.html';
  const filePath = join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    return sendJson(res, 403, { error: 'FORBIDDEN', message: 'forbidden' });
  }
  try {
    const info = await stat(filePath);
    if (info.isDirectory()) {
      return sendJson(res, 404, { error: 'NOT_FOUND', message: 'not found' });
    }
    const data = await readFile(filePath);
    const type = MIME[extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'content-type': type,
      'content-length': data.length,
      'cache-control': 'no-cache',
    });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: 'NOT_FOUND', message: `not found: ${rel}` });
  }
}

server.listen(PORT, HOST, () => {
  const peaks = dataset.spans.reduce(
    (acc, s) => acc + s.groups.reduce((a, g) => a + g.series.stats.peakCount, 0),
    0,
  );
  const troughs = dataset.spans.reduce(
    (acc, s) => acc + s.groups.reduce((a, g) => a + g.series.stats.troughCount, 0),
    0,
  );
  // eslint-disable-next-line no-console
  console.log(
    `[cable-replay] listening on http://${HOST}:${PORT}\n` +
      `[cable-replay] ${dataset.groupOrder.length} groups x ${dataset.seriesLength} samples ` +
      `= ${dataset.totalSamples} points; preset extremes: ${peaks} peaks / ${troughs} troughs`,
  );
});

export { server, dataset, restriction };
