import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExchangeStore } from '../db/store.mjs';
import { AuthManager } from './auth.mjs';
import { BackupManager } from './backups.mjs';
import { TreasuryBondManager } from './bonds.mjs';
import { EtfManager } from './etfs.mjs';
import { MarginManager } from './margin.mjs';
import { MarketHoursManager } from './market-hours.mjs';
import { createPrng, generateNaturalCandles, randn } from './market-model.mjs';
import { SimpleOrderBook, clampWithinFivePercent } from './order-book.mjs';
import { clamp, formatStep, roundToStep } from './precision.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

const DEFAULT_STUDENTS = [
  { id: 'alice', displayName: 'Alice Chen' },
  { id: 'bob', displayName: 'Bob Patel' },
  { id: 'charlie', displayName: 'Charlie Rivera' },
  { id: 'diana', displayName: 'Diana Kim' },
  { id: 'evan', displayName: 'Evan Brooks' }
];

export class ExchangeEngine {
  constructor({
    dbPath = path.join(rootDir, 'data', 'exchange.db'),
    catalogPath = path.join(rootDir, 'config', 'exchange-catalog.json'),
    interconnectionsPath = path.join(rootDir, 'config', 'interconnections.json'),
    scenariosPath = path.join(rootDir, 'config', 'scenarios.json'),
    deltaCbUrl = null,
    backupDir = null
  } = {}) {
    this.catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    this.interconnections = JSON.parse(fs.readFileSync(interconnectionsPath, 'utf8'));
    this.scenarios = JSON.parse(fs.readFileSync(scenariosPath, 'utf8')).scenarios;

    this.fiat = this.catalog.fiatCurrency;
    this.assets = new Map();
    this.pairToSymbol = new Map();
    this.aliasToSymbol = new Map();
    for (const asset of this.catalog.assets) {
      this.assets.set(asset.symbol, asset);
      this.pairToSymbol.set(asset.symbol, asset.symbol);
      this.pairToSymbol.set(asset.pair, asset.symbol);
      this.aliasToSymbol.set(asset.binanceAlias, asset.symbol);
    }

    // Build adjacency lists for interconnection contagion
    this.outgoingEdges = new Map();
    this.incomingEdges = new Map();
    for (const asset of this.catalog.assets) {
      this.outgoingEdges.set(asset.symbol, []);
      this.incomingEdges.set(asset.symbol, []);
    }
    for (const edge of this.interconnections.edges) {
      if (this.outgoingEdges.has(edge.from) && this.incomingEdges.has(edge.to)) {
        this.outgoingEdges.get(edge.from).push(edge);
        this.incomingEdges.get(edge.to).push(edge);
      }
    }

    this.store = new ExchangeStore(dbPath);
    this.books = new Map();
    this.marketStates = new Map();
    this.subscribers = new Set();
    this._checkingBrackets = false;

    this._initOrLoadState();
    this.auth = new AuthManager(this);
    this.bonds = new TreasuryBondManager(this, { deltaCbUrl });
    this.margin = new MarginManager(this);
    this.marketHours = new MarketHoursManager(this);
    this.etfs = new EtfManager(this);
    this.backups = new BackupManager(this, { backupDir });
  }

  close() {
    this.store.close();
  }

  subscribe(listener) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  _emit(type, payload) {
    for (const fn of this.subscribers) {
      try {
        fn({ type, payload, timestamp: Date.now() });
      } catch {
        // Ignore broken SSE listeners
      }
    }
  }

  getAllSymbols() {
    return this.catalog.assets.map((a) => a.symbol);
  }

  normalizeTicker(input) {
    if (!input) return null;
    const upper = String(input).trim().toUpperCase();
    if (this.pairToSymbol.has(upper)) return this.pairToSymbol.get(upper);
    if (this.aliasToSymbol.has(upper)) return this.aliasToSymbol.get(upper);
    if (upper.endsWith('_DLT') || upper.endsWith('_Δ')) {
      const base = upper.slice(0, upper.lastIndexOf('_'));
      if (this.assets.has(base)) return base;
    }
    if (upper.endsWith('DLT') && upper.length > 3) {
      const base = upper.slice(0, -3);
      if (this.assets.has(base)) return base;
    }
    return null;
  }

  _initOrLoadState() {
    if (!this.store.hasAnyMarkets()) {
      this._bootstrapFreshExchange();
      return;
    }

    const states = this.store.getAllMarketStates();
    for (const st of states) {
      const asset = this.assets.get(st.symbol);
      if (!asset) continue;
      this.marketStates.set(st.symbol, st);
      const book = new SimpleOrderBook(asset, {
        orderCounter: st.orderCounter,
        tradeCounter: st.tradeCounter,
        lastUpdateId: st.lastUpdateId
      });
      const resting = this.store.getOpenOrdersForSymbol(st.symbol);
      book.loadRestingOrders(resting);
      this.books.set(st.symbol, book);
    }
    this._ensureHistoricalCandleDepth(500);
  }

  _bootstrapFreshExchange() {
    const now = Date.now();
    this.books.clear();
    this.marketStates.clear();

    // Create Market Maker treasury account
    this.store.upsertAccount({
      id: 'MARKET_MAKER',
      displayName: '0xNet Liquidity Desk',
      role: 'MARKET_MAKER',
      initialDelta: 1_000_000_000,
      createdAt: now
    });
    this.store.setBalance('MARKET_MAKER', this.fiat.symbol, 1_000_000_000, 0);

    // Create default classroom student accounts
    for (const stu of DEFAULT_STUDENTS) {
      this.store.upsertAccount({
        id: stu.id,
        displayName: stu.displayName,
        role: 'STUDENT',
        initialDelta: this.fiat.gift,
        createdAt: now
      });
      this.store.setBalance(stu.id, this.fiat.symbol, this.fiat.gift, 0);
    }

    // Seed all 24 markets with +/-5% transparent order books & initial candle history
    for (const asset of this.catalog.assets) {
      const mmInventory = roundToStep(asset.baseOrderQty * 50000, asset.qtyPrecision);
      this.store.setBalance('MARKET_MAKER', asset.symbol, mmInventory, 0);

      const book = new SimpleOrderBook(asset);
      const seededOrders = book.seedInitialBook(asset.initialPrice, 'MARKET_MAKER', now);

      // Lock market maker collateral for seeded orders
      let lockedDelta = 0;
      let lockedAsset = 0;
      for (const ord of seededOrders) {
        this.store.upsertOrder(ord);
        if (ord.side === 'BUY') lockedDelta += ord.price * ord.remaining;
        else lockedAsset += ord.remaining;
      }

      const mmDlt = this._getBalance('MARKET_MAKER', this.fiat.symbol);
      this.store.setBalance(
        'MARKET_MAKER',
        this.fiat.symbol,
        roundToStep(mmDlt.available - lockedDelta, 0.01),
        roundToStep(mmDlt.locked + lockedDelta, 0.01)
      );
      const mmAsset = this._getBalance('MARKET_MAKER', asset.symbol);
      this.store.setBalance(
        'MARKET_MAKER',
        asset.symbol,
        roundToStep(mmAsset.available - lockedAsset, asset.qtyPrecision),
        roundToStep(mmAsset.locked + lockedAsset, asset.qtyPrecision)
      );

      const state = {
        symbol: asset.symbol,
        currentPrice: asset.initialPrice,
        openPrice: asset.initialPrice,
        highPrice: asset.initialPrice,
        lowPrice: asset.initialPrice,
        volume24h: 0,
        quoteVolume24h: 0,
        momentumBias: 0,
        lastTickAt: null,
        orderCounter: book.orderCounter,
        tradeCounter: book.tradeCounter,
        lastUpdateId: book.lastUpdateId
      };
      this.store.upsertMarketState(state);
      this.marketStates.set(asset.symbol, state);
      this.books.set(asset.symbol, book);

      this._seedHistoricalCandles(asset, now);
    }

    this.store.insertEvent({
      eventType: 'SYSTEM',
      symbol: null,
      headline: '0xNet AI Securities Exchange initialized with 24 markets quoted in constant Delta (1.00 Δ)',
      details: { marketCount: this.catalog.assets.length, fiat: this.fiat.symbol },
      timestamp: now
    });
  }

  _seedHistoricalCandles(asset, now, targetCount = 500) {
    // Seed 500 natural regime-switching stochastic candles per interval ending cleanly at initialPrice.
    const intervals = [
      { key: '15m', stepMs: 15 * 60 * 1000, count: targetCount },
      { key: '1m', stepMs: 60 * 1000, count: targetCount }
    ];

    for (const cfg of intervals) {
      const baseOpenTime = Math.floor(now / cfg.stepMs) * cfg.stepMs;
      const candles = generateNaturalCandles({
        symbol: asset.symbol,
        intervalKey: cfg.key,
        targetEndPrice: asset.initialPrice,
        pricePrecision: asset.pricePrecision,
        qtyPrecision: asset.qtyPrecision,
        baseOrderQty: asset.baseOrderQty,
        count: cfg.count,
        stepMs: cfg.stepMs,
        baseOpenTime
      });
      for (const c of candles) {
        this.store.seedCandle(asset.symbol, cfg.key, c.openTime, c.open, c.high, c.low, c.close, c.volume);
      }
    }
  }

  _ensureHistoricalCandleDepth(targetCount = 500) {
    const intervals = [
      { key: '15m', stepMs: 15 * 60 * 1000 },
      { key: '1m', stepMs: 60 * 1000 }
    ];
    const now = Date.now();

    for (const asset of this.catalog.assets) {
      for (const cfg of intervals) {
        const existing = this.store.getCandles(asset.symbol, cfg.key, null);
        if (existing.length >= targetCount) continue;
        if (existing.length === 0) {
          this._seedHistoricalCandles(asset, now, targetCount);
          continue;
        }

        const missing = targetCount - existing.length;
        const candles = generateNaturalCandles({
          symbol: `${asset.symbol}:backfill`,
          intervalKey: cfg.key,
          targetEndPrice: existing[0].open,
          pricePrecision: asset.pricePrecision,
          qtyPrecision: asset.qtyPrecision,
          baseOrderQty: asset.baseOrderQty,
          count: missing,
          stepMs: cfg.stepMs,
          baseOpenTime: existing[0].openTime - cfg.stepMs
        });
        for (const c of candles) {
          this.store.seedCandle(asset.symbol, cfg.key, c.openTime, c.open, c.high, c.low, c.close, c.volume);
        }
      }
    }
  }

