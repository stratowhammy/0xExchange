import { clamp, roundToStep } from './precision.mjs';

const BOND_SERIES_CONFIG = [
  {
    seriesCode: 'TB-3M',
    seriesName: '3-Month Treasury Bill',
    tenorLabel: '3M',
    tenorYears: 0.25,
    maturityMs: 5 * 60_000,
    durationYears: 0.25,
    curveKey: '3M',
    minPrincipalDelta: 100,
    description: 'Ultra-short liquidity bill tracking the Central Bank overnight policy rate (+5 bps).'
  },
  {
    seriesCode: 'TB-1Y',
    seriesName: '1-Year Treasury Note',
    tenorLabel: '1Y',
    tenorYears: 1.0,
    maturityMs: 10 * 60_000,
    durationYears: 0.95,
    curveKey: '1Y',
    minPrincipalDelta: 100,
    description: 'Short-term sovereign note priced off the 3M–2Y money-market curve.'
  },
  {
    seriesCode: 'TB-2Y',
    seriesName: '2-Year Treasury Note',
    tenorLabel: '2Y',
    tenorYears: 2.0,
    maturityMs: 15 * 60_000,
    durationYears: 1.85,
    curveKey: '2Y',
    minPrincipalDelta: 100,
    description: 'Policy-sensitive 2-Year benchmark note reflecting MPC rate expectations and guidance credibility.'
  },
  {
    seriesCode: 'TB-5Y',
    seriesName: '5-Year Treasury Bond',
    tenorLabel: '5Y',
    tenorYears: 5.0,
    maturityMs: 25 * 60_000,
    durationYears: 4.30,
    curveKey: '5Y',
    minPrincipalDelta: 100,
    description: 'Intermediate sovereign bond balancing policy rates against medium-term inflation expectations.'
  },
  {
    seriesCode: 'TB-10Y',
    seriesName: '10-Year Benchmark Treasury Bond',
    tenorLabel: '10Y',
    tenorYears: 10.0,
    maturityMs: 40 * 60_000,
    durationYears: 7.80,
    curveKey: '10Y',
    minPrincipalDelta: 100,
    description: 'Flagship long-duration sovereign bond sensitive to term premia, QT/QE, and long-run growth.'
  }
];

function normalizeSeriesCode(code) {
  const clean = String(code || '').trim().toUpperCase();
  return clean.startsWith('DTB-') ? `TB-${clean.slice(4)}` : clean;
}

function computeCurveFromRate(policyRate, y2y = null, y10y = null) {
  const r = Number(policyRate ?? 4.25);
  const c3m = Math.max(0.10, Number((r + 0.05).toFixed(2)));
  const c2y = Math.max(0.20, Number((y2y ?? (r + 0.30)).toFixed(2)));
  const c10y = Math.max(0.30, Number((y10y ?? (r + 0.15)).toFixed(2)));
  const c1y = Math.max(0.15, Number(((c3m + c2y) / 2).toFixed(2)));
  const c5y = Math.max(0.25, Number(((c2y + c10y) / 2 + 0.02).toFixed(2)));
  const c30y = Math.max(0.35, Number((c10y + 0.25).toFixed(2)));
  return { '3M': c3m, '1Y': c1y, '2Y': c2y, '5Y': c5y, '10Y': c10y, '30Y': c30y };
}

export const CENTRAL_BANK_BOT_MODES = ['HAWKISH', 'MODERATE', 'DOVISH'];

