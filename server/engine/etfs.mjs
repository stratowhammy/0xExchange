import { clamp, roundToStep } from './precision.mjs';

const SECTOR_ETF_DEFINITIONS = [
  {
    symbol: 'SIHW',
    name: 'Silicon & Thermal Chain ETF',
    category: 'Cluster ETF',
    description: 'Physical-backed basket of semiconductor fabrication, AI accelerators, photonic chips, liquid cooling, and compute futures.',
    members: ['ASTR', 'VRTX', 'PHOT', 'CRYO', 'CMP']
  },
  {
    symbol: 'GRDP',
    name: 'Grid, Nuclear & Datacenter Power ETF',
    category: 'Cluster ETF',
    description: 'Physical-backed basket linking wholesale electricity futures, nuclear SMRs, grid batteries, high-voltage gear, and hyperscale datacenters.',
    members: ['NRG', 'SMRN', 'GRDX', 'FLUX', 'MGLM']
  },
  {
    symbol: 'CLDM',
    name: 'Cloud, Compute & Frontier Models ETF',
    category: 'Cluster ETF',
    description: 'Physical-backed basket tracking hyperscale clouds, decentralized GPU clusters, frontier & open-weight labs, training data, and compression.',
    members: ['HELI', 'MESH', 'OMNI', 'KOVA', 'CORP', 'QBIT']
  },
  {
    symbol: 'APAI',
    name: 'Applied AI, Robotics & Enterprise ETF',
    category: 'Cluster ETF',
    description: 'Physical-backed basket combining computational biology, robotics automation, developer agents, enterprise audit AI, and AI cybersecurity.',
    members: ['BIOL', 'KINT', 'SYNT', 'LEXI', 'AEGS']
  },
  {
    symbol: 'AGTX',
    name: 'Agent Economy & Digital Rails ETF',
    category: 'Cluster ETF',
    description: 'Physical-backed basket connecting digital currency settlement rails (OHM & ZTA) with autonomous agent commerce and decentralized compute.',
    members: ['OHM', 'ZTA', 'AGNT', 'MESH', 'SYNT']
  }
];

export class EtfManager {
  constructor(exchange) {
    this.exchange = exchange;
    this.store = exchange.store;
    this.definitions = this._buildDefinitions();
    this.bySymbol = new Map(this.definitions.map((d) => [d.symbol, d]));
  }

  _buildDefinitions() {
    const equities = this.exchange.catalog.assets.filter((a) => a.category === 'AI Equity');
    const totalInitialBasket = equities.reduce(
      (sum, a) => sum + Number(a.initialPrice) * Number(a.baseOrderQty || 1),
      0
    );

    const composite = {
      symbol: '0XAI',
      name: 'AIX Composite Market ETF',
      category: 'Marketwide Index ETF',
      baseValue: 1000.0,
      description: 'Market-wide 20-company AI equities index ETF matching the AIX Composite Index (0XAI), backed 1:1 by vaulted constituent shares.',
      constituents: equities.map((a) => {
        const w = Number(a.baseOrderQty || 1);
        const unitsPerShare = totalInitialBasket > 0 ? (1000.0 / totalInitialBasket) * w : 0;
        return { symbol: a.symbol, unitsPerShare };
      })
    };

    const clusterDefs = SECTOR_ETF_DEFINITIONS.map((def) => {
      const targetPerMember = 100.0 / def.members.length;
      const constituents = def.members
        .map((sym) => {
          const asset = this.exchange.assets.get(sym);
          if (!asset || !asset.initialPrice) return null;
          return {
            symbol: sym,
            unitsPerShare: targetPerMember / Number(asset.initialPrice)
          };
        })
        .filter(Boolean);
      return {
        symbol: def.symbol,
        name: def.name,
        category: def.category,
        baseValue: 100.0,
        description: def.description,
        constituents
      };
    });

    return [composite, ...clusterDefs];
  }

  isEtfSymbol(symbol) {
    return this.bySymbol.has(String(symbol || '').trim().toUpperCase());
  }

  getAllEtfSymbols() {
    return this.definitions.map((d) => d.symbol);
  }

