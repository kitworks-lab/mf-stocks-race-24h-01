import type { Bar, HelloSymbol } from '../vendor/makefun-bars.ts';
import type { MarketRegime, SymbolFeatures } from './types.ts';

interface SymbolTracker {
  symbol: string;
  priceScaleDiv: number;
  closes: number[];
  nonFlat: number[];
  emaDiffSign: number[];
  ema15: number | null;
  ema45: number | null;
  ema120: number | null;
  ema240: number | null;
  vol1mBps: number;
  lastPrice: number;
  lastDepthUsdc: number;
  lastBar: Bar | null;
  freshThisBatch: boolean;
}

const MAX_HISTORY = 260;

function updateEma(prev: number | null, value: number, span: number): number {
  if (prev === null) return value;
  const alpha = 2 / (span + 1);
  return prev + alpha * (value - prev);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export class MarketIndicators {
  readonly #trackers = new Map<string, SymbolTracker>();
  readonly #symbolOrder: string[] = [];

  constructor(symbols: readonly HelloSymbol[]) {
    for (const s of symbols) {
      this.#symbolOrder.push(s.symbol);
      this.#trackers.set(s.symbol, {
        symbol: s.symbol,
        priceScaleDiv: 10 ** s.price_scale,
        closes: [],
        nonFlat: [],
        emaDiffSign: [],
        ema15: null,
        ema45: null,
        ema120: null,
        ema240: null,
        vol1mBps: 2.0,
        lastPrice: 0,
        lastDepthUsdc: 0,
        lastBar: null,
        freshThisBatch: false,
      });
    }
  }

  update(bars: readonly Bar[]): void {
    const seen = new Map<string, Bar>();
    for (const b of bars) seen.set(b.symbol, b);

    for (const sym of this.#symbolOrder) {
      const tr = this.#trackers.get(sym)!;
      const bar = seen.get(sym);
      if (bar !== undefined) {
        const price = Number(bar.c) / tr.priceScaleDiv;
        const prevPrice = tr.lastPrice > 0 ? tr.lastPrice : price;
        const isFlat = bar.o === bar.h && bar.h === bar.l && bar.l === bar.c && price === prevPrice;
        const absMoveBps = prevPrice > 0 ? (Math.abs(price - prevPrice) / prevPrice) * 10_000 : 0;

        tr.lastBar = bar;
        tr.lastPrice = price;
        tr.freshThisBatch = true;
        let minHopDepth = Infinity;
        for (const d of bar.c_depth) {
          const val = Number(d) / 1_000_000;
          if (val < minHopDepth) minHopDepth = val;
        }
        tr.lastDepthUsdc = Number.isFinite(minHopDepth) ? minHopDepth : 0;

        tr.ema15 = updateEma(tr.ema15, price, 15);
        tr.ema45 = updateEma(tr.ema45, price, 45);
        tr.ema120 = updateEma(tr.ema120, price, 120);
        tr.ema240 = updateEma(tr.ema240, price, 240);

        const diff = tr.ema15 - tr.ema45;
        const sign = diff > price * 0.00005 ? 1 : diff < -price * 0.00005 ? -1 : 0;

        tr.closes.push(price);
        tr.nonFlat.push(isFlat ? 0 : 1);
        tr.emaDiffSign.push(sign);
        if (tr.closes.length > MAX_HISTORY) {
          tr.closes.shift();
          tr.nonFlat.shift();
          tr.emaDiffSign.shift();
        }

        const alphaV = 2 / 46;
        tr.vol1mBps = tr.closes.length <= 2 ? Math.max(1.0, absMoveBps) : tr.vol1mBps + alphaV * (absMoveBps - tr.vol1mBps);
      } else {
        tr.freshThisBatch = false;
        if (tr.lastPrice > 0) {
          tr.closes.push(tr.lastPrice);
          tr.nonFlat.push(0);
          const lastSign = tr.emaDiffSign.length > 0 ? tr.emaDiffSign[tr.emaDiffSign.length - 1]! : 0;
          tr.emaDiffSign.push(lastSign);
          if (tr.closes.length > MAX_HISTORY) {
            tr.closes.shift();
            tr.nonFlat.shift();
            tr.emaDiffSign.shift();
          }
        }
      }
    }
  }

  snapshot(batchTimeMs: number): { features: Map<string, SymbolFeatures>; regime: MarketRegime } {
    const rawFeatures = new Map<string, SymbolFeatures>();
    const ret60List: number[] = [];
    const ret120List: number[] = [];
    const ret240List: number[] = [];
    let upCount = 0;
    let slowUpCount = 0;
    let downCount = 0;
    let activeSum = 0;
    let validCount = 0;

    for (const sym of this.#symbolOrder) {
      const tr = this.#trackers.get(sym)!;
      const n = tr.closes.length;
      const price = tr.lastPrice;

      const retBps = (lookback: number): number => {
        if (n === 0 || price <= 0) return 0;
        const idx = Math.max(0, n - 1 - lookback);
        const past = tr.closes[idx]!;
        return past > 0 ? ((price - past) / past) * 10_000 : 0;
      };

      const effRatio = (lookback: number): number => {
        if (n < 5) return 0;
        const start = Math.max(0, n - 1 - lookback);
        const net = Math.abs(tr.closes[n - 1]! - tr.closes[start]!);
        let path = 0;
        for (let i = start + 1; i < n; i++) {
          path += Math.abs(tr.closes[i]! - tr.closes[i - 1]!);
        }
        return path > 1e-12 ? net / path : 0;
      };

      const rangeStats = (lookback: number): { hi: number; lo: number; rangeBps: number; netToRange: number } => {
        if (n === 0 || price <= 0) return { hi: 0, lo: 0, rangeBps: 0, netToRange: 0 };
        const start = Math.max(0, n - 1 - lookback);
        let hi = tr.closes[start]!;
        let lo = tr.closes[start]!;
        for (let i = start + 1; i < n; i++) {
          const c = tr.closes[i]!;
          if (c > hi) hi = c;
          if (c < lo) lo = c;
        }
        const span = hi - lo;
        const rangeBps = lo > 0 ? (span / lo) * 10_000 : 0;
        const net = Math.abs(tr.closes[n - 1]! - tr.closes[start]!);
        const netToRange = span > 1e-12 ? net / span : 0;
        return { hi, lo, rangeBps, netToRange };
      };

      const win120 = rangeStats(120);
      const win180 = rangeStats(180);
      const win240 = rangeStats(240);
      const ddFromHigh180 = win180.hi > 0 ? ((price - win180.hi) / win180.hi) * 10_000 : 0;
      const ddFromHigh240 = win240.hi > 0 ? ((price - win240.hi) / win240.hi) * 10_000 : 0;
      const rebFromLow180 = win180.lo > 0 ? ((price - win180.lo) / win180.lo) * 10_000 : 0;

      // Sign-flip rate of non-overlapping 30-bar returns over last 240 bars
      let flipRate240 = 0;
      if (n >= 65) {
        const start = Math.max(0, n - 1 - 240);
        let prevSign = 0;
        let blocks = 0;
        let flips = 0;
        for (let k = start + 30; k < n; k += 30) {
          const base = tr.closes[k - 30]!;
          const cur = tr.closes[k]!;
          const bps = base > 0 ? ((cur - base) / base) * 10_000 : 0;
          if (Math.abs(bps) >= 8) {
            const sgn = bps > 0 ? 1 : -1;
            if (prevSign !== 0 && sgn !== prevSign) flips++;
            prevSign = sgn;
            blocks++;
          }
        }
        flipRate240 = blocks >= 2 ? flips / (blocks - 1) : 0;
      }

      // Count EMA15/EMA45 sign transitions over last 240 bars
      let emaCrosses240 = 0;
      if (n >= 20) {
        const start = Math.max(0, n - 240);
        let lastNonZero = 0;
        for (let i = start; i < n; i++) {
          const sgn = tr.emaDiffSign[i]!;
          if (sgn !== 0) {
            if (lastNonZero !== 0 && sgn !== lastNonZero) emaCrosses240++;
            lastNonZero = sgn;
          }
        }
      }

      const win60 = Math.min(60, tr.nonFlat.length);
      let nonFlatSum = 0;
      for (let i = tr.nonFlat.length - win60; i < tr.nonFlat.length; i++) {
        nonFlatSum += tr.nonFlat[i]!;
      }
      const activeRatio60 = win60 > 0 ? nonFlatSum / win60 : 0;

      const r15 = retBps(15);
      const r30 = retBps(30);
      const r60 = retBps(60);
      const r120 = retBps(120);
      const r180 = retBps(180);
      const r240 = retBps(240);
      const ema15 = tr.ema15 ?? price;
      const ema45 = tr.ema45 ?? price;
      const ema120 = tr.ema120 ?? price;
      const ema240 = tr.ema240 ?? price;

      if (n > 0 && price > 0) {
        validCount++;
        ret60List.push(r60);
        ret120List.push(r120);
        ret240List.push(r240);
        activeSum += activeRatio60;
        if (ema15 > ema45 && ema45 > ema120 && r60 > 5) upCount++;
        if (ema15 > ema120 && r120 > 15) slowUpCount++;
        if (ema15 < ema120 && r60 < -15) downCount++;
      }

      rawFeatures.set(sym, {
        symbol: sym,
        fresh: tr.freshThisBatch,
        price,
        barCount: n,
        ret15Bps: r15,
        ret30Bps: r30,
        ret60Bps: r60,
        ret120Bps: r120,
        ret180Bps: r180,
        ret240Bps: r240,
        ema15,
        ema45,
        ema120,
        ema240,
        er45: effRatio(45),
        er90: effRatio(90),
        er180: effRatio(180),
        er240: effRatio(240),
        netToRange120: win120.netToRange,
        netToRange180: win180.netToRange,
        netToRange240: win240.netToRange,
        range180Bps: win180.rangeBps,
        range240Bps: win240.rangeBps,
        flipRate240,
        emaCrosses240,
        vol1mBps: tr.vol1mBps,
        vol60mBps: tr.vol1mBps * Math.sqrt(60),
        activeRatio60,
        drawdownFromHigh180Bps: ddFromHigh180,
        drawdownFromHigh240Bps: ddFromHigh240,
        reboundFromLow180Bps: rebFromLow180,
        relStrength60Bps: 0,
        relStrength120Bps: 0,
        depthUsdc: tr.lastDepthUsdc,
        lastBar: tr.lastBar,
      });
    }

    const medianRet60Bps = median(ret60List);
    const medianRet120Bps = median(ret120List);
    const mktRet60Bps = validCount > 0 ? ret60List.reduce((a, b) => a + b, 0) / validCount : 0;
    const mktRet120Bps = validCount > 0 ? ret120List.reduce((a, b) => a + b, 0) / validCount : 0;
    const mktRet240Bps = validCount > 0 ? ret240List.reduce((a, b) => a + b, 0) / validCount : 0;

    for (const f of rawFeatures.values()) {
      f.relStrength60Bps = f.ret60Bps - medianRet60Bps;
      f.relStrength120Bps = f.ret120Bps - medianRet120Bps;
    }

    const utcHour = Math.floor((((batchTimeMs % 86_400_000) + 86_400_000) % 86_400_000) / 3_600_000);

    const regime: MarketRegime = {
      mktRet60Bps,
      mktRet120Bps,
      mktRet240Bps,
      breadthUp: validCount > 0 ? upCount / validCount : 0,
      breadthSlowUp: validCount > 0 ? slowUpCount / validCount : 0,
      breadthDown: validCount > 0 ? downCount / validCount : 0,
      medianRet60Bps,
      medianRet120Bps,
      avgActiveRatio: validCount > 0 ? activeSum / validCount : 0,
      utcHour,
    };

    return { features: rawFeatures, regime };
  }
}
