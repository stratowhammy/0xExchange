import { formatStep } from '../engine/precision.mjs';

export function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Account-Id, X-Session-Token'
  });
  res.end(JSON.stringify(data));
}

export async function parseRequestParams(req, urlObj) {
  const params = {};
  for (const [k, v] of urlObj.searchParams.entries()) {
    params[k] = v;
  }

  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) {
      const ct = (req.headers['content-type'] || '').toLowerCase();
      if (ct.includes('application/json') || raw.startsWith('{')) {
        try {
          Object.assign(params, JSON.parse(raw));
        } catch {
          // ignore invalid json, let validation catch missing fields
        }
      } else {
        const sp = new URLSearchParams(raw);
        for (const [k, v] of sp.entries()) {
          params[k] = v;
        }
      }
    }
  }
  return params;
}

export function resolveEffectiveAccountId(req, params, exchange, fallback = 'alice') {
  const auth = exchange?.auth ? exchange.auth.resolveRequestAuth(req) : null;
  if (auth && auth.invalidToken) {
    const err = new Error('Session expired or invalid. Please sign in again.');
    err.statusCode = 401;
    throw err;
  }
  if (auth && auth.authenticated && auth.isStudent) {
    return auth.accountId;
  }
  return req.headers['x-account-id'] || params.accountId || auth?.accountId || fallback;
}

/**
 * OPEX-compatible REST endpoints matching opexdev/core & opexdev/js-api-client:
 *  - GET  /api/v3/ticker/price
 *  - GET  /api/v3/ticker/24h
 *  - GET  /api/v3/depth
 *  - GET  /api/v3/trades
 *  - GET  /api/v3/klines
 *  - GET  /api/v3/currencyInfo
 *  - GET  /api/v3/currencyInfo/quotes
 *  - GET  /api/v1/landing/exchangeInfo
 *  - GET  /api/v1/landing/marketStats
 *  - POST /api/v3/order
 *  - DELETE /api/v3/order
 *  - GET  /api/v3/openOrders
 *  - GET  /api/v3/allOrders
 *  - GET  /api/v3/myTrades
 */
