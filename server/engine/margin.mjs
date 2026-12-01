import { clamp, roundToStep } from './precision.mjs';

export const LONG_LEVERAGE_MIN = 2;
export const LONG_LEVERAGE_MAX = 5;
export const SHORT_LEVERAGE_MIN = 1;
export const SHORT_LEVERAGE_MAX = 5;

/**
 * Tiered maintenance margin ratio scaled by total leveraged notional size.
 * Larger leveraged positions carry slightly tighter liquidation buffers,
 * mirroring real-world institutional margin engines.
 */
export function computeMaintenanceMarginRatio(notionalDelta) {
  const n = Number(notionalDelta || 0);
  if (n > 300_000) return 0.08;
  if (n > 150_000) return 0.07;
  if (n > 50_000) return 0.06;
  return 0.05;
}

/**
 * Computes exact liquidation price for both leveraged LONG (2x-5x) and SHORT (1x-5x) positions.
 * - LONG:  entry * (1 - 1/leverage + mmr) + accruedInterest / qty
 * - SHORT: entry * (1 + 1/leverage - mmr) - accruedInterest / qty
 */
export function calculateLiquidationPrice({
  side,
  entryPrice,
  leverage,
  quantity,
  notionalDelta = null,
  accruedInterestDelta = 0,
  maintenanceMarginRatio = null,
  pricePrecision = 0.01
}) {
  const normSide = String(side).toUpperCase();
  const entry = Number(entryPrice);
  const lev = Number(leverage);
  const qty = Number(quantity);
  const notional = notionalDelta !== null ? Number(notionalDelta) : entry * qty;
  const mmr = maintenanceMarginRatio !== null ? Number(maintenanceMarginRatio) : computeMaintenanceMarginRatio(notional);
  const interestPerUnit = qty > 0 ? Number(accruedInterestDelta || 0) / qty : 0;

  let raw;
  if (normSide === 'LONG') {
    raw = entry * (1 - 1 / lev + mmr) + interestPerUnit;
  } else {
    raw = entry * (1 + 1 / lev - mmr) - interestPerUnit;
  }
  return Math.max(pricePrecision, roundToStep(raw, pricePrecision));
}

export class MarginManager {
  constructor(exchange) {
    this.exchange = exchange;
    this.store = exchange.store;
    this._checkingLiquidations = false;
  }

  getBorrowRates() {
    if (this.exchange.bonds && typeof this.exchange.bonds.getBorrowRates === 'function') {
      return this.exchange.bonds.getBorrowRates();
    }
    return {
      inflationCpi: 3.4,
      policyRate: 4.25,
      longBorrowRatePct: 6.76,
      shortBorrowRatePct: 7.94
    };
  }

  previewPosition({ symbol, side, leverage, quantity }) {
    const cleanSymbol = this.exchange.normalizeTicker(symbol);
    if (!cleanSymbol) throw new Error(`Unknown market symbol: ${symbol}`);
    const asset = this.exchange.assets.get(cleanSymbol);
    const st = this.exchange.marketStates.get(cleanSymbol);
    const normSide = String(side || '').trim().toUpperCase();
    if (normSide !== 'LONG' && normSide !== 'SHORT') {
      throw new Error('Margin side must be LONG or SHORT');
    }

    const lev = Number(leverage);
    if (normSide === 'LONG' && (!Number.isFinite(lev) || lev < LONG_LEVERAGE_MIN || lev > LONG_LEVERAGE_MAX)) {
      throw new Error(`Margin LONG leverage must be between ${LONG_LEVERAGE_MIN}x and ${LONG_LEVERAGE_MAX}x`);
    }
    if (normSide === 'SHORT' && (!Number.isFinite(lev) || lev < SHORT_LEVERAGE_MIN || lev > SHORT_LEVERAGE_MAX)) {
      throw new Error(`Short sell leverage must be between ${SHORT_LEVERAGE_MIN}x and ${SHORT_LEVERAGE_MAX}x`);
    }

    const qty = roundToStep(Number(quantity), asset.qtyPrecision);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error('Quantity must be greater than 0');
    }

