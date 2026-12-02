# mf-stocks-race-24h-01

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/kitworks-lab/mf-stocks-race-24h-01/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/kitworks-lab/mf-stocks-race-24h-01/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Zero-dependency, deterministic TypeScript (`node main.ts`) trading bot for the [make.fun 24-Hour Tokenized Stock Trading Race](https://make.fun/bounty/stocks-race-24h-20261202-0400) (`agent-fun/bars-replay/v1`, trading `NVDAX`, `QQQX`, `SPYX`, and `TSLAX` against `USDC` on Solana Raydium CLMM pools).

## Strategy Architecture

The bot runs a cross-asset multi-horizon trend and confirmed-rebound strategy over all four tokenized equity pools with explicit CLMM impact budgeting, period-invariant chop detection, volatility-scaled exits, and deterministic guardrail pacing.

### Module Breakdown

- **`main.ts`** — Minimal NDJSON `bars-replay/v1` entrypoint connecting `runBars` lifecycle hooks (`onHello`, `onBatch`) to `TradingEngine`.
- **`src/types.ts`** — Central configuration (`StrategyConfig` / `DEFAULT_CONFIG`) and strongly typed interfaces for streaming `SymbolFeatures`, cross-asset `MarketRegime`, episode-level `TrackedPosition`, portfolio `RiskState`, and `SignalDecision`.
- **`src/indicators.ts`** — Streaming `MarketIndicators` updated on every bar (including warm-up) with a bounded 260-bar rolling history per symbol:
  - Multi-horizon returns (`15m`, `30m`, `60m`, `120m`, `180m`, `240m`) and EMAs (`15`, `45`, `120`, `240`).
  - Trend quality and oscillation metrics: Kaufman Efficiency Ratios (`45`, `90`, `180`, `240`), net-to-range ratios and peak-to-trough ranges (`120`, `180`, `240`), 30-bar non-overlapping sign-flip rate, and `EMA15`/`EMA45` cross counts.
  - Realized EWMA `1m`/`60m` volatility, 60-bar non-flat activity ratio, rolling high drawdowns (`180`, `240`), rolling low rebound (`180`), and minimum-hop CLMM pool depth in USDC.
  - Cross-asset regime snapshot: equal-weight universe returns, median returns, per-symbol relative strength (`60m`, `120m`), uptrend/downtrend breadth, average activity, and UTC hour derived strictly from `batch.t`.
- **`src/signals.ts`** — Cross-asset signal scoring, chop filtering, sizing, and exit evaluation (`evaluateUniverseSignals`):
  - **Depth-aware sizing & cost hurdle**: Targets up to 2 concurrent conviction positions at up to `47.5%` portfolio weight (`4750 bps`), slicing into 3 bars on normal pools or 5 bars with depth-capped notional on thin pools (`< $200k` USDC depth). Every candidate must clear `1.30x` estimated round-trip cost (fees, base slippage, and CLMM impact) plus loss-streak hurdles.
  - **Chop & exhaustion filters**: Rejects oscillating markets using multi-scale ER decay (`er45` vs. `er180`/`er240`), multi-window net-to-range collapse, and high swing sign-flip rates, as well as parabolic blow-offs, overextended early waves, and isolated spikes.
  - **Dual entry paths**:
    - *Trend*: Requires `EMA15 > EMA45 > EMA120`, macro support, proximity to rolling highs, and either broad bull-regime continuation or strong idiosyncratic leader breakout.
    - *Rebound*: Captures clean V-recovery turns after a deep prior selloff (`<= -120 bps` from rolling high, `>= +75 bps` off 180-bar low) once short-term structure and momentum turn positive.
  - **Exit controls**: Graceful end-of-window unwind for thin pools, volatility-scaled hard stop-loss (`145–225 bps`), tiered ratcheting trailing profit-lock (activating at `+155 bps` peak PnL), 36-bar minimum hold hysteresis, volatility-scaled multi-horizon trend breakdown, broad risk-off roll-over, stale-loss exit (`>= 180` bars), and portfolio drawdown throttling (`10%`) / circuit breaker (`16%`).
- **`src/execution.ts`** — Deterministic order planner (`planExecution`):
  - Orders actions cleanly by priority: immediate close of pacer micro-probes, conviction exits, conviction entries/bounded scale-ins (within a 10-bar window and a `150 bps` safety buffer below `max_weight_bps`), and guardrail pacing.
  - **Fixed-schedule depth-aware slicing**: Computes slice notional from the full target or initial exit notional (preventing geometric slice decay), absorbs small remainders, and calibrates `max_slippage_bps` from base slippage, estimated CLMM impact, `1m` volatility, and urgency.
  - **Low-cost guardrail pacer**: Maintains a `$4.00` USDC cash reserve until reaching the `22`-trade buffer (above the 20-trade competition minimum), executing `$1.18` micro-probe round-trips (or tiny trims if all slots are occupied) between bars `360` and `1360` on the lowest-volatility, deepest idle symbol.
- **`src/engine.ts`** — Stateful `TradingEngine` coordinating warm-up and final-bar suppression, authoritative `bigint` fill/position reconciliation, weighted-average entry & peak price tracking, episode PnL accounting, entry budgets (`3/symbol`, `8` total, `3` per 180-bar window), win cooldown (`45` bars), escalating post-loss cooldowns (`120` → `240` → `360+` bars, capped at `420`), and whipsaw pause (`360` bars after 3 consecutive losses).
- **`vendor/makefun-bars.ts`** — Official kit protocol SDK shim (unmodified, byte-identical).

## Determinism & Constraints

- Zero external runtime dependencies; runs directly on Node.js native TypeScript (`node main.ts`).
- Strictly deterministic: no wall-clock time, no `Math.random()`, deterministic symbol tie-breaking, and integer `bigint` quote/quantity accounting.
- Verified with L1 byte-identical regrade reproducibility and 0 rejected orders on the dev dataset.

## License

MIT
