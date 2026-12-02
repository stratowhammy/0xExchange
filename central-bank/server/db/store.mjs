import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class DeltaCbStore {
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
      CREATE TABLE IF NOT EXISTS cb_session (
        id TEXT PRIMARY KEY,
        chair_name TEXT NOT NULL,
        play_mode TEXT NOT NULL DEFAULT 'first_person',
        difficulty TEXT NOT NULL DEFAULT 'normal',
        economy_type TEXT NOT NULL DEFAULT 'large_hegemon',
        volatility TEXT NOT NULL DEFAULT 'normal',
        status TEXT NOT NULL DEFAULT 'active',
        current_year INTEGER NOT NULL DEFAULT 1,
        current_month INTEGER NOT NULL DEFAULT 1,
        total_months_elapsed INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1,
        economic_state_json TEXT NOT NULL,
        chair_state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turn_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        year INTEGER NOT NULL,
        month INTEGER NOT NULL,
        quarter INTEGER NOT NULL,
        month_in_quarter INTEGER NOT NULL,
        action_type TEXT NOT NULL,
        action_value TEXT NOT NULL,
        statement TEXT NOT NULL DEFAULT '',
        economic_snapshot_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS press_dispatches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        year INTEGER NOT NULL,
        month INTEGER NOT NULL,
        publisher TEXT NOT NULL,
        headline TEXT NOT NULL,
        body TEXT NOT NULL,
        tone TEXT NOT NULL,
        urgency TEXT NOT NULL,
        featured_variable TEXT NOT NULL,
        byline TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bond_ledger (
        bond_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        series_code TEXT NOT NULL,
        principal_delta REAL NOT NULL,
        annual_rate_pct REAL NOT NULL,
        status TEXT NOT NULL,
        accrued_interest_delta REAL NOT NULL DEFAULT 0,
        paid_interest_delta REAL NOT NULL DEFAULT 0,
        purchased_at INTEGER NOT NULL,
        matures_at INTEGER NOT NULL,
        redeemed_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oxnet_telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        exchange_index REAL,
        ohm_price REAL,
        zta_price REAL,
        nrg_price REAL,
        cmp_price REAL,
        total_volume_delta REAL NOT NULL DEFAULT 0,
        circulating_delta REAL NOT NULL DEFAULT 0,
        locked_delta REAL NOT NULL DEFAULT 0,
        active_bond_principal REAL NOT NULL DEFAULT 0,
        trader_count INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        received_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS integration_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        direction TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  close() {
    this.db.close();
  }

  getActiveSession() {
    const row = this.db.prepare('SELECT * FROM cb_session LIMIT 1').get();
    if (!row) return null;
    return {
      id: row.id,
      chair_name: row.chair_name,
      play_mode: row.play_mode,
      difficulty: row.difficulty,
      economy_type: row.economy_type,
      volatility: row.volatility,
      status: row.status,
      current_year: row.current_year,
      current_month: row.current_month,
      total_months_elapsed: row.total_months_elapsed,
      revision: row.revision,
      economic_state: JSON.parse(row.economic_state_json),
      chair_state: JSON.parse(row.chair_state_json),
      updated_at: row.updated_at
    };
  }

  saveSession(session) {
    this.db.prepare(`
      INSERT INTO cb_session (
        id, chair_name, play_mode, difficulty, economy_type, volatility, status,
        current_year, current_month, total_months_elapsed, revision,
        economic_state_json, chair_state_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        chair_name = excluded.chair_name,
        play_mode = excluded.play_mode,
        difficulty = excluded.difficulty,
        economy_type = excluded.economy_type,
        volatility = excluded.volatility,
        status = excluded.status,
        current_year = excluded.current_year,
        current_month = excluded.current_month,
        total_months_elapsed = excluded.total_months_elapsed,
        revision = excluded.revision,
        economic_state_json = excluded.economic_state_json,
        chair_state_json = excluded.chair_state_json,
        updated_at = excluded.updated_at
    `).run(
      session.id,
      session.chair_name,
      session.play_mode || 'first_person',
      session.difficulty || 'normal',
      session.economy_type || 'large_hegemon',
      session.volatility || 'normal',
      session.status || 'active',
      session.current_year,
      session.current_month,
      session.total_months_elapsed,
      session.revision,
      JSON.stringify(session.economic_state),
      JSON.stringify(session.chair_state),
      session.updated_at || Date.now()
    );
  }

  resetSessionStorage() {
    this.db.exec(`
      DELETE FROM cb_session;
      DELETE FROM turn_history;
      DELETE FROM press_dispatches;
    `);
  }

  insertTurnHistory({ year, month, quarter, monthInQuarter, actionType, actionValue, statement = '', economicState, createdAt = Date.now() }) {
    this.db.prepare(`
      INSERT INTO turn_history (
        year, month, quarter, month_in_quarter, action_type, action_value, statement, economic_snapshot_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      year,
      month,
      quarter,
      monthInQuarter,
      actionType,
      String(actionValue ?? ''),
      statement || '',
      JSON.stringify(economicState),
      createdAt
    );
  }

  getTurnHistory(limit = 60) {
    const rows = this.db.prepare(`
      SELECT id, year, month, quarter, month_in_quarter AS monthInQuarter,
             action_type AS actionType, action_value AS actionValue, statement,
             economic_snapshot_json AS economicSnapshotJson, created_at AS createdAt
      FROM turn_history
      ORDER BY id ASC
      LIMIT ?
    `).all(limit);
    return rows.map((r) => ({
      id: r.id,
      year: r.year,
      month: r.month,
      quarter: r.quarter,
      monthInQuarter: r.monthInQuarter,
      actionType: r.actionType,
      actionValue: r.actionValue,
      statement: r.statement,
      economicSnapshot: JSON.parse(r.economicSnapshotJson),
      createdAt: r.createdAt
    }));
  }

  insertPressDispatches(year, month, dispatches, createdAt = Date.now()) {
    const stmt = this.db.prepare(`
      INSERT INTO press_dispatches (
        year, month, publisher, headline, body, tone, urgency, featured_variable, byline, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const d of dispatches) {
      stmt.run(
        year,
        month,
        d.publisher,
        d.headline,
        d.body,
        d.tone || 'neutral',
        d.urgency || 'low',
        d.featured_variable || 'interest_rate',
        d.byline || '',
        createdAt
      );
    }
  }

  getLatestPressDispatches(limit = 12) {
    return this.db.prepare(`
      SELECT id, year, month, publisher, headline, body, tone, urgency,
             featured_variable AS featuredVariable, byline, created_at AS createdAt
      FROM press_dispatches
      ORDER BY id DESC
      LIMIT ?
    `).all(limit);
  }

  upsertBond(bond) {
    this.db.prepare(`
      INSERT INTO bond_ledger (
        bond_id, account_id, display_name, series_code, principal_delta, annual_rate_pct,
        status, accrued_interest_delta, paid_interest_delta, purchased_at, matures_at, redeemed_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bond_id) DO UPDATE SET
        display_name = excluded.display_name,
        status = excluded.status,
        accrued_interest_delta = excluded.accrued_interest_delta,
        paid_interest_delta = excluded.paid_interest_delta,
        redeemed_at = excluded.redeemed_at,
        updated_at = excluded.updated_at
    `).run(
      bond.bondId,
      bond.accountId,
      bond.displayName || bond.accountId,
      bond.seriesCode,
      Number(bond.principalDelta),
      Number(bond.annualRatePct),
      bond.status || 'ACTIVE',
      Number(bond.accruedInterestDelta || 0),
      Number(bond.paidInterestDelta || 0),
      Number(bond.purchasedAt || Date.now()),
      Number(bond.maturesAt || Date.now()),
      bond.redeemedAt ? Number(bond.redeemedAt) : null,
      Date.now()
    );
  }

  getBondLedger(limit = 200) {
    return this.db.prepare(`
      SELECT bond_id AS bondId, account_id AS accountId, display_name AS displayName,
             series_code AS seriesCode, principal_delta AS principalDelta,
             annual_rate_pct AS annualRatePct, status,
             accrued_interest_delta AS accruedInterestDelta,
             paid_interest_delta AS paidInterestDelta,
             purchased_at AS purchasedAt, matures_at AS maturesAt,
             redeemed_at AS redeemedAt, updated_at AS updatedAt
      FROM bond_ledger
      ORDER BY purchased_at DESC
      LIMIT ?
    `).all(limit);
  }

  clearBondLedger() {
    this.db.exec('DELETE FROM bond_ledger;');
  }

  insertTelemetry(t) {
    this.db.prepare(`
      INSERT INTO oxnet_telemetry (
        exchange_index, ohm_price, zta_price, nrg_price, cmp_price,
        total_volume_delta, circulating_delta, locked_delta, active_bond_principal,
        trader_count, payload_json, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      t.exchangeIndex ?? null,
      t.ohmPrice ?? null,
      t.ztaPrice ?? null,
      t.nrgPrice ?? null,
      t.cmpPrice ?? null,
      Number(t.totalVolumeDelta || 0),
      Number(t.circulatingDelta || 0),
      Number(t.lockedDelta || 0),
      Number(t.activeBondPrincipal || 0),
      Number(t.traderCount || 0),
      JSON.stringify(t.raw || t),
      t.receivedAt || Date.now()
    );
  }

  getLatestTelemetry() {
    const row = this.db.prepare(`
      SELECT id, exchange_index AS exchangeIndex, ohm_price AS ohmPrice, zta_price AS ztaPrice,
             nrg_price AS nrgPrice, cmp_price AS cmpPrice, total_volume_delta AS totalVolumeDelta,
             circulating_delta AS circulatingDelta, locked_delta AS lockedDelta,
             active_bond_principal AS activeBondPrincipal, trader_count AS traderCount,
             payload_json AS payloadJson, received_at AS receivedAt
      FROM oxnet_telemetry
      ORDER BY id DESC
      LIMIT 1
    `).get();
    if (!row) return null;
    return {
      ...row,
      payload: JSON.parse(row.payloadJson)
    };
  }

  insertIntegrationLog({ direction, endpoint, statusCode, summary, payload = {}, createdAt = Date.now() }) {
    this.db.prepare(`
      INSERT INTO integration_log (direction, endpoint, status_code, summary, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(direction, endpoint, Number(statusCode || 200), summary, JSON.stringify(payload), createdAt);
  }

  getIntegrationLogs(limit = 40) {
    const rows = this.db.prepare(`
      SELECT id, direction, endpoint, status_code AS statusCode, summary, payload_json AS payloadJson, created_at AS createdAt
      FROM integration_log
      ORDER BY id DESC
      LIMIT ?
    `).all(limit);
    return rows.map((r) => ({
      ...r,
      payload: JSON.parse(r.payloadJson)
    }));
  }
}