export class TreasuryBondManager {
  constructor(exchange, { deltaCbUrl = null, internalSecret = null } = {}) {
    this.exchange = exchange;
    this.store = exchange.store;
    this.deltaCbUrl = (deltaCbUrl || process.env.DELTA_CB_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
    this.internalSecret = internalSecret;
    this._ensureInitialPolicy();
  }

  _deltaCbHeaders(extra = {}) {
    const headers = { ...extra };
    if (this.internalSecret) {
      headers['x-internal-cb-secret'] = this.internalSecret;
    }
    return headers;
  }

  getBorrowRates(policy = null) {
    const p = policy || this._ensureInitialPolicy();
    const inflationCpi = Number(p.inflationCpi ?? 3.4);
    const policyRate = Number(p.policyRate ?? 4.25);
    // Inflation directly sets borrowing rates on the exchange
    const longBorrowRatePct = Number(clamp(inflationCpi * 1.4 + 2.0, 2.0, 28.0).toFixed(2));
    const shortBorrowRatePct = Number(clamp(inflationCpi * 1.6 + 2.5, 2.5, 32.0).toFixed(2));
    return {
      inflationCpi,
      policyRate,
      longBorrowRatePct,
      shortBorrowRatePct
    };
  }

  getAutopilotConfig() {
    const raw = this.store.getSetting('cb_autopilot', null);
    const defaults = {
      enabled: false,
      mode: 'MODERATE',
      baseIntervalMs: 180_000,
      lastStepAt: null,
      stepCount: 0,
      lastActionSummary: null,
      qtQeStance: 'NEUTRAL'
    };
    if (!raw) return defaults;
    try {
      return { ...defaults, ...JSON.parse(raw) };
    } catch {
      return defaults;
    }
  }

  setAutopilotConfig({ enabled = null, mode = null, baseIntervalMs = null } = {}) {
    const current = this.getAutopilotConfig();
    if (enabled !== null && enabled !== undefined) {
      current.enabled = Boolean(enabled);
    }
    if (mode !== null && mode !== undefined) {
      const m = String(mode).trim().toUpperCase();
      if (!CENTRAL_BANK_BOT_MODES.includes(m)) {
        throw new Error(`Invalid Central Bank bot mode "${mode}". Allowed: ${CENTRAL_BANK_BOT_MODES.join(', ')}`);
      }
      current.mode = m;
    }
    if (baseIntervalMs !== null && baseIntervalMs !== undefined) {
      const n = Number(baseIntervalMs);
      if (Number.isFinite(n) && n >= 5000) current.baseIntervalMs = Math.round(n);
    }
    this.store.setSetting('cb_autopilot', JSON.stringify(current));
    this.exchange._emit('central_bank', { policy: this.getPolicyState(), autopilot: current });
    return current;
  }

  /**
   * Executes one policy step for the Central Bank autopilot bot:
   * - HAWKISH: Crush inflation at all costs (aggressive hikes + strong QT).
   * - MODERATE: Gradually lower inflation with balanced QT and measured rate adjustments.
   * - DOVISH: Prioritize market & GDP growth at the cost of rising inflation (rate cuts + QE).
   */
  runAutopilotStep({ now = Date.now(), propagateToMarkets = true } = {}) {
    const cfg = this.getAutopilotConfig();
    const prev = this._ensureInitialPolicy();
    const mode = cfg.mode || 'MODERATE';

    const taylorTarget =
      2.0 +
      prev.inflationCpi +
      0.5 * (prev.inflationCpi - 2.0) +
      0.4 * (prev.gdpGrowth - 2.3) -
      0.5 * Math.max(0, prev.unemploymentRate - 4.5);

    let rateDeltaBps = 0;
    let inflationShift = 0;
    let gdpShift = 0;
    let unempShift = 0;
    let credShift = 0;
    let fxShift = 0;
    let qtQeLabel = 'Hold Balance Sheet';
    let equityPulsePct = 0;
    let nextPolicyRate;

    if (mode === 'HAWKISH') {
      const hawkTarget = clamp(taylorTarget + 2.25 + Math.max(0, (prev.inflationCpi - 2.5) * 0.75), 4.5, 12.0);
      if (prev.inflationCpi > 3.5) {
        rateDeltaBps = 75;
        inflationShift = -0.55;
        gdpShift = -0.30 + 0.08 * (1.0 - prev.gdpGrowth);
        unempShift = 0.15 + 0.06 * (5.8 - prev.unemploymentRate);
        qtQeLabel = 'Aggressive QT (-Δ200B)';
        equityPulsePct = -1.4;
      } else if (prev.inflationCpi > 2.2) {
        rateDeltaBps = 50;
        inflationShift = -0.38;
        gdpShift = -0.18 + 0.08 * (1.2 - prev.gdpGrowth);
        unempShift = 0.09 + 0.06 * (5.5 - prev.unemploymentRate);
        qtQeLabel = 'Strong QT (-Δ140B)';
        equityPulsePct = -0.9;
      } else if (prev.policyRate < hawkTarget - 0.25) {
        rateDeltaBps = 25;
        inflationShift = -0.12;
        gdpShift = -0.06 + 0.08 * (1.6 - prev.gdpGrowth);
        unempShift = 0.03 + 0.06 * (5.0 - prev.unemploymentRate);
        qtQeLabel = 'Restrictive QT (-Δ90B)';
        equityPulsePct = -0.35;
      } else {
        rateDeltaBps = 0;
        inflationShift = -0.05;
        gdpShift = 0.08 * (1.8 - prev.gdpGrowth);
        unempShift = 0.06 * (4.8 - prev.unemploymentRate);
        qtQeLabel = 'Restrictive Hold + QT (-Δ60B)';
        equityPulsePct = -0.20;
      }
      credShift = 1.2;
      fxShift = 0.8;
      nextPolicyRate = clamp(Number((prev.policyRate + rateDeltaBps / 100).toFixed(2)), 0.25, 12.0);
    } else if (mode === 'MODERATE') {
      const modTarget = clamp(taylorTarget, 2.0, 6.25);
      const rateGap = modTarget - prev.policyRate;
      if (prev.policyRate > modTarget + 0.25) {
        rateDeltaBps = prev.policyRate - modTarget >= 0.75 ? -25 : -15;
        qtQeLabel = 'Normalizing Rate Cut · Balanced Runoff';
        equityPulsePct = 0.25;
      } else if (rateGap > 0.25 && prev.inflationCpi > 2.25) {
        rateDeltaBps = prev.inflationCpi > 3.2 ? 25 : 15;
        qtQeLabel = prev.inflationCpi > 3.2 ? 'Measured QT (-Δ75B)' : 'Gradual QT (-Δ40B)';
        equityPulsePct = prev.inflationCpi > 3.2 ? -0.30 : -0.15;
      } else if (prev.inflationCpi < 1.75 && prev.policyRate > 2.0) {
        rateDeltaBps = -15;
        qtQeLabel = 'Neutral Accommodative Hold';
        equityPulsePct = 0.25;
      } else {
        rateDeltaBps = 0;
        qtQeLabel = 'Balanced Hold (-Δ20B)';
        equityPulsePct = 0.05;
      }
      nextPolicyRate = clamp(Number((prev.policyRate + rateDeltaBps / 100).toFixed(2)), 0.25, 12.0);
      if (rateDeltaBps > 0) {
        nextPolicyRate = Math.min(6.25, nextPolicyRate);
      }
      const realRateGap = (nextPolicyRate - prev.inflationCpi) - 2.0;
      inflationShift = clamp(-0.08 * realRateGap - 0.14 * (prev.inflationCpi - 2.0), -0.28, 0.18);
      gdpShift = clamp(-0.06 * realRateGap + 0.14 * (2.3 - prev.gdpGrowth), -0.25, 0.25);
      unempShift = clamp(0.04 * realRateGap + 0.14 * (4.2 - prev.unemploymentRate), -0.20, 0.20);
      credShift = 0.5;
      fxShift = 0.15;
    } else {
      // DOVISH — prioritize market growth at the cost of inflation
      rateDeltaBps = prev.policyRate > 1.25 ? -50 : prev.policyRate > 0.50 ? -25 : 0;
      inflationShift = 0.42;
      gdpShift = 0.25 + 0.08 * (4.2 - prev.gdpGrowth);
      unempShift = -0.10 + 0.06 * (3.2 - prev.unemploymentRate);
      credShift = -1.0;
      fxShift = -0.9;
      qtQeLabel = 'Expansionary QE (+Δ180B)';
      equityPulsePct = 1.45;
      nextPolicyRate = clamp(Number((prev.policyRate + rateDeltaBps / 100).toFixed(2)), 0.25, 12.0);
    }

    const aiIdx = this.exchange.getAiExchangeIndex();
    const idxDevPct = Number(aiIdx?.changeFromBasePct || 0);
    // Bake 0XAI Composite Index wealth-effect feedback into macro drift gently
    const idxCpiFeedback = clamp(idxDevPct * 0.004, -0.08, 0.08);
    const idxGdpFeedback = clamp(idxDevPct * 0.005, -0.10, 0.10);

    const actualDeltaBps = Math.round((nextPolicyRate - prev.policyRate) * 100);
    const nextInflation = clamp(Number((prev.inflationCpi + inflationShift + idxCpiFeedback).toFixed(2)), 0.40, 12.0);
    const nextGdp = clamp(Number((prev.gdpGrowth + gdpShift + idxGdpFeedback).toFixed(2)), -3.5, 7.5);
    const nextUnemp = clamp(Number((prev.unemploymentRate + unempShift).toFixed(2)), 2.2, 11.5);
    const nextCred = clamp(Number((prev.marketCredibility + credShift).toFixed(1)), 35, 99);
    const nextFx = clamp(Number((prev.currencyIndex + fxShift).toFixed(1)), 75, 130);

    const curve = computeCurveFromRate(
      nextPolicyRate,
      Number((nextPolicyRate + (mode === 'DOVISH' ? 0.45 : mode === 'HAWKISH' ? -0.10 : 0.20)).toFixed(2)),
      Number((nextPolicyRate + (mode === 'DOVISH' ? 0.70 : mode === 'HAWKISH' ? -0.25 : 0.15)).toFixed(2))
    );

    const summary = `${mode} Policy Action: Rate ${nextPolicyRate.toFixed(2)}% (${actualDeltaBps >= 0 ? '+' : ''}${actualDeltaBps} bps), ${qtQeLabel}, CPI ${nextInflation.toFixed(2)}%`;

    const result = this.applyCentralBankUpdate(
      {
        policyRate: nextPolicyRate,
        rateDeltaBps: actualDeltaBps,
        yieldCurve: curve,
        inflationCpi: nextInflation,
        gdpGrowth: nextGdp,
        unemploymentRate: nextUnemp,
        taylorRule: Number(clamp(taylorTarget, 0.25, 12.0).toFixed(2)),
        marketCredibility: nextCred,
        currencyIndex: nextFx,
        statement: summary,
        botMode: mode,
        qtQeLabel,
        updatedAt: now
      },
      { propagateToMarkets, source: 'autopilot' }
    );

    // Apply growth/liquidity equity impulse for Dovish/Hawkish stances
    if (propagateToMarkets && Math.abs(equityPulsePct) >= 0.2) {
      for (const sym of ['VRTX', 'OMNI', 'MGLM', 'KINT']) {
        if (this.exchange.assets.has(sym)) {
          this.exchange._applyRealBookShock(sym, equityPulsePct, now);
        }
      }
    }

    cfg.lastStepAt = now;
    cfg.stepCount = Number(cfg.stepCount || 0) + 1;
    cfg.lastActionSummary = summary;
    cfg.qtQeStance = qtQeLabel;
    this.store.setSetting('cb_autopilot', JSON.stringify(cfg));

    // Mirror autopilot rate & macro updates to DeltaCB so Central Bank panel & market stay in sync
    this.pushPolicyToDeltaCb(result.policy, {
      rateDeltaBps: actualDeltaBps,
      statement: summary,
      botMode: mode,
      qtQeLabel
    }).catch(() => {});

    return {
      autopilot: cfg,
      ...result
    };
  }

  _ensureInitialPolicy() {
    const existing = this.store.getCentralBankState();
    if (existing) return existing;

    const curve = computeCurveFromRate(4.25, 4.55, 4.40);
    const initial = {
      policyRate: 4.25,
      yieldCurve: curve,
      inflationCpi: 3.40,
      gdpGrowth: 2.30,
      unemploymentRate: 4.10,
      taylorRule: 4.50,
      marketCredibility: 78.0,
      currencyIndex: 102.4,
      source: 'default_seed',
      revision: 1,
      updatedAt: Date.now(),
      stateJson: {
        chairName: 'Helena Vance',
        calendar: { year: 1, month: 1, quarter: 1, monthInQuarter: 1 },
        economicState: {
          interest_rate: 4.25,
          inflation_cpi: 3.40,
          gdp_growth: 2.30,
          unemployment_rate: 4.10,
          bond_yield_2y: 4.55,
          bond_yield_10y: 4.40,
          bank_lending_rate: 6.85,
          market_credibility: 78.0,
          currency_index: 102.4
        }
      }
    };
    this.store.upsertCentralBankState(initial);
    return initial;
  }

  getMonetarySupplyMetrics(now = Date.now()) {
    const allBalances = this.store.getAllBalances();
    const fiatSym = this.exchange.fiat.symbol;
    const accounts = this.store.getAccounts().filter((a) => a.role === 'STUDENT');
    const studentIds = new Set(accounts.map((a) => a.id));

    let userAvailableDelta = 0;
    let userLockedDelta = 0;
    for (const b of allBalances) {
      if (b.currency === fiatSym && studentIds.has(b.accountId)) {
        userAvailableDelta += b.available;
        userLockedDelta += b.locked;
      }
    }
    const userCirculatingDelta = roundToStep(userAvailableDelta + userLockedDelta, 0.01);

    // Algorithmic estimate of Market-Maker & Taker working Δ liquidity in circulation:
    // 1.25x total resting order-book depth (bid + ask notional across all 24 markets, including 25% clearing reserve)
    // + 0.35x 24h exchange settlement turnover (intraday velocity float between makers & takers)
    let orderBookLiquidityDelta = 0;
    for (const [sym, book] of this.exchange.books.entries()) {
      for (const o of book.bids) orderBookLiquidityDelta += o.remaining * o.price;
      for (const o of book.asks) orderBookLiquidityDelta += o.remaining * o.price;
    }
    orderBookLiquidityDelta = roundToStep(orderBookLiquidityDelta, 0.01);

    const overview = this.exchange.getOverview();
    const settlementVelocityFloatDelta = roundToStep(Number(overview.totalVolumeDelta || 0) * 0.35, 0.01);
    const marketMakerFloatDelta = roundToStep(orderBookLiquidityDelta * 1.25 + settlementVelocityFloatDelta, 0.01);

    // Debt transacted in Δ: Sovereign Treasury Bonds + Private Margin/Short Credit
    const allBonds = this.store.getAllTreasuryBonds().map((b) => this.valuateBond(b, now));
    const activeBonds = allBonds.filter((b) => b.status === 'ACTIVE');
    const activeSovereignDebtDelta = roundToStep(
      activeBonds.reduce((s, b) => s + Number(b.principalDelta || 0) + Number(b.accruedInterestDelta || 0), 0),
      0.01
    );
    const cumulativeSovereignDebtIssuedDelta = roundToStep(
      allBonds.reduce((s, b) => s + Number(b.principalDelta || 0), 0),
      0.01
    );

    const allMarginRows = this.store.db.prepare('SELECT * FROM margin_positions').all().map((r) => this.store._mapMarginRow(r));
    const openMargins = allMarginRows.filter((p) => p.status === 'OPEN');
    const activeMarginDebtDelta = roundToStep(
      openMargins.reduce((s, p) => {
        const val = this.exchange.margin ? this.exchange.margin.valuatePosition(p, now) : p;
        return s + Number(p.borrowedDelta || 0) + Number(val.accruedInterestDelta || 0);
      }, 0),
      0.01
    );
    const cumulativeMarginDebtIssuedDelta = roundToStep(
      allMarginRows.reduce((s, p) => s + Number(p.borrowedDelta || 0), 0),
      0.01
    );

    const activeEconomyDebtDelta = roundToStep(activeSovereignDebtDelta + activeMarginDebtDelta, 0.01);
    const totalDebtTransactedDelta = roundToStep(
      cumulativeSovereignDebtIssuedDelta + cumulativeMarginDebtIssuedDelta,
      0.01
    );

    const estimatedTotalDeltaInCirculation = roundToStep(
      userCirculatingDelta + marketMakerFloatDelta + activeSovereignDebtDelta + activeMarginDebtDelta,
      0.01
    );

    return {
      estimatedTotalDeltaInCirculation,
      userCirculatingDelta,
      userAvailableDelta: roundToStep(userAvailableDelta, 0.01),
      userLockedDelta: roundToStep(userLockedDelta, 0.01),
      marketMakerFloatDelta,
      orderBookLiquidityDelta,
      settlementVelocityFloatDelta,
      activeSovereignDebtDelta,
      cumulativeSovereignDebtIssuedDelta,
      activeMarginDebtDelta,
      cumulativeMarginDebtIssuedDelta,
      activeEconomyDebtDelta,
      totalDebtTransactedDelta,
      openMarginPositionCount: openMargins.length,
      algorithmFormula:
        'User Cash (Δ) + Maker/Taker Working Float (1.25× 24-market order-book depth + 0.35× 24h turnover) + Active Sovereign Bonds + Active Margin Credit'
    };
  }

  getPolicyState() {
    const row = this._ensureInitialPolicy();
    return {
      ...row,
      deltaCbUrl: this.deltaCbUrl,
      borrowRates: this.getBorrowRates(row),
      autopilot: this.getAutopilotConfig(),
      aiIndex: this.exchange.getAiExchangeIndex(),
      monetarySupply: this.getMonetarySupplyMetrics(),
      offerings: this.getOfferings()
    };
  }

  getOfferings() {
    const row = this._ensureInitialPolicy();
    const curve = row.yieldCurve || computeCurveFromRate(row.policyRate);
    return BOND_SERIES_CONFIG.map((cfg) => {
      const annualRatePct = Number((curve[cfg.curveKey] ?? row.policyRate).toFixed(2));
      return {
        seriesCode: cfg.seriesCode,
        seriesName: cfg.seriesName,
        tenorLabel: cfg.tenorLabel,
        tenorYears: cfg.tenorYears,
        maturityMs: cfg.maturityMs,
        durationYears: cfg.durationYears,
        annualRatePct,
        spreadVsPolicyBps: Math.round((annualRatePct - row.policyRate) * 100),
        minPrincipalDelta: cfg.minPrincipalDelta,
        description: cfg.description
      };
    });
  }

  applyCentralBankUpdate(payload, { propagateToMarkets = true, source = 'delta_cb' } = {}) {
    const prev = this._ensureInitialPolicy();
    const econ = payload.economicState || payload.economic_state || {};
    const nextPolicyRate = Number(
      payload.policyRate ?? payload.interest_rate ?? econ.interest_rate ?? prev.policyRate
    );
    const nextCurve = payload.yieldCurve || computeCurveFromRate(
      nextPolicyRate,
      econ.bond_yield_2y ?? payload.yield2y,
      econ.bond_yield_10y ?? payload.yield10y
    );

    const deltaBps = payload.rateDeltaBps !== undefined
      ? Number(payload.rateDeltaBps)
      : Math.round((nextPolicyRate - prev.policyRate) * 100);

    const nextState = {
      policyRate: Number(nextPolicyRate.toFixed(2)),
      yieldCurve: nextCurve,
      inflationCpi: Number((econ.inflation_cpi ?? payload.inflationCpi ?? prev.inflationCpi).toFixed(2)),
      gdpGrowth: Number((econ.gdp_growth ?? payload.gdpGrowth ?? prev.gdpGrowth).toFixed(2)),
      unemploymentRate: Number((econ.unemployment_rate ?? payload.unemploymentRate ?? prev.unemploymentRate).toFixed(2)),
      taylorRule: Number((payload.taylorRule ?? prev.taylorRule).toFixed(2)),
      marketCredibility: Number((econ.market_credibility ?? payload.marketCredibility ?? prev.marketCredibility).toFixed(1)),
      currencyIndex: Number((econ.currency_index ?? payload.currencyIndex ?? prev.currencyIndex).toFixed(1)),
      source: payload.source || source,
      revision: Number(payload.revision ?? prev.revision + 1),
      updatedAt: payload.updatedAt ? Number(payload.updatedAt) : Date.now(),
      stateJson: payload
    };

    this.store.upsertCentralBankState(nextState);

    const inflationDelta = Number((nextState.inflationCpi - prev.inflationCpi).toFixed(2));
    const borrowRates = this.getBorrowRates(nextState);

    const headline = payload.statement
      ? `Central Bank: ${payload.statement}`
      : deltaBps !== 0
        ? `Central Bank set policy rate to ${nextState.policyRate.toFixed(2)}% (${deltaBps >= 0 ? '+' : ''}${deltaBps} bps), CPI ${nextState.inflationCpi.toFixed(2)}%`
        : `Central Bank macro update synced (Policy ${nextState.policyRate.toFixed(2)}%, CPI ${nextState.inflationCpi.toFixed(2)}%, 10Y ${nextCurve['10Y'].toFixed(2)}%)`;

    const evt = this.store.insertEvent({
      eventType: 'CENTRAL_BANK',
      symbol: null,
      headline,
      details: {
        policyRate: nextState.policyRate,
        rateDeltaBps: deltaBps,
        inflationCpi: nextState.inflationCpi,
        inflationDelta,
        borrowRates,
        yieldCurve: nextCurve,
        statement: payload.statement || ''
      },
      timestamp: Date.now()
    });

    // Macro transmission to rate-sensitive securities and inflation-correlated assets
    const marketReactions = [];
    if (propagateToMarkets && Math.abs(deltaBps) >= 25) {
      const rateSensitive = [
        { symbol: 'VRTX', beta: -0.010 },
        { symbol: 'MGLM', beta: -0.015 },
        { symbol: 'HELI', beta: -0.009 }
      ];
      for (const item of rateSensitive) {
        const pctDelta = clamp(Number((deltaBps * item.beta).toFixed(2)), -3.5, 3.5);
        if (Math.abs(pctDelta) >= 0.20 && this.exchange.assets.has(item.symbol)) {
          const res = this.exchange._applyRealBookShock(item.symbol, pctDelta, Date.now());
          if (Math.abs(res.pctMove) > 0) {
            marketReactions.push({ symbol: item.symbol, driver: 'policy_rate', ...res });
          }
        }
      }
    }

    // Positive corollary effect of inflation on OHM, ZTA, NRG (energy), and CMP (compute)
    if (propagateToMarkets && Math.abs(inflationDelta) >= 0.05) {
      const inflationCorrelated = [
        { symbol: 'OHM', multiplier: 2.4 },
        { symbol: 'ZTA', multiplier: 2.0 },
        { symbol: 'NRG', multiplier: 2.2 },
        { symbol: 'CMP', multiplier: 2.1 }
      ];
      for (const item of inflationCorrelated) {
        const pctDelta = clamp(Number((inflationDelta * item.multiplier).toFixed(2)), -4.0, 4.0);
        if (Math.abs(pctDelta) >= 0.15 && this.exchange.assets.has(item.symbol)) {
          const res = this.exchange._applyRealBookShock(item.symbol, pctDelta, Date.now());
          if (Math.abs(res.pctMove) > 0) {
            marketReactions.push({ symbol: item.symbol, driver: 'inflation', ...res });
          }
        }
      }
    }

    const fullPolicy = this.getPolicyState();
    this.recordMonetarySupplySnapshot(Date.now());
    this.exchange._emit('central_bank', { policy: fullPolicy, event: evt, marketReactions });
    this.exchange._emit('bonds', { policyRate: fullPolicy.policyRate, offerings: fullPolicy.offerings });

    return { policy: fullPolicy, rateDeltaBps: deltaBps, inflationDelta, borrowRates, marketReactions };
  }

  recordMonetarySupplySnapshot(now = Date.now()) {
    const ms = this.getMonetarySupplyMetrics(now);
    const aiIdx = this.exchange.getAiExchangeIndex();
    const policy = this._ensureInitialPolicy();
    const id = this.store.insertMonetarySupplySnapshot({
      timestamp: now,
      estimatedTotalDeltaInCirculation: ms.estimatedTotalDeltaInCirculation,
      userCirculatingDelta: ms.userCirculatingDelta,
      marketMakerFloatDelta: ms.marketMakerFloatDelta,
      totalDebtTransactedDelta: ms.totalDebtTransactedDelta,
      activeEconomyDebtDelta: ms.activeEconomyDebtDelta,
      aiIndexValue: aiIdx.indexValue,
      policyRate: policy.policyRate,
      inflationCpi: policy.inflationCpi
    });
    return { id, timestamp: now, ...ms, aiIndexValue: aiIdx.indexValue };
  }

  buyBond({ accountId = 'alice', seriesCode, principalDelta, timestamp = Date.now() }) {
    const account = this.store.getAccount(accountId);
    if (!account) {
      throw new Error(`Unknown account: ${accountId}`);
    }
    const cleanSeries = normalizeSeriesCode(seriesCode);
    const offerings = this.getOfferings();
    const offering = offerings.find((o) => o.seriesCode === cleanSeries);
    if (!offering) {
      throw new Error(`Unknown Treasury Bond series: ${seriesCode}`);
    }

    const principal = roundToStep(Number(principalDelta), 0.01);
    if (!Number.isFinite(principal) || principal < offering.minPrincipalDelta) {
      throw new Error(`Principal must be at least Δ${offering.minPrincipalDelta}`);
    }

    const fiatSym = this.exchange.fiat.symbol;
    const cashBal = this.exchange._getBalance(accountId, fiatSym);
    if (cashBal.available < principal - 1e-6) {
      throw new Error(`Insufficient ${fiatSym} balance: need ${principal.toFixed(2)}, available ${cashBal.available.toFixed(2)}`);
    }

    // Debit trader's cash Δ
    this.store.setBalance(
      accountId,
      fiatSym,
      roundToStep(cashBal.available - principal, 0.01),
      cashBal.locked
    );

    const bondId = `TB-${timestamp}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    const bond = {
      bondId,
      accountId,
      seriesCode: offering.seriesCode,
      seriesName: offering.seriesName,
      principalDelta: principal,
      annualRatePct: offering.annualRatePct,
      tenorYears: offering.tenorYears,
      durationYears: offering.durationYears,
      maturityMs: offering.maturityMs,
      purchasedAt: timestamp,
      maturesAt: timestamp + offering.maturityMs,
      accruedInterestDelta: 0,
      paidInterestDelta: 0,
      settlementDelta: null,
      status: 'ACTIVE',
      redeemedAt: null
    };

    this.store.insertTreasuryBond(bond);
    this.store.insertBondTransaction({
      bondId,
      accountId,
      txType: 'BUY',
      seriesCode: offering.seriesCode,
      amountDelta: principal,
      ratePct: offering.annualRatePct,
      details: { maturesAt: bond.maturesAt, tenorYears: offering.tenorYears },
      timestamp
    });

    this.store.insertEvent({
      eventType: 'BOND',
      symbol: offering.seriesCode,
      headline: `${account.displayName} purchased Δ${principal.toFixed(2)} of ${offering.seriesCode} @ ${offering.annualRatePct.toFixed(2)}% APY`,
      details: bond,
      timestamp
    });

    const valued = this.valuateBond(bond, timestamp);
    this.recordMonetarySupplySnapshot(timestamp);
    this.exchange._emit('bonds', { action: 'BUY', accountId, bond: valued });

    // Non-blocking notification to Central Bank
    this._notifyDeltaCbBondEvent('BOND_PURCHASE', { ...valued, displayName: account.displayName }).catch(() => {});

    return valued;
  }

  valuateBond(bond, now = Date.now()) {
    const offerings = this.getOfferings();
    const currentOffering = offerings.find((o) => o.seriesCode === bond.seriesCode);
    const currentMarketRatePct = currentOffering ? currentOffering.annualRatePct : bond.annualRatePct;

    if (bond.status !== 'ACTIVE') {
      return {
        ...bond,
        currentMarketRatePct,
        progress: 1,
        matured: bond.status === 'MATURED',
        accruedInterestDelta: Number(bond.paidInterestDelta ?? bond.accruedInterestDelta ?? 0),
        marketPrincipalDelta: Number(bond.principalDelta),
        marketValueDelta: Number(bond.settlementDelta ?? bond.principalDelta)
      };
    }

    const totalMs = Math.max(1, bond.maturesAt - bond.purchasedAt);
    const elapsedMs = Math.max(0, Math.min(totalMs, now - bond.purchasedAt));
    const progress = elapsedMs / totalMs;
    const matured = now >= bond.maturesAt;

    const fullTermInterest = roundToStep(
      bond.principalDelta * (bond.annualRatePct / 100) * bond.tenorYears,
      0.01
    );
    const accruedInterestDelta = roundToStep(fullTermInterest * progress, 0.01);

    // Duration-adjusted secondary market pricing:
    // When Central Bank lowers yields below bond's locked coupon, bond principal trades at a premium;
    // when Central Bank raises yields above bond's locked coupon, bond principal trades at a discount.
    let marketPrincipalDelta = bond.principalDelta;
    if (!matured) {
      const rateDiffDecimal = (bond.annualRatePct - currentMarketRatePct) / 100;
      const remainingDuration = bond.durationYears * (1 - progress);
      const priceFactor = clamp(1 + rateDiffDecimal * remainingDuration, 0.80, 1.25);
      marketPrincipalDelta = roundToStep(bond.principalDelta * priceFactor, 0.01);
    }

    const marketValueDelta = roundToStep(marketPrincipalDelta + accruedInterestDelta, 0.01);

    return {
      ...bond,
      currentMarketRatePct,
      progress: Number(progress.toFixed(4)),
      matured,
      fullTermInterestDelta: fullTermInterest,
      accruedInterestDelta,
      marketPrincipalDelta,
      marketValueDelta
    };
  }

  redeemBond({ accountId = 'alice', bondId, now = Date.now() }) {
    const bond = this.store.getTreasuryBond(bondId);
    if (!bond) {
      throw new Error(`Unknown bond ID: ${bondId}`);
    }
    if (bond.accountId !== accountId && accountId !== 'TEACHER') {
      throw new Error(`Bond ${bondId} does not belong to account ${accountId}`);
    }
    if (bond.status !== 'ACTIVE') {
      throw new Error(`Bond ${bondId} is already ${bond.status}`);
    }

    const valuation = this.valuateBond(bond, now);
    const newStatus = valuation.matured ? 'MATURED' : 'REDEEMED_EARLY';
    const settlementDelta = valuation.marketValueDelta;
    const paidInterestDelta = valuation.accruedInterestDelta;

    const fiatSym = this.exchange.fiat.symbol;
    const bal = this.exchange._getBalance(bond.accountId, fiatSym);
    this.store.setBalance(
      bond.accountId,
      fiatSym,
      roundToStep(bal.available + settlementDelta, 0.01),
      bal.locked
    );

    const updated = {
      ...bond,
      status: newStatus,
      accruedInterestDelta: paidInterestDelta,
      paidInterestDelta,
      settlementDelta,
      redeemedAt: now
    };
    this.store.updateTreasuryBond(updated);
    this.store.insertBondTransaction({
      bondId,
      accountId: bond.accountId,
      txType: newStatus === 'MATURED' ? 'MATURE' : 'REDEEM',
      seriesCode: bond.seriesCode,
      amountDelta: settlementDelta,
      ratePct: bond.annualRatePct,
      details: {
        principalDelta: bond.principalDelta,
        marketPrincipalDelta: valuation.marketPrincipalDelta,
        paidInterestDelta
      },
      timestamp: now
    });

    const account = this.store.getAccount(bond.accountId);
    this.store.insertEvent({
      eventType: 'BOND',
      symbol: bond.seriesCode,
      headline: `${account?.displayName || bond.accountId} ${newStatus === 'MATURED' ? 'matured' : 'redeemed'} ${bond.seriesCode} for Δ${settlementDelta.toFixed(2)}`,
      details: updated,
      timestamp: now
    });

    this.exchange._emit('bonds', { action: newStatus, accountId: bond.accountId, bond: updated });
    this._notifyDeltaCbBondEvent(newStatus === 'MATURED' ? 'BOND_MATURED' : 'BOND_REDEEMED', {
      ...updated,
      displayName: account?.displayName || bond.accountId
    }).catch(() => {});

    return {
      bond: updated,
      settlementDelta,
      paidInterestDelta,
      marketPrincipalDelta: valuation.marketPrincipalDelta
    };
  }

  settleMaturedBonds(now = Date.now()) {
    const active = this.store.getActiveTreasuryBonds();
    const settled = [];
    for (const b of active) {
      if (now >= b.maturesAt) {
        settled.push(this.redeemBond({ accountId: b.accountId, bondId: b.bondId, now }));
      }
    }
    return settled;
  }

  fastForwardBonds({ accountId = null, bondId = null, advanceMs = 60 * 60_000 } = {}) {
    const now = Date.now();
    const active = this.store.getActiveTreasuryBonds().filter((b) => {
      if (bondId && b.bondId !== bondId) return false;
      if (accountId && b.accountId !== accountId) return false;
      return true;
    });
    for (const b of active) {
      const shiftedPurchased = b.purchasedAt - Number(advanceMs);
      const shiftedMatures = b.maturesAt - Number(advanceMs);
      this.store.shiftTreasuryBondTimers(b.bondId, shiftedPurchased, shiftedMatures);
    }
    return this.settleMaturedBonds(now);
  }

  getPortfolioBonds(accountId, now = Date.now()) {
    const rows = this.store.getTreasuryBondsByOwner(accountId);
    const valued = rows.map((b) => this.valuateBond(b, now));
    const active = valued.filter((b) => b.status === 'ACTIVE');
    const bondsPrincipalDelta = roundToStep(active.reduce((s, b) => s + b.principalDelta, 0), 0.01);
    const bondsAccruedInterestDelta = roundToStep(active.reduce((s, b) => s + b.accruedInterestDelta, 0), 0.01);
    const bondsValueDelta = roundToStep(active.reduce((s, b) => s + b.marketValueDelta, 0), 0.01);
    return {
      bonds: valued,
      activeBonds: active,
      bondsPrincipalDelta,
      bondsAccruedInterestDelta,
      bondsValueDelta
    };
  }

  getBondsSummary(now = Date.now()) {
    const allBalances = this.store.getAllBalances();
    const fiatSym = this.exchange.fiat.symbol;
    const accounts = this.store.getAccounts().filter((a) => a.role === 'STUDENT');
    const studentIds = new Set(accounts.map((a) => a.id));

    let circulatingDelta = 0;
    let lockedDelta = 0;
    for (const b of allBalances) {
      if (b.currency === fiatSym && studentIds.has(b.accountId)) {
        circulatingDelta += b.available;
        lockedDelta += b.locked;
      }
    }

    const allBonds = this.store.getAllTreasuryBonds().map((b) => {
      const acct = accounts.find((a) => a.id === b.accountId);
      const v = this.valuateBond(b, now);
      return {
        ...v,
        displayName: acct?.displayName || b.accountId
      };
    });
    const active = allBonds.filter((b) => b.status === 'ACTIVE');
    const activePrincipalDelta = roundToStep(active.reduce((s, b) => s + b.principalDelta, 0), 0.01);
    const activeAccruedInterestDelta = roundToStep(active.reduce((s, b) => s + b.accruedInterestDelta, 0), 0.01);

    const monetarySupply = this.getMonetarySupplyMetrics(now);
    const aiIndex = this.exchange.getAiExchangeIndex();

    return {
      circulatingDelta: roundToStep(circulatingDelta, 0.01),
      lockedDelta: roundToStep(lockedDelta, 0.01),
      traderCount: accounts.length,
      activeBondCount: active.length,
      totalBondCount: allBonds.length,
      activePrincipalDelta,
      activeAccruedInterestDelta,
      policyRate: this.getPolicyState().policyRate,
      aiIndex,
      monetarySupply,
      bonds: allBonds
    };
  }

  async _notifyDeltaCbBondEvent(eventType, bond) {
    const endpoint = `${this.deltaCbUrl}/api/v1/integrations/oxnet/bond-event`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      await fetch(endpoint, {
        method: 'POST',
        headers: this._deltaCbHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          eventType,
          bond,
          summary: this.getBondsSummary()
        }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async pushTelemetryToDeltaCb() {
    const overview = this.exchange.getOverview();
    const summary = this.getBondsSummary();
    const markets = overview.markets || [];
    const findPrice = (s) => markets.find((m) => m.symbol === s)?.currentPrice ?? null;
    const aiIndex = overview.aiIndex || this.exchange.getAiExchangeIndex();
    const borrowRates = this.getBorrowRates();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(`${this.deltaCbUrl}/api/v1/integrations/oxnet/telemetry`, {
        method: 'POST',
        headers: this._deltaCbHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          exchangeIndex: aiIndex.indexValue,
          aiIndex,
          borrowRates,
          monetarySupply: summary.monetarySupply,
          ohmPrice: findPrice('OHM'),
          ztaPrice: findPrice('ZTA'),
          nrgPrice: findPrice('NRG'),
          cmpPrice: findPrice('CMP'),
          totalVolumeDelta: overview.totalVolumeDelta,
          circulatingDelta: summary.circulatingDelta,
          lockedDelta: summary.lockedDelta,
          activeBondPrincipal: summary.activePrincipalDelta,
          traderCount: summary.traderCount
        }),
        signal: controller.signal
      });
      return { ok: res.ok, status: res.status };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      clearTimeout(timer);
    }
  }

  async pushPolicyToDeltaCb(policy = null, meta = {}) {
    const cur = policy || this.getPolicyState();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(`${this.deltaCbUrl}/api/v1/integrations/oxnet/policy-sync`, {
        method: 'POST',
        headers: this._deltaCbHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          policyRate: cur.policyRate,
          rateDeltaBps: meta.rateDeltaBps ?? 0,
          yieldCurve: cur.yieldCurve,
          inflationCpi: cur.inflationCpi,
          gdpGrowth: cur.gdpGrowth,
          unemploymentRate: cur.unemploymentRate,
          marketCredibility: cur.marketCredibility,
          currencyIndex: cur.currencyIndex,
          statement: meta.statement ?? cur.stateJson?.statement ?? '',
          botMode: meta.botMode ?? cur.stateJson?.botMode ?? null,
          qtQeLabel: meta.qtQeLabel ?? cur.stateJson?.qtQeLabel ?? null,
          updatedAt: cur.updatedAt || Date.now()
        }),
        signal: controller.signal
      });
      return { ok: res.ok, status: res.status };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      clearTimeout(timer);
    }
  }

  async syncFromDeltaCb({ propagateToMarkets = false, forcePull = false } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(`${this.deltaCbUrl}/api/v1/policy/current`, {
        headers: this._deltaCbHeaders(),
        signal: controller.signal
      });
      if (!res.ok) throw new Error(`Central Bank returned HTTP ${res.status}`);
      const policy = await res.json();
      const local = this._ensureInitialPolicy();
      const localTs = Number(local.updatedAt || 0);
      const remoteTs = Number(policy.policyUpdatedAt ?? policy.updatedAt ?? 0);

      // Never overwrite a newer local autopilot rate with stale DeltaCB state; push local forward instead
      if (!forcePull && local.source !== 'default_seed' && localTs > remoteTs + 500) {
        await this.pushPolicyToDeltaCb(this.getPolicyState(), {
          statement: local.stateJson?.statement || '',
          botMode: local.stateJson?.botMode || null,
          qtQeLabel: local.stateJson?.qtQeLabel || null
        });
        return { ok: true, direction: 'pushed_to_deltacb', policy: this.getPolicyState() };
      }

      if (
        !forcePull &&
        Math.abs(local.policyRate - Number(policy.policyRate)) < 0.001 &&
        Math.abs(localTs - remoteTs) <= 1000
      ) {
        return { ok: true, direction: 'in_sync', policy: this.getPolicyState() };
      }

      const applied = this.applyCentralBankUpdate(
        { ...policy, source: 'delta_cb', updatedAt: remoteTs || Date.now() },
        { propagateToMarkets }
      );
      return { ok: true, direction: 'pulled_from_deltacb', policy: applied.policy };
    } catch (err) {
      return { ok: false, error: err.message, policy: this.getPolicyState() };
    } finally {
      clearTimeout(timer);
    }
  }
}
