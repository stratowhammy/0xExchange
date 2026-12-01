import { formatStep, roundToStep } from './precision.mjs';

function stepDecimals(step) {
  const s = String(step || 1);
  return s.includes('.') ? s.split('.')[1].length : 0;
}

export function ceilToStep(value, step = 0.01) {
  const dec = stepDecimals(step);
  return Number((Math.ceil(value / step - 1e-9) * step).toFixed(dec));
}

export function floorToStep(value, step = 0.01) {
  const dec = stepDecimals(step);
  return Number((Math.floor(value / step + 1e-9) * step).toFixed(dec));
}

export function clampWithinFivePercent(price, referencePrice, step = 0.01) {
  if (!referencePrice || referencePrice <= 0) return roundToStep(price, step);
  const minP = Math.max(step, ceilToStep(referencePrice * 0.95, step));
  const maxP = Math.max(minP, floorToStep(referencePrice * 1.05, step));
  const rounded = roundToStep(price, step);
  return Math.min(maxP, Math.max(minP, rounded));
}

/**
 * Faithful JavaScript port of OPEX core's SimpleOrderBook.kt
 * (co.nilin.opex.matching.engine.core.engine.SimpleOrderBook)
 * implementing strict price-time priority (FIFO at each price level),
 * GTC limit orders, IOC market orders, and transparent +/-5% order book bands.
 */
export class SimpleOrderBook {
  constructor(assetConfig, counters = {}) {
    this.asset = assetConfig;
    this.pair = assetConfig.pair;
    this.symbol = assetConfig.symbol;
    this.pricePrecision = assetConfig.pricePrecision;
    this.qtyPrecision = assetConfig.qtyPrecision;

    // Bids sorted price DESC, then orderId ASC
    this.bids = [];
    // Asks sorted price ASC, then orderId ASC
    this.asks = [];
    this.ordersById = new Map();

    this.orderCounter = counters.orderCounter ?? 0;
    this.tradeCounter = counters.tradeCounter ?? 0;
    this.lastUpdateId = counters.lastUpdateId ?? 0;
  }

  _sortBids() {
    this.bids.sort((a, b) => {
      if (b.price !== a.price) return b.price - a.price;
      return a.orderId - b.orderId;
    });
  }

  _sortAsks() {
    this.asks.sort((a, b) => {
      if (a.price !== b.price) return a.price - b.price;
      return a.orderId - b.orderId;
    });
  }

  bestBid() {
    return this.bids.length > 0 ? this.bids[0] : null;
  }

  bestAsk() {
    return this.asks.length > 0 ? this.asks[0] : null;
  }

  /**
   * Seeds 10 BUY levels (-0.5% to -5.0%) and 10 SELL levels (+0.5% to +5.0%)
   * around initialPrice so every security starts with a transparent +/-5% order book.
   */
  seedInitialBook(initialPrice, ownerId = 'MARKET_MAKER', nowMs = Date.now()) {
    this.bids = [];
    this.asks = [];
    this.ordersById.clear();

    const baseQty = this.asset.baseOrderQty;
    const steps = 10;

    for (let i = 1; i <= steps; i++) {
      const pctOffset = i * 0.005; // 0.5% .. 5.0%
      const tierMultiplier = 0.8 + i * 0.14;
      const qty = Math.max(this.qtyPrecision, roundToStep(baseQty * tierMultiplier, this.qtyPrecision));

      const bidPrice = clampWithinFivePercent(initialPrice * (1 - pctOffset), initialPrice, this.pricePrecision);
      const askPrice = clampWithinFivePercent(initialPrice * (1 + pctOffset), initialPrice, this.pricePrecision);

      if (bidPrice > 0) {
        this._insertRestingOrder({
          ownerId,
          side: 'BUY',
          price: bidPrice,
          quantity: qty,
          timestamp: nowMs - (steps - i) * 100
        });
      }

      this._insertRestingOrder({
        ownerId,
        side: 'SELL',
        price: askPrice,
        quantity: qty,
        timestamp: nowMs - (steps - i) * 100
      });
    }

    return [...this.bids, ...this.asks];
  }