  _computeEtfMetrics(def) {
    let nav = 0;
    let openNav = 0;
    const vaultRows = this.store.getEtfCollateral(def.symbol);
    const vaultMap = new Map(vaultRows.map((r) => [r.componentSymbol, Number(r.quantity)]));

    const constituents = def.constituents.map((c) => {
      const asset = this.exchange.assets.get(c.symbol);
      const st = this.exchange.marketStates.get(c.symbol);
      const curPrice = st ? Number(st.currentPrice) : Number(asset.initialPrice);
      const openPrice = st ? Number(st.openPrice) : Number(asset.initialPrice);
      const compValue = c.unitsPerShare * curPrice;
      const compOpenValue = c.unitsPerShare * openPrice;
      nav += compValue;
      openNav += compOpenValue;
      const vaultedQty = Number(vaultMap.get(c.symbol) || 0);
      const vaultedValueDelta = roundToStep(vaultedQty * curPrice, 0.01);
      const pct = openPrice > 0 ? ((curPrice - openPrice) / openPrice) * 100 : 0;
      return {
        symbol: c.symbol,
        name: asset.name,
        sector: asset.sector,
        currentPrice: curPrice,
        changePct: Number(pct.toFixed(2)),
        unitsPerShare: Number(c.unitsPerShare.toFixed(6)),
        basketCostPerShare: roundToStep(compValue, 0.01),
        vaultedQuantity: vaultedQty,
        vaultedValueDelta
      };
    });

    nav = roundToStep(nav, 0.01);
    openNav = roundToStep(openNav, 0.01);
    const changeDelta = roundToStep(nav - openNav, 0.01);
    const changePct = openNav > 0 ? Number(((changeDelta / openNav) * 100).toFixed(2)) : 0;
    const changeFromBasePct = def.baseValue > 0 ? Number((((nav - def.baseValue) / def.baseValue) * 100).toFixed(2)) : 0;

    // Total outstanding ETF shares held across non-system accounts
    const balRows = this.store.db
      .prepare('SELECT SUM(available + locked) AS totalShares FROM balances WHERE currency = ?')
      .get(def.symbol);
    const outstandingShares = roundToStep(Number(balRows?.totalShares || 0), 0.0001);
    const totalVaultValueDelta = roundToStep(constituents.reduce((s, c) => s + c.vaultedValueDelta, 0), 0.01);
    const backingTargetDelta = roundToStep(outstandingShares * nav, 0.01);
    const collateralRatioPct =
      outstandingShares > 0 && backingTargetDelta > 0
        ? Number(((totalVaultValueDelta / backingTargetDelta) * 100).toFixed(1))
        : 100.0;

    return {
      symbol: def.symbol,
      name: def.name,
      category: def.category,
      description: def.description,
      baseValue: def.baseValue,
      indexValue: nav,
      nav,
      openValue: openNav,
      changeDelta,
      changePct,
      changeFromBasePct,
      outstandingShares,
      totalVaultValueDelta,
      collateralRatioPct,
      constituentsCount: constituents.length,
      constituents: constituents.map((c) => ({
        ...c,
        weightPct: nav > 0 ? Number(((c.basketCostPerShare / nav) * 100).toFixed(2)) : 0
      }))
    };
  }

  getEtf(symbol) {
    const clean = String(symbol || '').trim().toUpperCase();
    const def = this.bySymbol.get(clean);
    if (!def) throw new Error(`Unknown ETF symbol: ${symbol}`);
    return this._computeEtfMetrics(def);
  }

  getAllEtfs(accountId = null) {
    const bals = accountId ? this.store.getBalances(accountId) : [];
    const balMap = new Map(bals.map((b) => [b.currency, roundToStep(b.available + b.locked, 0.0001)]));
    return this.definitions.map((def) => {
      const m = this._computeEtfMetrics(def);
      const userShares = balMap.get(def.symbol) || 0;
      return {
        ...m,
        userShares,
        userValueDelta: roundToStep(userShares * m.nav, 0.01)
      };
    });
  }

  _applyComponentDemandPulse(symbol, pctMove, now) {
    const st = this.exchange.marketStates.get(symbol);
    const asset = this.exchange.assets.get(symbol);
    if (!st || !asset || Math.abs(pctMove) < 1e-7) return;
    const nextPrice = roundToStep(Math.max(asset.pricePrecision, st.currentPrice * (1 + pctMove)), asset.pricePrecision);
    if (nextPrice === st.currentPrice) return;
    st.currentPrice = nextPrice;
    st.highPrice = Math.max(st.highPrice, nextPrice);
    st.lowPrice = Math.min(st.lowPrice, nextPrice);
    this.store.upsertMarketState(st);

    for (const interval of ['1m', '15m']) {
      const latest = this.store.getLatestCandle(symbol, interval);
      if (latest) {
        this.store.upsertCandle({
          ...latest,
          high: Math.max(latest.high, nextPrice),
          low: Math.min(latest.low, nextPrice),
          close: nextPrice
        });
      }
    }
  }

