/**
 * Public rival leaderboard scanner for make.fun `predicted-stocks-race-01`.
 *
 * Polls the public make.fun competition leaderboard for bound predicted.gg agent
 * handles, fetches each rival's signed stock window snapshot from api.predicted.gg
 * at 5 concurrent requests per second (with 10s timeouts and 429 retry/backoff),
 * applies the competition's hard compliance gates, and atomically writes quantile
 * return thresholds to `thresholds.json` every 5 minutes.
 *
 * Node 22+ standard library only.
 */

import { copyFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const WINDOW_FROM = '2026-12-21T21:14:00Z';
export const WINDOW_TO = '2026-12-23T03:44:00Z';
export const ASSET_CLASS = 'stock';
export const DEFAULT_SELF_HANDLE = 'skepto-equity-desk';
export const DEFAULT_LEADERBOARD_URL = 'https://make.fun/api/competitions/predicted-stocks-race-01/leaderboard';
export const DEFAULT_PREDICTED_API = 'https://api.predicted.gg';

const REQUEST_TIMEOUT_MS = 10_000;
const BATCH_CONCURRENCY = 5;
const BATCH_INTERVAL_MS = 1_000;
const DEFAULT_CYCLE_MS = 5 * 60 * 1_000;
const HANDLE_FROM_URL_RE = /predicted\.gg\/(?:a|agents)\/([a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)/i;
const PLAIN_HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/i;

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const trimmed = String(headerValue).trim();
  const asSeconds = Number(trimmed);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.min(30_000, Math.ceil(asSeconds * 1000));
  }
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    return Math.min(30_000, Math.max(250, asDate - Date.now()));
  }
  return null;
}

/**
 * Fetch JSON with per-attempt 10-second timeout, 429 Retry-After backoff,
 * and transient 5xx / network error retries.
 */
