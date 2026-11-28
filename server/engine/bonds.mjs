import { clamp, roundToStep } from './precision.mjs';

const BOND_SERIES_CONFIG = [
  {
    seriesCode: 'DTB-3M',
    seriesName: '3-Month Delta T-Bill',
    tenorLabel: '3M',
    tenorYears: 0.25,
    maturityMs: 5 * 60_000,
    durationYears: 0.25,
    curveKey: '3M',
    minPrincipalDelta: 100,
    description: 'Ultra-short liquidity bill tracking the Central Bank of Delta overnight policy rate (+5 bps).'
  },
  {
    seriesCode: 'DTB-1Y',
    seriesName: '1-Year Delta T-Note',
    tenorLabel: '1Y',
    tenorYears: 1.0,
    maturityMs: 10 * 60_000,
    durationYears: 0.95,
    curveKey: '1Y',
    minPrincipalDelta: 100,
    description: 'Short-term sovereign note priced off the 3M–2Y Delta money-market curve.'
  },
  {
    seriesCode: 'DTB-2Y',
    seriesName: '2-Year Delta T-Note',
    tenorLabel: '2Y',
    tenorYears: 2.0,
    maturityMs: 15 * 60_000,
    durationYears: 1.85,
    curveKey: '2Y',
    minPrincipalDelta: 100,
    description: 'Policy-sensitive 2-Year benchmark note reflecting MPC rate expectations and guidance credibility.'
  },
  {
    seriesCode: 'DTB-5Y',
    seriesName: '5-Year Delta T-Bond',
    tenorLabel: '5Y',
    tenorYears: 5.0,
    maturityMs: 25 * 60_000,
    durationYears: 4.30,
    curveKey: '5Y',
    minPrincipalDelta: 100,
    description: 'Intermediate sovereign bond balancing policy rates against medium-term inflation expectations.'
  },
  {
    seriesCode: 'DTB-10Y',
    seriesName: '10-Year Delta Benchmark Bond',
    tenorLabel: '10Y',
    tenorYears: 10.0,
    maturityMs: 40 * 60_000,
    durationYears: 7.80,
    curveKey: '10Y',
    minPrincipalDelta: 100,
    description: 'Flagship long-duration sovereign bond sensitive to term premia, QT/QE, and long-run growth.'
  }
];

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

