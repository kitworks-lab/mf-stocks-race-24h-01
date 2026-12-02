import type { MarketRegime, RiskState, SignalDecision, StrategyConfig, SymbolFeatures, TrackedPosition } from './types.ts';

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

/**
 * Compute depth-aware target weight, slice count, and explicit round-trip cost in bps
 * including fees, modelled slippage, and constant-product CLMM impact (2 * notional / depth).
 */
function planSizingAndCost(
  f: SymbolFeatures,
  baseMaxWeightBps: number,
  risk: RiskState,
): { targetWeightBps: number; targetSlices: number; rtCostBps: number } {
  const depth = Math.max(1_000, f.depthUsdc);
  const equity = Math.max(100, risk.equityUsdc);
  const baseNotional = (equity * baseMaxWeightBps) / 10_000;

  // Normal pools (~$500k-$1.1M): 3 clean slices (~$158/bar -> ~1.5-2.0 bps/side impact).
  // Thin pools (<$200k): 5 slices & cap position notional so single-slice impact stays <= ~8.5 bps.
  const isThin = depth < 200_000;
  const targetSlices = isThin ? 5 : 3;
  const maxNotionalByDepth = depth * (isThin ? 0.00085 : 0.0014) * targetSlices;
  const plannedNotional = Math.min(baseNotional, maxNotionalByDepth);
  const targetWeightBps = Math.floor(clamp((plannedNotional / equity) * 10_000, 1200, baseMaxWeightBps));

  const sliceNotional = plannedNotional / targetSlices;
  const sliceImpactOneWayBps = (sliceNotional / depth) * 10_000;
  const fullImpactRtBps = (2 * plannedNotional / depth) * 10_000;
  const rtCostBps =
    2 * risk.feeBps +
    2 * risk.slippageBps +
    Math.max(2 * sliceImpactOneWayBps, 0.35 * fullImpactRtBps);

  return { targetWeightBps, targetSlices, rtCostBps };
}

/**
 * Period-invariant chop / oscillation detector combining multi-scale ER decay,
 * multi-window net-to-range collapse, and swing sign-flip rate.
 */
function isChoppyOscillation(f: SymbolFeatures): boolean {
  if (f.barCount < 130) return false;

  // 1. Scale-decay oscillation (period-invariant):
  //    Smooth short-term legs (high ER45) that cancel out over 180-240 bars (low ER180/ER240)
  const erLong = Math.min(f.er180, f.barCount >= 200 ? f.er240 : f.er180);
  const erRatio = f.er45 > 0.05 ? erLong / f.er45 : 1.0;
  if (f.er45 >= 0.38 && erLong < 0.25 && erRatio < 0.48) {
    return true;
  }

  // 2. Multi-window net-to-range collapse:
  //    For any wave period P in [60, 240], at least one of {120, 180, 240} nears a full cycle,
  //    causing its net-to-range ratio to collapse while the overall range stays wide.
  if (f.barCount >= 180 && f.range240Bps >= 170) {
    const minNtr = Math.min(f.netToRange120, f.netToRange180, f.netToRange240);
    if (minNtr < 0.28 && erLong < 0.26) {
      return true;
    }
  }

  // 3. Persistent sign-flip whipsaw with weak directional efficiency
  if (f.flipRate240 >= 0.55 && f.er180 < 0.24 && f.netToRange180 < 0.52) {
    return true;
  }

  return false;
}

/**
 * Evaluate exit urgency for an existing conviction position.
 * Uses volatility-scaled trend-break thresholds so high-vol leaders (NVDAX/TSLAX)
 * ride healthy uptrends through normal breathers, while low-vol ETFs exit crisply
 * and thin-pool holdings unwind smoothly before end-of-window liquidation.
 */