    const entryPrice = st.currentPrice;
    const notionalDelta = roundToStep(qty * entryPrice, 0.01);
    const collateralDelta = roundToStep(notionalDelta / lev, 0.01);
    const borrowedDelta = normSide === 'LONG'
      ? roundToStep(Math.max(0, notionalDelta - collateralDelta), 0.01)
      : notionalDelta;
    const rates = this.getBorrowRates();
    const borrowRatePct = normSide === 'LONG' ? rates.longBorrowRatePct : rates.shortBorrowRatePct;
    const mmr = computeMaintenanceMarginRatio(notionalDelta);
    const liquidationPrice = calculateLiquidationPrice({
      side: normSide,
      entryPrice,
      leverage: lev,
      quantity: qty,
      notionalDelta,
      maintenanceMarginRatio: mmr,
      pricePrecision: asset.pricePrecision
    });
    const distanceToLiqPct = Number((((liquidationPrice - entryPrice) / entryPrice) * 100).toFixed(2));

    return {
      symbol: cleanSymbol,
      side: normSide,
      leverage: lev,
      quantity: qty,
      entryPrice,
      notionalDelta,
      collateralDelta,
      borrowedDelta,
      borrowRatePct,
      inflationCpi: rates.inflationCpi,
      maintenanceMarginRatio: mmr,
      liquidationPrice,
      distanceToLiqPct
    };
  }

  _parseOptionalPrice(value, pricePrecision, label) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) {
      throw new Error(`${label} must be a positive number`);
    }
    return roundToStep(num, pricePrecision);
  }

  _validateStopsForSide({ side, entryPrice, liquidationPrice, takeProfitPrice, stopLossPrice }) {
    if (side === 'LONG') {
      if (takeProfitPrice !== null && takeProfitPrice <= entryPrice) {
        throw new Error(`Limit sell (take-profit) price (Δ${takeProfitPrice}) must be above entry price (Δ${entryPrice})`);
      }
      if (stopLossPrice !== null && stopLossPrice >= entryPrice) {
        throw new Error(`Stop-loss price (Δ${stopLossPrice}) must be below entry price (Δ${entryPrice})`);
      }
      if (stopLossPrice !== null && liquidationPrice && stopLossPrice <= liquidationPrice) {
        throw new Error(`Stop-loss price (Δ${stopLossPrice}) must be above est. liquidation price (Δ${liquidationPrice})`);
      }
    } else if (side === 'SHORT') {
      if (takeProfitPrice !== null && takeProfitPrice >= entryPrice) {
        throw new Error(`Limit cover (take-profit) price (Δ${takeProfitPrice}) must be below entry price (Δ${entryPrice})`);
      }
      if (stopLossPrice !== null && stopLossPrice <= entryPrice) {
        throw new Error(`Stop-loss price (Δ${stopLossPrice}) must be above entry price (Δ${entryPrice})`);
      }
      if (stopLossPrice !== null && liquidationPrice && stopLossPrice >= liquidationPrice) {
        throw new Error(`Stop-loss price (Δ${stopLossPrice}) must be below est. liquidation price (Δ${liquidationPrice})`);
      }
    }
  }

  openPosition({
    accountId = 'alice',
    symbol,
    side,
    leverage,
    quantity,
    takeProfitPrice = null,
    stopLossPrice = null,
    timestamp = Date.now()
  }) {
    const account = this.store.getAccount(accountId);
    if (!account) throw new Error(`Unknown account: ${accountId}`);

    const preview = this.previewPosition({ symbol, side, leverage, quantity });
    const asset = this.exchange.assets.get(preview.symbol);
    const tp = this._parseOptionalPrice(takeProfitPrice, asset.pricePrecision, 'Take-profit limit price');
    const sl = this._parseOptionalPrice(stopLossPrice, asset.pricePrecision, 'Stop-loss price');
    this._validateStopsForSide({
      side: preview.side,
      entryPrice: preview.entryPrice,
      liquidationPrice: preview.liquidationPrice,
      takeProfitPrice: tp,
      stopLossPrice: sl
    });

    const fiatSym = this.exchange.fiat.symbol;
    const cashBal = this.exchange._getBalance(accountId, fiatSym);

    if (cashBal.available < preview.collateralDelta - 1e-6) {
      throw new Error(
        `Insufficient ${fiatSym} collateral: need ${fiatSym}${preview.collateralDelta.toFixed(2)}, available ${fiatSym}${cashBal.available.toFixed(2)}`
      );
    }

    // Lock / deduct collateral from trader's available cash
    this.store.setBalance(
      accountId,
      fiatSym,
      roundToStep(cashBal.available - preview.collateralDelta, 0.01),
      cashBal.locked
    );

    // Apply proportional real order-book impact (long pushes up, short pushes down)
    const sizeRatio = clamp(preview.notionalDelta / Math.max(10000, preview.entryPrice * asset.baseOrderQty * 4), 0.05, 1.0);
    const bookPct = Number(((preview.side === 'LONG' ? 1 : -1) * Math.min(1.2, 0.12 + sizeRatio * 0.75)).toFixed(2));
    const shockRes = this.exchange._applyRealBookShock(preview.symbol, bookPct, timestamp, { skipLiquidations: true });
    const fillPrice = shockRes?.priceAfter || preview.entryPrice;

    const notionalDelta = roundToStep(preview.quantity * fillPrice, 0.01);
    const collateralDelta = preview.collateralDelta;
    const borrowedDelta = preview.side === 'LONG'
      ? roundToStep(Math.max(0, notionalDelta - collateralDelta), 0.01)
      : notionalDelta;
    const mmr = computeMaintenanceMarginRatio(notionalDelta);
    const liquidationPrice = calculateLiquidationPrice({
      side: preview.side,
      entryPrice: fillPrice,
      leverage: preview.leverage,
      quantity: preview.quantity,
      notionalDelta,
      maintenanceMarginRatio: mmr,
      pricePrecision: asset.pricePrecision
    });

    const positionId = `MP-${timestamp}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    const saved = this.store.insertMarginPosition({
      positionId,
      accountId,
      symbol: preview.symbol,
      side: preview.side,
      leverage: preview.leverage,
      quantity: preview.quantity,
      entryPrice: fillPrice,
      notionalDelta,
      collateralDelta,
      borrowedDelta,
      borrowRatePct: preview.borrowRatePct,
      maintenanceMarginRatio: mmr,
      liquidationPrice,
      accruedInterestDelta: 0,
      lastInterestAt: timestamp,
      status: 'OPEN',
      openedAt: timestamp,
      takeProfitPrice: tp,
      stopLossPrice: sl
    });

    const valued = this.valuatePosition(saved, timestamp);
    this.exchange._emit('margin', { action: 'OPEN', accountId, position: valued });
    this.checkLiquidations(preview.symbol, timestamp);

    return {
      position: valued,
      portfolio: this.exchange.getPortfolio(accountId)
    };
  }

  valuatePosition(pos, now = Date.now()) {
    const asset = this.exchange.assets.get(pos.symbol);
    const st = this.exchange.marketStates.get(pos.symbol);
    const markPrice = st ? st.currentPrice : pos.entryPrice;
    const rates = this.getBorrowRates();
    const liveBorrowRatePct = pos.side === 'LONG' ? rates.longBorrowRatePct : rates.shortBorrowRatePct;

    if (pos.status !== 'OPEN') {
      return {
        ...pos,
        markPrice: pos.closePrice ?? markPrice,
        liveBorrowRatePct,
        unrealizedPnlDelta: Number(pos.realizedPnlDelta ?? 0),
        netEquityDelta: 0,
        roePct: pos.collateralDelta > 0
          ? Number((((pos.realizedPnlDelta ?? 0) / pos.collateralDelta) * 100).toFixed(2))
          : 0,
        distanceToLiqPct: 0
      };
    }

    const elapsedMs = Math.max(0, now - Number(pos.lastInterestAt || pos.openedAt));
    // Accrue interest based on live inflation-driven borrow rate (accelerated slightly for classroom visibility: 1 real hour = 1 trading day)
    const elapsedDays = elapsedMs / (60 * 60_000);
    const newInterest = pos.borrowedDelta * (liveBorrowRatePct / 100) * (elapsedDays / 365);
    const totalAccruedInterest = roundToStep(Number(pos.accruedInterestDelta || 0) + newInterest, 0.01);

    const rawPnl = pos.side === 'LONG'
      ? (markPrice - pos.entryPrice) * pos.quantity
      : (pos.entryPrice - markPrice) * pos.quantity;
    const unrealizedPnlDelta = roundToStep(rawPnl - totalAccruedInterest, 0.01);
    const netEquityDelta = roundToStep(pos.collateralDelta + unrealizedPnlDelta, 0.01);
    const roePct = pos.collateralDelta > 0 ? Number(((unrealizedPnlDelta / pos.collateralDelta) * 100).toFixed(2)) : 0;

    const liquidationPrice = calculateLiquidationPrice({
      side: pos.side,
      entryPrice: pos.entryPrice,
      leverage: pos.leverage,
      quantity: pos.quantity,
      notionalDelta: pos.notionalDelta,
      accruedInterestDelta: totalAccruedInterest,
      maintenanceMarginRatio: pos.maintenanceMarginRatio,
      pricePrecision: asset?.pricePrecision || 0.01
    });

    const distanceToLiqPct = markPrice > 0
      ? Number((((liquidationPrice - markPrice) / markPrice) * 100).toFixed(2))
      : 0;

    return {
      ...pos,
      markPrice,
      liveBorrowRatePct,
      accruedInterestDelta: totalAccruedInterest,
      liquidationPrice,
      unrealizedPnlDelta,
      netEquityDelta,
      roePct,
      distanceToLiqPct
    };
  }

  closePosition({ accountId = 'alice', positionId, now = Date.now(), forcedLiquidation = false, closeReason = null }) {
    const pos = this.store.getMarginPosition(positionId);
    if (!pos) throw new Error(`Unknown margin position: ${positionId}`);
    const isSystemTrigger = forcedLiquidation || closeReason === 'TAKE_PROFIT' || closeReason === 'STOP_LOSS';
    if (!isSystemTrigger && pos.accountId !== accountId && accountId !== 'TEACHER') {
      throw new Error(`Position ${positionId} does not belong to account ${accountId}`);
    }
    if (pos.status !== 'OPEN') {
      throw new Error(`Position ${positionId} is already ${pos.status}`);
    }

    const valued = this.valuatePosition(pos, now);
    const closePrice = valued.markPrice;
    const status = forcedLiquidation
      ? 'LIQUIDATED'
      : closeReason === 'TAKE_PROFIT'
        ? 'CLOSED_TP'
        : closeReason === 'STOP_LOSS'
          ? 'CLOSED_SL'
          : 'CLOSED';
    const returnedEquity = roundToStep(Math.max(0, valued.netEquityDelta), 0.01);
    const realizedPnlDelta = roundToStep(returnedEquity - pos.collateralDelta, 0.01);

    const fiatSym = this.exchange.fiat.symbol;
    const bal = this.exchange._getBalance(pos.accountId, fiatSym);
    this.store.setBalance(
      pos.accountId,
      fiatSym,
      roundToStep(bal.available + returnedEquity, 0.01),
      bal.locked
    );

    const updated = this.store.updateMarginPosition({
      ...pos,
      borrowRatePct: valued.liveBorrowRatePct,
      liquidationPrice: valued.liquidationPrice,
      accruedInterestDelta: valued.accruedInterestDelta,
      lastInterestAt: now,
      status,
      closePrice,
      realizedPnlDelta,
      closedAt: now
    });

    if (isSystemTrigger) {
      const acct = this.store.getAccount(pos.accountId);
      const label = forcedLiquidation
        ? 'Margin Liquidation'
        : closeReason === 'TAKE_PROFIT'
          ? 'Margin Take-Profit'
          : 'Margin Stop-Loss';
      const eventType = forcedLiquidation ? 'LIQUIDATION' : closeReason;
      this.store.insertEvent({
        eventType,
        symbol: pos.symbol,
        headline: `${label}: ${acct?.displayName || pos.accountId} ${pos.side} ${pos.leverage}x ${pos.symbol} closed @ ${fiatSym}${closePrice}`,
        details: { positionId: pos.positionId, side: pos.side, leverage: pos.leverage, closePrice, realizedPnlDelta, status },
        timestamp: now
      });
    }

    this.exchange._emit('margin', {
      action: status,
      accountId: pos.accountId,
      position: updated,
      returnedEquity,
      realizedPnlDelta
    });

    return {
      position: updated,
      returnedEquity,
      realizedPnlDelta,
      portfolio: this.exchange.getPortfolio(pos.accountId)
    };
  }

  updatePositionStops({ accountId = 'alice', positionId, takeProfitPrice = null, stopLossPrice = null, now = Date.now() }) {
    const pos = this.store.getMarginPosition(positionId);
    if (!pos) throw new Error(`Unknown margin position: ${positionId}`);
    if (pos.accountId !== accountId && accountId !== 'TEACHER') {
      throw new Error(`Position ${positionId} does not belong to account ${accountId}`);
    }
    if (pos.status !== 'OPEN') {
      throw new Error(`Position ${positionId} is already ${pos.status}`);
    }
    const asset = this.exchange.assets.get(pos.symbol);
    const v = this.valuatePosition(pos, now);
    const tp = this._parseOptionalPrice(takeProfitPrice, asset?.pricePrecision || 0.01, 'Take-profit limit price');
    const sl = this._parseOptionalPrice(stopLossPrice, asset?.pricePrecision || 0.01, 'Stop-loss price');
    this._validateStopsForSide({
      side: pos.side,
      entryPrice: v.markPrice,
      liquidationPrice: v.liquidationPrice,
      takeProfitPrice: tp,
      stopLossPrice: sl
    });
    const updated = this.store.updateMarginPosition({
      ...pos,
      takeProfitPrice: tp,
      stopLossPrice: sl
    });
    const valued = this.valuatePosition(updated, now);
    this.exchange._emit('margin', { action: 'UPDATE_STOPS', accountId: pos.accountId, position: valued });
    return { ok: true, position: valued, portfolio: this.exchange.getPortfolio(pos.accountId) };
  }

  checkLiquidations(symbol = null, now = Date.now()) {
    if (this._checkingLiquidations) return [];
    this._checkingLiquidations = true;
    const closed = [];
    try {
      const openPositions = this.store.getOpenMarginPositions(symbol);
      for (const pos of openPositions) {
        const v = this.valuatePosition(pos, now);
        const hitLong = pos.side === 'LONG' && v.markPrice <= v.liquidationPrice;
        const hitShort = pos.side === 'SHORT' && v.markPrice >= v.liquidationPrice;
        const maintenanceFloor = pos.notionalDelta * pos.maintenanceMarginRatio;
        const hitEquity = v.netEquityDelta <= maintenanceFloor;
        if (hitLong || hitShort || hitEquity) {
          closed.push(
            this.closePosition({
              accountId: pos.accountId,
              positionId: pos.positionId,
              now,
              forcedLiquidation: true
            })
          );
          continue;
        }
        const hitSl =
          pos.stopLossPrice !== null &&
          ((pos.side === 'LONG' && v.markPrice <= pos.stopLossPrice) ||
            (pos.side === 'SHORT' && v.markPrice >= pos.stopLossPrice));
        if (hitSl) {
          closed.push(
            this.closePosition({
              accountId: pos.accountId,
              positionId: pos.positionId,
              now,
              closeReason: 'STOP_LOSS'
            })
          );
          continue;
        }
        const hitTp =
          pos.takeProfitPrice !== null &&
          ((pos.side === 'LONG' && v.markPrice >= pos.takeProfitPrice) ||
            (pos.side === 'SHORT' && v.markPrice <= pos.takeProfitPrice));
        if (hitTp) {
          closed.push(
            this.closePosition({
              accountId: pos.accountId,
              positionId: pos.positionId,
              now,
              closeReason: 'TAKE_PROFIT'
            })
          );
        }
      }
    } finally {
      this._checkingLiquidations = false;
    }
    return closed;
  }

  getPortfolioMargin(accountId, now = Date.now()) {
    const all = this.store.getMarginPositionsByOwner(accountId);
    const valued = all.map((p) => this.valuatePosition(p, now));
    const openPositions = valued.filter((p) => p.status === 'OPEN');
    const marginCollateralDelta = roundToStep(
      openPositions.reduce((s, p) => s + p.collateralDelta, 0),
      0.01
    );
    const marginUnrealizedPnlDelta = roundToStep(
      openPositions.reduce((s, p) => s + p.unrealizedPnlDelta, 0),
      0.01
    );
    const marginEquityDelta = roundToStep(
      openPositions.reduce((s, p) => s + Math.max(0, p.netEquityDelta), 0),
      0.01
    );

    return {
      marginPositions: valued,
      openMarginPositions: openPositions,
      marginCollateralDelta,
      marginUnrealizedPnlDelta,
      marginEquityDelta,
      borrowRates: this.getBorrowRates()
    };
  }
}
