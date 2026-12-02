import type { Bar } from '../vendor/makefun-bars.ts';

export interface StrategyConfig {
  /** Maximum portfolio weight per symbol in bps (buffered below 5000 cap). */
  maxWeightBps: number;
  /** Maximum concurrent conviction positions (top K). */
  maxActivePositions: number;
  /** Cash reserve kept for guardrail pacer & rounding safety (USDC raw 1e6). */
  cashReserveUnits: bigint;
  /** Target minimum filled trades (safety buffer above 20 guardrail). */
  targetFilledTrades: number;
  /** Scored bar index where guardrail pacing starts. */
  pacerStartBar: number;
  /** Scored bar index by which guardrail target must be reached. */
  pacerEndBar: number;
  /** Scored bar index for 24h 1m window final bar suppression. */
  expectedWindowBars: number;
  /** Minimum bars of price history before conviction entries. */
  minHistoryBars: number;
  /** Target max single-bar pool price impact in bps for normal slicing. */
  targetSliceImpactBps: number;
  /** Hard stop-loss floor in bps below weighted-average entry cost. */
  hardStopMinBps: number;
  /** Hard stop-loss cap in bps below weighted-average entry cost. */
  hardStopMaxBps: number;
  /** Minimum bars to hold a conviction position before soft trend-break exit. */
  minHoldBars: number;
  /** Cooldown bars after a profitable exit before re-entering the same symbol. */
  winCooldownBars: number;
  /** Base cooldown bars after a losing exit (escalates with per-symbol losses). */
  lossCooldownBars: number;
  /** Maximum conviction entries allowed per symbol in a 24h window. */
  maxEntriesPerSymbol: number;
  /** Maximum conviction entries allowed portfolio-wide in a 24h window. */
  maxEntriesTotal: number;
  /** Maximum new conviction entries allowed in a rolling 180-bar window. */
  maxEntriesPerWindow180: number;
  /** Maximum bars from initial entry during which scale-in slicing is allowed. */
  scaleInWindowBars: number;
  /** Portfolio drawdown threshold (fraction) to throttle sizing. */
  ddThrottleLevel: number;
  /** Portfolio drawdown threshold (fraction) to flatten defensively. */
  ddCircuitBreakerLevel: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  maxWeightBps: 4750,
  maxActivePositions: 2,
  cashReserveUnits: 4_000_000n,
  targetFilledTrades: 22,
  pacerStartBar: 360,
  pacerEndBar: 1360,
  expectedWindowBars: 1440,
  minHistoryBars: 60,
  targetSliceImpactBps: 2.5,
  hardStopMinBps: 145,
  hardStopMaxBps: 225,
  minHoldBars: 36,
  winCooldownBars: 45,
  lossCooldownBars: 120,
  maxEntriesPerSymbol: 3,
  maxEntriesTotal: 8,
  maxEntriesPerWindow180: 3,
  scaleInWindowBars: 10,
  ddThrottleLevel: 0.10,
  ddCircuitBreakerLevel: 0.16,
};

