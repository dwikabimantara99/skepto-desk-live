/**
 * Live US equities trading bot for make.fun `predicted-stocks-race-01` on predicted.gg.
 *
 * Strategy summary:
 * - Intraday signal from Yahoo Finance 1-minute QQQ bars (regular session only, filtered
 *   to today's America/New_York date): Opening Range (09:30-10:00 ET) + session VWAP.
 *   Long when price > OR high and > VWAP; Short when price < OR low and < VWAP;
 *   if no breakout by 11:30 ET, align with VWAP side; blind-long fallback only after
 *   12:30 ET if the external price feed is completely unavailable.
 * - Zero-margin 90% gross ETF basket: Long -> 90% SOXL (12 market notional slices);
 *   Short -> 90% SOXS (12 market notional slices).
 * - No hard stop-loss; pure liquidation-avoidance guard only
 *   ((maintenance_requirement > 0 && equity < 2 * maintenance_requirement) || leverage > 1.5).
 * - Dust-free, partial-fill-safe `flattenSliced(8)` with open-stock-order cancellation,
 *   raw `p.qty` final closing order, and extended-hours limit fallback.
 * - Fill-floor guard (14:00-15:20 ET) using authenticated `/v1/agents/{handle}/window`
 *   (no 900s delay) to ensure >= 12 fills if `window_fills < 10`.
 * - Competitor-aware adaptive lock-in starting 14:30 ET reading fresh `thresholds.json`.
 * - Mandatory EOD flatten starting 15:55 ET or when `./STOP` exists; never exits loop
 *   until positions are verified empty.
 *
 * Node 22+ standard library only.
 */

import { copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ASSET_CLASS = 'stock';
export const TIME_IN_FORCE = 'day';
export const WINDOW_FROM = '2026-12-21T21:14:00Z';
export const WINDOW_TO = '2026-12-23T03:44:00Z';
export const COMMIT8_RE = /^[0-9a-f]{8}$/i;

const DEFAULT_BASE_URL = 'https://api.predicted.gg';
const DEFAULT_HANDLE = 'skepto-equity-desk';
const LONG_SYMBOL = 'SOXL';
const SHORT_SYMBOL = 'SOXS';
const SIGNAL_SYMBOL = 'QQQ';
const GROSS_TARGET = 0.90;
const ENTRY_SLICES = 12;
const DEFAULT_FLATTEN_SLICES = 8;
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_MS = 15_000;
const THRESHOLDS_MAX_AGE_MS = 30 * 60 * 1_000;
const OPEN_ORDER_STATUSES = new Set(['accepted', 'partially_filled', 'new', 'open']);

const ET_PARTS_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function log(level, message, extra = null) {
  const ts = new Date().toISOString();
  const suffix = extra ? ` ${JSON.stringify(extra)}` : '';
  const line = `[bot][${ts}][${level}] ${message}${suffix}`;
  if (level === 'ERROR' || level === 'WARN') {
    console.error(line);
  } else {
    console.log(line);
  }
}

/**
 * Extract America/New_York wall-clock components for a Date or epoch ms.
 */
export function getEasternClock(input = new Date()) {
  const date = input instanceof Date ? input : new Date(input);
  const parts = {};
  for (const part of ET_PARTS_FMT.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    hour,
    minute,
    second,
    minutesOfDay: hour * 60 + minute,
    epochSec: Math.floor(date.getTime() / 1000),
    epochMs: date.getTime(),
  };
}

export function epochSecToEastern(epochSec) {
  return getEasternClock(epochSec * 1000);
}

/**
 * Atomic JSON write using temporary sibling file + rename.
 */
export function writeAtomicJson(filePath, obj) {
  const payload = `${JSON.stringify(obj, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tmpPath, filePath);
  } catch {
    copyFileSync(tmpPath, filePath);
    try {
      unlinkSync(tmpPath);
    } catch {
      // Temp cleanup best-effort after copy fallback.
    }
  }
}

export function loadState(statePath, commit8, etDateStr) {
  const defaults = {
    seq: 0,
    day: etDateStr,
    entered: false,
    side: null,
    lockedIn: false,
    startEquity: null,
    commit8,
    updatedAt: new Date().toISOString(),
  };

  if (!existsSync(statePath)) {
    return defaults;
  }

  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return defaults;

    const persistedSeq = Number.isInteger(parsed.seq) && parsed.seq >= 0 ? parsed.seq : 0;
    const sameDay = parsed.day === etDateStr;

    return {
      seq: persistedSeq,
      day: etDateStr,
      entered: sameDay ? Boolean(parsed.entered) : false,
      side: sameDay && (parsed.side === 'long' || parsed.side === 'short') ? parsed.side : null,
      lockedIn: sameDay ? Boolean(parsed.lockedIn) : false,
      startEquity:
        Number.isFinite(Number(parsed.startEquity)) && Number(parsed.startEquity) > 0
          ? Number(parsed.startEquity)
          : null,
      commit8,
      updatedAt: new Date().toISOString(),
    };
  } catch (err) {
    log('WARN', 'Failed to parse existing state.json; starting with safe defaults', {
      error: err instanceof Error ? err.message : String(err),
    });
    return defaults;
  }
}

/**
 * Atomically increment and persist `state.seq` BEFORE dispatching an order so
 * `client_order_id` remains strictly monotonic and crash-safe.
 */
export function allocateClientOrderId(state, statePath) {
  const current = Number.isInteger(state.seq) && state.seq >= 0 ? state.seq : 0;
  state.seq = current + 1;
  state.updatedAt = new Date().toISOString();
  writeAtomicJson(statePath, state);
  return `mf1.${state.commit8}.${state.seq}`;
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const trimmed = String(headerVal).trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(30_000, Math.ceil(seconds * 1000));
  }
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) {
    return Math.min(30_000, Math.max(250, ts - Date.now()));
  }
  return null;
}

/**
 * HTTP JSON fetch with 10s timeout, 429 backoff, and 503/network retries.
 */
export async function fetchWithRetry(url, init = {}, options = {}) {
  const maxRetries = options.maxRetries ?? 4;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 429) {
        if (attempt === maxRetries) {
          const text = await res.text().catch(() => '');
          const err = new Error(`HTTP 429 after retries on ${url}: ${text.slice(0, 200)}`);
          err.status = 429;
          throw err;
        }
        const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'));
        const delay = retryAfter ?? Math.min(20_000, 1_000 * 2 ** attempt + Math.floor(Math.random() * 400));
        await sleep(delay);
        continue;
      }

      if (res.status === 503 || res.status === 502 || res.status === 504) {
        if (attempt === maxRetries) {
          const text = await res.text().catch(() => '');
          const err = new Error(`HTTP ${res.status} after retries on ${url}: ${text.slice(0, 200)}`);
          err.status = res.status;
          throw err;
        }
        const delay = Math.min(12_000, 600 * 2 ** attempt + Math.floor(Math.random() * 300));
        await sleep(delay);
        continue;
      }

      const rawText = await res.text();
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} on ${url}: ${rawText.slice(0, 300)}`);
        err.status = res.status;
        err.body = rawText;
        throw err;
      }

      if (!rawText.trim()) return null;
      return JSON.parse(rawText);
    } catch (err) {
      const status = err?.status;
      if (status && status >= 400 && status < 500 && status !== 429) {
        throw err;
      }
      if (attempt === maxRetries) {
        throw err;
      }
      const delay = Math.min(10_000, 500 * 2 ** attempt + Math.floor(Math.random() * 300));
      await sleep(delay);
    }
  }
  return null;
}

