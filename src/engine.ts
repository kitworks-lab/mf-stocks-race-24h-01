import { BPS, type BarsState, type Batch, type OrderInput } from '../vendor/makefun-bars.ts';
import { planExecution } from './execution.ts';
import { MarketIndicators } from './indicators.ts';
import { evaluateUniverseSignals } from './signals.ts';
import { DEFAULT_CONFIG, type RiskState, type StrategyConfig, type TrackedPosition } from './types.ts';

function computeAvgEntryPrice(state: BarsState, symbol: string, qty: bigint, cost: bigint, fallback: number): number {
  const symMeta = state.symbols.get(symbol);
  if (symMeta === undefined || qty <= 0n || cost <= 0n) return fallback;
  const quoteDiv = 10 ** state.hello.capital.quote_scale;
  const qtyDiv = 10 ** symMeta.qty_scale;
  return (Number(cost) / quoteDiv) / (Number(qty) / qtyDiv);
}

export class TradingEngine {
  readonly #cfg: StrategyConfig;
  #indicators: MarketIndicators | null = null;
  #tracked = new Map<string, TrackedPosition>();
  #pendingPacerBuys = new Set<string>();
  #pendingEntryMeta = new Map<string, { mode: 'trend' | 'rebound'; targetWeightBps: number; targetSlices: number }>();
  #cooldownUntilBar = new Map<string, number>();
  #symbolEntries = new Map<string, number>();
  #symbolLosses = new Map<string, number>();
  #entryBarsHistory: number[] = [];
  #lossBarsHistory: number[] = [];
  #totalConvictionEntries = 0;
  #totalWins = 0;
  #totalLosses = 0;
  #consecutiveLosses = 0;
  #whipsawPauseUntilBar = 0;
  #pacerCooldownUntilBar = 0;
  #filledTrades = 0;
  #peakEquity = 0n;

  constructor(cfg: StrategyConfig = DEFAULT_CONFIG) {
    this.#cfg = cfg;
  }

  onHello(state: BarsState): void {
    this.#indicators = new MarketIndicators(state.hello.symbols);
    this.#tracked.clear();
    this.#pendingPacerBuys.clear();
    this.#pendingEntryMeta.clear();
    this.#cooldownUntilBar.clear();
    this.#symbolEntries.clear();
    this.#symbolLosses.clear();
    this.#entryBarsHistory = [];
    this.#lossBarsHistory = [];
    this.#totalConvictionEntries = 0;
    this.#totalWins = 0;
    this.#totalLosses = 0;
    this.#consecutiveLosses = 0;
    this.#whipsawPauseUntilBar = 0;
    this.#pacerCooldownUntilBar = 0;
    this.#filledTrades = 0;
    this.#peakEquity = state.equity;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (this.#indicators === null) {
      this.onHello(state);
    }
    const indicators = this.#indicators!;
    const scoredBar = batch.seq - state.warmupBars;

    // 1. Update streaming indicators on every batch (warm-up bars included)
    indicators.update(batch.bars);
    const { features, regime } = indicators.snapshot(batch.t);

    // 2. Process fills and synchronize tracked positions with authoritative account state
    if (state.equity > this.#peakEquity) {
      this.#peakEquity = state.equity;
    }