export interface SymbolFeatures {
  symbol: string;
  fresh: boolean;
  price: number;
  barCount: number;
  /** Recent bar returns in bps (100 bps = 1%). */
  ret15Bps: number;
  ret30Bps: number;
  ret60Bps: number;
  ret120Bps: number;
  ret180Bps: number;
  ret240Bps: number;
  /** EMAs of close price. */
  ema15: number;
  ema45: number;
  ema120: number;
  ema240: number;
  /** Kaufman Efficiency Ratios across multiple horizons (0..1). */
  er45: number;
  er90: number;
  er180: number;
  er240: number;
  /** Net-to-range directional ratios |c_t - c_{t-W}| / (hi_W - lo_W) in [0, 1]. */
  netToRange120: number;
  netToRange180: number;
  netToRange240: number;
  /** Total peak-to-trough range over 180 and 240 bars in bps. */
  range180Bps: number;
  range240Bps: number;
  /** Sign-flip rate of 30-bar non-overlapping returns over last 240 bars (0..1). */
  flipRate240: number;
  /** Count of EMA15/EMA45 zero-crossings over last 240 bars. */
  emaCrosses240: number;
  /** EWMA of 1-minute absolute return in bps. */
  vol1mBps: number;
  /** Realized 60m volatility estimate (sqrt(60) * vol1mBps). */
  vol60mBps: number;
  /** Fraction of last 60 bars that were non-flat. */
  activeRatio60: number;
  /** Distance from 180-bar and 240-bar rolling highs (<= 0, in bps). */
  drawdownFromHigh180Bps: number;
  drawdownFromHigh240Bps: number;
  /** Distance from 180-bar rolling low (>= 0, in bps). */
  reboundFromLow180Bps: number;
  /** Estimated 60m and 120m return relative to universe median (bps). */
  relStrength60Bps: number;
  relStrength120Bps: number;
  /** Latest close pool depth in USDC (float, human units). */
  depthUsdc: number;
  /** Latest bar reference. */
  lastBar: Bar | null;
}

export interface MarketRegime {
  /** Equal-weight universe returns in bps. */
  mktRet60Bps: number;
  mktRet120Bps: number;
  mktRet240Bps: number;
  /** Fraction of symbols in short-medium uptrend (ema15 > ema45 > ema120 and ret60 > 5 bps). */
  breadthUp: number;
  /** Fraction of symbols in medium uptrend (ema15 > ema120 and ret120 > 15 bps). */
  breadthSlowUp: number;
  /** Fraction of symbols in downtrend (ema15 < ema120 and ret60 < -15 bps). */
  breadthDown: number;
  /** Median 60m and 120m return in bps across universe. */
  medianRet60Bps: number;
  medianRet120Bps: number;
  /** Average active ratio across universe. */
  avgActiveRatio: number;
  /** UTC hour (0..23) derived strictly from batch.t. */
  utcHour: number;
}

export interface TrackedPosition {
  symbol: string;
  entryBar: number;
  /** Weighted average entry price (cost / qty in human quote per unit). */
  avgEntryPrice: number;
  peakPrice: number;
  /** Target notional weight locked at entry to prevent late chasing/pyramiding. */
  lockedTargetWeightBps: number;
  /** Target slice count locked at entry for clean bounded slicing. */
  lockedSlices: number;
  /** Initial exit notional locked when exit starts to avoid geometric slice decay. */
  exitStartValUnits: bigint;
  /** True once initial scale-in is complete or scale-in window elapsed. */
  scaleInDone: boolean;
  /** True if opened solely by the guardrail pacer. */
  isPacer: boolean;
  entryMode: 'trend' | 'rebound' | 'pacer';
  /** Cumulative USDC cost spent on this episode (raw 1e6). */
  episodeCostUnits: bigint;
  /** Cumulative USDC net proceeds received on this episode (raw 1e6). */
  episodeProceedsUnits: bigint;
}

export interface RiskState {
  cooldownUntilBar: Map<string, number>;
  symbolEntries: Map<string, number>;
  symbolLosses: Map<string, number>;
  entryBarsHistory: number[];
  lossBarsHistory: number[];
  totalConvictionEntries: number;
  totalWins: number;
  totalLosses: number;
  consecutiveLosses: number;
  whipsawPauseUntilBar: number;
  feeBps: number;
  slippageBps: number;
  equityUsdc: number;
}

export interface SignalDecision {
  symbol: string;
  /** Conviction score (<= 0 means do not enter; > 0 means desired long). */
  score: number;
  /** Desired target portfolio weight in bps (0..maxWeightBps). */
  targetWeightBps: number;
  /** Recommended slice count for clean entry/exit without excessive impact. */
  targetSlices: number;
  mode: 'trend' | 'rebound';
  exitUrgency: 'none' | 'soft' | 'urgent';
  exitReason: string;
}