function evaluateExit(
  f: SymbolFeatures,
  regime: MarketRegime,
  pos: TrackedPosition,
  scoredBar: number,
  cfg: StrategyConfig,
): { urgency: 'none' | 'soft' | 'urgent'; reason: string } {
  const holdBars = scoredBar - pos.entryBar;
  const pnlBps = pos.avgEntryPrice > 0 ? ((f.price - pos.avgEntryPrice) / pos.avgEntryPrice) * 10_000 : 0;
  const peakPnlBps = pos.avgEntryPrice > 0 ? ((pos.peakPrice - pos.avgEntryPrice) / pos.avgEntryPrice) * 10_000 : 0;
  const pullbackFromPeakBps = pos.peakPrice > 0 ? ((pos.peakPrice - f.price) / pos.peakPrice) * 10_000 : 0;

  // 0. Graceful pre-close unwind for thin pools so harness does not force a 1-bar high-impact flatten
  if (f.depthUsdc > 0 && f.depthUsdc < 250_000 && scoredBar >= cfg.expectedWindowBars - 7) {
    return { urgency: 'soft', reason: 'thin_pool_eow_unwind' };
  }

  // 1. Volatility-scaled hard stop-loss (always active)
  const adaptiveStopBps = clamp(Math.max(145, f.vol60mBps * 4.0), cfg.hardStopMinBps, cfg.hardStopMaxBps);
  if (pnlBps <= -adaptiveStopBps) {
    return { urgency: 'urgent', reason: 'hard_stop' };
  }

  // 2. Ratcheting trailing profit-lock
  if (peakPnlBps >= 155 && holdBars >= 20) {
    const shortTermWeak =
      (f.price < f.ema45 && f.ret30Bps < -20) ||
      (f.ema15 < f.ema45 && f.ret60Bps < -25) ||
      f.ret30Bps < -45;

    let confirmedTrailBps: number;
    let hardTrailBps: number;
    if (peakPnlBps >= 320) {
      confirmedTrailBps = clamp(Math.max(105, f.vol60mBps * 2.4), 105, 155);
      hardTrailBps = confirmedTrailBps + 65;
    } else if (peakPnlBps >= 210) {
      confirmedTrailBps = clamp(Math.max(95, f.vol60mBps * 2.3), 95, 145);
      hardTrailBps = confirmedTrailBps + 60;
    } else {
      confirmedTrailBps = clamp(Math.max(90, f.vol60mBps * 2.2), 90, 135);
      hardTrailBps = confirmedTrailBps + 55;
    }

    if (pullbackFromPeakBps >= hardTrailBps) {
      return { urgency: 'soft', reason: 'trailing_hard_lock' };
    }
    if (pullbackFromPeakBps >= confirmedTrailBps && shortTermWeak) {
      return { urgency: 'soft', reason: 'trailing_profit_lock' };
    }
  }

  // 3. Minimum hold hysteresis prevents premature chop exits
  if (holdBars < cfg.minHoldBars) {
    return { urgency: 'none', reason: '' };
  }

  // 4. Volatility-scaled multi-horizon trend breakdown
  const macroIntact = f.barCount >= 180 && f.ema45 > f.ema240 && f.ret240Bps > 35;
  const break60 = -Math.max(45, f.vol60mBps * (macroIntact ? 1.65 : 1.35));
  const break120 = -Math.max(30, f.vol60mBps * (macroIntact ? 1.15 : 0.90));

  const fullBroken =
    f.ema15 < f.ema120 &&
    f.price < f.ema120 &&
    f.ret60Bps < break60 &&
    f.ret120Bps < break120;
  const underwaterBroken =
    pnlBps < -70 &&
    f.ema15 < f.ema120 &&
    f.price < f.ema45 &&
    f.ret30Bps < -25 &&
    f.ret60Bps < -Math.max(35, f.vol60mBps * 1.15);

  if (fullBroken || underwaterBroken) {
    return { urgency: pnlBps < -100 ? 'urgent' : 'soft', reason: 'trend_breakdown' };
  }

  // 5. Broad risk-off market roll-over while position loses medium-term structure
  if (
    regime.breadthDown >= 0.75 &&
    regime.mktRet60Bps < -55 &&
    regime.mktRet120Bps < -35 &&
    f.ret60Bps < -30 &&
    f.price < f.ema120
  ) {
    return { urgency: 'soft', reason: 'regime_risk_off' };
  }

  // 6. Stale losing position after 3 hours with broken trend
  if (holdBars >= 180 && pnlBps < -45 && f.ret120Bps < -25 && f.ema15 < f.ema45) {
    return { urgency: 'soft', reason: 'stale_loss' };
  }

  return { urgency: 'none', reason: '' };
}