  loadRestingOrders(orders) {
    this.bids = [];
    this.asks = [];
    this.ordersById.clear();
    let maxOrderId = this.orderCounter;

    for (const o of orders) {
      if (o.status !== 'OPEN' && o.status !== 'PARTIALLY_FILLED') continue;
      if (o.remaining <= 0) continue;
      const copy = { ...o };
      this.ordersById.set(copy.orderId, copy);
      if (copy.side === 'BUY') this.bids.push(copy);
      else this.asks.push(copy);
      if (copy.orderId > maxOrderId) maxOrderId = copy.orderId;
    }

    this.orderCounter = maxOrderId;
    this._sortBids();
    this._sortAsks();
  }

  _insertRestingOrder({ ownerId, side, price, quantity, timestamp = Date.now(), clientOrderId = null }) {
    this.orderCounter += 1;
    this.lastUpdateId += 1;
    const order = {
      orderId: this.orderCounter,
      clientOrderId: clientOrderId || `OPX-${this.symbol}-${this.orderCounter}`,
      symbol: this.symbol,
      pair: this.pair,
      ownerId,
      side,
      type: 'LIMIT',
      timeInForce: 'GTC',
      price: roundToStep(price, this.pricePrecision),
      quantity: roundToStep(quantity, this.qtyPrecision),
      filledQuantity: 0,
      remaining: roundToStep(quantity, this.qtyPrecision),
      status: 'OPEN',
      createdAt: timestamp,
      updatedAt: timestamp
    };

    this.ordersById.set(order.orderId, order);
    if (side === 'BUY') {
      this.bids.push(order);
      this._sortBids();
    } else {
      this.asks.push(order);
      this._sortAsks();
    }
    return order;
  }

  /**
   * Checks whether a limit order price falls within +/-5% of referencePrice.
   * Crossing orders (that immediately execute against the opposite side) are allowed
   * to match, while any resting remainder must respect the 5% band.
   */
  isWithinFivePercentBand(price, referencePrice) {
    if (!referencePrice || referencePrice <= 0) return true;
    const pctDiff = Math.abs(price - referencePrice) / referencePrice;
    return pctDiff <= 0.05 + 1e-6;
  }