export class TreasuryBondManager {
  constructor(exchange, { deltaCbUrl = null } = {}) {
    this.exchange = exchange;
    this.store = exchange.store;
    this.deltaCbUrl = (deltaCbUrl || process.env.DELTA_CB_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
    this._ensureInitialPolicy();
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

  getPolicyState() {
    const row = this._ensureInitialPolicy();
    return {
      ...row,
      deltaCbUrl: this.deltaCbUrl,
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

  applyCentralBankUpdate(payload, { propagateToMarkets = true } = {}) {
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
      source: 'delta_cb',
      revision: Number(payload.revision ?? prev.revision + 1),
      updatedAt: Date.now(),
      stateJson: payload
    };

    this.store.upsertCentralBankState(nextState);

    const headline = deltaBps !== 0
      ? `Central Bank of Delta set policy rate to ${nextState.policyRate.toFixed(2)}% (${deltaBps >= 0 ? '+' : ''}${deltaBps} bps) — 0xNet Treasury yields updated`
      : `Central Bank of Delta macro update synced (Policy ${nextState.policyRate.toFixed(2)}%, 10Y ${nextCurve['10Y'].toFixed(2)}%)`;

    const evt = this.store.insertEvent({
      eventType: 'CENTRAL_BANK',
      symbol: null,
      headline,
      details: {
        policyRate: nextState.policyRate,
        rateDeltaBps: deltaBps,
        yieldCurve: nextCurve,
        statement: payload.statement || ''
      },
      timestamp: Date.now()
    });

    // Optional damped macro transmission to rate-sensitive 0xNet securities
    const marketReactions = [];
    if (propagateToMarkets && Math.abs(deltaBps) >= 25) {
      const rateSensitive = [
        { symbol: 'OHM', beta: -0.012 },
        { symbol: 'ZTA', beta: -0.014 },
        { symbol: 'VRTX', beta: -0.010 },
        { symbol: 'MGLM', beta: -0.015 }
      ];
      for (const item of rateSensitive) {
        const pctDelta = clamp(Number((deltaBps * item.beta).toFixed(2)), -3.5, 3.5);
        if (Math.abs(pctDelta) >= 0.25 && this.exchange.assets.has(item.symbol)) {
          const res = this.exchange._applyRealBookShock(item.symbol, pctDelta, Date.now());
          if (Math.abs(res.pctMove) > 0) {
            marketReactions.push({ symbol: item.symbol, ...res });
          }
        }
      }
    }

    const fullPolicy = this.getPolicyState();
    this.exchange._emit('central_bank', { policy: fullPolicy, event: evt, marketReactions });
    this.exchange._emit('bonds', { policyRate: fullPolicy.policyRate, offerings: fullPolicy.offerings });

    return { policy: fullPolicy, rateDeltaBps: deltaBps, marketReactions };
  }

  buyBond({ accountId = 'alice', seriesCode, principalDelta, timestamp = Date.now() }) {
    const account = this.store.getAccount(accountId);
    if (!account) {
      throw new Error(`Unknown account: ${accountId}`);
    }
    const cleanSeries = String(seriesCode || '').trim().toUpperCase();
    const offerings = this.getOfferings();
    const offering = offerings.find((o) => o.seriesCode === cleanSeries);
    if (!offering) {
      throw new Error(`Unknown Delta Treasury Bond series: ${seriesCode}`);
    }

    const principal = roundToStep(Number(principalDelta), 0.01);
    if (!Number.isFinite(principal) || principal < offering.minPrincipalDelta) {
      throw new Error(`Principal must be at least ${offering.minPrincipalDelta} Δ`);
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

    const bondId = `DTB-${timestamp}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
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
      headline: `${account.displayName} purchased ${principal.toFixed(2)} Δ of ${offering.seriesCode} @ ${offering.annualRatePct.toFixed(2)}% APY`,
      details: bond,
      timestamp
    });

    const valued = this.valuateBond(bond, timestamp);
    this.exchange._emit('bonds', { action: 'BUY', accountId, bond: valued });

    // Non-blocking notification to Delta Central Bank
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
      headline: `${account?.displayName || bond.accountId} ${newStatus === 'MATURED' ? 'matured' : 'redeemed'} ${bond.seriesCode} for ${settlementDelta.toFixed(2)} Δ`,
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

    return {
      circulatingDelta: roundToStep(circulatingDelta, 0.01),
      lockedDelta: roundToStep(lockedDelta, 0.01),
      traderCount: accounts.length,
      activeBondCount: active.length,
      totalBondCount: allBonds.length,
      activePrincipalDelta,
      activeAccruedInterestDelta,
      policyRate: this.getPolicyState().policyRate,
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
        headers: { 'Content-Type': 'application/json' },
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
    const equities = markets.filter((m) => m.category === 'AI Equity');
    const exchangeIndex = equities.length
      ? Number((equities.reduce((sum, m) => sum + m.currentPrice, 0) / equities.length).toFixed(2))
      : null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(`${this.deltaCbUrl}/api/v1/integrations/oxnet/telemetry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          exchangeIndex,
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

  async syncFromDeltaCb({ propagateToMarkets = false } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(`${this.deltaCbUrl}/api/v1/policy/current`, {
        signal: controller.signal
      });
      if (!res.ok) throw new Error(`DeltaCB returned HTTP ${res.status}`);
      const policy = await res.json();
      const applied = this.applyCentralBankUpdate(policy, { propagateToMarkets });
      return { ok: true, policy: applied.policy };
    } catch (err) {
      return { ok: false, error: err.message, policy: this.getPolicyState() };
    } finally {
      clearTimeout(timer);
    }
  }
}