  buyEtf({ accountId = 'alice', etfSymbol = '0XAI', amountDelta, timestamp = Date.now() }) {
    const cleanSym = String(etfSymbol || '0XAI').trim().toUpperCase();
    const def = this.bySymbol.get(cleanSym);
    if (!def) throw new Error(`Unknown ETF symbol: ${etfSymbol}`);

    const account = this.store.getAccount(accountId);
    if (!account) throw new Error(`Unknown account: ${accountId}`);

    const spend = roundToStep(Number(amountDelta), 0.01);
    if (!Number.isFinite(spend) || spend < 10) {
      throw new Error(`Minimum ${cleanSym} ETF investment is Δ10.00`);
    }

    const fiatSym = this.exchange.fiat.symbol;
    const cashBal = this.exchange._getBalance(accountId, fiatSym);
    if (cashBal.available < spend - 1e-6) {
      throw new Error(`Insufficient ${fiatSym} balance: need ${fiatSym}${spend.toFixed(2)}, available ${fiatSym}${cashBal.available.toFixed(2)}`);
    }

    const preMetrics = this._computeEtfMetrics(def);
    const shares = roundToStep(spend / preMetrics.nav, 0.0001);
    if (shares <= 0) throw new Error(`Investment amount too small for ${cleanSym} unit precision`);

    // Debit user cash & issue ETF shares
    this.store.setBalance(accountId, fiatSym, roundToStep(cashBal.available - spend, 0.01), cashBal.locked);
    const userEtfBal = this.exchange._getBalance(accountId, cleanSym);
    this.store.setBalance(accountId, cleanSym, roundToStep(userEtfBal.available + shares, 0.0001), userEtfBal.locked);

    // Collateralize by transferring underlying securities into ETF_VAULT
    const collateralTransfers = [];
    let totalCollateralCost = 0;
    for (const c of def.constituents) {
      const compQty = Number((shares * c.unitsPerShare).toFixed(6));
      if (compQty <= 0) continue;
      const st = this.exchange.marketStates.get(c.symbol);
      const asset = this.exchange.assets.get(c.symbol);
      const compCost = compQty * (st ? st.currentPrice : asset.initialPrice);
      totalCollateralCost += compCost;

      const mmBal = this.exchange._getBalance('MARKET_MAKER', c.symbol);
      const nextMmAvail = Math.max(0, Number((mmBal.available - compQty).toFixed(6)));
      this.store.setBalance('MARKET_MAKER', c.symbol, nextMmAvail, mmBal.locked);

      const vaultBal = this.exchange._getBalance('ETF_VAULT', c.symbol);
      this.store.setBalance('ETF_VAULT', c.symbol, Number((vaultBal.available + compQty).toFixed(6)), vaultBal.locked);
      const nextVaultQty = this.store.adjustEtfCollateral(cleanSym, c.symbol, compQty, timestamp);

      const flowNorm = asset.initialPrice * (asset.baseOrderQty || 1) * 200;
      const gentlePulse = clamp((compCost / Math.max(1, flowNorm)) * 0.02, 0, 0.0004);
      this._applyComponentDemandPulse(c.symbol, gentlePulse, timestamp);

      collateralTransfers.push({
        symbol: c.symbol,
        acquiredQty: compQty,
        vaultedTotalQty: nextVaultQty,
        costDelta: roundToStep(compCost, 0.01)
      });
    }

    const mmCash = this.exchange._getBalance('MARKET_MAKER', fiatSym);
    this.store.setBalance('MARKET_MAKER', fiatSym, roundToStep(mmCash.available + totalCollateralCost, 0.01), mmCash.locked);

    const postMetrics = this._computeEtfMetrics(def);
    this.store.insertEvent({
      eventType: 'INDEX_FUND',
      symbol: cleanSym,
      headline: `${account.displayName} invested Δ${spend.toFixed(2)} in ${cleanSym} (${shares} units @ Δ${preMetrics.nav.toFixed(2)})`,
      details: { accountId, etfSymbol: cleanSym, spend, shares, nav: preMetrics.nav, collateralCount: collateralTransfers.length },
      timestamp
    });

    if (this.exchange.bonds) {
      this.exchange.bonds.recordMonetarySupplySnapshot(timestamp);
    }

    const portfolio = this.exchange.getPortfolio(accountId);
    const aiIndex = this.exchange.getAiExchangeIndex();
    this.exchange._emit('index', { action: 'BUY', accountId, etfSymbol: cleanSym, etf: postMetrics, index: aiIndex, shares, spend });

    return {
      ok: true,
      etfSymbol: cleanSym,
      shares,
      amountDelta: spend,
      nav: preMetrics.nav,
      etf: postMetrics,
      index: aiIndex,
      collateralTransfers,
      portfolio
    };
  }

