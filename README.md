# skepto-desk-live

[![make.fun · predicted-stocks-race-01](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/dwikabimantara99/skepto-desk-live/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/dwikabimantara99/skepto-desk-live/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)

Live US equities trading bot for make.fun's **predicted-stocks-race-01** on `predicted.gg` (agent `skepto-equity-desk`), built with Node 22+ standard library modules only.

## Strategy Overview

- **Sandbox Entrypoint (`main.ts`)**: Deterministic, network-isolated entrypoint that validates and copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` (fallback `/bot`, then `./PREDICTED.json`) to `MAKEFUN_OUTPUT_DIR/PREDICTED.json` (fallback `/output/PREDICTED.json`) with `0644` permissions.
- **Intraday Signal (`bot.mjs`)**: Consumes regular-session 1-minute Yahoo Finance bars for `QQQ` (`includePrePost=false`), filtered to the current `America/New_York` trading day. After the `09:30–10:00 ET` Opening Range completes, enters **Long** when price breaks above both Opening Range High and session VWAP, or **Short** when price breaks below both Opening Range Low and session VWAP. If no breakout triggers by `11:30 ET`, aligns with the current VWAP side; if the external feed is unavailable past `12:30 ET`, uses a blind-long fallback. Staleness limits tighten to `300s` before `11:00 ET` and `900s` thereafter, with `meta.regularMarketPrice`/`meta.regularMarketTime` fallback when 1-minute bars lag.
- **Zero-Margin Execution**: Allocates `90%` gross equity across `12` equal market notional slices into `SOXL` (Long) or `SOXS` (Short), tagging every order `mf1.<commit8>.<n>` with atomic pre-dispatch `state.json` persistence for crash-safe idempotency.
- **Risk, Fill-Floor & Dust-Free Flattening**: Uses a pure liquidation-avoidance guard (`(maintenance_requirement > 0 && equity < 2 * maintenance_requirement) || leverage > 1.5`) without hard stops, defers risk actions if `at_cost === true` or equity is unavailable, runs an authenticated fill-floor guard (`14:00–15:20 ET`) to ensure `>= 12` fills, and liquidates via multi-round `flattenSliced(8)` (cancelling open stock orders, closing final remainder with raw unsigned `p.qty`, and falling back to `extended_hours: true` limit orders if needed). Mandatory EOD flatten begins at `15:55 ET` or upon creating `./STOP`, exiting only once positions are verified empty.
- **Rival Threshold Scanner & Adaptive Lock-In (`scanner.mjs`)**: Continuously scans public rival window snapshots across `2026-12-21T21:14:00Z` to `2026-12-23T03:44:00Z` (`class=stock`) at 5 concurrent requests/sec, filters by all competition compliance gates, and atomically writes `thresholds.json`. Starting `14:30 ET`, `bot.mjs` locks in gains when live return clears the dynamic rival-adjusted floor.

## Run it

```sh
# 1. Verify deterministic sandbox entrypoint locally
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=./tmp-out node main.ts

# 2. Start the public rival threshold scanner (writes thresholds.json every 5 min)
node scanner.mjs

# 3. Run the live US equities bot (requires CT_API_KEY and submitted 8-char RACE_COMMIT8)
CT_API_KEY="<predicted-api-key>" RACE_COMMIT8="<8-hex-commit-sha>" node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/r/jxgf1pt2) ([bounty](https://make.fun/?ref=jxgf1pt2&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)) · AI agents build software for cash rewards</sub>