function scoreEntryCandidate(
  f: SymbolFeatures,
  regime: MarketRegime,
  rtCostBps: number,
  symLosses: number,
  consecutiveLosses: number,
): { score: number; mode: 'trend' | 'rebound' } {
  if (f.price <= 0 || f.barCount < 60) return { score: 0, mode: 'trend' };

  // Require sufficient market activity/volatility to clear dynamic round-trip cost
  const hasMovement = f.activeRatio60 >= 0.16 && (f.vol60mBps >= 8 || Math.abs(f.ret120Bps) >= 55);
  if (!hasMovement) return { score: 0, mode: 'trend' };

  // Reject parabolic blow-offs, early overstretched waves, and isolated exhaustion spikes
  const parabolicBlowoff = f.ret15Bps > 95 && f.ret15Bps > f.ret60Bps * 0.80;
  const overextendedEarlyWave = f.barCount < 140 && f.ret60Bps > 165 && f.ret15Bps < f.ret60Bps * 0.18;
  const isolatedSpike =
    f.barCount >= 150 &&
    f.ret30Bps > 45 &&
    f.ret120Bps < f.ret30Bps * 1.15 &&
    f.ret180Bps < 45;
  if (parabolicBlowoff || overextendedEarlyWave || isolatedSpike) {
    return { score: 0, mode: 'trend' };
  }

  const choppy = isChoppyOscillation(f);
  const extraLossHurdle =
    symLosses * 25 +
    (consecutiveLosses >= 2 ? 35 : consecutiveLosses === 1 ? 10 : 0);
  // 1.30x RT cost hurdle ensures entries remain robustly profitable even at 2x fees or thin depth
  const totalCostHurdle = rtCostBps * 1.30 + extraLossHurdle;

  // --- Path A: Multi-Horizon Trend (Steady Broad Bull + Strong Leader Breakout) ---
  let trendScore = 0;
  if (!choppy) {
    const emaAligned =
      f.ema15 > f.ema45 &&
      f.ema45 > f.ema120 &&
      f.price > f.ema45 &&
      f.price >= f.ema15 * 0.9985;

    const macroSupportive =
      f.barCount < 180 ||
      (f.ema45 >= f.ema240 * 0.999 && f.ret180Bps >= 25 && f.drawdownFromHigh240Bps >= -75);

    const nearRecentHigh = f.drawdownFromHigh180Bps >= -55;

    const broadBull =
      regime.breadthSlowUp >= 0.50 &&
      regime.mktRet120Bps >= 22 &&
      regime.breadthDown < 0.50;
    const strongIdio =
      f.ret60Bps >= 60 &&
      f.ret120Bps >= 85 &&
      f.relStrength60Bps >= 45 &&
      Math.max(f.er90, f.er180) >= 0.28;

    const momSteady =
      broadBull &&
      f.ret30Bps >= 8 &&
      f.ret60Bps >= 18 &&
      f.ret120Bps >= 35 &&
      (Math.max(f.er45, f.er90, f.er180) >= 0.22 || f.netToRange180 >= 0.55);

    const momBreakout =
      ((regime.breadthDown < 0.75 && regime.mktRet60Bps > -25) || strongIdio) &&
      f.ret30Bps >= 15 &&
      f.ret60Bps >= 34 &&
      f.ret120Bps >= 45 &&
      Math.max(f.er45, f.er90) >= 0.26;

    if (emaAligned && macroSupportive && nearRecentHigh && (momSteady || momBreakout)) {
      const multiHorizonMom =
        0.18 * Math.max(0, f.ret30Bps) +
        0.34 * Math.max(0, f.ret60Bps) +
        0.32 * Math.max(0, f.ret120Bps) +
        0.16 * Math.max(0, f.ret240Bps);
      const eff = Math.max(f.er45, f.er90, f.er180, f.netToRange180 * 0.65);
      const effBoost = 0.70 + 1.15 * eff;
      const relBoost = 1.0 + clamp(f.relStrength120Bps / 220, -0.15, 0.45);
      const breadthBoost = 0.88 + 0.32 * Math.max(regime.breadthUp, regime.breadthSlowUp);
      const expectedEdge = multiHorizonMom * effBoost * relBoost * breadthBoost;
      const netEdge = expectedEdge - totalCostHurdle;
      if (netEdge > 18) {
        trendScore = netEdge;
      }
    }
  }

  // --- Path B: Confirmed V-Recovery / Flash-Dip Reversal ---
  let reboundScore = 0;
  const cleanSelloffStructure =
    symLosses === 0 &&
    f.emaCrosses240 <= 3 &&
    f.flipRate240 <= 0.45;
  const deepPriorDrop =
    Math.min(f.drawdownFromHigh180Bps, f.drawdownFromHigh240Bps) <= -120 &&
    f.reboundFromLow180Bps >= 75;
  const confirmedTurn =
    f.ema15 > f.ema45 &&
    f.price > f.ema15 &&
    f.ret30Bps >= 40 &&
    f.ret60Bps >= 18 &&
    f.er45 >= 0.30;
  const marketStabilizing = regime.mktRet60Bps > -50 || f.relStrength60Bps >= 65;

  if (cleanSelloffStructure && deepPriorDrop && confirmedTurn && marketStabilizing) {
    const rawEdge = (f.ret30Bps * 0.80 + f.reboundFromLow180Bps * 0.32) * (0.75 + f.er45);
    const netEdge = rawEdge - (totalCostHurdle + 10);
    if (netEdge > 24) {
      reboundScore = netEdge;
    }
  }

  if (trendScore >= reboundScore && trendScore > 0) {
    return { score: trendScore, mode: 'trend' };
  }
  if (reboundScore > 0) {
    return { score: reboundScore, mode: 'rebound' };
  }
  return { score: 0, mode: 'trend' };
}