  /**
   * Places an order into the matching engine, matching immediately in price-time priority
   * whenever a BUY price >= bestAsk or SELL price <= bestBid (or MARKET).
   */
  placeOrder({
    ownerId,
    side,
    type = 'LIMIT',
    price = null,
    quantity,
    referencePrice,
    enforceBand = false,
    timestamp = Date.now(),
    clientOrderId = null
  }) {
    const normSide = String(side).toUpperCase();
    const normType = String(type).toUpperCase();
    const cleanQty = roundToStep(Number(quantity), this.qtyPrecision);

    if (!['BUY', 'SELL'].includes(normSide)) {
      return { accepted: false, reason: 'INVALID_SIDE', message: `Invalid side: ${side}` };
    }
    if (!['LIMIT', 'MARKET'].includes(normType)) {
      return { accepted: false, reason: 'INVALID_ORDER_TYPE', message: `Unsupported order type: ${type}` };
    }
    if (!Number.isFinite(cleanQty) || cleanQty <= 0) {
      return { accepted: false, reason: 'INVALID_QUANTITY', message: 'Quantity must be positive' };
    }

    let cleanPrice = normType === 'LIMIT' ? roundToStep(Number(price), this.pricePrecision) : null;
    if (normType === 'LIMIT') {
      if (!Number.isFinite(cleanPrice) || cleanPrice <= 0) {
        return { accepted: false, reason: 'INVALID_PRICE', message: 'Limit price must be positive' };
      }

      const oppositeBest = normSide === 'BUY' ? this.bestAsk() : this.bestBid();
      const willCross = oppositeBest
        ? normSide === 'BUY'
          ? cleanPrice >= oppositeBest.price
          : cleanPrice <= oppositeBest.price
        : false;

      if (enforceBand && !willCross && !this.isWithinFivePercentBand(cleanPrice, referencePrice)) {
        const minAllowed = roundToStep(referencePrice * 0.95, this.pricePrecision);
        const maxAllowed = roundToStep(referencePrice * 1.05, this.pricePrecision);
        return {
          accepted: false,
          reason: 'PRICE_OUT_OF_5PCT_BAND',
          message: `Order price ${cleanPrice} Δ is outside the +/-5% order book band (${minAllowed} - ${maxAllowed} Δ) around current price ${referencePrice} Δ.`
        };
      }
    }

    this.orderCounter += 1;
    this.lastUpdateId += 1;

    const takerOrder = {
      orderId: this.orderCounter,
      clientOrderId: clientOrderId || `OPX-${this.symbol}-${this.orderCounter}`,
      symbol: this.symbol,
      pair: this.pair,
      ownerId,
      side: normSide,
      type: normType,
      timeInForce: normType === 'MARKET' ? 'IOC' : 'GTC',
      price: cleanPrice ?? (normSide === 'BUY' ? (this.bestAsk()?.price ?? referencePrice) : (this.bestBid()?.price ?? referencePrice)),
      quantity: cleanQty,
      filledQuantity: 0,
      remaining: cleanQty,
      status: 'OPEN',
      createdAt: timestamp,
      updatedAt: timestamp
    };

    const trades = [];
    const touchedMakers = [];
    const oppositeBook = normSide === 'BUY' ? this.asks : this.bids;

    while (takerOrder.remaining > 0 && oppositeBook.length > 0) {
      const maker = oppositeBook[0];
      if (normType === 'LIMIT') {
        const crosses = normSide === 'BUY' ? cleanPrice >= maker.price : cleanPrice <= maker.price;
        if (!crosses) break;
      }

      const fillQty = roundToStep(Math.min(takerOrder.remaining, maker.remaining), this.qtyPrecision);
      if (fillQty <= 0) break;

      const execPrice = maker.price;
      const quoteQuantity = roundToStep(fillQty * execPrice, 0.0001);

      takerOrder.filledQuantity = roundToStep(takerOrder.filledQuantity + fillQty, this.qtyPrecision);
      takerOrder.remaining = roundToStep(takerOrder.remaining - fillQty, this.qtyPrecision);
      takerOrder.updatedAt = timestamp;

      maker.filledQuantity = roundToStep(maker.filledQuantity + fillQty, this.qtyPrecision);
      maker.remaining = roundToStep(maker.remaining - fillQty, this.qtyPrecision);
      maker.updatedAt = timestamp;
      maker.status = maker.remaining <= 0 ? 'FILLED' : 'PARTIALLY_FILLED';

      if (maker.remaining <= 0) {
        oppositeBook.shift();
      }
      touchedMakers.push({ ...maker });

      this.tradeCounter += 1;
      this.lastUpdateId += 1;

      const trade = {
        tradeId: this.tradeCounter,
        symbol: this.symbol,
        pair: this.pair,
        price: execPrice,
        quantity: fillQty,
        quoteQuantity,
        buyerId: normSide === 'BUY' ? takerOrder.ownerId : maker.ownerId,
        sellerId: normSide === 'SELL' ? takerOrder.ownerId : maker.ownerId,
        makerOrderId: maker.orderId,
        takerOrderId: takerOrder.orderId,
        makerOwnerId: maker.ownerId,
        takerOwnerId: takerOrder.ownerId,
        isMakerBuyer: maker.side === 'BUY',
        timestamp
      };
      trades.push(trade);
    }

    if (takerOrder.remaining <= 0) {
      takerOrder.status = 'FILLED';
      if (trades.length > 0) {
        // Weighted average fill price for market orders
        const totalQuote = trades.reduce((acc, t) => acc + t.quoteQuantity, 0);
        if (normType === 'MARKET') {
          takerOrder.price = roundToStep(totalQuote / takerOrder.filledQuantity, this.pricePrecision);
        }
      }
    } else if (normType === 'MARKET') {
      takerOrder.status = takerOrder.filledQuantity > 0 ? 'PARTIALLY_FILLED' : 'CANCELLED';
    } else {
      // GTC resting remainder: enforce +/-5% band relative to post-trade reference price
      const postRefPrice = trades.length > 0 ? trades[trades.length - 1].price : referencePrice;
      if (enforceBand && !this.isWithinFivePercentBand(takerOrder.price, postRefPrice)) {
        // Cancel unfilled tail outside +/-5% band (preserving any partial fills)
        takerOrder.status = takerOrder.filledQuantity > 0 ? 'PARTIALLY_FILLED' : 'CANCELLED';
      } else {
        takerOrder.status = takerOrder.filledQuantity > 0 ? 'PARTIALLY_FILLED' : 'OPEN';
        this.ordersById.set(takerOrder.orderId, takerOrder);
        if (normSide === 'BUY') {
          this.bids.push(takerOrder);
          this._sortBids();
        } else {
          this.asks.push(takerOrder);
          this._sortAsks();
        }
      }
    }

    if (takerOrder.status === 'FILLED' || takerOrder.status === 'CANCELLED') {
      this.ordersById.set(takerOrder.orderId, takerOrder);
    }

    return {
      accepted: true,
      order: { ...takerOrder },
      trades,
      touchedMakers
    };
  }

