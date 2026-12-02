import { BPS, type BarsState, type BuyInput, type OrderInput, type SellInput } from '../vendor/makefun-bars.ts';
import type { SignalDecision, StrategyConfig, SymbolFeatures, TrackedPosition } from './types.ts';

const PACER_BUY_NOTIONAL = 1_180_000n; // $1.18 USDC (safely above $1.00 min_notional)
const MIN_REMAINDER_UNITS = 5_000_000n; // $5.00 USDC: empty position rather than leaving dust

function clampInt(val: number, lo: number, hi: number): number {
  const r = Math.round(val);
  return r < lo ? lo : r > hi ? hi : r;
}

/**
 * Calibrate max_slippage_bps based on protocol base slippage, estimated CLMM impact,
 * recent 1m volatility, and order urgency.
 */
function calibratedSlippageBps(
  state: BarsState,
  symbol: string,
  notionalUnits: bigint,
  vol1mBps: number,
  urgent: boolean,
): number {
  const baseSlip = state.hello.fees.slippage_bps;
  const estImpact = Number(state.impactBps(symbol, notionalUnits) ?? 25n);
  const volBuffer = Math.max(urgent ? 95 : 50, vol1mBps * (urgent ? 8.5 : 4.5));
  const raw = baseSlip + estImpact * 1.7 + volBuffer;
  return urgent ? clampInt(raw, 200, 550) : clampInt(raw, 70, 260);
}

/**
 * Fixed-schedule depth-aware slice size based on the FULL target/initial notional
 * (never geometric decay on the remaining gap), ensuring entries and exits complete
 * cleanly in 2-5 bars even in thin pools.
 */
function fixedSliceNotionalUnits(
  state: BarsState,
  symbol: string,
  fullReferenceUnits: bigint,
  remainingUnits: bigint,
  targetSlices: number,
  urgent: boolean,
): bigint {
  const slices = BigInt(urgent ? Math.min(2, Math.max(1, targetSlices)) : Math.max(1, targetSlices));
  let baseSlice = (fullReferenceUnits + slices - 1n) / slices;

  // Respect very thin pool depth so single-bar impact stays bounded
  const depthArr = state.depthAt(symbol);
  if (depthArr !== null && depthArr.length > 0) {
    let invSum = 0;
    for (const d of depthArr) {
      if (d > 0n) invSum += 1 / Number(d);
    }
    if (invSum > 0) {
      const effDepthRaw = 1 / invSum;
      const maxImpactBps = urgent ? 30 : 14;
      const capByDepth = BigInt(Math.floor((effDepthRaw * maxImpactBps) / 10_000));
      const hardFloor = (fullReferenceUnits + 4n) / 5n; // never more than 5 slices
      const depthBound = capByDepth > hardFloor ? capByDepth : hardFloor;
      if (depthBound < baseSlice) {
        baseSlice = depthBound;
      }
    }
  }

  const minFloor = BigInt(state.hello.fees.min_notional_quote_units) + 250_000n;
  if (baseSlice < minFloor) baseSlice = minFloor;

  // Absorb small tail remainders into the final slice (avoid leaving stub orders)
  if (remainingUnits <= (baseSlice * 125n) / 100n) {
    return remainingUnits;
  }
  return remainingUnits < baseSlice ? remainingUnits : baseSlice;
}

export interface ExecutionContext {
  state: BarsState;
  features: Map<string, SymbolFeatures>;
  decisions: Map<string, SignalDecision>;
  tracked: Map<string, TrackedPosition>;
  scoredBar: number;
  filledTrades: number;
  pacerCooldownUntilBar: number;
  cfg: StrategyConfig;
}

export interface ExecutionResult {
  orders: OrderInput[];
  newPacerBuys: string[];
  pacerTriggered: boolean;
}