  sellEtf({ accountId = 'alice', etfSymbol = '0XAI', shares, timestamp = Date.now() }) {
    const cleanSym = String(etfSymbol || '0XAI').trim().toUpperCase();
    const def = this.bySymbol.get(cleanSym);
    if (!def) throw new Error(`Unknown ETF symbol: ${etfSymbol}`);

    const account = this.store.getAccount(accountId);
    if (!account) throw new Error(`Unknown account: ${accountId}`);

    const qty = roundToStep(Number(shares), 0.0001);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error('Shares to redeem must be greater than 0');
    }

    const userEtfBal = this.exchange._getBalance(accountId, cleanSym);
    if (userEtfBal.available < qty - 1e-6) {
      throw new Error(`Insufficient ${cleanSym} units: need ${qty}, available ${userEtfBal.available}`);
    }

    const preMetrics = this._computeEtfMetrics(def);
    const proceeds = roundToStep(qty * preMetrics.nav, 0.01);
    const fiatSym = this.exchange.fiat.symbol;
    const cashBal = this.exchange._getBalance(accountId, fiatSym);

    this.store.setBalance(accountId, cleanSym, Math.max(0, roundToStep(userEtfBal.available - qty, 0.0001)), userEtfBal.locked);
    this.store.setBalance(accountId, fiatSym, roundToStep(cashBal.available + proceeds, 0.01), cashBal.locked);

    // Unwind underlying component securities from ETF_VAULT back to MARKET_MAKER
    const collateralTransfers = [];
    let totalReleasedValue = 0;
    for (const c of def.constituents) {
      const compQty = Number((qty * c.unitsPerShare).toFixed(6));
      if (compQty <= 0) continue;
      const st = this.exchange.marketStates.get(c.symbol);
      const asset = this.exchange.assets.get(c.symbol);
      const compVal = compQty * (st ? st.currentPrice : asset.initialPrice);
      totalReleasedValue += compVal;

      const vaultBal = this.exchange._getBalance('ETF_VAULT', c.symbol);
      this.store.setBalance('ETF_VAULT', c.symbol, Math.max(0, Number((vaultBal.available - compQty).toFixed(6))), vaultBal.locked);
      const nextVaultQty = this.store.adjustEtfCollateral(cleanSym, c.symbol, -compQty, timestamp);

      const mmBal = this.exchange._getBalance('MARKET_MAKER', c.symbol);
      this.store.setBalance('MARKET_MAKER', c.symbol, Number((mmBal.available + compQty).toFixed(6)), mmBal.locked);

      const flowNorm = asset.initialPrice * (asset.baseOrderQty || 1) * 200;
      const gentlePulse = -clamp((compVal / Math.max(1, flowNorm)) * 0.02, 0, 0.0004);
      this._applyComponentDemandPulse(c.symbol, gentlePulse, timestamp);

      collateralTransfers.push({
        symbol: c.symbol,
        releasedQty: compQty,
        vaultedTotalQty: nextVaultQty,
        valueDelta: roundToStep(compVal, 0.01)
      });
    }

    const mmCash = this.exchange._getBalance('MARKET_MAKER', fiatSym);
    this.store.setBalance('MARKET_MAKER', fiatSym, Math.max(0, roundToStep(mmCash.available - totalReleasedValue, 0.01)), mmCash.locked);

    const postMetrics = this._computeEtfMetrics(def);
    this.store.insertEvent({
      eventType: 'INDEX_FUND',
      symbol: cleanSym,
      headline: `${account.displayName} redeemed ${qty} ${cleanSym} ETF units for Δ${proceeds.toFixed(2)}`,
      details: { accountId, etfSymbol: cleanSym, qty, proceeds, nav: preMetrics.nav },
      timestamp
    });

