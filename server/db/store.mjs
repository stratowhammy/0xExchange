import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class ExchangeStore {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'STUDENT',
        initial_delta REAL NOT NULL DEFAULT 100000,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS balances (
        account_id TEXT NOT NULL,
        currency TEXT NOT NULL,
        available REAL NOT NULL DEFAULT 0,
        locked REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (account_id, currency)
      );

      CREATE TABLE IF NOT EXISTS market_state (
        symbol TEXT PRIMARY KEY,
        current_price REAL NOT NULL,
        open_price REAL NOT NULL,
        high_price REAL NOT NULL,
        low_price REAL NOT NULL,
        volume_24h REAL NOT NULL DEFAULT 0,
        quote_volume_24h REAL NOT NULL DEFAULT 0,
        momentum_bias REAL NOT NULL DEFAULT 0,
        last_tick_at INTEGER,
        order_counter INTEGER NOT NULL DEFAULT 0,
        trade_counter INTEGER NOT NULL DEFAULT 0,
        last_update_id INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS orders (
        order_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        client_order_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        side TEXT NOT NULL,
        type TEXT NOT NULL,
        time_in_force TEXT NOT NULL,
        price REAL NOT NULL,
        quantity REAL NOT NULL,
        filled_quantity REAL NOT NULL,
        remaining REAL NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (symbol, order_id)
      );

      CREATE INDEX IF NOT EXISTS idx_orders_symbol_status ON orders(symbol, status);
      CREATE INDEX IF NOT EXISTS idx_orders_owner ON orders(owner_id, symbol);

      CREATE TABLE IF NOT EXISTS trades (
        trade_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        pair TEXT NOT NULL,
        price REAL NOT NULL,
        quantity REAL NOT NULL,
        quote_quantity REAL NOT NULL,
        buyer_id TEXT NOT NULL,
        seller_id TEXT NOT NULL,
        maker_order_id INTEGER NOT NULL,
        taker_order_id INTEGER NOT NULL,
        is_maker_buyer INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        PRIMARY KEY (symbol, trade_id)
      );

      CREATE INDEX IF NOT EXISTS idx_trades_symbol_ts ON trades(symbol, timestamp DESC);

      CREATE TABLE IF NOT EXISTS candles (
        symbol TEXT NOT NULL,
        interval TEXT NOT NULL,
        open_time INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (symbol, interval, open_time)
      );

      CREATE TABLE IF NOT EXISTS events_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        symbol TEXT,
        headline TEXT NOT NULL,
        details_json TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS central_bank_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        policy_rate REAL NOT NULL,
        yield_3m REAL NOT NULL,
        yield_1y REAL NOT NULL,
        yield_2y REAL NOT NULL,
        yield_5y REAL NOT NULL,
        yield_10y REAL NOT NULL,
        yield_30y REAL NOT NULL,
        inflation_cpi REAL NOT NULL,
        gdp_growth REAL NOT NULL,
        unemployment_rate REAL NOT NULL,
        taylor_rule REAL NOT NULL,
        market_credibility REAL NOT NULL,
        currency_index REAL NOT NULL,
        state_json TEXT NOT NULL,
        source TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS treasury_bonds (
        bond_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        series_code TEXT NOT NULL,
        series_name TEXT NOT NULL,
        principal_delta REAL NOT NULL,
        annual_rate_pct REAL NOT NULL,
        tenor_years REAL NOT NULL,
        duration_years REAL NOT NULL,
        maturity_ms INTEGER NOT NULL,
        purchased_at INTEGER NOT NULL,
        matures_at INTEGER NOT NULL,
        accrued_interest_delta REAL NOT NULL DEFAULT 0,
        paid_interest_delta REAL NOT NULL DEFAULT 0,
        settlement_delta REAL,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        redeemed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_bonds_owner ON treasury_bonds(account_id, status);

      CREATE TABLE IF NOT EXISTS bond_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bond_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        tx_type TEXT NOT NULL,
        series_code TEXT NOT NULL,
        amount_delta REAL NOT NULL,
        rate_pct REAL NOT NULL,
        details_json TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS margin_positions (
        position_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        leverage REAL NOT NULL,
        quantity REAL NOT NULL,
        entry_price REAL NOT NULL,
        notional_delta REAL NOT NULL,
        collateral_delta REAL NOT NULL,
        borrowed_delta REAL NOT NULL,
        borrow_rate_pct REAL NOT NULL,
        maintenance_margin_ratio REAL NOT NULL DEFAULT 0.05,
        liquidation_price REAL NOT NULL,
        accrued_interest_delta REAL NOT NULL DEFAULT 0,
        last_interest_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN',
        close_price REAL,
        realized_pnl_delta REAL,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_margin_owner_status ON margin_positions(account_id, status);
      CREATE INDEX IF NOT EXISTS idx_margin_symbol_status ON margin_positions(symbol, status);

      CREATE TABLE IF NOT EXISTS exchange_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS after_hours_order_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        order_kind TEXT NOT NULL,
        symbol TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'QUEUED',
        received_at INTEGER NOT NULL,
        scheduled_for_at INTEGER,
        executed_at INTEGER,
        result_json TEXT,
        error_message TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_after_hours_status_sched
        ON after_hours_order_queue(status, scheduled_for_at ASC, id ASC);
      CREATE INDEX IF NOT EXISTS idx_after_hours_owner
        ON after_hours_order_queue(account_id, id DESC);
    `);
  }

  close() {
    this.db.close();
  }

  resetAll() {
    this.db.exec(`
      DELETE FROM accounts;
      DELETE FROM balances;
      DELETE FROM market_state;
      DELETE FROM orders;
      DELETE FROM trades;
      DELETE FROM candles;
      DELETE FROM events_log;
      DELETE FROM treasury_bonds;
      DELETE FROM bond_transactions;
      DELETE FROM margin_positions;
      DELETE FROM after_hours_order_queue;
    `);
  }

  hasAnyMarkets() {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM market_state').get();
    return Number(row.cnt) > 0;
  }

  upsertAccount({ id, displayName, role = 'STUDENT', initialDelta = 100000, createdAt = Date.now() }) {
    this.db.prepare(`
      INSERT INTO accounts (id, display_name, role, initial_delta, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name, role = excluded.role
    `).run(id, displayName, role, initialDelta, createdAt);
  }

  getAccounts() {
    return this.db.prepare('SELECT id, display_name AS displayName, role, initial_delta AS initialDelta, created_at AS createdAt FROM accounts ORDER BY role DESC, id ASC').all();
  }

  getAccount(id) {
    return this.db.prepare('SELECT id, display_name AS displayName, role, initial_delta AS initialDelta, created_at AS createdAt FROM accounts WHERE id = ?').get(id);
  }

  setBalance(accountId, currency, available, locked = 0) {
    this.db.prepare(`
      INSERT INTO balances (account_id, currency, available, locked)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id, currency) DO UPDATE SET available = excluded.available, locked = excluded.locked
    `).run(accountId, currency, available, locked);
  }

  getBalances(accountId) {
    return this.db.prepare('SELECT currency, available, locked FROM balances WHERE account_id = ?').all(accountId);
  }

  getAllBalances() {
    return this.db.prepare('SELECT account_id AS accountId, currency, available, locked FROM balances').all();
  }

  upsertMarketState(state) {
    this.db.prepare(`
      INSERT INTO market_state (
        symbol, current_price, open_price, high_price, low_price,
        volume_24h, quote_volume_24h, momentum_bias, last_tick_at,
        order_counter, trade_counter, last_update_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol) DO UPDATE SET
        current_price = excluded.current_price,
        open_price = excluded.open_price,
        high_price = excluded.high_price,
        low_price = excluded.low_price,
        volume_24h = excluded.volume_24h,
        quote_volume_24h = excluded.quote_volume_24h,
        momentum_bias = excluded.momentum_bias,
        last_tick_at = excluded.last_tick_at,
        order_counter = excluded.order_counter,
        trade_counter = excluded.trade_counter,
        last_update_id = excluded.last_update_id
    `).run(
      state.symbol,
      state.currentPrice,
      state.openPrice,
      state.highPrice,
      state.lowPrice,
      state.volume24h,
      state.quoteVolume24h,
      state.momentumBias,
      state.lastTickAt ?? null,
      state.orderCounter,
      state.tradeCounter,
      state.lastUpdateId
    );
  }

  getAllMarketStates() {
    return this.db.prepare(`
      SELECT symbol, current_price AS currentPrice, open_price AS openPrice,
             high_price AS highPrice, low_price AS lowPrice,
             volume_24h AS volume24h, quote_volume_24h AS quoteVolume24h,
             momentum_bias AS momentumBias, last_tick_at AS lastTickAt,
             order_counter AS orderCounter, trade_counter AS tradeCounter,
             last_update_id AS lastUpdateId
      FROM market_state
    `).all();
  }

  upsertOrder(order) {
    this.db.prepare(`
      INSERT INTO orders (
        order_id, symbol, client_order_id, owner_id, side, type, time_in_force,
        price, quantity, filled_quantity, remaining, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, order_id) DO UPDATE SET
        filled_quantity = excluded.filled_quantity,
        remaining = excluded.remaining,
        status = excluded.status,
        price = excluded.price,
        updated_at = excluded.updated_at
    `).run(
      order.orderId,
      order.symbol,
      order.clientOrderId,
      order.ownerId,
      order.side,
      order.type,
      order.timeInForce,
      order.price,
      order.quantity,
      order.filledQuantity,
      order.remaining,
      order.status,
      order.createdAt,
      order.updatedAt
    );
  }

  getOpenOrdersForSymbol(symbol) {
    return this.db.prepare(`
      SELECT order_id AS orderId, symbol, client_order_id AS clientOrderId,
             owner_id AS ownerId, side, type, time_in_force AS timeInForce,
             price, quantity, filled_quantity AS filledQuantity,
             remaining, status, created_at AS createdAt, updated_at AS updatedAt
      FROM orders
      WHERE symbol = ? AND status IN ('OPEN', 'PARTIALLY_FILLED')
      ORDER BY order_id ASC
    `).all(symbol);
  }

  getOrdersByOwner(ownerId, symbol = null, limit = 50) {
    if (symbol) {
      return this.db.prepare(`
        SELECT order_id AS orderId, symbol, client_order_id AS clientOrderId,
               owner_id AS ownerId, side, type, time_in_force AS timeInForce,
               price, quantity, filled_quantity AS filledQuantity,
               remaining, status, created_at AS createdAt, updated_at AS updatedAt
        FROM orders
        WHERE owner_id = ? AND symbol = ?
        ORDER BY updated_at DESC, order_id DESC
        LIMIT ?
      `).all(ownerId, symbol, limit);
    }
    return this.db.prepare(`
      SELECT order_id AS orderId, symbol, client_order_id AS clientOrderId,
             owner_id AS ownerId, side, type, time_in_force AS timeInForce,
             price, quantity, filled_quantity AS filledQuantity,
             remaining, status, created_at AS createdAt, updated_at AS updatedAt
      FROM orders
      WHERE owner_id = ?
      ORDER BY updated_at DESC, order_id DESC
      LIMIT ?
    `).all(ownerId, limit);
  }

  insertTrade(trade) {
    this.db.prepare(`
      INSERT INTO trades (
        trade_id, symbol, pair, price, quantity, quote_quantity,
        buyer_id, seller_id, maker_order_id, taker_order_id, is_maker_buyer, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      trade.tradeId,
      trade.symbol,
      trade.pair,
      trade.price,
      trade.quantity,
      trade.quoteQuantity,
      trade.buyerId,
      trade.sellerId,
      trade.makerOrderId,
      trade.takerOrderId,
      trade.isMakerBuyer ? 1 : 0,
      trade.timestamp
    );
  }

  getRecentTrades(symbol, limit = 25) {
    const rows = this.db.prepare(`
      SELECT trade_id AS tradeId, symbol, pair, price, quantity, quote_quantity AS quoteQuantity,
             buyer_id AS buyerId, seller_id AS sellerId,
             maker_order_id AS makerOrderId, taker_order_id AS takerOrderId,
             is_maker_buyer AS isMakerBuyer, timestamp
      FROM trades
      WHERE symbol = ?
      ORDER BY trade_id DESC
      LIMIT ?
    `).all(symbol, limit);
    return rows.map((r) => ({ ...r, isMakerBuyer: Boolean(r.isMakerBuyer) }));
  }

  getTradesByOwner(ownerId, symbol = null, limit = 50) {
    const query = symbol
      ? `SELECT trade_id AS tradeId, symbol, pair, price, quantity, quote_quantity AS quoteQuantity,
                buyer_id AS buyerId, seller_id AS sellerId,
                maker_order_id AS makerOrderId, taker_order_id AS takerOrderId,
                is_maker_buyer AS isMakerBuyer, timestamp
         FROM trades WHERE (buyer_id = ? OR seller_id = ?) AND symbol = ?
         ORDER BY timestamp DESC, trade_id DESC LIMIT ?`
      : `SELECT trade_id AS tradeId, symbol, pair, price, quantity, quote_quantity AS quoteQuantity,
                buyer_id AS buyerId, seller_id AS sellerId,
                maker_order_id AS makerOrderId, taker_order_id AS takerOrderId,
                is_maker_buyer AS isMakerBuyer, timestamp
         FROM trades WHERE (buyer_id = ? OR seller_id = ?)
         ORDER BY timestamp DESC, trade_id DESC LIMIT ?`;

    const rows = symbol
      ? this.db.prepare(query).all(ownerId, ownerId, symbol, limit)
      : this.db.prepare(query).all(ownerId, ownerId, limit);

    return rows.map((r) => ({ ...r, isMakerBuyer: Boolean(r.isMakerBuyer) }));
  }

  upsertCandle(symbol, interval, openTime, price, volume, prevClose = null) {
    const existing = this.db.prepare(
      'SELECT open, high, low, close, volume FROM candles WHERE symbol = ? AND interval = ? AND open_time = ?'
    ).get(symbol, interval, openTime);

    if (!existing) {
      const open = prevClose !== null && prevClose !== undefined && prevClose > 0 ? prevClose : price;
      const high = Math.max(open, price);
      const low = Math.min(open, price);
      this.db.prepare(
        'INSERT INTO candles (symbol, interval, open_time, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(symbol, interval, openTime, open, high, low, price, volume);
      return;
    }

    const high = Math.max(existing.high, price);
    const low = Math.min(existing.low, price);
    const nextVol = Number((existing.volume + volume).toFixed(6));
    this.db.prepare(
      'UPDATE candles SET high = ?, low = ?, close = ?, volume = ? WHERE symbol = ? AND interval = ? AND open_time = ?'
    ).run(high, low, price, nextVol, symbol, interval, openTime);
  }

  seedCandle(symbol, interval, openTime, open, high, low, close, volume) {
    this.db.prepare(`
      INSERT INTO candles (symbol, interval, open_time, open, high, low, close, volume)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, interval, open_time) DO NOTHING
    `).run(symbol, interval, openTime, open, high, low, close, volume);
  }

  getCandles(symbol, interval = '15m', limit = null) {
    if (limit === null || limit === undefined || limit === 0 || String(limit).toLowerCase() === 'all') {
      return this.db.prepare(`
        SELECT open_time AS openTime, open, high, low, close, volume
        FROM candles
        WHERE symbol = ? AND interval = ?
        ORDER BY open_time ASC
      `).all(symbol, interval);
    }
    const rows = this.db.prepare(`
      SELECT open_time AS openTime, open, high, low, close, volume
      FROM candles
      WHERE symbol = ? AND interval = ?
      ORDER BY open_time DESC
      LIMIT ?
    `).all(symbol, interval, Number(limit));
    return rows.reverse();
  }

  insertEvent({ eventType, symbol = null, headline, details = {}, timestamp = Date.now() }) {
    const res = this.db.prepare(`
      INSERT INTO events_log (event_type, symbol, headline, details_json, timestamp)
      VALUES (?, ?, ?, ?, ?)
    `).run(eventType, symbol, headline, JSON.stringify(details), timestamp);
    return {
      id: Number(res.lastInsertRowid),
      eventType,
      symbol,
      headline,
      details,
      timestamp
    };
  }

  getRecentEvents(limit = 50) {
    const rows = this.db.prepare(`
      SELECT id, event_type AS eventType, symbol, headline, details_json AS detailsJson, timestamp
      FROM events_log
      ORDER BY id DESC
      LIMIT ?
    `).all(limit);
    return rows.map((r) => ({
      id: r.id,
      eventType: r.eventType,
      symbol: r.symbol,
      headline: r.headline,
      details: JSON.parse(r.detailsJson),
      timestamp: r.timestamp
    }));
  }

  upsertCentralBankState(s) {
    const yc = s.yieldCurve || {};
    this.db.prepare(`
      INSERT INTO central_bank_state (
        id, policy_rate, yield_3m, yield_1y, yield_2y, yield_5y, yield_10y, yield_30y,
        inflation_cpi, gdp_growth, unemployment_rate, taylor_rule, market_credibility,
        currency_index, state_json, source, revision, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        policy_rate = excluded.policy_rate,
        yield_3m = excluded.yield_3m,
        yield_1y = excluded.yield_1y,
        yield_2y = excluded.yield_2y,
        yield_5y = excluded.yield_5y,
        yield_10y = excluded.yield_10y,
        yield_30y = excluded.yield_30y,
        inflation_cpi = excluded.inflation_cpi,
        gdp_growth = excluded.gdp_growth,
        unemployment_rate = excluded.unemployment_rate,
        taylor_rule = excluded.taylor_rule,
        market_credibility = excluded.market_credibility,
        currency_index = excluded.currency_index,
        state_json = excluded.state_json,
        source = excluded.source,
        revision = excluded.revision,
        updated_at = excluded.updated_at
    `).run(
      s.policyRate,
      yc['3M'] ?? s.policyRate + 0.05,
      yc['1Y'] ?? s.policyRate + 0.15,
      yc['2Y'] ?? s.policyRate + 0.25,
      yc['5Y'] ?? s.policyRate + 0.20,
      yc['10Y'] ?? s.policyRate + 0.15,
      yc['30Y'] ?? s.policyRate + 0.40,
      s.inflationCpi ?? 3.4,
      s.gdpGrowth ?? 2.3,
      s.unemploymentRate ?? 4.1,
      s.taylorRule ?? 4.5,
      s.marketCredibility ?? 78.0,
      s.currencyIndex ?? 102.4,
      JSON.stringify(s.stateJson || {}),
      s.source || 'delta_cb',
      s.revision ?? 1,
      s.updatedAt || Date.now()
    );
  }

  getCentralBankState() {
    const row = this.db.prepare('SELECT * FROM central_bank_state WHERE id = 1').get();
    if (!row) return null;
    return {
      policyRate: row.policy_rate,
      yieldCurve: {
        '3M': row.yield_3m,
        '1Y': row.yield_1y,
        '2Y': row.yield_2y,
        '5Y': row.yield_5y,
        '10Y': row.yield_10y,
        '30Y': row.yield_30y
      },
      inflationCpi: row.inflation_cpi,
      gdpGrowth: row.gdp_growth,
      unemploymentRate: row.unemployment_rate,
      taylorRule: row.taylor_rule,
      marketCredibility: row.market_credibility,
      currencyIndex: row.currency_index,
      stateJson: JSON.parse(row.state_json),
      source: row.source,
      revision: row.revision,
      updatedAt: row.updated_at
    };
  }

  insertTreasuryBond(b) {
    this.db.prepare(`
      INSERT INTO treasury_bonds (
        bond_id, account_id, series_code, series_name, principal_delta, annual_rate_pct,
        tenor_years, duration_years, maturity_ms, purchased_at, matures_at,
        accrued_interest_delta, paid_interest_delta, settlement_delta, status, redeemed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      b.bondId,
      b.accountId,
      b.seriesCode,
      b.seriesName,
      b.principalDelta,
      b.annualRatePct,
      b.tenorYears,
      b.durationYears,
      b.maturityMs,
      b.purchasedAt,
      b.maturesAt,
      b.accruedInterestDelta ?? 0,
      b.paidInterestDelta ?? 0,
      b.settlementDelta ?? null,
      b.status || 'ACTIVE',
      b.redeemedAt ?? null
    );
  }

  updateTreasuryBond(b) {
    this.db.prepare(`
      UPDATE treasury_bonds
      SET accrued_interest_delta = ?, paid_interest_delta = ?, settlement_delta = ?, status = ?, redeemed_at = ?
      WHERE bond_id = ?
    `).run(
      b.accruedInterestDelta ?? 0,
      b.paidInterestDelta ?? 0,
      b.settlementDelta ?? null,
      b.status,
      b.redeemedAt ?? null,
      b.bondId
    );
  }

  shiftTreasuryBondTimers(bondId, purchasedAt, maturesAt) {
    this.db.prepare(`
      UPDATE treasury_bonds SET purchased_at = ?, matures_at = ? WHERE bond_id = ?
    `).run(purchasedAt, maturesAt, bondId);
  }

  _mapBondRow(r) {
    if (!r) return null;
    return {
      bondId: r.bond_id,
      accountId: r.account_id,
      seriesCode: r.series_code,
      seriesName: r.series_name,
      principalDelta: r.principal_delta,
      annualRatePct: r.annual_rate_pct,
      tenorYears: r.tenor_years,
      durationYears: r.duration_years,
      maturityMs: r.maturity_ms,
      purchasedAt: r.purchased_at,
      maturesAt: r.matures_at,
      accruedInterestDelta: r.accrued_interest_delta,
      paidInterestDelta: r.paid_interest_delta,
      settlementDelta: r.settlement_delta,
      status: r.status,
      redeemedAt: r.redeemed_at
    };
  }

  getTreasuryBond(bondId) {
    return this._mapBondRow(this.db.prepare('SELECT * FROM treasury_bonds WHERE bond_id = ?').get(bondId));
  }

  getTreasuryBondsByOwner(accountId) {
    return this.db.prepare('SELECT * FROM treasury_bonds WHERE account_id = ? ORDER BY purchased_at DESC').all(accountId).map((r) => this._mapBondRow(r));
  }

  getActiveTreasuryBonds() {
    return this.db.prepare("SELECT * FROM treasury_bonds WHERE status = 'ACTIVE' ORDER BY purchased_at DESC").all().map((r) => this._mapBondRow(r));
  }

  getAllTreasuryBonds() {
    return this.db.prepare('SELECT * FROM treasury_bonds ORDER BY purchased_at DESC').all().map((r) => this._mapBondRow(r));
  }

  insertBondTransaction({ bondId, accountId, txType, seriesCode, amountDelta, ratePct, details = {}, timestamp = Date.now() }) {
    this.db.prepare(`
      INSERT INTO bond_transactions (bond_id, account_id, tx_type, series_code, amount_delta, rate_pct, details_json, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(bondId, accountId, txType, seriesCode, amountDelta, ratePct, JSON.stringify(details), timestamp);
  }

  getSetting(key, defaultValue = null) {
    const row = this.db.prepare('SELECT value FROM exchange_settings WHERE key = ?').get(String(key));
    return row ? row.value : defaultValue;
  }

  setSetting(key, value) {
    this.db.prepare(`
      INSERT INTO exchange_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(String(key), String(value), Date.now());
  }

  _mapMarginRow(r) {
    if (!r) return null;
    return {
      positionId: r.position_id,
      accountId: r.account_id,
      symbol: r.symbol,
      side: r.side,
      leverage: Number(r.leverage),
      quantity: Number(r.quantity),
      entryPrice: Number(r.entry_price),
      notionalDelta: Number(r.notional_delta),
      collateralDelta: Number(r.collateral_delta),
      borrowedDelta: Number(r.borrowed_delta),
      borrowRatePct: Number(r.borrow_rate_pct),
      maintenanceMarginRatio: Number(r.maintenance_margin_ratio),
      liquidationPrice: Number(r.liquidation_price),
      accruedInterestDelta: Number(r.accrued_interest_delta),
      lastInterestAt: Number(r.last_interest_at),
      status: r.status,
      closePrice: r.close_price !== null && r.close_price !== undefined ? Number(r.close_price) : null,
      realizedPnlDelta: r.realized_pnl_delta !== null && r.realized_pnl_delta !== undefined ? Number(r.realized_pnl_delta) : null,
      openedAt: Number(r.opened_at),
      closedAt: r.closed_at !== null && r.closed_at !== undefined ? Number(r.closed_at) : null
    };
  }

  insertMarginPosition(p) {
    this.db.prepare(`
      INSERT INTO margin_positions (
        position_id, account_id, symbol, side, leverage, quantity, entry_price,
        notional_delta, collateral_delta, borrowed_delta, borrow_rate_pct,
        maintenance_margin_ratio, liquidation_price, accrued_interest_delta,
        last_interest_at, status, close_price, realized_pnl_delta, opened_at, closed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      p.positionId,
      p.accountId,
      p.symbol,
      p.side,
      p.leverage,
      p.quantity,
      p.entryPrice,
      p.notionalDelta,
      p.collateralDelta,
      p.borrowedDelta,
      p.borrowRatePct,
      p.maintenanceMarginRatio,
      p.liquidationPrice,
      p.accruedInterestDelta || 0,
      p.lastInterestAt || p.openedAt,
      p.status || 'OPEN',
      p.closePrice ?? null,
      p.realizedPnlDelta ?? null,
      p.openedAt,
      p.closedAt ?? null
    );
    return this.getMarginPosition(p.positionId);
  }

  updateMarginPosition(p) {
    this.db.prepare(`
      UPDATE margin_positions
      SET borrow_rate_pct = ?,
          liquidation_price = ?,
          accrued_interest_delta = ?,
          last_interest_at = ?,
          status = ?,
          close_price = ?,
          realized_pnl_delta = ?,
          closed_at = ?
      WHERE position_id = ?
    `).run(
      p.borrowRatePct,
      p.liquidationPrice,
      p.accruedInterestDelta,
      p.lastInterestAt,
      p.status,
      p.closePrice ?? null,
      p.realizedPnlDelta ?? null,
      p.closedAt ?? null,
      p.positionId
    );
    return this.getMarginPosition(p.positionId);
  }

  getMarginPosition(positionId) {
    return this._mapMarginRow(
      this.db.prepare('SELECT * FROM margin_positions WHERE position_id = ?').get(String(positionId))
    );
  }

  getOpenMarginPositions(symbol = null) {
    const rows = symbol
      ? this.db
          .prepare("SELECT * FROM margin_positions WHERE status = 'OPEN' AND symbol = ? ORDER BY opened_at DESC")
          .all(String(symbol).toUpperCase())
      : this.db.prepare("SELECT * FROM margin_positions WHERE status = 'OPEN' ORDER BY opened_at DESC").all();
    return rows.map((r) => this._mapMarginRow(r));
  }

  getMarginPositionsByOwner(accountId, status = null) {
    const rows = status
      ? this.db
          .prepare('SELECT * FROM margin_positions WHERE account_id = ? AND status = ? ORDER BY opened_at DESC')
          .all(String(accountId), String(status).toUpperCase())
      : this.db
          .prepare('SELECT * FROM margin_positions WHERE account_id = ? ORDER BY opened_at DESC LIMIT 100')
          .all(String(accountId));
    return rows.map((r) => this._mapMarginRow(r));
  }

  _mapQueuedOrderRow(r) {
    if (!r) return null;
    return {
      queueId: Number(r.id),
      accountId: r.account_id,
      orderKind: r.order_kind,
      symbol: r.symbol,
      payload: JSON.parse(r.payload_json || '{}'),
      status: r.status,
      receivedAt: Number(r.received_at),
      scheduledForAt: r.scheduled_for_at !== null && r.scheduled_for_at !== undefined ? Number(r.scheduled_for_at) : null,
      executedAt: r.executed_at !== null && r.executed_at !== undefined ? Number(r.executed_at) : null,
      result: r.result_json ? JSON.parse(r.result_json) : null,
      errorMessage: r.error_message || null
    };
  }

  enqueueAfterHoursOrder({ accountId, orderKind, symbol, payload, receivedAt = Date.now() }) {
    const res = this.db.prepare(`
      INSERT INTO after_hours_order_queue (account_id, order_kind, symbol, payload_json, status, received_at)
      VALUES (?, ?, ?, ?, 'QUEUED', ?)
    `).run(String(accountId), String(orderKind), String(symbol).toUpperCase(), JSON.stringify(payload || {}), Number(receivedAt));
    return this.getAfterHoursOrder(Number(res.lastInsertRowid));
  }

  getAfterHoursOrder(queueId) {
    return this._mapQueuedOrderRow(
      this.db.prepare('SELECT * FROM after_hours_order_queue WHERE id = ?').get(Number(queueId))
    );
  }

  getAfterHoursOrdersByStatus(statuses = ['QUEUED'], limit = 5000) {
    const list = Array.isArray(statuses) ? statuses : [statuses];
    const ph = list.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT * FROM after_hours_order_queue WHERE status IN (${ph}) ORDER BY id ASC LIMIT ?`)
      .all(...list, Number(limit));
    return rows.map((r) => this._mapQueuedOrderRow(r));
  }

  getRecentAfterHoursOrders(limit = 50, accountId = null) {
    const rows = accountId
      ? this.db
          .prepare('SELECT * FROM after_hours_order_queue WHERE account_id = ? ORDER BY id DESC LIMIT ?')
          .all(String(accountId), Number(limit))
      : this.db.prepare('SELECT * FROM after_hours_order_queue ORDER BY id DESC LIMIT ?').all(Number(limit));
    return rows.map((r) => this._mapQueuedOrderRow(r));
  }

  getDueScheduledAfterHoursOrders(nowMs, limit = 5) {
    const rows = this.db
      .prepare(
        "SELECT * FROM after_hours_order_queue WHERE status = 'SCHEDULED' AND scheduled_for_at <= ? ORDER BY id ASC LIMIT ?"
      )
      .all(Number(nowMs), Number(limit));
    return rows.map((r) => this._mapQueuedOrderRow(r));
  }

  scheduleAfterHoursBatch(assignments) {
    if (!Array.isArray(assignments) || assignments.length === 0) return 0;
    const stmt = this.db.prepare(`
      UPDATE after_hours_order_queue
      SET status = 'SCHEDULED', scheduled_for_at = ?
      WHERE id = ? AND status = 'QUEUED'
    `);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const a of assignments) {
        stmt.run(Number(a.scheduledForAt), Number(a.queueId));
      }
      this.db.exec('COMMIT;');
      return assignments.length;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  completeAfterHoursOrder(queueId, { status, executedAt = Date.now(), result = null, errorMessage = null }) {
    this.db.prepare(`
      UPDATE after_hours_order_queue
      SET status = ?, executed_at = ?, result_json = ?, error_message = ?
      WHERE id = ?
    `).run(
      String(status),
      Number(executedAt),
      result ? JSON.stringify(result) : null,
      errorMessage ? String(errorMessage) : null,
      Number(queueId)
    );
    return this.getAfterHoursOrder(queueId);
  }

  cancelAfterHoursOrder(queueId, accountId = null) {
    const existing = this.getAfterHoursOrder(queueId);
    if (!existing) throw new Error(`Queued order #${queueId} not found`);
    if (accountId && accountId !== 'TEACHER' && existing.accountId !== accountId) {
      throw new Error(`Queued order #${queueId} does not belong to account ${accountId}`);
    }
    if (existing.status !== 'QUEUED' && existing.status !== 'SCHEDULED') {
      throw new Error(`Queued order #${queueId} cannot be cancelled (status: ${existing.status})`);
    }
    return this.completeAfterHoursOrder(queueId, {
      status: 'CANCELLED',
      executedAt: Date.now(),
      errorMessage: 'Cancelled prior to execution'
    });
  }

  getAfterHoursQueueCounts() {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS cnt FROM after_hours_order_queue GROUP BY status')
      .all();
    const counts = { QUEUED: 0, SCHEDULED: 0, EXECUTED: 0, FAILED: 0, CANCELLED: 0 };
    for (const r of rows) {
      counts[r.status] = Number(r.cnt);
    }
    const nextSched = this.db
      .prepare("SELECT MIN(scheduled_for_at) AS nextAt FROM after_hours_order_queue WHERE status = 'SCHEDULED'")
      .get();
    return {
      ...counts,
      pendingTotal: counts.QUEUED + counts.SCHEDULED,
      nextScheduledAt: nextSched?.nextAt ? Number(nextSched.nextAt) : null
    };
  }
}