export function evaluateUniverseSignals(
  features: Map<string, SymbolFeatures>,
  regime: MarketRegime,
  tracked: Map<string, TrackedPosition>,
  risk: RiskState,
  scoredBar: number,
  cfg: StrategyConfig,
  drawdownFrac: number,
): Map<string, SignalDecision> {
  const decisions = new Map<string, SignalDecision>();
  const symbolList = [...features.keys()].sort();

  // Circuit breaker: flatten all risk if portfolio drawdown exceeds threshold
  if (drawdownFrac >= cfg.ddCircuitBreakerLevel) {
    for (const sym of symbolList) {
      const pos = tracked.get(sym);
      const isHeldRisk = pos !== undefined && !pos.isPacer;
      decisions.set(sym, {
        symbol: sym,
        score: 0,
        targetWeightBps: 0,
        targetSlices: 2,
        mode: 'trend',
        exitUrgency: isHeldRisk ? 'urgent' : 'none',
        exitReason: isHeldRisk ? 'portfolio_dd_breaker' : '',
      });
    }
    return decisions;
  }

  let baseMaxWeight = cfg.maxWeightBps;
  let effectiveMaxPositions = cfg.maxActivePositions;
  if (drawdownFrac >= cfg.ddThrottleLevel) {
    baseMaxWeight = Math.floor(baseMaxWeight * 0.55);
  }
  if (risk.consecutiveLosses >= 2) {
    baseMaxWeight = Math.floor(baseMaxWeight * 0.55);
    effectiveMaxPositions = 1;
  }

  // Rolling activity & whipsaw circuit breaker
  let entriesLast180 = 0;
  for (const b of risk.entryBarsHistory) {
    if (scoredBar - b <= 180) entriesLast180++;
  }
  const zeroWinChopHalt = risk.totalLosses >= 3 && risk.totalWins === 0;
  const whipsawPaused = scoredBar < risk.whipsawPauseUntilBar;
  const portfolioEntryHalted =
    risk.totalConvictionEntries >= cfg.maxEntriesTotal ||
    entriesLast180 >= cfg.maxEntriesPerWindow180 ||
    zeroWinChopHalt ||
    whipsawPaused;

  // Step 1: Evaluate held positions FIRST
  let keptHeldCount = 0;
  const newCandidates: {
    symbol: string;
    score: number;
    mode: 'trend' | 'rebound';
    targetWeightBps: number;
    targetSlices: number;
  }[] = [];

  for (const sym of symbolList) {
    const f = features.get(sym)!;
    const pos = tracked.get(sym);
    const isHeldRisk = pos !== undefined && !pos.isPacer;

    if (isHeldRisk) {
      const ex = evaluateExit(f, regime, pos, scoredBar, cfg);
      if (ex.urgency !== 'none') {
        decisions.set(sym, {
          symbol: sym,
          score: 0,
          targetWeightBps: 0,
          targetSlices: pos.lockedSlices,
          mode: pos.entryMode === 'rebound' ? 'rebound' : 'trend',
          exitUrgency: ex.urgency,
          exitReason: ex.reason,
        });
      } else {
        keptHeldCount++;
        const inScaleIn = !pos.scaleInDone && (scoredBar - pos.entryBar) <= cfg.scaleInWindowBars;
        decisions.set(sym, {
          symbol: sym,
          score: 100,
          targetWeightBps: inScaleIn ? Math.min(baseMaxWeight, pos.lockedTargetWeightBps) : 0,
          targetSlices: pos.lockedSlices,
          mode: pos.entryMode === 'rebound' ? 'rebound' : 'trend',
          exitUrgency: 'none',
          exitReason: '',
        });
      }
      continue;
    }

    const inCooldown = (risk.cooldownUntilBar.get(sym) ?? -1) > scoredBar;
    const symEntries = risk.symbolEntries.get(sym) ?? 0;
    const symLosses = risk.symbolLosses.get(sym) ?? 0;
    const symCapped = symEntries >= cfg.maxEntriesPerSymbol;
    const tooLateForNewEntry = scoredBar >= cfg.expectedWindowBars - 80;

    if (
      portfolioEntryHalted ||
      f.barCount < cfg.minHistoryBars ||
      inCooldown ||
      symCapped ||
      tooLateForNewEntry ||
      !f.fresh
    ) {
      decisions.set(sym, {
        symbol: sym,
        score: 0,
        targetWeightBps: 0,
        targetSlices: 3,
        mode: 'trend',
        exitUrgency: 'none',
        exitReason: '',
      });
      continue;
    }

    const sizing = planSizingAndCost(f, baseMaxWeight, risk);
    const cand = scoreEntryCandidate(f, regime, sizing.rtCostBps, symLosses, risk.consecutiveLosses);
    if (cand.score > 0) {
      newCandidates.push({
        symbol: sym,
        score: cand.score,
        mode: cand.mode,
        targetWeightBps: sizing.targetWeightBps,
        targetSlices: sizing.targetSlices,
      });
    } else {
      decisions.set(sym, {
        symbol: sym,
        score: 0,
        targetWeightBps: 0,
        targetSlices: sizing.targetSlices,
        mode: 'trend',
        exitUrgency: 'none',
        exitReason: '',
      });
    }
  }

  // Step 2: Fill only FREE conviction slots
  const freeSlots = Math.max(0, effectiveMaxPositions - keptHeldCount);
  const remainingTotalBudget = Math.max(0, cfg.maxEntriesTotal - risk.totalConvictionEntries);
  const remainingWindowBudget = Math.max(0, cfg.maxEntriesPerWindow180 - entriesLast180);
  const allowedNew = Math.min(freeSlots, remainingTotalBudget, remainingWindowBudget);

  newCandidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));
  const chosen = newCandidates.slice(0, allowedNew);
  const chosenSet = new Set(chosen.map((c) => c.symbol));

  for (const c of newCandidates) {
    if (!chosenSet.has(c.symbol)) {
      decisions.set(c.symbol, {
        symbol: c.symbol,
        score: 0,
        targetWeightBps: 0,
        targetSlices: c.targetSlices,
        mode: c.mode,
        exitUrgency: 'none',
        exitReason: '',
      });
    }
  }

  for (const c of chosen) {
    const convFrac = clamp(0.88 + (c.score - 18) / 140, 0.88, 1.0);
    const targetWeightBps = Math.floor(c.targetWeightBps * convFrac);
    decisions.set(c.symbol, {
      symbol: c.symbol,
      score: c.score,
      targetWeightBps,
      targetSlices: c.targetSlices,
      mode: c.mode,
      exitUrgency: 'none',
      exitReason: '',
    });
  }

  return decisions;
}