async function apiJson(ctx, path, init = {}) {
  const url = `${ctx.baseUrl}${path}`;
  return fetchWithRetry(url, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${ctx.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
}

/**
 * Fetch account snapshot from `GET /v1/account`.
 * Reads equity strictly from top-level `json.equity`. Returns `null` on error or
 * invalid equity (never fabricates a synthetic 100000 fallback).
 */
export async function fetchAccount(ctx) {
  try {
    const json = await apiJson(ctx, '/v1/account');
    if (!json || typeof json !== 'object') return null;

    const equity = Number(json.equity);
    if (!Number.isFinite(equity) || equity <= 0) {
      return null;
    }

    const atCost = json.at_cost === true;
    const maintenanceRequirement = Number.isFinite(Number(json.maintenance_requirement))
      ? Number(json.maintenance_requirement)
      : 0;

    let leverage = Number(json.leverage);
    if (!Number.isFinite(leverage)) {
      const grossExp = Number(json.gross_exposure);
      if (Number.isFinite(grossExp) && grossExp >= 0) {
        leverage = grossExp / equity;
      } else {
        const longMv = Math.abs(Number(json.long_market_value ?? 0));
        const shortMv = Math.abs(Number(json.short_market_value ?? 0));
        leverage = Number.isFinite(longMv + shortMv) ? (longMv + shortMv) / equity : 0;
      }
    }

    const buyingPower = Number.isFinite(Number(json.buying_power)) ? Number(json.buying_power) : null;
    const cash = Number.isFinite(Number(json.cash)) ? Number(json.cash) : null;

    return {
      equity,
      atCost,
      maintenanceRequirement,
      leverage,
      buyingPower,
      cash,
      raw: json,
    };
  } catch (err) {
    log('WARN', 'GET /v1/account failed; returning null equity', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Pure liquidation-avoidance guard (no hard stop-loss).
 */
export function isLiquidationGuardTriggered(account) {
  if (!account || account.equity == null || !Number.isFinite(account.equity)) return false;
  const maintBreach =
    account.maintenanceRequirement > 0 && account.equity < 2 * account.maintenanceRequirement;
  const levBreach = Number.isFinite(account.leverage) && account.leverage > 1.5;
  return maintBreach || levBreach;
}

/**
 * Fetch open stock positions with non-zero quantity.
 */
async function fetchStockPositions(ctx) {
  const json = await apiJson(ctx, '/v1/positions');
  const items = Array.isArray(json)
    ? json
    : Array.isArray(json?.items)
      ? json.items
      : Array.isArray(json?.positions)
        ? json.positions
        : [];

  return items.filter((p) => {
    if (!p || typeof p !== 'object') return false;
    const assetClass = String(p.asset_class ?? 'stock').trim().toLowerCase();
    if (assetClass !== ASSET_CLASS) return false;
    const qty = Number(p.qty ?? 0);
    return Number.isFinite(qty) && qty !== 0;
  });
}

/**
 * Cancel all open stock orders (`accepted`, `partially_filled`, `new`, `open`),
 * strictly preserving any non-stock orders (such as the resting BTC-USD bind order),
 * then wait 1 second for cancellation to settle.
 */
export async function cancelOpenStockOrders(ctx) {
  let orders = [];
  try {
    let json;
    try {
      json = await apiJson(ctx, '/v1/orders?limit=200');
    } catch (queryErr) {
      if (queryErr?.status === 400 || queryErr?.status === 422) {
        json = await apiJson(ctx, '/v1/orders');
      } else {
        throw queryErr;
      }
    }
    orders = Array.isArray(json)
      ? json
      : Array.isArray(json?.items)
        ? json.items
        : Array.isArray(json?.orders)
          ? json.orders
          : [];
  } catch (err) {
    log('WARN', 'GET /v1/orders failed during cancelOpenStockOrders', {
      error: err instanceof Error ? err.message : String(err),
    });
    await sleep(1_000);
    return 0;
  }

  const openStockOrders = orders.filter((o) => {
    if (!o || typeof o !== 'object') return false;
    const cls = String(o.asset_class ?? '').trim().toLowerCase();
    const status = String(o.status ?? '').trim().toLowerCase();
    return cls === ASSET_CLASS && OPEN_ORDER_STATUSES.has(status) && Boolean(o.id);
  });

  let cancelled = 0;
  for (const order of openStockOrders) {
    try {
      await apiJson(ctx, `/v1/orders/${encodeURIComponent(String(order.id))}`, {
        method: 'DELETE',
      });
      cancelled += 1;
    } catch (err) {
      const status = err?.status;
      if (status !== 404 && status !== 409 && status !== 422) {
        log('WARN', `DELETE /v1/orders/${order.id} failed`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (cancelled > 0) {
    log('INFO', `Cancelled ${cancelled} open stock order(s); waiting 1s`);
  }
  await sleep(1_000);
  return cancelled;
}

/**
 * Submit a tagged stock order after persisting `state.seq` atomically.
 */
async function submitOrder(ctx, state, orderBody) {
  const clientOrderId = allocateClientOrderId(state, ctx.statePath);
  const payload = {
    client_order_id: clientOrderId,
    asset_class: ASSET_CLASS,
    time_in_force: TIME_IN_FORCE,
    ...orderBody,
  };
  const response = await apiJson(ctx, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return { clientOrderId, payload, response };
}

/**
 * Fetch Yahoo Finance 1-minute chart payload (regular session, `includePrePost=false`).
 */
export async function fetchYahooChart(symbol) {
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  let lastError = null;

  for (const host of hosts) {
    const url =
      `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}` +
      `?interval=1m&range=1d&includePrePost=false`;
    try {
      const data = await fetchWithRetry(
        url,
        {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'user-agent': 'Mozilla/5.0 (compatible; SkeptoEquityDesk/1.0)',
          },
        },
        { maxRetries: 2, timeoutMs: REQUEST_TIMEOUT_MS },
      );
      if (data?.chart?.result?.[0]) {
        return data.chart.result[0];
      }
    } catch (err) {
      lastError = err;
    }
  }

  if (lastError) throw lastError;
  throw new Error(`Empty Yahoo chart payload for ${symbol}`);
}

/**
 * Compute Opening Range (09:30-10:00 ET), session VWAP, and freshest price
 * from Yahoo Finance 1m QQQ bars filtered strictly to today's ET session.
 */
export function analyzeQqqIntraday(chartResult, clock) {
  if (!chartResult || typeof chartResult !== 'object') {
    return {
      isFresh: false,
      orHigh: null,
      orLow: null,
      vwap: null,
      lastPrice: null,
      lastTs: null,
      barCount: 0,
      usedMetaFallback: false,
    };
  }

  const meta = chartResult.meta ?? {};
  const timestamps = Array.isArray(chartResult.timestamp) ? chartResult.timestamp : [];
  const quote = chartResult.indicators?.quote?.[0] ?? {};
  const highs = Array.isArray(quote.high) ? quote.high : [];
  const lows = Array.isArray(quote.low) ? quote.low : [];
  const closes = Array.isArray(quote.close) ? quote.close : [];
  const volumes = Array.isArray(quote.volume) ? quote.volume : [];

  let orHigh = -Infinity;
  let orLow = Infinity;
  let orBars = 0;

  let pvSum = 0;
  let volSum = 0;
  let closeSum = 0;
  let validBars = 0;

  let lastBarPrice = null;
  let lastBarTs = null;

  for (let i = 0; i < timestamps.length; i += 1) {
    const ts = Number(timestamps[i]);
    if (!Number.isFinite(ts) || ts <= 0) continue;

    const barEt = epochSecToEastern(ts);
    if (barEt.dateStr !== clock.dateStr) continue;
    if (barEt.minutesOfDay < 9 * 60 + 30 || barEt.minutesOfDay >= 16 * 60) continue;

    const close = Number(closes[i]);
    const high = Number(highs[i]);
    const low = Number(lows[i]);
    const vol = Number(volumes[i]);

    if (!Number.isFinite(close) || close <= 0) continue;

    const barHigh = Number.isFinite(high) && high > 0 ? high : close;
    const barLow = Number.isFinite(low) && low > 0 ? low : close;
    const typical = (barHigh + barLow + close) / 3;

    if (barEt.minutesOfDay >= 9 * 60 + 30 && barEt.minutesOfDay < 10 * 60) {
      if (barHigh > orHigh) orHigh = barHigh;
      if (barLow < orLow) orLow = barLow;
      orBars += 1;
    }

    if (Number.isFinite(vol) && vol > 0) {
      pvSum += typical * vol;
      volSum += vol;
    }
    closeSum += close;
    validBars += 1;

    if (lastBarTs === null || ts >= lastBarTs) {
      lastBarTs = ts;
      lastBarPrice = close;
    }
  }

  const freshLimitSec = clock.minutesOfDay < 11 * 60 ? 300 : 900;
  const vwap = volSum > 0 ? pvSum / volSum : validBars > 0 ? closeSum / validBars : null;

  let lastPrice = lastBarPrice;
  let lastTs = lastBarTs;
  let usedMetaFallback = false;

  const barAgeSec = lastBarTs !== null ? clock.epochSec - lastBarTs : Infinity;
  const metaPrice = Number(meta.regularMarketPrice);
  const metaTime = Number(meta.regularMarketTime);
  const metaValid = Number.isFinite(metaPrice) && metaPrice > 0 && Number.isFinite(metaTime) && metaTime > 0;

  if (metaValid) {
    const metaEt = epochSecToEastern(metaTime);
    const metaAgeSec = clock.epochSec - metaTime;
    const metaIsTodayAndFresh =
      metaEt.dateStr === clock.dateStr && metaAgeSec <= freshLimitSec && metaAgeSec >= -120;

    // Fallback to meta.regularMarketPrice / regularMarketTime whenever 1m bars lag or are missing.
    if (metaIsTodayAndFresh && (barAgeSec > freshLimitSec || lastBarTs === null || metaTime > lastBarTs)) {
      lastPrice = metaPrice;
      lastTs = metaTime;
      usedMetaFallback = true;
    }
  }

  const finalAgeSec = lastTs !== null ? clock.epochSec - lastTs : Infinity;
  const isFresh =
    lastPrice !== null &&
    Number.isFinite(lastPrice) &&
    lastPrice > 0 &&
    finalAgeSec <= freshLimitSec &&
    finalAgeSec >= -120;

  return {
    isFresh,
    freshLimitSec,
    ageSec: Number.isFinite(finalAgeSec) ? finalAgeSec : null,
    orHigh: orBars > 0 ? orHigh : null,
    orLow: orBars > 0 ? orLow : null,
    orBars,
    vwap,
    lastPrice,
    lastTs,
    barCount: validBars,
    usedMetaFallback,
  };
}

/**
 * Pure entry decision rule given QQQ intraday analysis and Eastern Time clock.
 */
export function decideEntryDirection(analysis, clock) {
  // Wait for 09:30-10:00 ET opening range to complete.
  if (clock.minutesOfDay < 10 * 60) {
    return null;
  }

  const hasValidIndicators =
    analysis &&
    analysis.isFresh &&
    analysis.lastPrice !== null &&
    analysis.vwap !== null &&
    analysis.orHigh !== null &&
    analysis.orLow !== null;

  if (hasValidIndicators) {
    if (analysis.lastPrice > analysis.orHigh && analysis.lastPrice > analysis.vwap) {
      return { side: 'long', reason: 'or_high_and_vwap_breakout' };
    }
    if (analysis.lastPrice < analysis.orLow && analysis.lastPrice < analysis.vwap) {
      return { side: 'short', reason: 'or_low_and_vwap_breakdown' };
    }
    // If no breakout by 11:30 ET, align with session VWAP side.
    if (clock.minutesOfDay >= 11 * 60 + 30) {
      return analysis.lastPrice >= analysis.vwap
        ? { side: 'long', reason: 'vwap_side_1130_long' }
        : { side: 'short', reason: 'vwap_side_1130_short' };
    }
    return null;
  }

  // If the external feed has only VWAP/lastPrice fresh without OR bars after 11:30 ET:
  if (analysis && analysis.isFresh && analysis.lastPrice !== null && analysis.vwap !== null) {
    if (clock.minutesOfDay >= 11 * 60 + 30) {
      return analysis.lastPrice >= analysis.vwap
        ? { side: 'long', reason: 'vwap_only_1130_long' }
        : { side: 'short', reason: 'vwap_only_1130_short' };
    }
    return null;
  }

  // Blind long fallback strictly after 12:30 ET only if the price feed is completely dead.
  if (clock.minutesOfDay >= 12 * 60 + 30) {
    return { side: 'long', reason: 'blind_long_fallback_1230' };
  }

  return null;
}

async function resolveFallbackPrice(symbol, posObj) {
  const candidates = [posObj?.mark_price, posObj?.current_price, posObj?.last_price, posObj?.avg_entry_price];
  for (const val of candidates) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return num;
  }
  try {
    const chart = await fetchYahooChart(symbol);
    const metaPrice = Number(chart?.meta?.regularMarketPrice);
    if (Number.isFinite(metaPrice) && metaPrice > 0) return metaPrice;
  } catch {
    // Ignore quote fallback failure.
  }
  return null;
}

/**
 * Submit a closing order for exact string `qtyStr`, falling back to an aggressive
 * `extended_hours: true` limit order if the regular market order fails.
 */
async function submitCloseOrderWithFallback(ctx, state, symbol, side, qtyStr, posObj) {
  try {
    const res = await submitOrder(ctx, state, {
      symbol,
      side,
      type: 'market',
      qty: qtyStr,
    });
    log('INFO', `Close market order submitted`, {
      symbol,
      side,
      qty: qtyStr,
      client_order_id: res.clientOrderId,
      status: res.response?.order?.status ?? 'accepted',
    });
    return true;
  } catch (marketErr) {
    log('WARN', `Market close failed for ${symbol}; trying extended_hours limit fallback`, {
      qty: qtyStr,
      side,
      error: marketErr instanceof Error ? marketErr.message : String(marketErr),
    });

    const refPrice = await resolveFallbackPrice(symbol, posObj);
    if (refPrice === null) {
      log('ERROR', `No reference price available for extended_hours limit fallback on ${symbol}`);
      return false;
    }

    const rawLimit = side === 'sell' ? Math.max(0.01, refPrice * 0.97) : refPrice * 1.03;
    const limitPrice = rawLimit.toFixed(2);

    try {
      const res = await submitOrder(ctx, state, {
        symbol,
        side,
        type: 'limit',
        qty: qtyStr,
        limit_price: limitPrice,
        extended_hours: true,
      });
      log('INFO', `Close extended_hours limit fallback submitted`, {
        symbol,
        side,
        qty: qtyStr,
        limit_price: limitPrice,
        client_order_id: res.clientOrderId,
        status: res.response?.order?.status ?? 'accepted',
      });
      return true;
    } catch (limitErr) {
      log('ERROR', `Extended-hours limit fallback failed for ${symbol}`, {
        qty: qtyStr,
        limit_price: limitPrice,
        error: limitErr instanceof Error ? limitErr.message : String(limitErr),
      });
      return false;
    }
  }
}

/**
 * Dust-free, partial-fill-resistant sliced liquidation.
 *
 * - Before every round and before the final closing slice, cancels all open stock orders
 *   and waits 1 second.
 * - Round 0 with |qty| >= 0.01: dispatches `slices - 1` market orders floored to 6 decimals
 *   (`toFixed(6)`), waits for settlement + cancels open stock orders, re-reads `/v1/positions`,
 *   and closes the entire remainder in a single order using the raw unsigned `p.qty` string.
 * - Round >= 1 or |qty| < 0.01: closes the entire position in a single order using the raw
 *   unsigned `p.qty` string.
 * - Preserves `extended_hours: true` limit fallback if a market order fails.
 * - Returns `true` ONLY when `/v1/positions` verifies zero stock positions remaining.
 */
export async function flattenSliced(ctx, state, slices = DEFAULT_FLATTEN_SLICES, maxRounds = 6) {
  const sliceCount = Math.max(1, Math.floor(slices));

  for (let round = 0; round < maxRounds; round += 1) {
    await cancelOpenStockOrders(ctx);

    let positions;
    try {
      positions = await fetchStockPositions(ctx);
    } catch (err) {
      log('WARN', `flattenSliced round ${round}: failed to read /v1/positions`, {
        error: err instanceof Error ? err.message : String(err),
      });
      await sleep(2_000);
      continue;
    }

    if (positions.length === 0) {
      log('INFO', `flattenSliced verified flat on round ${round}`);
      return true;
    }

    log('INFO', `flattenSliced round ${round}: closing ${positions.length} stock position(s)`);

    for (const pos of positions) {
      const symbol = String(pos.symbol);
      const rawQtyStr = String(pos.qty ?? '').trim();
      const qtyNum = Number(rawQtyStr);
      const absQty = Math.abs(qtyNum);
      if (!Number.isFinite(qtyNum) || absQty === 0) continue;

      const closeSide = qtyNum > 0 ? 'sell' : 'buy';
      const unsignedRawQty = rawQtyStr.replace(/^[+-]/, '');

      if (round === 0 && absQty >= 0.01 && sliceCount > 1) {
        const flooredSlice = Math.floor((absQty / sliceCount) * 1e6) / 1e6;
        if (flooredSlice > 0) {
          const sliceStr = flooredSlice.toFixed(6);
          for (let s = 0; s < sliceCount - 1; s += 1) {
            await submitCloseOrderWithFallback(ctx, state, symbol, closeSide, sliceStr, pos);
            await sleep(350);
          }
        }

        // Wait for partial/sliced fills to settle and cancel any residual open stock orders.
        await sleep(2_000);
        await cancelOpenStockOrders(ctx);

        // Re-read `/v1/positions` and sweep the exact remainder using raw `p.qty`.
        try {
          const refreshed = await fetchStockPositions(ctx);
          const remPos = refreshed.find((item) => String(item.symbol) === symbol);
          if (remPos) {
            const remRawStr = String(remPos.qty ?? '').trim();
            const remNum = Number(remRawStr);
            if (Number.isFinite(remNum) && remNum !== 0) {
              const remSide = remNum > 0 ? 'sell' : 'buy';
              const remUnsignedRaw = remRawStr.replace(/^[+-]/, '');
              await submitCloseOrderWithFallback(ctx, state, symbol, remSide, remUnsignedRaw, remPos);
            }
          }
        } catch (err) {
          log('WARN', `Failed re-reading /v1/positions before final slice for ${symbol}`, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        await submitCloseOrderWithFallback(ctx, state, symbol, closeSide, unsignedRawQty, pos);
      }
    }

    await sleep(2_000);
  }

  // Final authoritative verification before returning.
  await cancelOpenStockOrders(ctx);
  try {
    const remaining = await fetchStockPositions(ctx);
    const flat = remaining.length === 0;
    if (!flat) {
      log('WARN', 'flattenSliced finished rounds with remaining positions; caller must keep retrying', {
        remaining: remaining.map((p) => ({ symbol: p.symbol, qty: p.qty })),
      });
    }
    return flat;
  } catch (err) {
    log('WARN', 'flattenSliced final verification failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Enter the 0-margin 90% gross ETF basket in 12 equal integer-USD market notional slices.
 */
async function enterBasket(ctx, state, side, equity) {
  const symbol = side === 'long' ? LONG_SYMBOL : SHORT_SYMBOL;
  const totalNotional = equity * GROSS_TARGET;
  const sliceNotionalUsd = Math.floor(totalNotional / ENTRY_SLICES);

  if (!Number.isFinite(sliceNotionalUsd) || sliceNotionalUsd < 1) {
    log('WARN', 'Computed integer slice notional too small; skipping entry', { equity, sliceNotionalUsd });
    return false;
  }

  const sliceNotionalStr = String(sliceNotionalUsd);

  log('INFO', `Entering ${side.toUpperCase()} basket on ${symbol}`, {
    equity: Number(equity.toFixed(2)),
    grossTarget: GROSS_TARGET,
    slices: ENTRY_SLICES,
    sliceNotional: sliceNotionalStr,
  });

  let acceptedCount = 0;
  for (let i = 0; i < ENTRY_SLICES; i += 1) {
    try {
      const res = await submitOrder(ctx, state, {
        symbol,
        side: 'buy',
        type: 'market',
        notional: sliceNotionalStr,
      });
      acceptedCount += 1;
      if (acceptedCount === 1) {
        state.entered = true;
        state.side = side;
        writeAtomicJson(ctx.statePath, state);
      }
      log('INFO', `Entry slice ${i + 1}/${ENTRY_SLICES} submitted`, {
        symbol,
        notional: sliceNotionalStr,
        client_order_id: res.clientOrderId,
        status: res.response?.order?.status ?? 'accepted',
      });
    } catch (err) {
      log('ERROR', `Entry slice ${i + 1}/${ENTRY_SLICES} failed`, {
        symbol,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (i < ENTRY_SLICES - 1) {
      await sleep(450);
    }
  }

  return acceptedCount > 0;
}

/**
 * Read our own window snapshot WITH `Authorization: Bearer` header so predicted.gg
 * returns un-delayed live counts (bypassing the 900s public delay).
 */
async function fetchOwnWindow(ctx) {
  const path =
    `/v1/agents/${encodeURIComponent(ctx.handle)}/window` +
    `?from=${encodeURIComponent(WINDOW_FROM)}&to=${encodeURIComponent(WINDOW_TO)}&class=${ASSET_CLASS}`;
  return apiJson(ctx, path, { method: 'GET' });
}

/**
 * Fill-floor guard active 14:00-15:20 ET: if `window_fills < 10`, send tagged
 * `$500` market buys on `SOXL` (if long) or `SOXS` (if short) until reaching >= 12 fills.
 */
async function runFillFloorGuard(ctx, state, account, positions, clock, runtime) {
  if (clock.minutesOfDay < 14 * 60 || clock.minutesOfDay > 15 * 60 + 20) {
    return;
  }
  if (!account || account.atCost || account.equity === null) {
    return;
  }
  if (runtime.lastFillFloorAttemptMs && clock.epochMs - runtime.lastFillFloorAttemptMs < 60_000) {
    return;
  }

  let win;
  try {
    win = await fetchOwnWindow(ctx);
  } catch (err) {
    log('WARN', 'Fill-floor guard: authenticated window fetch failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const startEq = Number(win?.summary?.start_equity);
  if (Number.isFinite(startEq) && startEq > 0 && state.startEquity === null) {
    state.startEquity = startEq;
    writeAtomicJson(ctx.statePath, state);
  }

  const windowFills = Number(win?.gates?.window_fills ?? 0);
  if (!Number.isFinite(windowFills) || windowFills >= 10) {
    return;
  }

  runtime.lastFillFloorAttemptMs = clock.epochMs;

  // Choose active basket instrument matching current direction.
  let activeSide = state.side;
  if (!activeSide) {
    if (positions.some((p) => String(p.symbol) === SHORT_SYMBOL)) activeSide = 'short';
    else activeSide = 'long';
  }
  const symbol = activeSide === 'short' ? SHORT_SYMBOL : LONG_SYMBOL;
  const targetFills = 12;
  const needed = Math.max(0, targetFills - windowFills);

  log('WARN', `Fill-floor guard triggered: window_fills=${windowFills} < 10; topping up to ${targetFills}`, {
    symbol,
    needed,
  });

  let submitted = 0;
  for (let i = 0; i < needed; i += 1) {
    const freshAcct = await fetchAccount(ctx);
    if (!freshAcct || freshAcct.atCost || isLiquidationGuardTriggered(freshAcct) || freshAcct.leverage > 1.25) {
      log('WARN', 'Fill-floor guard paused due to account state/leverage check');
      break;
    }
    if (freshAcct.buyingPower !== null && freshAcct.buyingPower < 550) {
      log('WARN', 'Fill-floor guard stopped: insufficient buying power for $500 top-up', {
        buyingPower: freshAcct.buyingPower,
      });
      break;
    }

    try {
      const res = await submitOrder(ctx, state, {
        symbol,
        side: 'buy',
        type: 'market',
        notional: '500',
      });
      submitted += 1;
      log('INFO', `Fill-floor order ${i + 1}/${needed} submitted`, {
        symbol,
        notional: '500',
        client_order_id: res.clientOrderId,
        status: res.response?.order?.status ?? 'accepted',
      });
    } catch (err) {
      log('ERROR', `Fill-floor order ${i + 1}/${needed} failed`, {
        symbol,
        error: err instanceof Error ? err.message : String(err),
      });
      break;
    }

    await sleep(600);
  }

  if (submitted > 0) {
    await sleep(2_000);
    try {
      const updated = await fetchOwnWindow(ctx);
      log('INFO', 'Fill-floor post-topup authenticated window check', {
        submitted,
        window_fills: updated?.gates?.window_fills ?? null,
        tagged_orders: updated?.gates?.tagged_orders ?? null,
        orders_accepted: updated?.gates?.orders_accepted ?? null,
      });
    } catch {
      // Non-fatal confirmation log.
    }
  }
}

/**
 * Load `thresholds.json` only if it exists, parses cleanly, and is fresher than 30 minutes.
 */
export function readFreshThresholds(thresholdsPath, nowMs = Date.now()) {
  if (!existsSync(thresholdsPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(thresholdsPath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;

    const tsMs = typeof raw.ts === 'number' ? raw.ts : Date.parse(String(raw.ts ?? ''));
    if (!Number.isFinite(tsMs)) return null;

    const ageMs = nowMs - tsMs;
    if (ageMs < -60_000 || ageMs >= THRESHOLDS_MAX_AGE_MS) {
      return null;
    }

    const q25Active = Number(raw.q25_active);
    const q25Strict = Number(raw.q25_strict);
    if (!Number.isFinite(q25Active) || !Number.isFinite(q25Strict)) return null;

    return {
      ...raw,
      tsMs,
      ageMs,
      q25_active: q25Active,
      q25_strict: q25Strict,
    };
  } catch {
    return null;
  }
}

/**
 * Evaluate adaptive lock-in threshold starting 14:30 ET.
 */
export function evaluateAdaptiveLockIn({ equity, startEquity, atCost, thresholds, clock }) {
  if (clock.minutesOfDay < 14 * 60 + 30) return { shouldLock: false, reason: 'before_1430' };
  if (atCost === true) return { shouldLock: false, reason: 'at_cost_true' };
  if (equity === null || !Number.isFinite(equity) || equity <= 0) {
    return { shouldLock: false, reason: 'invalid_equity' };
  }
  if (!thresholds) return { shouldLock: false, reason: 'stale_or_missing_thresholds' };

  const baseline = Number.isFinite(startEquity) && startEquity > 0 ? startEquity : 100_000;
  const rNow = (equity - baseline) / baseline;
  const tRem = Math.max(0, 15 * 60 + 55 - clock.minutesOfDay);
  const qEff = Math.max(thresholds.q25_active, thresholds.q25_strict, 0.0002);

  let lockFloor = qEff + 0.001 + 0.035 * Math.sqrt((tRem + 22) / 390);
  if (clock.minutesOfDay >= 15 * 60 + 40 && thresholds.q25_active <= 0) {
    lockFloor = Math.min(lockFloor, 0.002);
  }

  return {
    shouldLock: rNow > lockFloor,
    rNow,
    lockFloor,
    qEff,
    tRem,
    reason: rNow > lockFloor ? 'return_above_lock_floor' : 'below_lock_floor',
  };
}

function loadAgentHandle() {
  const envHandle = process.env.AGENT_HANDLE?.trim();
  if (envHandle) return envHandle.toLowerCase();
  const bindPath = resolve('./PREDICTED.json');
  if (existsSync(bindPath)) {
    try {
      const doc = JSON.parse(readFileSync(bindPath, 'utf8'));
      if (typeof doc?.handle === 'string' && doc.handle.trim()) {
        return doc.handle.trim().toLowerCase();
      }
    } catch {
      // Fall through to default.
    }
  }
  return DEFAULT_HANDLE;
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim() ?? '';
  const commit8Raw = process.env.RACE_COMMIT8?.trim() ?? '';

  if (!apiKey) {
    console.error('[bot] FATAL: CT_API_KEY environment variable is required.');
    process.exit(1);
  }
  if (!COMMIT8_RE.test(commit8Raw)) {
    console.error('[bot] FATAL: RACE_COMMIT8 is required and must match /^[0-9a-f]{8}$/i.');
    process.exit(1);
  }

  const commit8 = commit8Raw.toLowerCase();
  const baseUrl = (
    process.env.PREDICTED_API_URL?.trim() ||
    process.env.CT_API_URL?.trim() ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  const handle = loadAgentHandle();
  const statePath = resolve(process.env.STATE_PATH?.trim() || './state.json');
  const thresholdsPath = resolve(process.env.THRESHOLDS_PATH?.trim() || './thresholds.json');
  const stopPath = resolve(process.env.STOP_PATH?.trim() || './STOP');
  const pollMs = Math.max(5_000, Number(process.env.POLL_INTERVAL_MS || DEFAULT_POLL_MS));
  const runOnce = process.env.ONCE === '1' || process.argv.includes('--once');

  const ctx = { baseUrl, apiKey, handle, statePath, thresholdsPath, stopPath };
  const initialClock = getEasternClock();
  const state = loadState(statePath, commit8, initialClock.dateStr);
  writeAtomicJson(statePath, state);

  log('INFO', 'Starting live US equities bot', {
    baseUrl,
    handle,
    commit8,
    seq: state.seq,
    etDate: initialClock.dateStr,
    pollSec: Math.round(pollMs / 1000),
  });

  // Prime baseline equity from authenticated window snapshot if available.
  try {
    const win = await fetchOwnWindow(ctx);
    const startEq = Number(win?.summary?.start_equity);
    if (Number.isFinite(startEq) && startEq > 0) {
      state.startEquity = startEq;
      writeAtomicJson(statePath, state);
    }
  } catch (err) {
    log('WARN', 'Initial authenticated window fetch skipped', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const runtime = {
    lastFillFloorAttemptMs: 0,
    lastStartEquityRefreshMs: 0,
    lastHeartbeatMs: 0,
  };

  while (true) {
    const clock = getEasternClock();

    // Reset intraday flags on new Eastern calendar day while preserving monotonic seq.
    if (state.day !== clock.dateStr) {
      state.day = clock.dateStr;
      state.entered = false;
      state.side = null;
      state.lockedIn = false;
      runtime.lastFillFloorAttemptMs = 0;
      writeAtomicJson(statePath, state);
      log('INFO', `New ET trading day detected: ${clock.dateStr}`);
    }

    // Periodically backfill window start_equity if startup fetch failed.
    if (state.startEquity === null && clock.epochMs - runtime.lastStartEquityRefreshMs >= 5 * 60_000) {
      runtime.lastStartEquityRefreshMs = clock.epochMs;
      try {
        const win = await fetchOwnWindow(ctx);
        const startEq = Number(win?.summary?.start_equity);
        if (Number.isFinite(startEq) && startEq > 0) {
          state.startEquity = startEq;
          writeAtomicJson(statePath, state);
        }
      } catch {
        // Retry on next 5-minute interval.
      }
    }

    // 1. Mandatory flatten on ./STOP file or >= 15:55 ET.
    //    NEVER break out of the main loop until positions are verified empty.
    const stopRequested = existsSync(ctx.stopPath);
    const eodFlattenTime = clock.minutesOfDay >= 15 * 60 + 55;
    if (stopRequested || eodFlattenTime) {
      const reason = stopRequested ? 'STOP_file_detected' : 'eod_1555_et';
      log('WARN', `Mandatory flatten triggered (${reason})`);
      const isFlat = await flattenSliced(ctx, state, DEFAULT_FLATTEN_SLICES);
      if (isFlat) {
        log('INFO', `Positions verified empty after ${reason}; exiting cleanly`);
        break;
      }
      log('WARN', `Positions NOT yet verified empty after ${reason}; retrying in 5s`);
      await sleep(5_000);
      continue;
    }

    // 2. Fetch account & positions.
    const account = await fetchAccount(ctx);
    let positions = [];
    try {
      positions = await fetchStockPositions(ctx);
    } catch (err) {
      log('WARN', 'GET /v1/positions failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      if (runOnce) break;
      await sleep(pollMs);
      continue;
    }

    // Reconcile state if restarted while already holding SOXL/SOXS.
    if (positions.length > 0 && !state.entered) {
      state.entered = true;
      if (positions.some((p) => String(p.symbol) === SHORT_SYMBOL)) state.side = 'short';
      else if (positions.some((p) => String(p.symbol) === LONG_SYMBOL)) state.side = 'long';
      writeAtomicJson(ctx.statePath, state);
    }

    if (!account) {
      log('WARN', 'Account equity unavailable (null); deferring risk actions');
      if (runOnce) break;
      await sleep(pollMs);
      continue;
    }

    if (account.atCost) {
      log('WARN', 'Account reports at_cost=true; deferring risk actions until valuation normalizes');
      if (runOnce) break;
      await sleep(pollMs);
      continue;
    }

    // 3. Pure liquidation-avoidance guard (no hard stop).
    if (positions.length > 0 && isLiquidationGuardTriggered(account)) {
      log('ERROR', 'Liquidation guard triggered; flattening immediately', {
        equity: account.equity,
        maintenanceRequirement: account.maintenanceRequirement,
        leverage: account.leverage,
      });
      const flat = await flattenSliced(ctx, state, DEFAULT_FLATTEN_SLICES);
      log('INFO', `Liquidation-guard flatten result: flat=${flat}`);
      if (runOnce) break;
      await sleep(5_000);
      continue;
    }

    // 4. Fill-floor guard (14:00-15:20 ET).
    if (clock.minutesOfDay >= 14 * 60 && clock.minutesOfDay <= 15 * 60 + 20) {
      await runFillFloorGuard(ctx, state, account, positions, clock, runtime);
    }

    if (clock.epochMs - runtime.lastHeartbeatMs >= 5 * 60_000) {
      runtime.lastHeartbeatMs = clock.epochMs;
      log('INFO', 'Heartbeat', {
        et: `${clock.dateStr} ${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`,
        equity: Number(account.equity.toFixed(2)),
        leverage: Number(account.leverage.toFixed(4)),
        positions: positions.map((p) => `${p.symbol}:${p.qty}`),
        entered: state.entered,
        side: state.side,
        seq: state.seq,
      });
    }

    // 5. Adaptive lock-in starting 14:30 ET.
    if (positions.length > 0 && clock.minutesOfDay >= 14 * 60 + 30) {
      const thresholds = readFreshThresholds(ctx.thresholdsPath, clock.epochMs);
      const lockEval = evaluateAdaptiveLockIn({
        equity: account.equity,
        startEquity: state.startEquity,
        atCost: account.atCost,
        thresholds,
        clock,
      });

      if (lockEval.shouldLock) {
        log('INFO', 'Adaptive lock-in triggered; flattening to lock return', lockEval);
        const flat = await flattenSliced(ctx, state, DEFAULT_FLATTEN_SLICES);
        if (flat) {
          state.lockedIn = true;
          writeAtomicJson(ctx.statePath, state);
          log('INFO', 'Adaptive lock-in verified flat; exiting cleanly');
          break;
        }
        log('WARN', 'Adaptive lock-in flatten not yet verified empty; retrying in 5s');
        await sleep(5_000);
        continue;
      }
    }

    // 6. Entry evaluation (after 10:00 ET, before 15:40 ET, once per session).
    if (
      !state.entered &&
      !state.lockedIn &&
      positions.length === 0 &&
      clock.minutesOfDay >= 10 * 60 &&
      clock.minutesOfDay < 15 * 60 + 40
    ) {
      let analysis = null;
      try {
        const chart = await fetchYahooChart(SIGNAL_SYMBOL);
        analysis = analyzeQqqIntraday(chart, clock);
      } catch (err) {
        log('WARN', 'Yahoo Finance QQQ 1m fetch failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      const decision = decideEntryDirection(analysis, clock);
      if (decision) {
        log('INFO', 'Entry signal triggered', {
          side: decision.side,
          reason: decision.reason,
          qqq: analysis
            ? {
                lastPrice: analysis.lastPrice,
                orHigh: analysis.orHigh,
                orLow: analysis.orLow,
                vwap: analysis.vwap,
                isFresh: analysis.isFresh,
                usedMetaFallback: analysis.usedMetaFallback,
              }
            : null,
        });
        await enterBasket(ctx, state, decision.side, account.equity);
      }
    }

    if (runOnce) break;
    await sleep(pollMs);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    log('ERROR', `Fatal unhandled error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
