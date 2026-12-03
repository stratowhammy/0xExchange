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
        created_at INTEGER NOT NULL,
        is_governor INTEGER NOT NULL DEFAULT 0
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
        closed_at INTEGER,
        take_profit_price REAL,
        stop_loss_price REAL
      );

      CREATE INDEX IF NOT EXISTS idx_margin_owner_status ON margin_positions(account_id, status);
      CREATE INDEX IF NOT EXISTS idx_margin_symbol_status ON margin_positions(symbol, status);

      CREATE TABLE IF NOT EXISTS spot_brackets (
        bracket_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        quantity REAL NOT NULL,
        remaining_qty REAL NOT NULL,
        entry_order_id INTEGER,
        tp_order_id INTEGER,
        take_profit_price REAL,
        stop_loss_price REAL,
        status TEXT NOT NULL,
        trigger_order_id INTEGER,
        trigger_price REAL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_spot_brackets_symbol_status ON spot_brackets(symbol, status);
      CREATE INDEX IF NOT EXISTS idx_spot_brackets_owner ON spot_brackets(account_id, status);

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

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS p2p_transfers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_account_id TEXT NOT NULL,
        to_account_id TEXT NOT NULL,
        from_account_number TEXT,
        to_account_number TEXT,
        amount_delta REAL NOT NULL,
        memo TEXT,
        initiated_by TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_p2p_from_ts ON p2p_transfers(from_account_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_p2p_to_ts ON p2p_transfers(to_account_id, timestamp DESC);

      CREATE TABLE IF NOT EXISTS etf_collateral_holdings (
        etf_symbol TEXT NOT NULL,
        component_symbol TEXT NOT NULL,
        quantity REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (etf_symbol, component_symbol)
      );

      CREATE TABLE IF NOT EXISTS monetary_supply_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        estimated_total_delta REAL NOT NULL,
        user_circulating_delta REAL NOT NULL,
        market_maker_float_delta REAL NOT NULL,
        total_debt_transacted_delta REAL NOT NULL,
        active_economy_debt_delta REAL NOT NULL,
        ai_index_value REAL NOT NULL,
        policy_rate REAL NOT NULL,
        inflation_cpi REAL NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_monetary_hist_ts ON monetary_supply_history(timestamp DESC);

      CREATE TABLE IF NOT EXISTS invite_codes (
        code TEXT PRIMARY KEY,
        label TEXT,
        max_uses INTEGER NOT NULL DEFAULT 1,
        uses_count INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL DEFAULT 'admin',
        created_at INTEGER NOT NULL,
        last_used_at INTEGER
      );
    `);

    const cols = this.db.prepare('PRAGMA table_info(accounts)').all().map((c) => c.name);
    if (!cols.includes('account_number')) {
      this.db.exec('ALTER TABLE accounts ADD COLUMN account_number TEXT;');
    }
    if (!cols.includes('password_hash')) {
      this.db.exec('ALTER TABLE accounts ADD COLUMN password_hash TEXT;');
    }
    if (!cols.includes('is_governor')) {
      this.db.exec('ALTER TABLE accounts ADD COLUMN is_governor INTEGER NOT NULL DEFAULT 0;');
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_number ON accounts(account_number);');

    const marginCols = this.db.prepare('PRAGMA table_info(margin_positions)').all().map((c) => c.name);
    if (!marginCols.includes('take_profit_price')) {
      this.db.exec('ALTER TABLE margin_positions ADD COLUMN take_profit_price REAL;');
    }
    if (!marginCols.includes('stop_loss_price')) {
      this.db.exec('ALTER TABLE margin_positions ADD COLUMN stop_loss_price REAL;');
    }

    // One-time migration from legacy DTB-* bond series codes to TB-*
    this.db.exec(`
      UPDATE treasury_bonds
      SET series_code = REPLACE(series_code, 'DTB-', 'TB-'),
          series_name = REPLACE(series_name, 'Delta T-', 'T-')
      WHERE series_code LIKE 'DTB-%';

      UPDATE bond_transactions
      SET series_code = REPLACE(series_code, 'DTB-', 'TB-')
      WHERE series_code LIKE 'DTB-%';
    `);
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  reopen() {
    this.close();
    this.db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this._initSchema();
  }

  backupToFile(destPath) {
    if (this.dbPath === ':memory:') {
      throw new Error('Cannot backup an in-memory database directly without file persistence.');
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    if (fs.existsSync(destPath)) {
      fs.unlinkSync(destPath);
    }
    const escaped = destPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}';`);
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
      DELETE FROM spot_brackets;
      DELETE FROM after_hours_order_queue;
      DELETE FROM sessions WHERE role != 'ADMIN';
      DELETE FROM p2p_transfers;
      DELETE FROM etf_collateral_holdings;
      DELETE FROM monetary_supply_history;
    `);
  }

  hasAnyMarkets() {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM market_state').get();
    return Number(row.cnt) > 0;
  }

  upsertAccount({
    id,
    displayName,
    role = 'STUDENT',
    initialDelta = 100000,
    createdAt = Date.now(),
    accountNumber = null,
    passwordHash = null
  }) {
    this.db.prepare(`
      INSERT INTO accounts (id, display_name, role, initial_delta, created_at, account_number, password_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        role = excluded.role,
        account_number = COALESCE(excluded.account_number, accounts.account_number),
        password_hash = COALESCE(excluded.password_hash, accounts.password_hash)
    `).run(id, displayName, role, initialDelta, createdAt, accountNumber ?? null, passwordHash ?? null);
  }

  getAccounts() {
    return this.db
      .prepare(
        'SELECT id, display_name AS displayName, role, initial_delta AS initialDelta, created_at AS createdAt, account_number AS accountNumber, is_governor AS isGovernor FROM accounts ORDER BY role DESC, id ASC'
      )
      .all();
  }

  getAccount(id) {
    return this.db
      .prepare(
        'SELECT id, display_name AS displayName, role, initial_delta AS initialDelta, created_at AS createdAt, account_number AS accountNumber, is_governor AS isGovernor FROM accounts WHERE id = ?'
      )
      .get(id);
  }

  getAccountByNumber(accountNumber) {
    return this.db
      .prepare(
        'SELECT id, display_name AS displayName, role, initial_delta AS initialDelta, created_at AS createdAt, account_number AS accountNumber, is_governor AS isGovernor FROM accounts WHERE account_number = ?'
      )
      .get(String(accountNumber || '').trim());
  }

  getAccountByIdentifier(identifier) {
    const clean = String(identifier || '').trim();
    if (!clean) return null;
    if (/^\d{6}$/.test(clean)) {
      const byNum = this.getAccountByNumber(clean);
      if (byNum) return byNum;
    }
    const byId = this.db
      .prepare(
        'SELECT id, display_name AS displayName, role, initial_delta AS initialDelta, created_at AS createdAt, account_number AS accountNumber, is_governor AS isGovernor FROM accounts WHERE LOWER(id) = LOWER(?)'
      )
      .get(clean);
    if (byId) return byId;
    return this.db
      .prepare(
        'SELECT id, display_name AS displayName, role, initial_delta AS initialDelta, created_at AS createdAt, account_number AS accountNumber, is_governor AS isGovernor FROM accounts WHERE LOWER(display_name) = LOWER(?)'
      )
      .get(clean);
  }

  getAccountWithAuth(identifier) {
    const clean = String(identifier || '').trim();
    if (!clean) return null;
    if (/^\d{6}$/.test(clean)) {
      const byNum = this.db
        .prepare(
          'SELECT id, display_name AS displayName, role, initial_delta AS initialDelta, created_at AS createdAt, account_number AS accountNumber, password_hash AS passwordHash, is_governor AS isGovernor FROM accounts WHERE account_number = ?'
        )
        .get(clean);
      if (byNum) return byNum;
    }
    const byId = this.db
      .prepare(
        'SELECT id, display_name AS displayName, role, initial_delta AS initialDelta, created_at AS createdAt, account_number AS accountNumber, password_hash AS passwordHash, is_governor AS isGovernor FROM accounts WHERE LOWER(id) = LOWER(?)'
      )
      .get(clean);
    if (byId) return byId;
    return this.db
      .prepare(
        'SELECT id, display_name AS displayName, role, initial_delta AS initialDelta, created_at AS createdAt, account_number AS accountNumber, password_hash AS passwordHash, is_governor AS isGovernor FROM accounts WHERE LOWER(display_name) = LOWER(?)'
      )
      .get(clean);
  }

  setAccountCredentials(id, { accountNumber = null, passwordHash = null } = {}) {
    if (accountNumber !== null && accountNumber !== undefined) {
      this.db.prepare('UPDATE accounts SET account_number = ? WHERE id = ?').run(String(accountNumber), id);
    }
    if (passwordHash !== null && passwordHash !== undefined) {
      this.db.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?').run(String(passwordHash), id);
    }
    return this.getAccount(id);
  }

  setAccountGovernor(id, isGovernor) {
    this.db.prepare('UPDATE accounts SET is_governor = ? WHERE id = ?').run(isGovernor ? 1 : 0, id);
    return this.getAccount(id);
  }

  deleteAccountData(accountId) {
    const cleanId = String(accountId || '').trim();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db.prepare('DELETE FROM sessions WHERE account_id = ?').run(cleanId);
      this.db.prepare('DELETE FROM after_hours_order_queue WHERE account_id = ?').run(cleanId);
      this.db.prepare('DELETE FROM spot_brackets WHERE account_id = ?').run(cleanId);
      this.db.prepare('DELETE FROM margin_positions WHERE account_id = ?').run(cleanId);
      this.db.prepare('DELETE FROM orders WHERE owner_id = ?').run(cleanId);
      this.db.prepare('DELETE FROM treasury_bonds WHERE account_id = ?').run(cleanId);
      this.db.prepare('DELETE FROM bond_transactions WHERE account_id = ?').run(cleanId);
      this.db.prepare('DELETE FROM p2p_transfers WHERE from_account_id = ? OR to_account_id = ?').run(cleanId, cleanId);
      this.db.prepare('DELETE FROM balances WHERE account_id = ?').run(cleanId);
      this.db.prepare('DELETE FROM accounts WHERE id = ?').run(cleanId);
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    return { deletedAccountId: cleanId };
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
      closedAt: r.closed_at !== null && r.closed_at !== undefined ? Number(r.closed_at) : null,
      takeProfitPrice: r.take_profit_price !== null && r.take_profit_price !== undefined ? Number(r.take_profit_price) : null,
      stopLossPrice: r.stop_loss_price !== null && r.stop_loss_price !== undefined ? Number(r.stop_loss_price) : null
    };
  }

  insertMarginPosition(p) {
    this.db.prepare(`
      INSERT INTO margin_positions (
        position_id, account_id, symbol, side, leverage, quantity, entry_price,
        notional_delta, collateral_delta, borrowed_delta, borrow_rate_pct,
        maintenance_margin_ratio, liquidation_price, accrued_interest_delta,
        last_interest_at, status, close_price, realized_pnl_delta, opened_at, closed_at,
        take_profit_price, stop_loss_price
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      p.closedAt ?? null,
      p.takeProfitPrice ?? null,
      p.stopLossPrice ?? null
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
          closed_at = ?,
          take_profit_price = ?,
          stop_loss_price = ?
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
      p.takeProfitPrice ?? null,
      p.stopLossPrice ?? null,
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

  _mapBracketRow(r) {
    if (!r) return null;
    return {
      bracketId: r.bracket_id,
      accountId: r.account_id,
      symbol: r.symbol,
      side: r.side,
      quantity: Number(r.quantity),
      remainingQty: Number(r.remaining_qty),
      entryOrderId: r.entry_order_id !== null && r.entry_order_id !== undefined ? Number(r.entry_order_id) : null,
      tpOrderId: r.tp_order_id !== null && r.tp_order_id !== undefined ? Number(r.tp_order_id) : null,
      takeProfitPrice: r.take_profit_price !== null && r.take_profit_price !== undefined ? Number(r.take_profit_price) : null,
      stopLossPrice: r.stop_loss_price !== null && r.stop_loss_price !== undefined ? Number(r.stop_loss_price) : null,
      status: r.status,
      triggerOrderId: r.trigger_order_id !== null && r.trigger_order_id !== undefined ? Number(r.trigger_order_id) : null,
      triggerPrice: r.trigger_price !== null && r.trigger_price !== undefined ? Number(r.trigger_price) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at)
    };
  }

  insertSpotBracket(b) {
    this.db.prepare(`
      INSERT INTO spot_brackets (
        bracket_id, account_id, symbol, side, quantity, remaining_qty,
        entry_order_id, tp_order_id, take_profit_price, stop_loss_price,
        status, trigger_order_id, trigger_price, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      b.bracketId,
      b.accountId,
      b.symbol,
      b.side,
      b.quantity,
      b.remainingQty,
      b.entryOrderId ?? null,
      b.tpOrderId ?? null,
      b.takeProfitPrice ?? null,
      b.stopLossPrice ?? null,
      b.status,
      b.triggerOrderId ?? null,
      b.triggerPrice ?? null,
      b.createdAt,
      b.updatedAt
    );
    return this.getSpotBracket(b.bracketId);
  }

  updateSpotBracket(b) {
    this.db.prepare(`
      UPDATE spot_brackets
      SET remaining_qty = ?,
          entry_order_id = ?,
          tp_order_id = ?,
          take_profit_price = ?,
          stop_loss_price = ?,
          status = ?,
          trigger_order_id = ?,
          trigger_price = ?,
          updated_at = ?
      WHERE bracket_id = ?
    `).run(
      b.remainingQty,
      b.entryOrderId ?? null,
      b.tpOrderId ?? null,
      b.takeProfitPrice ?? null,
      b.stopLossPrice ?? null,
      b.status,
      b.triggerOrderId ?? null,
      b.triggerPrice ?? null,
      b.updatedAt,
      b.bracketId
    );
    return this.getSpotBracket(b.bracketId);
  }

  getSpotBracket(bracketId) {
    return this._mapBracketRow(
      this.db.prepare('SELECT * FROM spot_brackets WHERE bracket_id = ?').get(String(bracketId))
    );
  }

  getActiveSpotBrackets(symbol = null) {
    const rows = symbol
      ? this.db
          .prepare("SELECT * FROM spot_brackets WHERE status = 'ACTIVE' AND symbol = ? ORDER BY created_at ASC")
          .all(String(symbol).toUpperCase())
      : this.db.prepare("SELECT * FROM spot_brackets WHERE status = 'ACTIVE' ORDER BY created_at ASC").all();
    return rows.map((r) => this._mapBracketRow(r));
  }

  getSpotBracketsByOwner(accountId, includeClosed = false) {
    const rows = includeClosed
      ? this.db
          .prepare('SELECT * FROM spot_brackets WHERE account_id = ? ORDER BY created_at DESC LIMIT 100')
          .all(String(accountId))
      : this.db
          .prepare("SELECT * FROM spot_brackets WHERE account_id = ? AND status IN ('PENDING_ENTRY', 'ACTIVE') ORDER BY created_at DESC")
          .all(String(accountId));
    return rows.map((r) => this._mapBracketRow(r));
  }

  getPendingBracketByEntryOrder(symbol, entryOrderId) {
    return this._mapBracketRow(
      this.db
        .prepare("SELECT * FROM spot_brackets WHERE symbol = ? AND entry_order_id = ? AND status = 'PENDING_ENTRY' LIMIT 1")
        .get(String(symbol).toUpperCase(), Number(entryOrderId))
    );
  }

  getActiveBracketByTpOrder(symbol, tpOrderId) {
    return this._mapBracketRow(
      this.db
        .prepare("SELECT * FROM spot_brackets WHERE symbol = ? AND tp_order_id = ? AND status = 'ACTIVE' LIMIT 1")
        .get(String(symbol).toUpperCase(), Number(tpOrderId))
    );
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

  // ---- Sessions ----

  createSession({ token, accountId, role, createdAt = Date.now(), expiresAt }) {
    this.db.prepare(`
      INSERT INTO sessions (token, account_id, role, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(token, accountId, role, Number(createdAt), Number(expiresAt));
    return this.getSession(token);
  }

  getSession(token) {
    if (!token) return null;
    return this.db
      .prepare(`
        SELECT s.token, s.account_id AS accountId, s.role, s.created_at AS createdAt, s.expires_at AS expiresAt,
               a.display_name AS displayName, a.account_number AS accountNumber, a.is_governor AS isGovernor
        FROM sessions s
        JOIN accounts a ON a.id = s.account_id
        WHERE s.token = ?
      `)
      .get(String(token));
  }

  deleteSession(token) {
    if (!token) return;
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(String(token));
  }

  purgeExpiredSessions(now = Date.now()) {
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Number(now));
  }

  // ---- Invite Codes ----

  createInviteCode({
    code,
    label = '',
    maxUses = 1,
    expiresAt = null,
    createdBy = 'admin',
    createdAt = Date.now()
  }) {
    const cleanCode = String(code || '').trim().toUpperCase();
    this.db.prepare(`
      INSERT INTO invite_codes (code, label, max_uses, uses_count, expires_at, revoked, created_by, created_at)
      VALUES (?, ?, ?, 0, ?, 0, ?, ?)
    `).run(cleanCode, String(label || '').trim(), Number(maxUses), expiresAt ? Number(expiresAt) : null, createdBy, Number(createdAt));
    return this.getInviteCode(cleanCode);
  }

  getInviteCode(code) {
    const cleanCode = String(code || '').trim().toUpperCase();
    if (!cleanCode) return null;
    return this.db
      .prepare(`
        SELECT code, label, max_uses AS maxUses, uses_count AS usesCount,
               expires_at AS expiresAt, revoked, created_by AS createdBy,
               created_at AS createdAt, last_used_at AS lastUsedAt
        FROM invite_codes
        WHERE UPPER(code) = UPPER(?)
      `)
      .get(cleanCode);
  }

  listInviteCodes() {
    return this.db
      .prepare(`
        SELECT code, label, max_uses AS maxUses, uses_count AS usesCount,
               expires_at AS expiresAt, revoked, created_by AS createdBy,
               created_at AS createdAt, last_used_at AS lastUsedAt
        FROM invite_codes
        ORDER BY created_at DESC
      `)
      .all();
  }

  consumeInviteCode(code, now = Date.now()) {
    const cleanCode = String(code || '').trim().toUpperCase();
    const res = this.db.prepare(`
      UPDATE invite_codes
      SET uses_count = uses_count + 1,
          last_used_at = ?
      WHERE UPPER(code) = UPPER(?)
        AND revoked = 0
        AND (expires_at IS NULL OR expires_at > ?)
        AND (max_uses = 0 OR uses_count < max_uses)
    `).run(Number(now), cleanCode, Number(now));
    return res.changes > 0 ? this.getInviteCode(cleanCode) : null;
  }

  revokeInviteCode(code) {
    const cleanCode = String(code || '').trim().toUpperCase();
    this.db.prepare('UPDATE invite_codes SET revoked = 1 WHERE UPPER(code) = UPPER(?)').run(cleanCode);
    return this.getInviteCode(cleanCode);
  }

  // ---- Peer-to-Peer Transfers ----

  insertP2PTransfer({
    fromAccountId,
    toAccountId,
    fromAccountNumber = null,
    toAccountNumber = null,
    amountDelta,
    memo = '',
    initiatedBy,
    timestamp = Date.now()
  }) {
    const res = this.db.prepare(`
      INSERT INTO p2p_transfers (
        from_account_id, to_account_id, from_account_number, to_account_number,
        amount_delta, memo, initiated_by, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      fromAccountId,
      toAccountId,
      fromAccountNumber,
      toAccountNumber,
      Number(amountDelta),
      String(memo || ''),
      String(initiatedBy || fromAccountId),
      Number(timestamp)
    );
    return this.db
      .prepare(`
        SELECT id, from_account_id AS fromAccountId, to_account_id AS toAccountId,
               from_account_number AS fromAccountNumber, to_account_number AS toAccountNumber,
               amount_delta AS amountDelta, memo, initiated_by AS initiatedBy, timestamp
        FROM p2p_transfers WHERE id = ?
      `)
      .get(Number(res.lastInsertRowid));
  }

  getP2PTransfersForAccount(accountId, limit = 50) {
    return this.db
      .prepare(`
        SELECT id, from_account_id AS fromAccountId, to_account_id AS toAccountId,
               from_account_number AS fromAccountNumber, to_account_number AS toAccountNumber,
               amount_delta AS amountDelta, memo, initiated_by AS initiatedBy, timestamp
        FROM p2p_transfers
        WHERE from_account_id = ? OR to_account_id = ?
        ORDER BY timestamp DESC, id DESC
        LIMIT ?
      `)
      .all(String(accountId), String(accountId), Number(limit));
  }

  getAllP2PTransfers(limit = 100) {
    return this.db
      .prepare(`
        SELECT id, from_account_id AS fromAccountId, to_account_id AS toAccountId,
               from_account_number AS fromAccountNumber, to_account_number AS toAccountNumber,
               amount_delta AS amountDelta, memo, initiated_by AS initiatedBy, timestamp
        FROM p2p_transfers
        ORDER BY timestamp DESC, id DESC
        LIMIT ?
      `)
      .all(Number(limit));
  }

  // ---- ETF Collateral Holdings ----

  getEtfCollateral(etfSymbol = null) {
    const rows = etfSymbol
      ? this.db
          .prepare(
            'SELECT etf_symbol AS etfSymbol, component_symbol AS componentSymbol, quantity, updated_at AS updatedAt FROM etf_collateral_holdings WHERE etf_symbol = ? ORDER BY component_symbol ASC'
          )
          .all(String(etfSymbol).toUpperCase())
      : this.db
          .prepare(
            'SELECT etf_symbol AS etfSymbol, component_symbol AS componentSymbol, quantity, updated_at AS updatedAt FROM etf_collateral_holdings ORDER BY etf_symbol ASC, component_symbol ASC'
          )
          .all();
    return rows.map((r) => ({ ...r, quantity: Number(r.quantity), updatedAt: Number(r.updatedAt) }));
  }

  adjustEtfCollateral(etfSymbol, componentSymbol, deltaQty, now = Date.now()) {
    const etf = String(etfSymbol).toUpperCase();
    const comp = String(componentSymbol).toUpperCase();
    const row = this.db
      .prepare('SELECT quantity FROM etf_collateral_holdings WHERE etf_symbol = ? AND component_symbol = ?')
      .get(etf, comp);
    const cur = row ? Number(row.quantity) : 0;
    const next = Math.max(0, Number((cur + Number(deltaQty)).toFixed(6)));
    this.setEtfCollateral(etf, comp, next, now);
    return next;
  }

  setEtfCollateral(etfSymbol, componentSymbol, quantity, now = Date.now()) {
    const etf = String(etfSymbol).toUpperCase();
    const comp = String(componentSymbol).toUpperCase();
    this.db.prepare(`
      INSERT INTO etf_collateral_holdings (etf_symbol, component_symbol, quantity, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(etf_symbol, component_symbol) DO UPDATE SET
        quantity = excluded.quantity,
        updated_at = excluded.updated_at
    `).run(etf, comp, Number(quantity), Number(now));
  }

  // ---- Monetary Supply Time-Series History ----

  insertMonetarySupplySnapshot(snap) {
    const res = this.db.prepare(`
      INSERT INTO monetary_supply_history (
        timestamp, estimated_total_delta, user_circulating_delta, market_maker_float_delta,
        total_debt_transacted_delta, active_economy_debt_delta, ai_index_value, policy_rate, inflation_cpi
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      Number(snap.timestamp || Date.now()),
      Number(snap.estimatedTotalDeltaInCirculation || 0),
      Number(snap.userCirculatingDelta || 0),
      Number(snap.marketMakerFloatDelta || 0),
      Number(snap.totalDebtTransactedDelta || 0),
      Number(snap.activeEconomyDebtDelta || 0),
      Number(snap.aiIndexValue || 1000),
      Number(snap.policyRate || 4.25),
      Number(snap.inflationCpi || 3.4)
    );
    return Number(res.lastInsertRowid);
  }

  getMonetarySupplyHistory(limit = 240) {
    const rows = this.db
      .prepare(`
        SELECT id, timestamp,
               estimated_total_delta AS estimatedTotalDeltaInCirculation,
               user_circulating_delta AS userCirculatingDelta,
               market_maker_float_delta AS marketMakerFloatDelta,
               total_debt_transacted_delta AS totalDebtTransactedDelta,
               active_economy_debt_delta AS activeEconomyDebtDelta,
               ai_index_value AS aiIndexValue,
               policy_rate AS policyRate,
               inflation_cpi AS inflationCpi
        FROM monetary_supply_history
        ORDER BY timestamp DESC, id DESC
        LIMIT ?
      `)
      .all(Number(limit));
    return rows.reverse();
  }
}