  reloadFromStore() {
    this.books.clear();
    this.marketStates.clear();
    this._initOrLoadState();
    if (this.auth) this.auth.ensureSystemAndDefaultCredentials();
    if (this.bonds) this.bonds._ensureInitialPolicy();
    return this.getOverview();
  }

  resetSimulation() {
    let preResetBackup = null;
    if (this.backups && this.backups.isEnabled()) {
      try {
        preResetBackup = this.backups.createBackup({ reason: 'pre-reset' });
      } catch {
        // Ignore if running on :memory: DB where file backups are unavailable
      }
    }
    this.store.resetAll();
    this._bootstrapFreshExchange();
    if (this.auth) this.auth.ensureSystemAndDefaultCredentials();
    if (this.bonds) {
      this.bonds._ensureInitialPolicy();
      this.bonds.recordMonetarySupplySnapshot(Date.now());
    }
    const overview = this.getOverview();
    this._emit('reset', { timestamp: Date.now(), overview, preResetBackup });
    return overview;
  }

  _getBalance(accountId, currency) {
    const rows = this.store.getBalances(accountId);
    const found = rows.find((r) => r.currency === currency);
    return found ? { available: found.available, locked: found.locked } : { available: 0, locked: 0 };
  }

  registerAccount({ id, displayName, password = null }) {
    const cleanId = String(id || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '');
    if (!cleanId || cleanId === 'market_maker' || cleanId === 'etf_vault') {
      throw new Error('Account ID must contain alphanumeric characters and cannot be a system account');
    }
    const existing = this.store.getAccount(cleanId);
    if (existing) {
      return this.getPortfolio(cleanId);
    }
    this.auth.createAccount({
      id: cleanId,
      displayName: String(displayName || cleanId).trim(),
      ...(password ? { password } : {})
    });
    return this.getPortfolio(cleanId);
  }

  transferFunds({
    fromAccountId,
    toIdentifier,
    amountDelta,
    memo = '',
    initiatedBy = null,
    allowCentralReserve = false,
    timestamp = Date.now()
  }) {
    const amt = roundToStep(Number(amountDelta), 0.01);
    if (!Number.isFinite(amt) || amt < 0.01) {
      throw new Error('Transfer amount must be at least Δ0.01');
    }

    const recipient = this.store.getAccountByIdentifier(toIdentifier);
    if (!recipient || recipient.role === 'MARKET_MAKER' || recipient.role === 'SYSTEM') {
      throw new Error(`Recipient "${toIdentifier}" not found (enter valid username or 6-digit account #)`);
    }
    if (recipient.id === fromAccountId) {
      throw new Error('Cannot transfer funds to the same account');
    }

    const fiatSym = this.fiat.symbol;
    const isCentralReserve = fromAccountId === 'CENTRAL_RESERVE';
    let sender = null;

    if (isCentralReserve) {
      if (!allowCentralReserve) {
        const err = new Error('Administrator privileges required for Central Reserve disbursements');
        err.statusCode = 403;
        throw err;
      }
    } else {
      sender = this.store.getAccount(fromAccountId);
      if (!sender || sender.role === 'MARKET_MAKER' || sender.role === 'SYSTEM') {
        throw new Error(`Unknown sender account: ${fromAccountId}`);
      }
      const senderBal = this._getBalance(sender.id, fiatSym);
      if (senderBal.available < amt - 1e-6) {
        throw new Error(
          `Insufficient ${fiatSym} balance: need ${fiatSym}${amt.toFixed(2)}, available ${fiatSym}${senderBal.available.toFixed(2)}`
        );
      }
    }

    this.store.db.exec('BEGIN IMMEDIATE;');
    try {
      if (!isCentralReserve) {
        const senderBal = this._getBalance(sender.id, fiatSym);
        this.store.setBalance(sender.id, fiatSym, roundToStep(senderBal.available - amt, 0.01), senderBal.locked);
      }
      const recipBal = this._getBalance(recipient.id, fiatSym);
      this.store.setBalance(recipient.id, fiatSym, roundToStep(recipBal.available + amt, 0.01), recipBal.locked);
      this.store.db.exec('COMMIT;');
    } catch (err) {
      this.store.db.exec('ROLLBACK;');
      throw err;
    }

    const transfer = this.store.insertP2PTransfer({
      fromAccountId: isCentralReserve ? 'CENTRAL_RESERVE' : sender.id,
      toAccountId: recipient.id,
      fromAccountNumber: isCentralReserve ? '000999' : sender.accountNumber,
      toAccountNumber: recipient.accountNumber,
      amountDelta: amt,
      memo: String(memo || '').slice(0, 140),
      initiatedBy: initiatedBy || (isCentralReserve ? 'admin' : sender.id),
      timestamp
    });

    const senderLabel = isCentralReserve
      ? 'Central Reserve'
      : `${sender.displayName} (#${sender.accountNumber || sender.id})`;
    this.store.insertEvent({
      eventType: 'TRANSFER',
      symbol: fiatSym,
      headline: `${senderLabel} transferred Δ${amt.toFixed(2)} to ${recipient.displayName} (#${recipient.accountNumber || recipient.id})`,
      details: transfer,
      timestamp
    });

    this._emit('transfer', { transfer, fromAccountId: transfer.fromAccountId, toAccountId: transfer.toAccountId });

    return {
      ok: true,
      transfer,
      senderPortfolio: !isCentralReserve ? this.getPortfolio(sender.id) : null,
      recipient: {
        id: recipient.id,
        displayName: recipient.displayName,
        accountNumber: recipient.accountNumber
      }
    };
  }

  getAccounts() {
    return this.store.getAccounts();
  }