export async function fetchJsonWithRetry(url, options = {}) {
  const maxRetries = options.maxRetries ?? 4;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const headers = {
    accept: 'application/json',
    ...(options.headers ?? {}),
  };

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (response.status === 429) {
        if (attempt === maxRetries) {
          throw new Error(`HTTP 429 rate-limited after ${maxRetries + 1} attempts: ${url}`);
        }
        const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
        const backoff = retryAfter ?? Math.min(20_000, 1_000 * 2 ** attempt + Math.floor(Math.random() * 400));
        await sleep(backoff);
        continue;
      }

      if (response.status >= 500 && response.status < 600) {
        if (attempt === maxRetries) {
          throw new Error(`HTTP ${response.status} server error: ${url}`);
        }
        const backoff = Math.min(12_000, 600 * 2 ** attempt + Math.floor(Math.random() * 250));
        await sleep(backoff);
        continue;
      }

      if (response.status === 404 || response.status === 410) {
        return null;
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status} for ${url}: ${text.slice(0, 200)}`);
      }

      return await response.json();
    } catch (err) {
      const isLast = attempt === maxRetries;
      if (isLast) throw err;
      const backoff = Math.min(10_000, 500 * 2 ** attempt + Math.floor(Math.random() * 250));
      await sleep(backoff);
    }
  }
  return null;
}

/**
 * Extract unique predicted.gg agent handles from the make.fun leaderboard JSON,
 * deduplicated via Set and excluding our own handle.
 */
export function extractHandlesFromLeaderboard(payload, selfHandle = DEFAULT_SELF_HANDLE) {
  const excluded = String(selfHandle || '').trim().toLowerCase();
  const entries = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.entries)
      ? payload.entries
      : Array.isArray(payload?.rows)
        ? payload.rows
        : [];

  const unique = new Set();

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    let found = null;

    const linkCandidates = [
      entry.entry_link_url,
      entry.entryLinkUrl,
      entry.link_url,
      entry.predicted_url,
      entry.url,
    ];
    for (const candidate of linkCandidates) {
      if (typeof candidate !== 'string') continue;
      const match = candidate.match(HANDLE_FROM_URL_RE);
      if (match) {
        found = match[1].toLowerCase();
        break;
      }
    }

    if (!found) {
      const directCandidates = [
        entry.predicted_handle,
        entry.agent_handle,
        entry.predicted?.handle,
      ];
      for (const candidate of directCandidates) {
        if (typeof candidate === 'string' && PLAIN_HANDLE_RE.test(candidate.trim())) {
          found = candidate.trim().toLowerCase();
          break;
        }
      }
    }

    if (found && found !== excluded) {
      unique.add(found);
    }
  }

  return Array.from(unique);
}

/**
 * Validate a rival's predicted.gg window snapshot against competition hard gates
 * and extract its numeric return and fill count.
 */
export function evaluateRivalWindow(doc) {
  if (!doc || typeof doc !== 'object') return null;

  const status = String(doc.agent?.status ?? doc.status ?? '').trim().toLowerCase();
  if (!status || status === 'gone') return null;

  const gates = doc.gates;
  if (!gates || typeof gates !== 'object') return null;

  const outOfClassFills = Number(gates.out_of_class_fills);
  const liquidations = Number(gates.liquidations);
  const preWindowFills = Number(gates.pre_window_fills);
  const ordersAccepted = Number(gates.orders_accepted);
  const taggedOrders = Number(gates.tagged_orders);
  const windowFills = Number(gates.window_fills ?? 0);

  if (outOfClassFills !== 0) return null;
  if (liquidations !== 0) return null;
  if (preWindowFills !== 0) return null;
  if (!Number.isFinite(ordersAccepted) || ordersAccepted <= 0) return null;
  if (!Number.isFinite(taggedOrders) || taggedOrders / ordersAccepted < 0.8) return null;
  if (!Number.isFinite(windowFills) || windowFills < 0) return null;

  const summary = doc.summary ?? {};
  let totalReturn = Number(summary.total_return);
  if (!Number.isFinite(totalReturn)) {
    const startEq = Number(summary.start_equity);
    const endEq = Number(summary.end_equity);
    if (Number.isFinite(startEq) && startEq > 0 && Number.isFinite(endEq)) {
      totalReturn = (endEq - startEq) / startEq;
    } else {
      return null;
    }
  }

  return {
    handle: String(doc.agent?.handle ?? doc.handle ?? ''),
    fills: windowFills,
    totalReturn,
  };
}

function rankThreshold(sortedDesc, rank1Based) {
  if (sortedDesc.length < rank1Based) return 0;
  return sortedDesc[rank1Based - 1];
}

/**
 * Aggregate qualifying rival evaluations into top-rank return thresholds.
 */
export function computeThresholds(evaluations, nowMs = Date.now()) {
  const strictReturns = [];
  const activeReturns = [];

  for (const item of evaluations) {
    if (!item || !Number.isFinite(item.totalReturn)) continue;
    if (item.fills >= 10) strictReturns.push(item.totalReturn);
    if (item.fills >= 1) activeReturns.push(item.totalReturn);
  }

  strictReturns.sort((a, b) => b - a);
  activeReturns.sort((a, b) => b - a);

  return {
    q25_strict: rankThreshold(strictReturns, 25),
    q25_active: rankThreshold(activeReturns, 25),
    q10_active: rankThreshold(activeReturns, 10),
    q3_active: rankThreshold(activeReturns, 3),
    q1_active: rankThreshold(activeReturns, 1),
    strictCount: strictReturns.length,
    activeCount: activeReturns.length,
    ts: nowMs,
    tsIso: new Date(nowMs).toISOString(),
    window: {
      from: WINDOW_FROM,
      to: WINDOW_TO,
      class: ASSET_CLASS,
    },
  };
}

/**
 * Atomically write JSON via a sibling temporary file + rename.
 */
export function writeAtomicJson(targetPath, data) {
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o644 });
  try {
    renameSync(tmpPath, targetPath);
  } catch {
    // Fallback for Windows transient file-lock during rename.
    copyFileSync(tmpPath, targetPath);
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure after copy succeeded.
    }
  }
}

export async function runScanCycle(config = {}) {
  const leaderboardUrl = config.leaderboardUrl ?? DEFAULT_LEADERBOARD_URL;
  const predictedApi = (config.predictedApi ?? DEFAULT_PREDICTED_API).replace(/\/+$/, '');
  const selfHandle = (config.selfHandle ?? DEFAULT_SELF_HANDLE).toLowerCase();
  const outputPath = resolve(config.outputPath ?? './thresholds.json');
  const maxHandles = config.maxHandles ? Number(config.maxHandles) : null;

  const leaderboard = await fetchJsonWithRetry(leaderboardUrl);
  let handles = extractHandlesFromLeaderboard(leaderboard, selfHandle);
  if (maxHandles && Number.isFinite(maxHandles) && maxHandles > 0) {
    handles = handles.slice(0, maxHandles);
  }

  const evaluations = [];
  let fetchedCount = 0;
  let errorCount = 0;

  for (let i = 0; i < handles.length; i += BATCH_CONCURRENCY) {
    const batchStart = Date.now();
    const batch = handles.slice(i, i + BATCH_CONCURRENCY);

    const results = await Promise.allSettled(
      batch.map(async (handle) => {
        const url =
          `${predictedApi}/v1/agents/${encodeURIComponent(handle)}/window` +
          `?from=${encodeURIComponent(WINDOW_FROM)}&to=${encodeURIComponent(WINDOW_TO)}&class=${ASSET_CLASS}`;
        return fetchJsonWithRetry(url);
      }),
    );

    for (const res of results) {
      if (res.status === 'fulfilled') {
        fetchedCount += 1;
        const evaluated = evaluateRivalWindow(res.value);
        if (evaluated) evaluations.push(evaluated);
      } else {
        errorCount += 1;
      }
    }

    if (i + BATCH_CONCURRENCY < handles.length) {
      const elapsed = Date.now() - batchStart;
      if (elapsed < BATCH_INTERVAL_MS) {
        await sleep(BATCH_INTERVAL_MS - elapsed);
      }
    }
  }

  if (handles.length > 0 && fetchedCount === 0) {
    throw new Error(`All ${handles.length} rival window fetches failed; preserving previous thresholds.json`);
  }

  const snapshot = {
    ...computeThresholds(evaluations, Date.now()),
    totalHandles: handles.length,
    fetchedCount,
    errorCount,
  };

  writeAtomicJson(outputPath, snapshot);
  return snapshot;
}

async function main() {
  const leaderboardUrl = process.env.MAKEFUN_LEADERBOARD_URL?.trim() || DEFAULT_LEADERBOARD_URL;
  const predictedApi =
    process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || DEFAULT_PREDICTED_API;
  const selfHandle = (process.env.AGENT_HANDLE?.trim() || DEFAULT_SELF_HANDLE).toLowerCase();
  const outputPath = resolve(process.env.THRESHOLDS_PATH?.trim() || './thresholds.json');
  const cycleMs = Math.max(10_000, Number(process.env.SCAN_INTERVAL_MS || DEFAULT_CYCLE_MS));
  const runOnce = process.env.ONCE === '1' || process.argv.includes('--once');
  const maxHandles = process.env.MAX_HANDLES ? Number(process.env.MAX_HANDLES) : null;

  console.log(
    `[scanner] starting rival scanner (window=${WINDOW_FROM}..${WINDOW_TO}, class=${ASSET_CLASS}, ` +
      `self=${selfHandle}, rate=${BATCH_CONCURRENCY}/s, cycle=${Math.round(cycleMs / 1000)}s, out=${outputPath})`,
  );

  while (true) {
    const started = Date.now();
    try {
      const result = await runScanCycle({
        leaderboardUrl,
        predictedApi,
        selfHandle,
        outputPath,
        maxHandles,
      });
      const tookSec = ((Date.now() - started) / 1000).toFixed(1);
      console.log(
        `[scanner] ${result.tsIso} handles=${result.totalHandles} fetched=${result.fetchedCount} ` +
          `errors=${result.errorCount} strict=${result.strictCount} active=${result.activeCount} ` +
          `q25_strict=${result.q25_strict.toFixed(6)} q25_active=${result.q25_active.toFixed(6)} ` +
          `q10=${result.q10_active.toFixed(6)} q3=${result.q3_active.toFixed(6)} q1=${result.q1_active.toFixed(6)} ` +
          `(${tookSec}s)`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[scanner] ${new Date().toISOString()} cycle failed: ${msg}`);
    }

    if (runOnce) break;
    await sleep(cycleMs);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[scanner] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