  cancelOrder(orderId, ownerId = null) {
    const numericId = Number(orderId);
    const order = this.ordersById.get(numericId);
    if (!order) {
      return { cancelled: false, reason: 'ORDER_NOT_FOUND' };
    }
    if (ownerId && order.ownerId !== ownerId) {
      return { cancelled: false, reason: 'UNAUTHORIZED' };
    }
    if (order.status === 'FILLED' || order.status === 'CANCELLED') {
      return { cancelled: false, reason: 'ALREADY_CLOSED' };
    }

    if (order.side === 'BUY') {
      this.bids = this.bids.filter((o) => o.orderId !== numericId);
    } else {
      this.asks = this.asks.filter((o) => o.orderId !== numericId);
    }

    order.status = 'CANCELLED';
    order.updatedAt = Date.now();
    this.lastUpdateId += 1;

    return { cancelled: true, order: { ...order } };
  }

  /**
   * Finds the single resting BUY or SELL order closest to currentPrice.
   * Used by the staggered 15-minute market activity processor.
   */
  findClosestOrder(currentPrice, momentumBias = 0) {
    const bid = this.bestBid();
    const ask = this.bestAsk();
    if (!bid && !ask) return null;
    if (bid && !ask) return { ...bid };
    if (!bid && ask) return { ...ask };

    const bidDist = Math.abs(currentPrice - bid.price);
    const askDist = Math.abs(ask.price - currentPrice);
    // Treat very close spreads (within 0.08% of price) as balanced ties so momentum/alternation drives natural flow
    const tieThreshold = Math.max(this.pricePrecision * 0.25, currentPrice * 0.0008);

    if (Math.abs(bidDist - askDist) <= tieThreshold) {
      if (momentumBias > 0.05) return { ...ask };
      if (momentumBias < -0.05) return { ...bid };
      return (this.lastUpdateId + this.tradeCounter) % 2 === 0 ? { ...ask } : { ...bid };
    }

    return bidDist < askDist ? { ...bid } : { ...ask };
  }

  /**
   * OPEX / Binance-compatible aggregated depth response: { lastUpdateId, bids, asks }.
   */
  getDepth(limit = 20) {
    const aggregate = (list) => {
      const levels = new Map();
      for (const o of list) {
        const key = formatStep(o.price, this.pricePrecision);
        levels.set(key, (levels.get(key) || 0) + o.remaining);
      }
      return Array.from(levels.entries())
        .slice(0, limit)
        .map(([priceStr, qty]) => [priceStr, formatStep(qty, this.qtyPrecision)]);
    };

    return {
      lastUpdateId: this.lastUpdateId,
      bids: aggregate(this.bids),
      asks: aggregate(this.asks)
    };
  }

  /**
   * Full transparent order book showing every resting order's price, quantity,
   * owner, and percentage distance from currentPrice.
   */
  getTransparentBook(currentPrice) {
    const mapOrder = (o) => ({
      orderId: o.orderId,
      clientOrderId: o.clientOrderId,
      ownerId: o.ownerId,
      side: o.side,
      price: o.price,
      quantity: o.quantity,
      remaining: o.remaining,
      totalDelta: roundToStep(o.price * o.remaining, 0.01),
      pctFromPrice: currentPrice > 0 ? Number((((o.price - currentPrice) / currentPrice) * 100).toFixed(2)) : 0,
      createdAt: o.createdAt
    });

    return {
      symbol: this.symbol,
      pair: this.pair,
      currentPrice,
      bids: this.bids.map(mapOrder),
      asks: this.asks.map(mapOrder)
    };
  }
}