    const buyCostBySym = new Map<string, bigint>();
    const sellProceedsBySym = new Map<string, bigint>();
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        this.#filledTrades++;
        const not = BigInt(fill.notional_quote_units);
        const fee = BigInt(fill.fee_quote_units);
        if (fill.side === 'buy') {
          buyCostBySym.set(fill.symbol, (buyCostBySym.get(fill.symbol) ?? 0n) + not);
        } else {
          sellProceedsBySym.set(fill.symbol, (sellProceedsBySym.get(fill.symbol) ?? 0n) + (not - fee));
        }
      }
    }

    // Update existing tracked positions & finalize closed episodes
    for (const sym of [...this.#tracked.keys()]) {
      const held = state.positions.get(sym);
      const tr = this.#tracked.get(sym)!;
      tr.episodeCostUnits += buyCostBySym.get(sym) ?? 0n;
      tr.episodeProceedsUnits += sellProceedsBySym.get(sym) ?? 0n;

      if (held === undefined || held.qty <= 0n) {
        if (!tr.isPacer) {
          const isLoss = tr.episodeProceedsUnits < tr.episodeCostUnits;
          if (isLoss) {
            const prevLosses = this.#symbolLosses.get(sym) ?? 0;
            const nextLosses = prevLosses + 1;
            this.#symbolLosses.set(sym, nextLosses);
            this.#totalLosses++;
            this.#consecutiveLosses++;
            this.#lossBarsHistory.push(scoredBar);
            // Escalating post-loss cooldown (120 -> 240 -> 400 bars)
            const cd = Math.min(420, this.#cfg.lossCooldownBars * nextLosses);
            this.#cooldownUntilBar.set(sym, scoredBar + cd);
            if (this.#consecutiveLosses >= 3) {
              this.#whipsawPauseUntilBar = Math.max(this.#whipsawPauseUntilBar, scoredBar + 360);
            }
          } else {
            this.#totalWins++;
            this.#consecutiveLosses = 0;
            this.#cooldownUntilBar.set(sym, scoredBar + this.#cfg.winCooldownBars);
          }
        } else {
          this.#pacerCooldownUntilBar = scoredBar + 3;
        }
        this.#tracked.delete(sym);
      } else {
        const f = features.get(sym);
        const curPrice = f !== undefined ? f.price : tr.avgEntryPrice;
        tr.avgEntryPrice = computeAvgEntryPrice(state, sym, held.qty, held.cost, tr.avgEntryPrice);
        if (curPrice > tr.peakPrice) {
          tr.peakPrice = curPrice;
        }
        if (!tr.isPacer && !tr.scaleInDone) {
          const curVal = state.value(sym, held.qty);
          const targetVal = (BigInt(tr.lockedTargetWeightBps) * state.equity) / BPS;
          if (curVal * 100n >= targetVal * 94n || (scoredBar - tr.entryBar) >= this.#cfg.scaleInWindowBars) {
            tr.scaleInDone = true;
          }
        }
      }
    }

    // Register newly opened positions
    for (const [sym, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      if (!this.#tracked.has(sym)) {
        const f = features.get(sym);
        const isPacer = this.#pendingPacerBuys.has(sym);
        const meta = this.#pendingEntryMeta.get(sym);
        const mode = isPacer ? 'pacer' : (meta?.mode ?? 'trend');
        const lockedTargetWeightBps = isPacer ? 0 : (meta?.targetWeightBps ?? this.#cfg.maxWeightBps);
        const lockedSlices = isPacer ? 1 : (meta?.targetSlices ?? 3);
        const fallbackPrice = f !== undefined ? f.price : 0;
        const avgEntryPrice = computeAvgEntryPrice(state, sym, pos.qty, pos.cost, fallbackPrice);

        if (!isPacer) {
          this.#totalConvictionEntries++;
          this.#symbolEntries.set(sym, (this.#symbolEntries.get(sym) ?? 0) + 1);
          this.#entryBarsHistory.push(scoredBar);
        }

        this.#tracked.set(sym, {
          symbol: sym,
          entryBar: scoredBar,
          avgEntryPrice,
          peakPrice: Math.max(avgEntryPrice, fallbackPrice),
          lockedTargetWeightBps,
          lockedSlices,
          exitStartValUnits: 0n,
          scaleInDone: isPacer,
          isPacer,
          entryMode: mode,
          episodeCostUnits: buyCostBySym.get(sym) ?? pos.cost,
          episodeProceedsUnits: sellProceedsBySym.get(sym) ?? 0n,
        });
      }
    }

    this.#pendingPacerBuys.clear();
    this.#pendingEntryMeta.clear();

    // 3. Never trade during warm-up or on the final bar of a 24h 1m window
    if (state.warmingUp) return [];
    if (state.hello.bar_interval === '1m' && scoredBar === this.#cfg.expectedWindowBars - 1) {
      return [];
    }

    // 4. Evaluate universe signals
    const drawdownFrac = this.#peakEquity > 0n
      ? Number(this.#peakEquity - state.equity) / Number(this.#peakEquity)
      : 0;
    const quoteDiv = 10 ** state.hello.capital.quote_scale;
    const riskState: RiskState = {
      cooldownUntilBar: this.#cooldownUntilBar,
      symbolEntries: this.#symbolEntries,
      symbolLosses: this.#symbolLosses,
      entryBarsHistory: this.#entryBarsHistory,
      lossBarsHistory: this.#lossBarsHistory,
      totalConvictionEntries: this.#totalConvictionEntries,
      totalWins: this.#totalWins,
      totalLosses: this.#totalLosses,
      consecutiveLosses: this.#consecutiveLosses,
      whipsawPauseUntilBar: this.#whipsawPauseUntilBar,
      feeBps: state.hello.fees.fee_bps,
      slippageBps: state.hello.fees.slippage_bps,
      equityUsdc: Number(state.equity) / quoteDiv,
    };

    const decisions = evaluateUniverseSignals(
      features,
      regime,
      this.#tracked,
      riskState,
      scoredBar,
      this.#cfg,
      drawdownFrac,
    );

    // 5. Plan execution
    const exec = planExecution({
      state,
      features,
      decisions,
      tracked: this.#tracked,
      scoredBar,
      filledTrades: this.#filledTrades,
      pacerCooldownUntilBar: this.#pacerCooldownUntilBar,
      cfg: this.#cfg,
    });

    for (const sym of exec.newPacerBuys) {
      this.#pendingPacerBuys.add(sym);
    }
    for (const o of exec.orders) {
      if (o.side === 'buy' && !this.#pendingPacerBuys.has(o.symbol)) {
        const d = decisions.get(o.symbol);
        if (d !== undefined) {
          this.#pendingEntryMeta.set(o.symbol, {
            mode: d.mode,
            targetWeightBps: d.targetWeightBps,
            targetSlices: d.targetSlices,
          });
        }
      }
    }

    return exec.orders;
  }
}