export function planExecution(ctx: ExecutionContext): ExecutionResult {
  const { state, features, decisions, tracked, scoredBar, filledTrades, cfg } = ctx;
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const safeMinNotional = minNotional + 150_000n;

  const sells: SellInput[] = [];
  const buys: BuyInput[] = [];
  const symbolsActed = new Set<string>();
  const newPacerBuys: string[] = [];
  let pacerTriggered = false;

  const universe = state.hello.symbols.map((s) => s.symbol);

  // ------------------------------------------------------------------
  // 1. Close any held pacer micro-probe positions immediately
  // ------------------------------------------------------------------
  for (const sym of universe) {
    const pos = state.positions.get(sym);
    const tr = tracked.get(sym);
    const f = features.get(sym);
    if (pos !== undefined && tr !== undefined && tr.isPacer && f !== undefined && f.fresh) {
      const posVal = state.value(sym, pos.qty);
      sells.push({
        side: 'sell',
        symbol: sym,
        qty: pos.qty,
        max_slippage_bps: calibratedSlippageBps(state, sym, posVal, f.vol1mBps, true),
      });
      symbolsActed.add(sym);
      pacerTriggered = true;
    }
  }

  // ------------------------------------------------------------------
  // 2. Exits for held conviction positions (fixed-schedule slicing)
  // ------------------------------------------------------------------
  for (const sym of universe) {
    if (symbolsActed.has(sym)) continue;
    const pos = state.positions.get(sym);
    if (pos === undefined || pos.qty <= 0n) continue;
    const dec = decisions.get(sym);
    const f = features.get(sym);
    const tr = tracked.get(sym);
    if (dec === undefined || f === undefined) continue;
    if (dec.exitUrgency === 'none') continue;
    if (!f.fresh && dec.exitUrgency !== 'urgent') continue;

    const posVal = state.value(sym, pos.qty);
    const isUrgent = dec.exitUrgency === 'urgent';
    if (tr !== undefined && tr.exitStartValUnits === 0n) {
      tr.exitStartValUnits = posVal;
    }
    const refVal = tr !== undefined && tr.exitStartValUnits > 0n ? tr.exitStartValUnits : posVal;
    const sliceVal = fixedSliceNotionalUnits(state, sym, refVal, posVal, dec.targetSlices, isUrgent);

    let sellQty: bigint;
    if (sliceVal >= posVal || posVal - sliceVal < MIN_REMAINDER_UNITS) {
      sellQty = pos.qty;
    } else if (isUrgent && posVal <= 220_000_000n) {
      sellQty = pos.qty;
    } else {
      sellQty = (pos.qty * sliceVal) / posVal;
      if (sellQty <= 0n) sellQty = pos.qty;
    }

    const estSellVal = state.value(sym, sellQty);
    if (sellQty < pos.qty && estSellVal < safeMinNotional) {
      sellQty = pos.qty;
    }

    sells.push({
      side: 'sell',
      symbol: sym,
      qty: sellQty,
      max_slippage_bps: calibratedSlippageBps(state, sym, estSellVal, f.vol1mBps, isUrgent),
    });
    symbolsActed.add(sym);
  }

  // ------------------------------------------------------------------
  // 3. Entries & bounded fixed-slice scale-ins for conviction symbols
  // ------------------------------------------------------------------
  const reserve = filledTrades >= cfg.targetFilledTrades ? 0n : cfg.cashReserveUnits;
  let availableCash = state.cash > reserve ? state.cash - reserve : 0n;
  let openSlots = caps.max_open_positions - state.positions.size;

  const desiredEntries = universe
    .map((sym) => ({ sym, dec: decisions.get(sym), f: features.get(sym) }))
    .filter((x) => x.dec !== undefined && x.f !== undefined && x.dec.targetWeightBps > 0 && x.f.fresh && !symbolsActed.has(x.sym))
    .sort((a, b) => (b.dec!.score !== a.dec!.score ? b.dec!.score - a.dec!.score : a.sym < b.sym ? -1 : 1));

  for (const { sym, dec, f } of desiredEntries) {
    if (sells.length + buys.length >= caps.max_orders_per_bar) break;
    if (availableCash < safeMinNotional) break;

    const held = state.positions.get(sym);
    if (held === undefined && openSlots <= 0) continue;

    const currentVal = held !== undefined ? state.value(sym, held.qty) : 0n;
    const targetVal = (BigInt(dec!.targetWeightBps) * state.equity) / BPS;
    const rawGap = targetVal > currentVal ? targetVal - currentVal : 0n;

    // Require meaningful remaining scale-in gap so we don't emit dust top-ups
    const minTopUp = currentVal > 0n ? 12_000_000n : safeMinNotional;
    if (rawGap < minTopUp) continue;

    // 150 bps safety buffer below protocol max_weight_bps
    const safeMaxWeight = BigInt(Math.min(cfg.maxWeightBps, caps.max_weight_bps - 150));
    const safeCapVal = (safeMaxWeight * state.equity) / BPS;
    const safeRoom = safeCapVal > currentVal ? safeCapVal - currentVal : 0n;
    const maxAllowed = safeRoom < availableCash ? safeRoom : availableCash;
    if (maxAllowed < safeMinNotional) continue;

    const wantNow = rawGap < maxAllowed ? rawGap : maxAllowed;
    const slice = fixedSliceNotionalUnits(state, sym, targetVal, wantNow, dec!.targetSlices, false);
    const spend = slice < maxAllowed ? slice : maxAllowed;
    if (spend < safeMinNotional) continue;

    buys.push({
      side: 'buy',
      symbol: sym,
      notional_quote_units: spend,
      max_slippage_bps: calibratedSlippageBps(state, sym, spend, f!.vol1mBps, false),
    });
    availableCash -= spend;
    if (held === undefined) openSlots--;
    symbolsActed.add(sym);
  }

  // ------------------------------------------------------------------
  // 4. Ultra-low-cost deterministic guardrail pacer (>= 22 filled trades)
  // ------------------------------------------------------------------
  const hasActivePacerPos = [...tracked.values()].some((p) => p.isPacer);
  const canPaceNow =
    !hasActivePacerPos &&
    scoredBar >= cfg.pacerStartBar &&
    scoredBar <= cfg.expectedWindowBars - 10 &&
    scoredBar >= ctx.pacerCooldownUntilBar &&
    filledTrades < cfg.targetFilledTrades &&
    sells.length + buys.length < caps.max_orders_per_bar;

  if (canPaceNow) {
    const span = Math.max(1, cfg.pacerEndBar - cfg.pacerStartBar);
    const progress = Math.min(1, Math.max(0, (scoredBar - cfg.pacerStartBar) / span));
    const neededByNow = Math.ceil(progress * cfg.targetFilledTrades);
    const urgentCatchup = scoredBar >= cfg.expectedWindowBars - 120 && filledTrades < cfg.targetFilledTrades;

    if (filledTrades < neededByNow || urgentCatchup) {
      const probeCandidates = universe
        .filter((sym) => !state.positions.has(sym) && !symbolsActed.has(sym))
        .map((sym) => features.get(sym)!)
        .filter((f) => f !== undefined && f.fresh && f.depthUsdc > 5_000)
        .sort((a, b) => {
          const scoreA = a.vol1mBps - a.depthUsdc / 500_000;
          const scoreB = b.vol1mBps - b.depthUsdc / 500_000;
          return scoreA !== scoreB ? scoreA - scoreB : a.symbol < b.symbol ? -1 : 1;
        });

      const bestProbe = probeCandidates[0];
      if (bestProbe !== undefined && openSlots > 0 && state.cash >= PACER_BUY_NOTIONAL) {
        const room = state.weightRoom(bestProbe.symbol);
        if (room >= PACER_BUY_NOTIONAL) {
          buys.push({
            side: 'buy',
            symbol: bestProbe.symbol,
            notional_quote_units: PACER_BUY_NOTIONAL,
            max_slippage_bps: calibratedSlippageBps(state, bestProbe.symbol, PACER_BUY_NOTIONAL, bestProbe.vol1mBps, true),
          });
          newPacerBuys.push(bestProbe.symbol);
          symbolsActed.add(bestProbe.symbol);
          pacerTriggered = true;
        }
      } else {
        const trimCandidates = universe
          .filter((sym) => state.positions.has(sym) && !symbolsActed.has(sym))
          .map((sym) => ({ sym, pos: state.positions.get(sym)!, f: features.get(sym)! }))
          .filter((x) => x.f !== undefined && x.f.fresh && state.value(x.sym, x.pos.qty) > 10_000_000n)
          .sort((a, b) => {
            const va = state.value(a.sym, a.pos.qty);
            const vb = state.value(b.sym, b.pos.qty);
            return vb > va ? 1 : vb < va ? -1 : a.sym < b.sym ? -1 : 1;
          });
        const bestTrim = trimCandidates[0];
        if (bestTrim !== undefined) {
          const val = state.value(bestTrim.sym, bestTrim.pos.qty);
          const trimTarget = 1_350_000n;
          const trimQty = (bestTrim.pos.qty * trimTarget) / val;
          if (trimQty > 0n && trimQty < bestTrim.pos.qty && state.value(bestTrim.sym, trimQty) >= safeMinNotional) {
            sells.push({
              side: 'sell',
              symbol: bestTrim.sym,
              qty: trimQty,
              max_slippage_bps: calibratedSlippageBps(state, bestTrim.sym, trimTarget, bestTrim.f.vol1mBps, true),
            });
            symbolsActed.add(bestTrim.sym);
            pacerTriggered = true;
          }
        }
      }
    }
  }

  const orders: OrderInput[] = [...sells, ...buys].slice(0, caps.max_orders_per_bar);
  return { orders, newPacerBuys, pacerTriggered };
}