    if (this.exchange.bonds) {
      this.exchange.bonds.recordMonetarySupplySnapshot(timestamp);
    }

    const portfolio = this.exchange.getPortfolio(accountId);
    const aiIndex = this.exchange.getAiExchangeIndex();
    this.exchange._emit('index', { action: 'SELL', accountId, etfSymbol: cleanSym, etf: postMetrics, index: aiIndex, shares: qty, proceeds });

    return {
      ok: true,
      etfSymbol: cleanSym,
      shares: qty,
      proceedsDelta: proceeds,
      nav: preMetrics.nav,
      etf: postMetrics,
      index: aiIndex,
      collateralTransfers,
      portfolio
    };
  }

  getEtfCandles(symbol, interval = '15m', limit = null) {
    const clean = String(symbol || '').trim().toUpperCase();
    const def = this.bySymbol.get(clean);
    if (!def) throw new Error(`Unknown ETF symbol: ${symbol}`);
    const validInterval = interval === '1m' ? '1m' : '15m';

    const seriesMaps = [];
    const tsSet = new Set();
    const lastClose = new Map();

    for (const c of def.constituents) {
      const rows = this.store.getCandles(c.symbol, validInterval, null);
      const map = new Map();
      for (const bar of rows) {
        map.set(bar.openTime, bar);
        tsSet.add(bar.openTime);
      }
      const asset = this.exchange.assets.get(c.symbol);
      lastClose.set(c.symbol, rows.length > 0 ? Number(rows[0].open) : Number(asset?.initialPrice || 0));
      seriesMaps.push({ symbol: c.symbol, unitsPerShare: c.unitsPerShare, map });
    }

    let times = Array.from(tsSet).sort((a, b) => a - b);
    if (limit !== null && limit !== undefined && Number.isFinite(Number(limit)) && Number(limit) > 0) {
      times = times.slice(-Number(limit));
    }

    const candles = [];
    for (const t of times) {
      let open = 0;
      let high = 0;
      let low = 0;
      let close = 0;
      let volume = 0;

      for (const s of seriesMaps) {
        const bar = s.map.get(t);
        const fallback = lastClose.get(s.symbol) || 0;
        const bOpen = bar ? Number(bar.open) : fallback;
        const bHigh = bar ? Number(bar.high) : fallback;
        const bLow = bar ? Number(bar.low) : fallback;
        const bClose = bar ? Number(bar.close) : fallback;
        const bVol = bar ? Number(bar.volume || 0) : 0;

        open += s.unitsPerShare * bOpen;
        high += s.unitsPerShare * bHigh;
        low += s.unitsPerShare * bLow;
        close += s.unitsPerShare * bClose;
        volume += s.unitsPerShare * bVol;

        if (bar) {
          lastClose.set(s.symbol, bClose);
        }
      }

      const rOpen = roundToStep(open, 0.01);
      const rClose = roundToStep(close, 0.01);
      const rHigh = Math.max(roundToStep(high, 0.01), rOpen, rClose);
      const rLow = Math.min(roundToStep(low, 0.01), rOpen, rClose);

      candles.push({
        symbol: clean,
        interval: validInterval,
        openTime: t,
        open: rOpen,
        high: rHigh,
        low: rLow,
        close: rClose,
        volume: roundToStep(volume, 0.01)
      });
    }

    // Anchor latest candle close strictly to live constituent NAV so chart matches header price
    const live = this._computeEtfMetrics(def);
    if (candles.length > 0 && Number.isFinite(live.nav) && live.nav > 0) {
      const last = candles[candles.length - 1];
      last.close = live.nav;
      last.high = Math.max(last.high, last.open, live.nav);
      last.low = Math.min(last.low, last.open, live.nav);
    }

    return candles;
  }

  getEtfChartData(symbol, accountId = null) {
    const clean = String(symbol || '').trim().toUpperCase();
    const def = this.bySymbol.get(clean);
    if (!def) throw new Error(`Unknown ETF symbol: ${symbol}`);
    const etf = accountId
      ? this.getAllEtfs(accountId).find((e) => e.symbol === clean) || this.getEtf(clean)
      : this.getEtf(clean);
    return {
      etf,
      candles15m: this.getEtfCandles(clean, '15m', null),
      candles1m: this.getEtfCandles(clean, '1m', null)
    };
  }
}