  /**
   * Submits an order into the matching engine with real-time execution & atomic balance settlement.
   */
  submitOrder({
    accountId = 'alice',
    symbol,
    side,
    type = 'LIMIT',
    price = null,
    quantity,
    takeProfitPrice = null,
    stopLossPrice = null,
    enforceBand = null,
    propagate = true,
    skipLiquidations = false,
    skipBracketChecks = false,
    reason = null,
    timestamp = Date.now(),
    clientOrderId = null
  }) {
    const cleanSymbol = this.normalizeTicker(symbol);
    if (!cleanSymbol) {
      throw new Error(`Unknown market symbol: ${symbol}`);
    }
    const account = this.store.getAccount(accountId);
    if (!account) {
      throw new Error(`Unknown account: ${accountId}`);
    }

    const asset = this.assets.get(cleanSymbol);
    const book = this.books.get(cleanSymbol);
    const state = this.marketStates.get(cleanSymbol);
    const normSide = String(side).toUpperCase();
    const normType = String(type).toUpperCase();
    const cleanQty = roundToStep(Number(quantity), asset.qtyPrecision);

    if (!Number.isFinite(cleanQty) || cleanQty <= 0) {
      throw new Error('Quantity must be a positive number');
    }

    // Calculate collateral needed to lock prior to matching
    let lockCurrency;
    let lockAmount;
    let cleanLimitPrice = normType === 'LIMIT' ? roundToStep(Number(price), asset.pricePrecision) : null;

    if (normSide === 'BUY') {
      lockCurrency = this.fiat.symbol;
      if (normType === 'LIMIT') {
        if (!Number.isFinite(cleanLimitPrice) || cleanLimitPrice <= 0) {
          throw new Error('Limit price must be a positive number');
        }
        lockAmount = roundToStep(cleanQty * cleanLimitPrice, 0.01);
      } else {
        const bestAsk = book.bestAsk();
        if (!bestAsk) throw new Error(`No sell liquidity available on ${cleanSymbol}`);
        const maxPossiblePrice = book.asks[book.asks.length - 1].price * 1.05;
        lockAmount = roundToStep(cleanQty * maxPossiblePrice, 0.01);
      }
    } else if (normSide === 'SELL') {
      lockCurrency = cleanSymbol;
      lockAmount = cleanQty;
    } else {
      throw new Error(`Invalid side: ${side}`);
    }

    // Parse & validate optional Take-Profit (Limit Sell) and Stop-Loss prices before locking funds
    const tpRaw = takeProfitPrice !== null && takeProfitPrice !== undefined && takeProfitPrice !== ''
      ? Number(takeProfitPrice)
      : null;
    const slRaw = stopLossPrice !== null && stopLossPrice !== undefined && stopLossPrice !== ''
      ? Number(stopLossPrice)
      : null;
    const cleanTpPrice = tpRaw !== null && accountId !== 'MARKET_MAKER' ? roundToStep(tpRaw, asset.pricePrecision) : null;
    const cleanSlPrice = slRaw !== null && accountId !== 'MARKET_MAKER' ? roundToStep(slRaw, asset.pricePrecision) : null;

    if (tpRaw !== null && (!Number.isFinite(cleanTpPrice) || cleanTpPrice <= 0)) {
      throw new Error('Limit sell (take-profit) price must be a positive number');
    }
    if (slRaw !== null && (!Number.isFinite(cleanSlPrice) || cleanSlPrice <= 0)) {
      throw new Error('Stop-loss price must be a positive number');
    }

    if (accountId !== 'MARKET_MAKER' && (cleanTpPrice !== null || cleanSlPrice !== null)) {
      if (normSide === 'BUY') {
        const refEntry = normType === 'LIMIT' ? cleanLimitPrice : (book.bestAsk()?.price ?? state.currentPrice);
        if (cleanTpPrice !== null && cleanTpPrice <= refEntry) {
          throw new Error(`Limit sell price (Δ${cleanTpPrice}) must be above buy price (Δ${refEntry})`);
        }
        if (cleanSlPrice !== null && cleanSlPrice >= refEntry) {
          throw new Error(`Stop-loss price (Δ${cleanSlPrice}) must be below buy price (Δ${refEntry})`);
        }
      } else if (normSide === 'SELL') {
        if (normType !== 'LIMIT' && cleanSlPrice !== null) {
          throw new Error('Stop-loss on a sell order requires a LIMIT sell order');
        }
        if (normType === 'LIMIT' && cleanSlPrice !== null) {
          if (cleanSlPrice >= cleanLimitPrice) {
            throw new Error(`Stop-loss price (Δ${cleanSlPrice}) must be below limit sell price (Δ${cleanLimitPrice})`);
          }
          if (cleanSlPrice >= state.currentPrice) {
            throw new Error(`Stop-loss price (Δ${cleanSlPrice}) must be below current price (Δ${state.currentPrice})`);
          }
        }
      }
    }

    // Verify sufficient available balance (Market Maker has deep credit line if needed)
    let takerBal = this._getBalance(accountId, lockCurrency);
    if (takerBal.available < lockAmount - 1e-6) {
      if (accountId === 'MARKET_MAKER') {
        // Top up Market Maker treasury automatically so liquidity operations never stall
        const topUp = Math.max(lockAmount * 10, lockCurrency === this.fiat.symbol ? 10_000_000 : asset.baseOrderQty * 5000);
        this.store.setBalance('MARKET_MAKER', lockCurrency, roundToStep(takerBal.available + topUp, 0.01), takerBal.locked);
        takerBal = this._getBalance('MARKET_MAKER', lockCurrency);
      } else {
        throw new Error(
          `Insufficient ${lockCurrency} balance: need ${lockAmount}, available ${roundToStep(takerBal.available, 0.01)}`
        );
      }
    }

    // Enforce +/-5% resting collar only for automated MARKET_MAKER orders unless explicitly overridden
    const effectiveEnforceBand = enforceBand !== null && enforceBand !== undefined ? Boolean(enforceBand) : accountId === 'MARKET_MAKER';
    const result = book.placeOrder({
      ownerId: accountId,
      side: normSide,
      type: normType,
      price: cleanLimitPrice,
      quantity: cleanQty,
      referencePrice: state.currentPrice,
      enforceBand: effectiveEnforceBand,
      timestamp,
      clientOrderId
    });

    if (!result.accepted) {
      throw new Error(result.message || result.reason);
    }

    // Lock collateral
    this.store.setBalance(
      accountId,
      lockCurrency,
      roundToStep(takerBal.available - lockAmount, 0.0001),
      roundToStep(takerBal.locked + lockAmount, 0.0001)
    );

    const priceBefore = state.currentPrice;
    let totalLockedConsumedByTaker = 0;

    // Settle all executed trades atomically
    for (const trade of result.trades) {
      this.store.insertTrade(trade);

      if (normSide === 'BUY') {
        // Taker bought asset with DLT at maker's price (execPrice)
        const dltSpent = roundToStep(trade.quantity * trade.price, 0.01);
        const dltReservedForFill = normType === 'LIMIT'
          ? roundToStep(trade.quantity * cleanLimitPrice, 0.01)
          : dltSpent;
        const priceImprovementRefund = Math.max(0, roundToStep(dltReservedForFill - dltSpent, 0.01));

        totalLockedConsumedByTaker += dltReservedForFill;

        // Debit taker locked DLT & refund any price improvement
        const tDlt = this._getBalance(accountId, this.fiat.symbol);
        this.store.setBalance(
          accountId,
          this.fiat.symbol,
          roundToStep(tDlt.available + priceImprovementRefund, 0.01),
          Math.max(0, roundToStep(tDlt.locked - dltReservedForFill, 0.01))
        );

        // Credit taker asset
        const tAsset = this._getBalance(accountId, cleanSymbol);
        this.store.setBalance(
          accountId,
          cleanSymbol,
          roundToStep(tAsset.available + trade.quantity, asset.qtyPrecision),
          tAsset.locked
        );

        // Debit maker locked asset & credit maker DLT
        const mAsset = this._getBalance(trade.makerOwnerId, cleanSymbol);
        this.store.setBalance(
          trade.makerOwnerId,
          cleanSymbol,
          mAsset.available,
          Math.max(0, roundToStep(mAsset.locked - trade.quantity, asset.qtyPrecision))
        );
        const mDlt = this._getBalance(trade.makerOwnerId, this.fiat.symbol);
        this.store.setBalance(
          trade.makerOwnerId,
          this.fiat.symbol,
          roundToStep(mDlt.available + dltSpent, 0.01),
          mDlt.locked
        );
      } else {
        // Taker sold asset for DLT at maker's bid price
        const dltProceeds = roundToStep(trade.quantity * trade.price, 0.01);
        totalLockedConsumedByTaker += trade.quantity;

        // Debit taker locked asset & credit taker DLT
        const tAsset = this._getBalance(accountId, cleanSymbol);
        this.store.setBalance(
          accountId,
          cleanSymbol,
          tAsset.available,
          Math.max(0, roundToStep(tAsset.locked - trade.quantity, asset.qtyPrecision))
        );
        const tDlt = this._getBalance(accountId, this.fiat.symbol);
        this.store.setBalance(
          accountId,
          this.fiat.symbol,
          roundToStep(tDlt.available + dltProceeds, 0.01),
          tDlt.locked
        );

        // Debit maker locked DLT & credit maker asset
        const mDlt = this._getBalance(trade.makerOwnerId, this.fiat.symbol);
        this.store.setBalance(
          trade.makerOwnerId,
          this.fiat.symbol,
          mDlt.available,
          Math.max(0, roundToStep(mDlt.locked - dltProceeds, 0.01))
        );
        const mAsset = this._getBalance(trade.makerOwnerId, cleanSymbol);
        this.store.setBalance(
          trade.makerOwnerId,
          cleanSymbol,
          roundToStep(mAsset.available + trade.quantity, asset.qtyPrecision),
          mAsset.locked
        );
      }

      // Update market stats and candles (pass prior close as open for fresh candle buckets)
      const candlePrevClose = state.currentPrice;
      state.currentPrice = trade.price;
      state.highPrice = Math.max(state.highPrice, trade.price);
      state.lowPrice = Math.min(state.lowPrice, trade.price);
      state.volume24h = roundToStep(state.volume24h + trade.quantity, asset.qtyPrecision);
      state.quoteVolume24h = roundToStep(state.quoteVolume24h + trade.quoteQuantity, 0.01);

      const min1Open = Math.floor(timestamp / 60_000) * 60_000;
      const min15Open = Math.floor(timestamp / 900_000) * 900_000;
      this.store.upsertCandle(cleanSymbol, '1m', min1Open, trade.price, trade.quantity, candlePrevClose);
      this.store.upsertCandle(cleanSymbol, '15m', min15Open, trade.price, trade.quantity, candlePrevClose);
    }

    // Unlock any unused portion if order was MARKET or partially cancelled outside band
    if (result.order.status === 'FILLED' || result.order.status === 'CANCELLED' || normType === 'MARKET') {
      const stillNeeded = result.order.status === 'OPEN' || result.order.status === 'PARTIALLY_FILLED'
        ? normSide === 'BUY'
          ? roundToStep(result.order.remaining * result.order.price, 0.01)
          : result.order.remaining
        : 0;
      const excessLocked = Math.max(0, roundToStep(lockAmount - totalLockedConsumedByTaker - stillNeeded, 0.0001));
      if (excessLocked > 0) {
        const curBal = this._getBalance(accountId, lockCurrency);
        this.store.setBalance(
          accountId,
          lockCurrency,
          roundToStep(curBal.available + excessLocked, 0.0001),
          Math.max(0, roundToStep(curBal.locked - excessLocked, 0.0001))
        );
      }
    }

    // Persist resting/completed orders & updated market state
    for (const makerOrder of result.touchedMakers) {
      this.store.upsertOrder(makerOrder);
    }
    this.store.upsertOrder(result.order);

    state.orderCounter = book.orderCounter;
    state.tradeCounter = book.tradeCounter;
    state.lastUpdateId = book.lastUpdateId;
    this.store.upsertMarketState(state);

    if (result.trades.length > 0) {
      this._emit('trade', {
        symbol: cleanSymbol,
        currentPrice: state.currentPrice,
        trades: result.trades
      });
    }

    // Reconcile any resting maker buy/sell brackets affected by fills on this book
    if (result.touchedMakers.length > 0) {
      this._reconcileMakerBrackets(cleanSymbol, result.trades, result.touchedMakers, timestamp);
    }

    // Attach single-transaction TP (Limit Sell) and/or Stop-Loss bracket for this order
    let createdBracket = null;
    if (accountId !== 'MARKET_MAKER' && (cleanTpPrice !== null || cleanSlPrice !== null)) {
      if (normSide === 'BUY') {
        if (result.order.filledQuantity > 0) {
          createdBracket = this._activateSpotExitBracket({
            accountId,
            symbol: cleanSymbol,
            quantity: result.order.filledQuantity,
            entryOrderId: result.order.orderId,
            takeProfitPrice: cleanTpPrice,
            stopLossPrice: cleanSlPrice,
            timestamp
          });
        }
        if (result.order.remaining > 0 && (result.order.status === 'OPEN' || result.order.status === 'PARTIALLY_FILLED')) {
          const pending = this.store.insertSpotBracket({
            bracketId: `SB-${timestamp}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
            accountId,
            symbol: cleanSymbol,
            side: 'BUY',
            quantity: result.order.remaining,
            remainingQty: result.order.remaining,
            entryOrderId: result.order.orderId,
            tpOrderId: null,
            takeProfitPrice: cleanTpPrice,
            stopLossPrice: cleanSlPrice,
            status: 'PENDING_ENTRY',
            createdAt: timestamp,
            updatedAt: timestamp
          });
          this._emit('bracket', { action: 'PENDING_ENTRY', accountId, bracket: pending });
          if (!createdBracket) createdBracket = pending;
        }
      } else if (
        normSide === 'SELL' &&
        normType === 'LIMIT' &&
        cleanSlPrice !== null &&
        result.order.remaining > 0 &&
        (result.order.status === 'OPEN' || result.order.status === 'PARTIALLY_FILLED')
      ) {
        createdBracket = this.store.insertSpotBracket({
          bracketId: `SB-${timestamp}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
          accountId,
          symbol: cleanSymbol,
          side: 'SELL',
          quantity: result.order.remaining,
          remainingQty: result.order.remaining,
          entryOrderId: null,
          tpOrderId: result.order.orderId,
          takeProfitPrice: result.order.price,
          stopLossPrice: cleanSlPrice,
          status: 'ACTIVE',
          createdAt: timestamp,
          updatedAt: timestamp
        });
        this._emit('bracket', { action: 'ACTIVE', accountId, bracket: createdBracket });
      }
    }

    if (result.trades.length > 0 && !skipLiquidations && !skipBracketChecks) {
      if (this.margin) {
        this.margin.checkLiquidations(cleanSymbol, timestamp);
      }
      this.checkStopLosses(cleanSymbol, timestamp);
    }
    this._emit('book', {
      symbol: cleanSymbol,
      currentPrice: state.currentPrice,
      depth: book.getDepth(20)
    });

    const pctMove = priceBefore > 0 ? ((state.currentPrice - priceBefore) / priceBefore) * 100 : 0;
    let spillovers = [];
    if (propagate && result.trades.length > 0 && Math.abs(pctMove) >= 0.35) {
      spillovers = this.propagateInterconnections(
        cleanSymbol,
        pctMove,
        reason || `${account.displayName} ${normSide} trade moved ${cleanSymbol} ${pctMove >= 0 ? '+' : ''}${pctMove.toFixed(2)}%`,
        timestamp
      );
    }

    return {
      order: result.order,
      trades: result.trades,
      bracket: createdBracket,
      priceBefore,
      priceAfter: state.currentPrice,
      pctMove: Number(pctMove.toFixed(4)),
      spillovers
    };
  }

  cancelOrder({ accountId = 'alice', symbol, orderId, skipBracketCancel = false }) {
    const cleanSymbol = this.normalizeTicker(symbol);
    if (!cleanSymbol) throw new Error(`Unknown market symbol: ${symbol}`);
    const book = this.books.get(cleanSymbol);
    const asset = this.assets.get(cleanSymbol);
    const res = book.cancelOrder(orderId, accountId === 'TEACHER' ? null : accountId);
    if (!res.cancelled) {
      throw new Error(`Cannot cancel order ${orderId}: ${res.reason}`);
    }

    const order = res.order;
    const unlockCurrency = order.side === 'BUY' ? this.fiat.symbol : cleanSymbol;
    const unlockAmount = order.side === 'BUY'
      ? roundToStep(order.remaining * order.price, 0.01)
      : order.remaining;
    const bal = this._getBalance(order.ownerId, unlockCurrency);
    this.store.setBalance(
      order.ownerId,
      unlockCurrency,
      roundToStep(bal.available + unlockAmount, unlockCurrency === this.fiat.symbol ? 0.01 : asset.qtyPrecision),
      Math.max(0, roundToStep(bal.locked - unlockAmount, unlockCurrency === this.fiat.symbol ? 0.01 : asset.qtyPrecision))
    );

    this.store.upsertOrder(order);
    const state = this.marketStates.get(cleanSymbol);
    state.lastUpdateId = book.lastUpdateId;
    this.store.upsertMarketState(state);

    if (!skipBracketCancel) {
      const now = Date.now();
      if (order.side === 'BUY') {
        const pending = this.store.getPendingBracketByEntryOrder(cleanSymbol, order.orderId);
        if (pending) {
          this.store.updateSpotBracket({ ...pending, remainingQty: 0, status: 'CANCELLED', updatedAt: now });
          this._emit('bracket', { action: 'CANCELLED', accountId: pending.accountId, bracketId: pending.bracketId });
        }
      } else if (order.side === 'SELL') {
        const active = this.store.getActiveBracketByTpOrder(cleanSymbol, order.orderId);
        if (active) {
          this.store.updateSpotBracket({ ...active, remainingQty: 0, status: 'CANCELLED', updatedAt: now });
          this._emit('bracket', { action: 'CANCELLED', accountId: active.accountId, bracketId: active.bracketId });
        }
      }
    }

    this._emit('book', { symbol: cleanSymbol, currentPrice: state.currentPrice, depth: book.getDepth(20) });
    return order;
  }

  _activateSpotExitBracket({
    accountId,
    symbol,
    quantity,
    entryOrderId = null,
    takeProfitPrice = null,
    stopLossPrice = null,
    timestamp = Date.now()
  }) {
    const asset = this.assets.get(symbol);
    const cleanQty = roundToStep(Number(quantity), asset.qtyPrecision);
    if (!Number.isFinite(cleanQty) || cleanQty <= 0) return null;

    let tpOrderId = null;
    let remainingQty = cleanQty;
    let status = 'ACTIVE';

    if (takeProfitPrice !== null) {
      const tpRes = this.submitOrder({
        accountId,
        symbol,
        side: 'SELL',
        type: 'LIMIT',
        price: takeProfitPrice,
        quantity: cleanQty,
        enforceBand: false,
        propagate: false,
        skipLiquidations: true,
        skipBracketChecks: true,
        timestamp: timestamp + 1,
        clientOrderId: `TP-${symbol}-${entryOrderId || timestamp}`
      });
      tpOrderId = tpRes.order.orderId;
      remainingQty = tpRes.order.remaining;
      if (remainingQty <= 0 || tpRes.order.status === 'FILLED') {
        status = 'FILLED_TP';
        remainingQty = 0;
      }
    }

    const bracket = this.store.insertSpotBracket({
      bracketId: `SB-${timestamp}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
      accountId,
      symbol,
      side: 'BUY',
      quantity: cleanQty,
      remainingQty,
      entryOrderId,
      tpOrderId,
      takeProfitPrice,
      stopLossPrice,
      status,
      createdAt: timestamp,
      updatedAt: timestamp
    });
    this._emit('bracket', { action: status, accountId, bracket });
    return bracket;
  }

  _reconcileMakerBrackets(symbol, trades, touchedMakers, timestamp = Date.now()) {
    const asset = this.assets.get(symbol);
    const fillByMakerOrder = new Map();
    for (const t of trades) {
      fillByMakerOrder.set(t.makerOrderId, roundToStep((fillByMakerOrder.get(t.makerOrderId) || 0) + t.quantity, asset.qtyPrecision));
    }

    for (const maker of touchedMakers) {
      const filledDelta = fillByMakerOrder.get(maker.orderId) || 0;
      if (filledDelta <= 0) continue;

      if (maker.side === 'BUY') {
        const pending = this.store.getPendingBracketByEntryOrder(symbol, maker.orderId);
        if (pending) {
          this._activateSpotExitBracket({
            accountId: pending.accountId,
            symbol,
            quantity: filledDelta,
            entryOrderId: maker.orderId,
            takeProfitPrice: pending.takeProfitPrice,
            stopLossPrice: pending.stopLossPrice,
            timestamp
          });
          const nextRem = Math.max(0, roundToStep(pending.remainingQty - filledDelta, asset.qtyPrecision));
          const done = maker.remaining <= 0 || nextRem <= 0;
          this.store.updateSpotBracket({
            ...pending,
            remainingQty: done ? 0 : nextRem,
            status: done ? 'ACTIVATED' : 'PENDING_ENTRY',
            updatedAt: timestamp
          });
        }
      } else if (maker.side === 'SELL') {
        const active = this.store.getActiveBracketByTpOrder(symbol, maker.orderId);
        if (active) {
          const nextRem = Math.max(0, roundToStep(maker.remaining, asset.qtyPrecision));
          const done = nextRem <= 0 || maker.status === 'FILLED';
          const updated = this.store.updateSpotBracket({
            ...active,
            remainingQty: nextRem,
            status: done ? 'FILLED_TP' : 'ACTIVE',
            updatedAt: timestamp
          });
          if (done) {
            this._emit('bracket', { action: 'FILLED_TP', accountId: active.accountId, bracket: updated });
          }
        }
      }
    }
  }

  checkStopLosses(symbol = null, now = Date.now()) {
    if (this._checkingBrackets) return [];
    this._checkingBrackets = true;
    const triggered = [];
    try {
      const activeBrackets = this.store.getActiveSpotBrackets(symbol);
      for (const b of activeBrackets) {
        if (b.stopLossPrice === null || b.stopLossPrice === undefined) continue;
        const st = this.marketStates.get(b.symbol);
        const asset = this.assets.get(b.symbol);
        if (!st || !asset || st.currentPrice > b.stopLossPrice) continue;

        // OCO: cancel linked limit-sell order first so locked shares become available for market stop-loss
        if (b.tpOrderId) {
          try {
            this.cancelOrder({
              accountId: 'TEACHER',
              symbol: b.symbol,
              orderId: b.tpOrderId,
              skipBracketCancel: true
            });
          } catch {
            // Linked limit sell may already be closed/cancelled
          }
        }

        const bal = this._getBalance(b.accountId, b.symbol);
        const sellQty = roundToStep(Math.min(b.remainingQty, bal.available), asset.qtyPrecision);
        if (sellQty <= 0) {
          this.store.updateSpotBracket({
            ...b,
            remainingQty: 0,
            status: 'CANCELLED',
            updatedAt: now
          });
          continue;
        }

        const book = this.books.get(b.symbol);
        if (book && !book.bestBid()) {
          this._ensureBookLiquidity(b.symbol, now);
        }

        const slRes = this.submitOrder({
          accountId: b.accountId,
          symbol: b.symbol,
          side: 'SELL',
          type: 'MARKET',
          quantity: sellQty,
          propagate: false,
          skipLiquidations: true,
          skipBracketChecks: true,
          timestamp: now,
          clientOrderId: `SL-${b.bracketId}`
        });

        const execPrice = slRes.trades.length > 0
          ? slRes.trades[slRes.trades.length - 1].price
          : slRes.priceAfter;
        const updated = this.store.updateSpotBracket({
          ...b,
          remainingQty: 0,
          status: 'TRIGGERED_SL',
          triggerOrderId: slRes.order.orderId,
          triggerPrice: execPrice,
          updatedAt: now
        });

        const acct = this.store.getAccount(b.accountId);
        this.store.insertEvent({
          eventType: 'STOP_LOSS',
          symbol: b.symbol,
          headline: `Spot Stop-Loss: ${acct?.displayName || b.accountId} sold ${sellQty} ${b.symbol} @ Δ${execPrice} (SL Δ${b.stopLossPrice})`,
          details: {
            bracketId: b.bracketId,
            stopLossPrice: b.stopLossPrice,
            triggerOrderId: slRes.order.orderId,
            triggerPrice: execPrice,
            quantity: sellQty
          },
          timestamp: now
        });
        this._emit('bracket', { action: 'TRIGGERED_SL', accountId: b.accountId, bracket: updated });
        triggered.push(updated);
      }
    } finally {
      this._checkingBrackets = false;
    }
    return triggered;
  }

  cancelSpotBracket({ accountId = 'alice', bracketId }) {
    const b = this.store.getSpotBracket(bracketId);
    if (!b) throw new Error(`Unknown bracket order: ${bracketId}`);
    if (b.accountId !== accountId && accountId !== 'TEACHER') {
      throw new Error(`Bracket ${bracketId} does not belong to account ${accountId}`);
    }
    if (b.status !== 'PENDING_ENTRY' && b.status !== 'ACTIVE') {
      throw new Error(`Bracket ${bracketId} is already ${b.status}`);
    }

    if (b.status === 'ACTIVE' && b.tpOrderId) {
      try {
        this.cancelOrder({ accountId: 'TEACHER', symbol: b.symbol, orderId: b.tpOrderId, skipBracketCancel: true });
      } catch {
        // Order already closed
      }
    }

    const now = Date.now();
    const updated = this.store.updateSpotBracket({
      ...b,
      remainingQty: 0,
      status: 'CANCELLED',
      updatedAt: now
    });
    this._emit('bracket', { action: 'CANCELLED', accountId: b.accountId, bracket: updated });
    return { ok: true, bracket: updated, portfolio: this.getPortfolio(b.accountId) };
  }

  cancelAllOrders({ accountId = 'alice', symbol = null } = {}) {
    const cleanSym = symbol ? this.normalizeTicker(symbol) : null;
    const openOrders = this.store
      .getOrdersByOwner(accountId, cleanSym, 500)
      .filter((o) => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED');

    let cancelledOrdersCount = 0;
    for (const o of openOrders) {
      try {
        this.cancelOrder({ accountId, symbol: o.symbol, orderId: o.orderId });
        cancelledOrdersCount += 1;
      } catch {
        // Already filled or closed concurrently
      }
    }

    const brackets = this.store
      .getSpotBracketsByOwner(accountId, false)
      .filter((b) => !cleanSym || b.symbol === cleanSym);
    let cancelledBracketsCount = 0;
    for (const b of brackets) {
      try {
        this.cancelSpotBracket({ accountId, bracketId: b.bracketId });
        cancelledBracketsCount += 1;
      } catch {
        // Already cancelled via order cancel above
      }
    }

    const queued = this.store
      .getRecentAfterHoursOrders(200, accountId)
      .filter((q) => (q.status === 'QUEUED' || q.status === 'SCHEDULED') && (!cleanSym || q.symbol === cleanSym));
    let cancelledBackOrdersCount = 0;
    for (const q of queued) {
      const c = this.store.cancelAfterHoursOrder(Number(q.queueId), accountId);
      if (c) cancelledBackOrdersCount += 1;
    }
    if (cancelledBackOrdersCount > 0) {
      this._emit('backorder_queue', { action: 'CANCELLED_ALL', accountId, queue: this.store.getAfterHoursQueueCounts() });
    }

    const totalCancelled = cancelledOrdersCount + cancelledBracketsCount + cancelledBackOrdersCount;
    return {
      ok: true,
      cancelledOrdersCount,
      cancelledBracketsCount,
      cancelledBackOrdersCount,
      totalCancelled,
      portfolio: this.getPortfolio(accountId)
    };
  }

  /**
   * Staggered 15-minute simulation rule:
   * 1. Find the resting BUY or SELL order closest to the current price.
   * 2. Process (execute) that order so the price moves to that order's price.
   * 3. Replace that order with a new order 5% from the new current price.
   */
  processScheduledTick(symbol, { timestamp = Date.now() } = {}) {
    const cleanSymbol = this.normalizeTicker(symbol);
    if (!cleanSymbol) throw new Error(`Unknown market symbol: ${symbol}`);
    const asset = this.assets.get(cleanSymbol);
    const book = this.books.get(cleanSymbol);
    const state = this.marketStates.get(cleanSymbol);

    const priceBefore = state.currentPrice;
    let closest = book.findClosestOrder(state.currentPrice, state.momentumBias);

    // Ensure book isn't empty
    if (!closest) {
      this._ensureBookLiquidity(cleanSymbol, timestamp);
      closest = book.findClosestOrder(state.currentPrice, state.momentumBias);
    }

    const counterSide = closest.side === 'BUY' ? 'SELL' : 'BUY';
    const execResult = this.submitOrder({
      accountId: 'MARKET_MAKER',
      symbol: cleanSymbol,
      side: counterSide,
      type: 'LIMIT',
      price: closest.price,
      quantity: closest.remaining,
      enforceBand: true,
      propagate: false,
      timestamp,
      clientOrderId: `TICK-EXEC-${cleanSymbol}-${timestamp}`
    });

    const newPrice = state.currentPrice;
    state.lastTickAt = timestamp;
    // Decay momentum bias after tick
    state.momentumBias = Number((state.momentumBias * 0.5).toFixed(4));
    this.store.upsertMarketState(state);

    // Replace the processed order with another automated order strictly within 5% of the new current price
    const replacementPrice = clampWithinFivePercent(
      closest.side === 'BUY' ? newPrice * 0.95 : newPrice * 1.05,
      newPrice,
      asset.pricePrecision
    );

    const varianceFactor = 0.9 + ((book.orderCounter % 21) / 100);
    const replacementQty = Math.max(
      asset.qtyPrecision,
      roundToStep(asset.baseOrderQty * varianceFactor, asset.qtyPrecision)
    );

    const replacementRes = this.submitOrder({
      accountId: 'MARKET_MAKER',
      symbol: cleanSymbol,
      side: closest.side,
      type: 'LIMIT',
      price: replacementPrice,
      quantity: replacementQty,
      enforceBand: true,
      propagate: false,
      timestamp: timestamp + 1,
      clientOrderId: `TICK-REPL-${cleanSymbol}-${timestamp}`
    });

    // Keep resting depth healthy on both sides within +/-5% and refresh inside opposite quote
    // so staggered ticks produce natural two-way swings instead of locking onto one side.
    this._refreshInsideMarketMakerQuote(cleanSymbol, closest.side, newPrice, timestamp + 2);
    this._ensureBookLiquidity(cleanSymbol, timestamp + 3);

    const pctMove = priceBefore > 0 ? ((newPrice - priceBefore) / priceBefore) * 100 : 0;
    const tickEvent = this.store.insertEvent({
      eventType: 'TICK',
      symbol: cleanSymbol,
      headline: `15m Tick ${cleanSymbol}: Executed ${closest.side} @ ${closest.price} Δ -> Replaced ${closest.side} @ ${replacementPrice} Δ (5% band)`,
      details: {
        executedOrderId: closest.orderId,
        executedSide: closest.side,
        executedPrice: closest.price,
        executedQty: closest.remaining,
        priceBefore,
        priceAfter: newPrice,
        pctMove: Number(pctMove.toFixed(3)),
        replacementOrderId: replacementRes.order.orderId,
        replacementPrice,
        replacementQty
      },
      timestamp
    });

    this._emit('tick', tickEvent);

    let spillovers = [];
    if (Math.abs(pctMove) >= 0.35) {
      spillovers = this.propagateInterconnections(
        cleanSymbol,
        pctMove,
        `15m scheduled tick on ${cleanSymbol} (${pctMove >= 0 ? '+' : ''}${pctMove.toFixed(2)}%)`,
        timestamp + 3
      );
    }

    return {
      symbol: cleanSymbol,
      executedOrder: closest,
      trade: execResult.trades[0] ?? null,
      replacementOrder: replacementRes.order,
      priceBefore,
      priceAfter: newPrice,
      pctMove: Number(pctMove.toFixed(4)),
      spillovers
    };
  }

  _refreshInsideMarketMakerQuote(symbol, executedSide, newPrice, timestamp = Date.now()) {
    if (!this.tickPrngs) this.tickPrngs = new Map();
    if (!this.tickPrngs.has(symbol)) {
      this.tickPrngs.set(symbol, createPrng(`${symbol}:live-ticks`));
    }
    const rng = this.tickPrngs.get(symbol);
    const asset = this.assets.get(symbol);
    const book = this.books.get(symbol);
    const state = this.marketStates.get(symbol);

    const oppositeSide = executedSide === 'BUY' ? 'SELL' : 'BUY';
    const bestOpp = oppositeSide === 'BUY' ? book.bestBid() : book.bestAsk();
    const bestSame = executedSide === 'BUY' ? book.bestBid() : book.bestAsk();

    // Soft mean-reversion + momentum tilt determine whether the opposite side steps inside
    // (creating a reversal) or stays slightly wider (allowing a natural multi-bar trend).
    const revertSignal = clamp(((asset.initialPrice - newPrice) / asset.initialPrice) * 2.5, -0.35, 0.35);
    const sideDir = oppositeSide === 'SELL' ? -1 : 1; // positive favors price moving toward oppositeSide
    const noise = randn(rng) * 0.0018;
    const baseOffset = 0.0044 + noise - sideDir * (state.momentumBias * 0.0014 + revertSignal * 0.0016);
    const clampedOffset = clamp(baseOffset, 0.0022, 0.0072);

    const quotePrice = clampWithinFivePercent(
      oppositeSide === 'BUY'
        ? newPrice * (1 - clampedOffset)
        : newPrice * (1 + clampedOffset),
      newPrice,
      asset.pricePrecision
    );

    const isStrictlyTighter = !bestOpp || (oppositeSide === 'BUY' ? quotePrice > bestOpp.price : quotePrice < bestOpp.price);
    const doesNotCross =
      quotePrice > 0 &&
      (!bestSame || (oppositeSide === 'BUY' ? quotePrice < bestSame.price : quotePrice > bestSame.price));

    if (isStrictlyTighter && doesNotCross) {
      const qty = Math.max(
        asset.qtyPrecision,
        roundToStep(asset.baseOrderQty * (0.75 + rng() * 0.65), asset.qtyPrecision)
      );
      this.submitOrder({
        accountId: 'MARKET_MAKER',
        symbol,
        side: oppositeSide,
        type: 'LIMIT',
        price: quotePrice,
        quantity: qty,
        enforceBand: true,
        propagate: false,
        timestamp
      });
    }
  }

  /**
   * Keeps automated MARKET_MAKER resting orders within +/-5% of currentPrice
   * (while preserving user limit orders at any price) and guarantees at least 4 levels per side.
   */
  _ensureBookLiquidity(symbol, timestamp = Date.now()) {
    const asset = this.assets.get(symbol);
    const book = this.books.get(symbol);
    const state = this.marketStates.get(symbol);
    const refPrice = state.currentPrice;

    // Prune only Market Maker orders that drifted outside +/-5% after a price shift
    const allOpen = [...book.bids, ...book.asks];
    for (const ord of allOpen) {
      if (ord.ownerId === 'MARKET_MAKER') {
        const pctDiff = Math.abs(ord.price - refPrice) / refPrice;
        if (pctDiff > 0.050001) {
          this.cancelOrder({ accountId: 'TEACHER', symbol, orderId: ord.orderId });
        }
      }
    }

    if (book.bids.length < 4) {
      const missing = 4 - book.bids.length;
      for (let i = 1; i <= missing; i++) {
        const p = clampWithinFivePercent(refPrice * (1 - i * 0.012), refPrice, asset.pricePrecision);
        if (p > 0 && (!book.bestAsk() || p < book.bestAsk().price)) {
          this.submitOrder({
            accountId: 'MARKET_MAKER',
            symbol,
            side: 'BUY',
            type: 'LIMIT',
            price: p,
            quantity: asset.baseOrderQty,
            enforceBand: true,
            propagate: false,
            timestamp: timestamp + i
          });
        }
      }
    }

    if (book.asks.length < 4) {
      const missing = 4 - book.asks.length;
      for (let i = 1; i <= missing; i++) {
        const p = clampWithinFivePercent(refPrice * (1 + i * 0.012), refPrice, asset.pricePrecision);
        if (!book.bestBid() || p > book.bestBid().price) {
          this.submitOrder({
            accountId: 'MARKET_MAKER',
            symbol,
            side: 'SELL',
            type: 'LIMIT',
            price: p,
            quantity: asset.baseOrderQty,
            enforceBand: true,
            propagate: false,
            timestamp: timestamp + 10 + i
          });
        }
      }
    }
  }

  /**
   * Moves a security's price toward targetPctDelta by executing real trades
   * against its transparent order book (or tightening & crossing if spread exceeds delta).
   */
  _applyRealBookShock(symbol, pctDelta, timestamp = Date.now(), { skipLiquidations = false } = {}) {
    const asset = this.assets.get(symbol);
    const book = this.books.get(symbol);
    const state = this.marketStates.get(symbol);

    const priceBefore = state.currentPrice;
    const clampedPct = clamp(pctDelta, -4.85, 4.85);
    const targetPrice = clampWithinFivePercent(priceBefore * (1 + clampedPct / 100), priceBefore, asset.pricePrecision);
    if (targetPrice <= 0 || Math.abs(clampedPct) < 0.2) {
      return { priceBefore, priceAfter: priceBefore, pctMove: 0, trades: [] };
    }

    const isUp = clampedPct > 0;
    const sweepSide = isUp ? 'BUY' : 'SELL';
    const oppositeBook = isUp ? book.asks : book.bids;

    // Sum resting quantity on orders between currentPrice and targetPrice
    let qtyToCross = 0;
    for (const o of oppositeBook) {
      if ((isUp && o.price <= targetPrice) || (!isUp && o.price >= targetPrice)) {
        qtyToCross = roundToStep(qtyToCross + o.remaining, asset.qtyPrecision);
      }
    }

    // If targetPrice sits inside the spread (e.g., +0.4% when bestAsk is +0.5%),
    // place a small maker quote at targetPrice and immediately cross it so a real trade executes at targetPrice.
    if (qtyToCross <= 0) {
      const makerSide = isUp ? 'SELL' : 'BUY';
      const qty = Math.max(asset.qtyPrecision, roundToStep(asset.baseOrderQty * 0.5, asset.qtyPrecision));
      this.submitOrder({
        accountId: 'MARKET_MAKER',
        symbol,
        side: makerSide,
        type: 'LIMIT',
        price: targetPrice,
        quantity: qty,
        enforceBand: true,
        propagate: false,
        timestamp
      });
      qtyToCross = qty;
    }

    const res = this.submitOrder({
      accountId: 'MARKET_MAKER',
      symbol,
      side: sweepSide,
      type: 'LIMIT',
      price: targetPrice,
      quantity: qtyToCross,
      enforceBand: true,
      propagate: false,
      skipLiquidations,
      timestamp: timestamp + 1
    });

    this._ensureBookLiquidity(symbol, timestamp + 2);
    const priceAfter = state.currentPrice;
    const actualPct = priceBefore > 0 ? ((priceAfter - priceBefore) / priceBefore) * 100 : 0;

    return {
      priceBefore,
      priceAfter,
      pctMove: Number(actualPct.toFixed(3)),
      trades: res.trades
    };
  }

  /**
   * Damped BFS propagation across config/interconnections.json (max depth 2, no loops).
   */
  propagateInterconnections(sourceSymbol, sourcePctMove, cause, timestamp = Date.now()) {
    const maxDepth = 2;
    const visited = new Set([sourceSymbol]);
    const queue = [{ symbol: sourceSymbol, pctMove: sourcePctMove, depth: 0 }];
    const spillovers = [];

    while (queue.length > 0) {
      const current = queue.shift();
      if (current.depth >= maxDepth) continue;

      const hopAttenuation = current.depth === 0 ? 1.0 : 0.5;
      const edges = this.outgoingEdges.get(current.symbol) || [];

      for (const edge of edges) {
        if (visited.has(edge.to)) continue;
        const expectedDeltaPct = current.pctMove * edge.weight * hopAttenuation;
        const targetState = this.marketStates.get(edge.to);
        if (!targetState) continue;

        targetState.momentumBias = clamp(
          Number((targetState.momentumBias + expectedDeltaPct / 5).toFixed(4)),
          -1,
          1
        );
        this.store.upsertMarketState(targetState);

        if (Math.abs(expectedDeltaPct) >= 0.35) {
          visited.add(edge.to);
          const shockRes = this._applyRealBookShock(edge.to, expectedDeltaPct, timestamp + spillovers.length * 5);

          if (Math.abs(shockRes.pctMove) > 0) {
            const eventPayload = {
              sourceSymbol: current.symbol,
              targetSymbol: edge.to,
              depth: current.depth + 1,
              weight: edge.weight,
              relationship: edge.relationship,
              rationale: edge.rationale,
              cause,
              targetPriceBefore: shockRes.priceBefore,
              targetPriceAfter: shockRes.priceAfter,
              pctChange: shockRes.pctMove,
              timestamp
            };
            spillovers.push(eventPayload);

            this.store.insertEvent({
              eventType: 'CONTAGION',
              symbol: edge.to,
              headline: `${current.symbol} -> ${edge.to} (${shockRes.pctMove >= 0 ? '+' : ''}${shockRes.pctMove}%): ${edge.rationale}`,
              details: eventPayload,
              timestamp
            });
            this._emit('contagion', eventPayload);

            queue.push({
              symbol: edge.to,
              pctMove: shockRes.pctMove,
              depth: current.depth + 1
            });
          }
        }
      }
    }

    return spillovers;
  }

  triggerScenario(scenarioId, timestamp = Date.now()) {
    const scenario = this.scenarios.find((s) => s.id === scenarioId);
    if (!scenario) {
      throw new Error(`Unknown scenario: ${scenarioId}`);
    }

    const newsEvent = this.store.insertEvent({
      eventType: 'NEWS',
      symbol: scenario.shocks[0]?.symbol ?? null,
      headline: scenario.headline,
      details: {
        scenarioId: scenario.id,
        title: scenario.title,
        summary: scenario.summary,
        lessonTopic: scenario.lessonTopic,
        shocks: scenario.shocks
      },
      timestamp
    });
    this._emit('news', newsEvent);

    const primaryResults = [];
    const allSpillovers = [];

    for (const shock of scenario.shocks) {
      const res = this._applyRealBookShock(shock.symbol, shock.pctDelta, timestamp);
      primaryResults.push({ symbol: shock.symbol, ...res });
    }

    for (const primary of primaryResults) {
      if (Math.abs(primary.pctMove) >= 0.35) {
        const ripples = this.propagateInterconnections(
          primary.symbol,
          primary.pctMove,
          scenario.headline,
          timestamp + 10
        );
        allSpillovers.push(...ripples);
      }
    }

    return {
      scenario,
      primaryResults,
      spillovers: allSpillovers
    };
  }

  /**
   * Applies market impact from the standalone 0xNews Engine API (`POST /api/sim/news/impact`).
   * Maps intensityWeight (1-5) + direction (UP/DOWN) into real order-book execution,
   * optional SECTOR peer drift, COMPETITOR INVERSION, and supply-chain contagion ripples.
   */
  applyExternalNewsImpact({
    storyId = null,
    headline,
    summary = '',
    targetSymbol,
    targetSector = null,
    impactScope = 'COMPANY',
    direction = 'UP',
    intensityWeight = 3,
    competitorInversion = false,
    outlet = '0xNews Wire',
    reporter = 'Staff Desk',
    npcInvolved = null,
    tags = [],
    articleUrl = null,
    timestamp = Date.now()
  }) {
    const cleanSymbol = this.normalizeTicker(targetSymbol);
    if (!cleanSymbol) {
      throw new Error(`Unknown targetSymbol: ${targetSymbol}`);
    }

    const asset = this.assets.get(cleanSymbol);
    const intensityNum = clamp(Math.round(Number(intensityWeight) || 3), 1, 5);
    const dirSign = String(direction).toUpperCase() === 'DOWN' ? -1 : 1;
    const magnitudeMap = { 1: 0.9, 2: 1.6, 3: 2.5, 4: 3.5, 5: 4.5 };
    const primaryPct = dirSign * magnitudeMap[intensityNum];

    const primaryRes = this._applyRealBookShock(cleanSymbol, primaryPct, timestamp);
    const sectorImpacts = [];
    const competitorInversions = [];

    const peers = this.catalog.assets.filter(
      (a) => a.symbol !== cleanSymbol && a.sector === (targetSector || asset.sector)
    );

    if (String(impactScope).toUpperCase() === 'SECTOR' && !competitorInversion) {
      for (const peer of peers) {
        const peerPct = Number((primaryPct * 0.45).toFixed(2));
        if (Math.abs(peerPct) >= 0.35) {
          const res = this._applyRealBookShock(peer.symbol, peerPct, timestamp + 2);
          sectorImpacts.push({ symbol: peer.symbol, ...res });
        }
      }
    }

    if (competitorInversion) {
      for (const rival of peers) {
        const invPct = Number((-primaryPct * 0.55).toFixed(2));
        if (Math.abs(invPct) >= 0.35) {
          const res = this._applyRealBookShock(rival.symbol, invPct, timestamp + 3);
          competitorInversions.push({ symbol: rival.symbol, ...res });
        }
      }
    }

    let spillovers = [];
    if (Math.abs(primaryRes.pctMove) >= 0.35) {
      spillovers = this.propagateInterconnections(
        cleanSymbol,
        primaryRes.pctMove,
        headline,
        timestamp + 5
      );
    }

    const newsEvent = this.store.insertEvent({
      eventType: 'NEWS',
      symbol: cleanSymbol,
      headline: `[${outlet}] ${headline}`,
      details: {
        storyId,
        targetSymbol: cleanSymbol,
        targetSector: targetSector || asset.sector,
        impactScope,
        direction: dirSign > 0 ? 'UP' : 'DOWN',
        intensityWeight: intensityNum,
        competitorInversion: Boolean(competitorInversion),
        outlet,
        reporter,
        npcInvolved,
        summary,
        tags,
        articleUrl,
        primaryImpact: { symbol: cleanSymbol, ...primaryRes },
        sectorImpacts,
        competitorInversions,
        spilloverCount: spillovers.length
      },
      timestamp
    });
    this._emit('news', newsEvent);

    return {
      ok: true,
      storyId,
      eventId: newsEvent.id,
      primaryImpact: { symbol: cleanSymbol, ...primaryRes },
      sectorImpacts,
      competitorInversions,
      spillovers
    };
  }

  // ---- Query / View Helpers ----

  getTickerPrice(symbol = null) {
    if (symbol) {
      const clean = this.normalizeTicker(symbol);
      if (!clean) throw new Error(`Unknown symbol: ${symbol}`);
      const asset = this.assets.get(clean);
      const st = this.marketStates.get(clean);
      return {
        symbol: asset.binanceAlias,
        pair: asset.pair,
        ticker: asset.symbol,
        price: formatStep(st.currentPrice, asset.pricePrecision)
      };
    }

    return this.catalog.assets.map((asset) => {
      const st = this.marketStates.get(asset.symbol);
      return {
        symbol: asset.binanceAlias,
        pair: asset.pair,
        ticker: asset.symbol,
        price: formatStep(st.currentPrice, asset.pricePrecision)
      };
    });
  }

  getTicker24h(symbol = null) {
    const build = (asset) => {
      const st = this.marketStates.get(asset.symbol);
      const change = roundToStep(st.currentPrice - st.openPrice, asset.pricePrecision);
      const pct = st.openPrice > 0 ? ((st.currentPrice - st.openPrice) / st.openPrice) * 100 : 0;
      return {
        symbol: asset.binanceAlias,
        pair: asset.pair,
        ticker: asset.symbol,
        priceChange: formatStep(change, asset.pricePrecision),
        priceChangePercent: pct.toFixed(2),
        lastPrice: formatStep(st.currentPrice, asset.pricePrecision),
        openPrice: formatStep(st.openPrice, asset.pricePrecision),
        highPrice: formatStep(st.highPrice, asset.pricePrecision),
        lowPrice: formatStep(st.lowPrice, asset.pricePrecision),
        volume: formatStep(st.volume24h, asset.qtyPrecision),
        quoteVolume: st.quoteVolume24h.toFixed(2)
      };
    };

    if (symbol) {
      const clean = this.normalizeTicker(symbol);
      if (!clean) throw new Error(`Unknown symbol: ${symbol}`);
      return build(this.assets.get(clean));
    }
    return this.catalog.assets.map(build);
  }

  getDepth(symbol, limit = 20) {
    const clean = this.normalizeTicker(symbol);
    if (!clean) throw new Error(`Unknown symbol: ${symbol}`);
    return this.books.get(clean).getDepth(limit);
  }

  getRecentTrades(symbol, limit = 25) {
    const clean = this.normalizeTicker(symbol);
    if (!clean) throw new Error(`Unknown symbol: ${symbol}`);
    const asset = this.assets.get(clean);
    return this.store.getRecentTrades(clean, limit).map((t) => ({
      id: t.tradeId,
      symbol: clean,
      pair: asset.pair,
      price: formatStep(t.price, asset.pricePrecision),
      qty: formatStep(t.quantity, asset.qtyPrecision),
      quoteQty: t.quoteQuantity.toFixed(2),
      time: t.timestamp,
      buyerId: t.buyerId,
      sellerId: t.sellerId,
      isBuyerMaker: t.isMakerBuyer,
      isBestMatch: true
    }));
  }

  getKlines(symbol, interval = '15m', limit = 100) {
    const clean = this.normalizeTicker(symbol);
    if (!clean) throw new Error(`Unknown symbol: ${symbol}`);
    const asset = this.assets.get(clean);
    const validInterval = interval === '1m' ? '1m' : '15m';
    const stepMs = validInterval === '1m' ? 60_000 : 900_000;
    const effectiveLimit =
      limit === null || limit === undefined || limit === 0 || String(limit).toLowerCase() === 'all'
        ? null
        : Number(limit);
    const rows = this.store.getCandles(clean, validInterval, effectiveLimit);
    return rows.map((c) => [
      c.openTime,
      formatStep(c.open, asset.pricePrecision),
      formatStep(c.high, asset.pricePrecision),
      formatStep(c.low, asset.pricePrecision),
      formatStep(c.close, asset.pricePrecision),
      formatStep(c.volume, asset.qtyPrecision),
      c.openTime + stepMs - 1,
      (c.volume * c.close).toFixed(2),
      1,
      '0',
      '0',
      '0'
    ]);
  }

  getAiExchangeIndex() {
    const equities = this.catalog.assets.filter((a) => a.category === 'AI Equity');
    let baseBasket = 0;
    let openBasket = 0;
    let currentBasket = 0;
    const constituents = [];

    for (const asset of equities) {
      const st = this.marketStates.get(asset.symbol);
      if (!st) continue;
      const w = Number(asset.baseOrderQty || 1);
      baseBasket += asset.initialPrice * w;
      openBasket += st.openPrice * w;
      currentBasket += st.currentPrice * w;
      const pct = st.openPrice > 0 ? ((st.currentPrice - st.openPrice) / st.openPrice) * 100 : 0;
      constituents.push({
        symbol: asset.symbol,
        name: asset.name,
        sector: asset.sector,
        currentPrice: st.currentPrice,
        changePct: Number(pct.toFixed(2)),
        weightValueDelta: roundToStep(st.currentPrice * w, 2)
      });
    }

    const indexValue = baseBasket > 0 ? Number((1000 * (currentBasket / baseBasket)).toFixed(2)) : 1000.0;
    const openValue = baseBasket > 0 ? Number((1000 * (openBasket / baseBasket)).toFixed(2)) : 1000.0;
    const changeDelta = Number((indexValue - openValue).toFixed(2));
    const changePct = openValue > 0 ? Number(((changeDelta / openValue) * 100).toFixed(2)) : 0;
    const changeFromBasePct = Number((((indexValue - 1000) / 1000) * 100).toFixed(2));

    return {
      symbol: '0XAI',
      name: 'AIX Composite Index Fund',
      baseValue: 1000.0,
      indexValue,
      openValue,
      changeDelta,
      changePct,
      changeFromBasePct,
      constituentsCount: constituents.length,
      constituents
    };
  }

  buyIndexFund({ accountId = 'alice', amountDelta, timestamp = Date.now() }) {
    if (this.etfs) {
      return this.etfs.buyEtf({ accountId, etfSymbol: '0XAI', amountDelta, timestamp });
    }
    throw new Error('ETF engine unavailable');
  }

  sellIndexFund({ accountId = 'alice', shares, timestamp = Date.now() }) {
    if (this.etfs) {
      return this.etfs.sellEtf({ accountId, etfSymbol: '0XAI', shares, timestamp });
    }
    throw new Error('ETF engine unavailable');
  }

  getOverview(scheduler = null) {
    const scheduleMap = new Map();
    if (scheduler) {
      for (const slot of scheduler.getSchedule().slots) {
        scheduleMap.set(slot.symbol, slot);
      }
    }

    const markets = this.catalog.assets.map((asset) => {
      const st = this.marketStates.get(asset.symbol);
      const book = this.books.get(asset.symbol);
      const bestBid = book.bestBid();
      const bestAsk = book.bestAsk();
      const changePct = st.openPrice > 0 ? ((st.currentPrice - st.openPrice) / st.openPrice) * 100 : 0;
      const slot = scheduleMap.get(asset.symbol);

      return {
        ...asset,
        currentPrice: st.currentPrice,
        openPrice: st.openPrice,
        highPrice: st.highPrice,
        lowPrice: st.lowPrice,
        changePct: Number(changePct.toFixed(2)),
        volume24h: st.volume24h,
        quoteVolume24h: st.quoteVolume24h,
        bestBid: bestBid?.price ?? null,
        bestAsk: bestAsk?.price ?? null,
        bidCount: book.bids.length,
        askCount: book.asks.length,
        momentumBias: st.momentumBias,
        lastTickAt: st.lastTickAt,
        nextTickAt: slot?.nextTickAt ?? null,
        msUntilTick: slot?.msRemaining ?? null
      };
    });

    const aiIndex = this.getAiExchangeIndex();
    return {
      exchangeName: this.catalog.exchangeName,
      fiatCurrency: this.fiat,
      aiIndex,
      marketHours: this.marketHours ? this.marketHours.getStatus() : null,
      markets,
      totalVolumeDelta: Number(
        markets.reduce((sum, m) => sum + m.quoteVolume24h, 0).toFixed(2)
      )
    };
  }

  _sanitizeEdges(edges, includeWeights = false) {
    return (edges || []).map((e) => {
      const base = {
        from: e.from,
        to: e.to,
        direction: e.weight >= 0 ? 'positive' : 'negative',
        relationship: e.relationship,
        rationale: e.rationale
      };
      if (includeWeights) {
        base.weight = e.weight;
      }
      return base;
    });
  }

  getAssetDossier(symbol, scheduler = null, { includeWeights = false } = {}) {
    const clean = this.normalizeTicker(symbol);
    if (!clean) throw new Error(`Unknown symbol: ${symbol}`);
    const asset = this.assets.get(clean);
    const st = this.marketStates.get(clean);
    const book = this.books.get(clean);
    const changePct = st.openPrice > 0 ? ((st.currentPrice - st.openPrice) / st.openPrice) * 100 : 0;

    let slotInfo = null;
    if (scheduler) {
      slotInfo = scheduler.getSchedule().slots.find((s) => s.symbol === clean) ?? null;
    }

    return {
      asset,
      market: {
        currentPrice: st.currentPrice,
        openPrice: st.openPrice,
        highPrice: st.highPrice,
        lowPrice: st.lowPrice,
        changePct: Number(changePct.toFixed(2)),
        volume24h: st.volume24h,
        quoteVolume24h: st.quoteVolume24h,
        momentumBias: st.momentumBias,
        lastTickAt: st.lastTickAt,
        nextTickAt: slotInfo?.nextTickAt ?? null,
        msUntilTick: slotInfo?.msRemaining ?? null
      },
      orderBook: book.getTransparentBook(st.currentPrice),
      recentTrades: this.store.getRecentTrades(clean, 30),
      candles15m: this.store.getCandles(clean, '15m', null),
      candles1m: this.store.getCandles(clean, '1m', null),
      outgoingConnections: this._sanitizeEdges(this.outgoingEdges.get(clean), includeWeights),
      incomingConnections: this._sanitizeEdges(this.incomingEdges.get(clean), includeWeights)
    };
  }

  getInterconnectionsGraph({ includeWeights = false } = {}) {
    const nodes = this.catalog.assets.map((a) => {
      const st = this.marketStates.get(a.symbol);
      const changePct = st.openPrice > 0 ? ((st.currentPrice - st.openPrice) / st.openPrice) * 100 : 0;
      return {
        symbol: a.symbol,
        name: a.name,
        category: a.category,
        sector: a.sector,
        layer: a.layer,
        currentPrice: st.currentPrice,
        changePct: Number(changePct.toFixed(2))
      };
    });
    return {
      nodes,
      edges: this._sanitizeEdges(this.interconnections.edges, includeWeights)
    };
  }

  getPortfolio(accountId) {
    const account = this.store.getAccount(accountId);
    if (!account) throw new Error(`Unknown account: ${accountId}`);

    const rawBalances = this.store.getBalances(accountId);
    const dltBal = rawBalances.find((b) => b.currency === this.fiat.symbol) ?? { available: 0, locked: 0 };

    const holdings = [];
    let holdingsValueDelta = 0;

    for (const bal of rawBalances) {
      if (bal.currency === this.fiat.symbol) continue;
      if (this.etfs && this.etfs.isEtfSymbol(bal.currency)) continue;
      const totalQty = roundToStep(bal.available + bal.locked, 0.0001);
      if (totalQty <= 0) continue;
      const asset = this.assets.get(bal.currency);
      const st = this.marketStates.get(bal.currency);
      if (!asset || !st) continue;
      const marketValueDelta = roundToStep(totalQty * st.currentPrice, 0.01);
      holdingsValueDelta += marketValueDelta;
      holdings.push({
        symbol: bal.currency,
        name: asset.name,
        sector: asset.sector,
        available: bal.available,
        locked: bal.locked,
        totalQty,
        currentPrice: st.currentPrice,
        marketValueDelta
      });
    }

    const totalCashDelta = roundToStep(dltBal.available + dltBal.locked, 0.01);
    const aiIndex = this.getAiExchangeIndex();
    const etfHoldings = this.etfs ? this.etfs.getAllEtfs(accountId) : [];
    const compositeEtf = etfHoldings.find((e) => e.symbol === '0XAI');
    const idxBal = rawBalances.find((b) => b.currency === '0XAI') ?? { available: 0, locked: 0 };
    const indexFundShares = roundToStep(idxBal.available + idxBal.locked, 0.0001);
    const indexFundValueDelta = compositeEtf
      ? compositeEtf.userValueDelta
      : roundToStep(indexFundShares * aiIndex.indexValue, 0.01);
    const etfsValueDelta = etfHoldings.length > 0
      ? roundToStep(etfHoldings.reduce((sum, e) => sum + e.userValueDelta, 0), 0.01)
      : indexFundValueDelta;

    const bondPort = this.bonds ? this.bonds.getPortfolioBonds(accountId) : {
      bonds: [],
      bondsPrincipalDelta: 0,
      bondsAccruedInterestDelta: 0,
      bondsValueDelta: 0
    };
    const marginPort = this.margin ? this.margin.getPortfolioMargin(accountId) : {
      marginPositions: [],
      openMarginPositions: [],
      marginCollateralDelta: 0,
      marginUnrealizedPnlDelta: 0,
      marginEquityDelta: 0,
      borrowRates: { inflationCpi: 3.4, policyRate: 4.25, longBorrowRatePct: 6.76, shortBorrowRatePct: 7.94 }
    };
    const netAssetValueDelta = roundToStep(
      totalCashDelta + holdingsValueDelta + etfsValueDelta + bondPort.bondsValueDelta + marginPort.marginEquityDelta,
      0.01
    );
    const pnlDelta = roundToStep(netAssetValueDelta - account.initialDelta, 0.01);
    const pnlPct = account.initialDelta > 0 ? Number(((pnlDelta / account.initialDelta) * 100).toFixed(2)) : 0;

    return {
      account,
      accountNumber: account.accountNumber || null,
      cashDelta: {
        available: roundToStep(dltBal.available, 0.01),
        locked: roundToStep(dltBal.locked, 0.01),
        total: totalCashDelta
      },
      holdings,
      holdingsValueDelta: roundToStep(holdingsValueDelta, 0.01),
      indexFund: {
        symbol: '0XAI',
        shares: indexFundShares,
        indexValue: aiIndex.indexValue,
        changePct: aiIndex.changePct,
        marketValueDelta: indexFundValueDelta
      },
      indexFundValueDelta,
      etfHoldings,
      etfsValueDelta,
      bonds: bondPort.bonds,
      bondsPrincipalDelta: bondPort.bondsPrincipalDelta,
      bondsAccruedInterestDelta: bondPort.bondsAccruedInterestDelta,
      bondsValueDelta: bondPort.bondsValueDelta,
      marginPositions: marginPort.marginPositions,
      openMarginPositions: marginPort.openMarginPositions,
      marginCollateralDelta: marginPort.marginCollateralDelta,
      marginUnrealizedPnlDelta: marginPort.marginUnrealizedPnlDelta,
      marginEquityDelta: marginPort.marginEquityDelta,
      borrowRates: marginPort.borrowRates,
      netAssetValueDelta,
      pnlDelta,
      pnlPct,
      spotBrackets: this.store.getSpotBracketsByOwner(accountId, false),
      openOrders: (() => {
        const brackets = this.store.getSpotBracketsByOwner(accountId, false);
        const byEntry = new Map(brackets.filter((b) => b.entryOrderId).map((b) => [b.entryOrderId, b]));
        const byTp = new Map(brackets.filter((b) => b.tpOrderId).map((b) => [b.tpOrderId, b]));
        return this.store
          .getOrdersByOwner(accountId, null, 100)
          .filter((o) => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED')
          .map((o) => {
            const b = byEntry.get(o.orderId) || byTp.get(o.orderId);
            const curPrice = this.marketStates.get(o.symbol)?.currentPrice ?? o.price;
            const divergencePct = curPrice > 0 ? Number((((o.price - curPrice) / curPrice) * 100).toFixed(2)) : 0;
            const pricePrecision = this.assets.get(o.symbol)?.pricePrecision ?? 0.01;
            return {
              ...o,
              currentPrice: curPrice,
              divergencePct,
              notionalDelta: roundToStep(o.remaining * o.price, 0.01),
              pricePrecision,
              ...(b
                ? {
                    bracketId: b.bracketId,
                    takeProfitPrice: b.takeProfitPrice,
                    stopLossPrice: b.stopLossPrice
                  }
                : {})
            };
          });
      })(),
      queuedBackOrders: this.store.getRecentAfterHoursOrders(50, accountId),
      recentTrades: this.store.getTradesByOwner(accountId, null, 50),
      recentTransfers: this.store.getP2PTransfersForAccount(accountId, 25)
    };
  }

  getLeaderboard() {
    const accounts = this.store.getAccounts().filter((a) => a.role === 'STUDENT');
    const allBalances = this.store.getAllBalances();
    const balByAcct = new Map();
    for (const row of allBalances) {
      if (!balByAcct.has(row.accountId)) balByAcct.set(row.accountId, []);
      balByAcct.get(row.accountId).push(row);
    }

    const etfNavBySym = new Map();
    if (this.etfs) {
      for (const e of this.etfs.getAllEtfs()) {
        etfNavBySym.set(e.symbol, e.nav);
      }
    } else {
      etfNavBySym.set('0XAI', this.getAiExchangeIndex().indexValue);
    }

    const rows = accounts.map((acct) => {
      const bals = balByAcct.get(acct.id) || [];
      let cash = 0;
      let holdingsVal = 0;
      let etfVal = 0;
      let topHolding = null;
      let topVal = 0;

      for (const b of bals) {
        const qty = b.available + b.locked;
        if (b.currency === this.fiat.symbol) {
          cash += qty;
        } else if (etfNavBySym.has(b.currency) && qty > 0) {
          etfVal += qty * etfNavBySym.get(b.currency);
        } else if (qty > 0) {
          const st = this.marketStates.get(b.currency);
          if (st) {
            const val = qty * st.currentPrice;
            holdingsVal += val;
            if (val > topVal) {
              topVal = val;
              topHolding = b.currency;
            }
          }
        }
      }

      const bondPort = this.bonds ? this.bonds.getPortfolioBonds(acct.id) : { bondsValueDelta: 0 };
      const marginPort = this.margin ? this.margin.getPortfolioMargin(acct.id) : { marginEquityDelta: 0 };
      const nav = roundToStep(cash + holdingsVal + etfVal + bondPort.bondsValueDelta + marginPort.marginEquityDelta, 0.01);
      const pnl = roundToStep(nav - acct.initialDelta, 0.01);
      const pnlPct = acct.initialDelta > 0 ? Number(((pnl / acct.initialDelta) * 100).toFixed(2)) : 0;
      const tradesCount = this.store.getTradesByOwner(acct.id, null, 500).length;

      return {
        id: acct.id,
        accountNumber: acct.accountNumber || null,
        displayName: acct.displayName,
        cashDelta: roundToStep(cash, 0.01),
        holdingsValueDelta: roundToStep(holdingsVal, 0.01),
        etfsValueDelta: roundToStep(etfVal, 0.01),
        bondsValueDelta: bondPort.bondsValueDelta,
        netAssetValueDelta: nav,
        pnlDelta: pnl,
        pnlPct,
        tradesCount,
        topHolding
      };
    });

    rows.sort((a, b) => b.netAssetValueDelta - a.netAssetValueDelta);
    return rows.map((r, i) => ({ rank: i + 1, ...r }));
  }
}