export async function handleOpexRoute(req, res, urlObj, exchange) {
  const pathname = urlObj.pathname;
  const method = req.method;

  try {
    if (method === 'GET' && pathname === '/api/v3/ticker/price') {
      const symbol = urlObj.searchParams.get('symbol');
      return sendJson(res, 200, exchange.getTickerPrice(symbol));
    }

    if (method === 'GET' && (pathname === '/api/v3/ticker/24h' || pathname === '/api/v3/ticker/24hr')) {
      const symbol = urlObj.searchParams.get('symbol');
      return sendJson(res, 200, exchange.getTicker24h(symbol));
    }

    if (method === 'GET' && pathname === '/api/v3/depth') {
      const symbol = urlObj.searchParams.get('symbol');
      const limit = Number(urlObj.searchParams.get('limit') || 20);
      return sendJson(res, 200, exchange.getDepth(symbol, limit));
    }

    if (method === 'GET' && pathname === '/api/v3/trades') {
      const symbol = urlObj.searchParams.get('symbol');
      const limit = Number(urlObj.searchParams.get('limit') || 25);
      return sendJson(res, 200, exchange.getRecentTrades(symbol, limit));
    }

    if (method === 'GET' && pathname === '/api/v3/klines') {
      const symbol = urlObj.searchParams.get('symbol');
      const interval = urlObj.searchParams.get('interval') || '15m';
      const rawLimit = urlObj.searchParams.get('limit');
      const limit =
        rawLimit === 'all' || rawLimit === 'ALL' || rawLimit === '0'
          ? null
          : Number(rawLimit || 100);
      return sendJson(res, 200, exchange.getKlines(symbol, interval, limit));
    }

    if (method === 'GET' && pathname === '/api/v3/currencyInfo/quotes') {
      return sendJson(res, 200, [exchange.fiat.symbol]);
    }

    if (method === 'GET' && pathname === '/api/v3/currencyInfo') {
      const currency = urlObj.searchParams.get('currency');
      const all = [
        {
          symbol: exchange.fiat.symbol,
          name: exchange.fiat.name,
          precision: exchange.fiat.precision,
          isFiat: true,
          constantValue: 1.0
        },
        ...exchange.catalog.assets.map((a) => ({
          symbol: a.symbol,
          name: a.name,
          precision: a.qtyPrecision,
          category: a.category,
          sector: a.sector
        }))
      ];
      if (currency) {
        const match = all.find((c) => c.symbol === currency.toUpperCase());
        if (!match) return sendJson(res, 404, { code: -1121, msg: `Unknown currency: ${currency}` });
        return sendJson(res, 200, match);
      }
      return sendJson(res, 200, all);
    }

    if (method === 'GET' && pathname === '/api/v1/landing/exchangeInfo') {
      return sendJson(res, 200, {
        timezone: 'UTC',
        serverTime: Date.now(),
        quoteCurrency: exchange.fiat.symbol,
        symbols: exchange.catalog.assets.map((a) => ({
          symbol: a.binanceAlias,
          pair: a.pair,
          status: 'TRADING',
          baseAsset: a.symbol,
          quoteAsset: exchange.fiat.symbol,
          pricePrecision: a.pricePrecision,
          quantityPrecision: a.qtyPrecision
        }))
      });
    }

    if (method === 'GET' && pathname === '/api/v1/landing/marketStats') {
      const limit = Number(urlObj.searchParams.get('limit') || 24);
      return sendJson(res, 200, exchange.getTicker24h().slice(0, limit));
    }

    if (method === 'POST' && pathname === '/api/v3/order') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      const enforceBand =
        params.enforceBand === 'true' || params.enforceBand === true
          ? true
          : params.enforceBand === 'false' || params.enforceBand === false
            ? false
            : accountId === 'MARKET_MAKER';
      const propagate = params.propagate === 'false' || params.propagate === false ? false : true;
      const rawTp = params.takeProfitPrice ?? params.limitSellPrice ?? null;
      const rawSl = params.stopLossPrice ?? null;
      const takeProfitPrice = rawTp !== null && rawTp !== undefined && rawTp !== '' ? Number(rawTp) : null;
      const stopLossPrice = rawSl !== null && rawSl !== undefined && rawSl !== '' ? Number(rawSl) : null;

      if (exchange.marketHours) {
        const gate = exchange.marketHours.checkOrderGate();
        if (gate.action === 'REJECT_CUTOFF') {
          return sendJson(res, 423, {
            code: -1021,
            error: gate.error,
            msg: gate.error,
            phase: gate.status.phase,
            marketHours: gate.status
          });
        }
        if (gate.action === 'QUEUE_BACKORDER') {
          const queuedRes = exchange.marketHours.enqueueBackOrder({
            accountId,
            orderKind: 'SPOT',
            symbol: params.symbol,
            payload: {
              side: params.side,
              type: params.type || 'LIMIT',
              price: params.price !== undefined && params.price !== '' ? Number(params.price) : null,
              quantity: Number(params.quantity),
              takeProfitPrice,
              stopLossPrice,
              propagate,
              clientOrderId: params.newClientOrderId || params.clientOrderId || null
            }
          });
          return sendJson(res, 202, {
            ...queuedRes,
            symbol: queuedRes.order.symbol,
            orderId: queuedRes.queueId,
            status: 'QUEUED_AFTER_HOURS'
          });
        }
      }

      const result = exchange.submitOrder({
        accountId,
        symbol: params.symbol,
        side: params.side,
        type: params.type || 'LIMIT',
        price: params.price !== undefined && params.price !== '' ? Number(params.price) : null,
        quantity: Number(params.quantity),
        takeProfitPrice,
        stopLossPrice,
        enforceBand,
        propagate,
        clientOrderId: params.newClientOrderId || params.clientOrderId || null
      });

      const asset = exchange.assets.get(result.order.symbol);
      return sendJson(res, 200, {
        symbol: asset.binanceAlias,
        pair: asset.pair,
        orderId: result.order.orderId,
        clientOrderId: result.order.clientOrderId,
        transactTime: result.order.updatedAt,
        price: formatStep(result.order.price, asset.pricePrecision),
        origQty: formatStep(result.order.quantity, asset.qtyPrecision),
        executedQty: formatStep(result.order.filledQuantity, asset.qtyPrecision),
        status: result.order.status,
        timeInForce: result.order.timeInForce,
        type: result.order.type,
        side: result.order.side,
        bracket: result.bracket || null,
        fills: result.trades.map((t) => ({
          price: formatStep(t.price, asset.pricePrecision),
          qty: formatStep(t.quantity, asset.qtyPrecision),
          commission: '0',
          commissionAsset: exchange.fiat.symbol,
          tradeId: t.tradeId
        })),
        simMeta: {
          priceBefore: result.priceBefore,
          priceAfter: result.priceAfter,
          pctMove: result.pctMove,
          spillovers: result.spillovers
        }
      });
    }

    if (method === 'DELETE' && pathname === '/api/v3/order') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      const cancelled = exchange.cancelOrder({
        accountId,
        symbol: params.symbol,
        orderId: params.orderId
      });
      return sendJson(res, 200, cancelled);
    }

    if (method === 'GET' && pathname === '/api/v3/openOrders') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      const cleanSymbol = params.symbol ? exchange.normalizeTicker(params.symbol) : null;
      const orders = exchange.store
        .getOrdersByOwner(accountId, cleanSymbol, 100)
        .filter((o) => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED');
      return sendJson(res, 200, orders);
    }

    if (method === 'GET' && pathname === '/api/v3/allOrders') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      const cleanSymbol = params.symbol ? exchange.normalizeTicker(params.symbol) : null;
      const limit = Number(params.limit || 25);
      return sendJson(res, 200, exchange.store.getOrdersByOwner(accountId, cleanSymbol, limit));
    }

    if (method === 'GET' && pathname === '/api/v3/myTrades') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      const cleanSymbol = params.symbol ? exchange.normalizeTicker(params.symbol) : null;
      const limit = Number(params.limit || 25);
      return sendJson(res, 200, exchange.store.getTradesByOwner(accountId, cleanSymbol, limit));
    }

    return false;
  } catch (err) {
    return sendJson(res, err.statusCode || 400, { code: -1000, msg: err.message });
  }
}
