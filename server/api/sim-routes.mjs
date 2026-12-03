import { formatStep } from '../engine/precision.mjs';
import { parseRequestParams, resolveEffectiveAccountId, sendJson } from './opex-routes.mjs';

function formatUtcForSheets(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function computeSmaSeries(candles, period) {
  const out = new Array(candles.length).fill(null);
  if (candles.length < period) return out;
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    sum += candles[i].close;
    if (i >= period) sum -= candles[i - period].close;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function sendCsv(res, filename, csvBody) {
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(csvBody);
  return true;
}

function pushNewsSync(schedule, exchange) {
  const newsUrl = (exchange?.newsUrl || process.env.NEWS_URL || 'http://127.0.0.1:8095').replace(/\/$/, '');
  if (process.env.DISABLE_NEWS_SPEED_PUSH === 'true') return;
  const mh = exchange.marketHours ? exchange.marketHours.getStatus() : null;
  fetch(`${newsUrl}/api/news/sync-speed`, {
    method: 'POST',
    signal: AbortSignal.timeout(1500),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      speedMultiplier: schedule.speedMultiplier,
      paused: schedule.paused,
      marketHoursMode: mh ? mh.mode : 'ALWAYS_OPEN_24_7',
      marketPhase: mh ? mh.phase : 'OPEN_24_7',
      marketOpen: mh ? mh.marketOpen : true,
      newsOpen: mh ? mh.newsOpen : true
    })
  }).catch(() => {});
}

export async function handleSimRoute(req, res, urlObj, exchange, scheduler) {
  const pathname = urlObj.pathname;
  const method = req.method;

  try {
    if (method === 'GET' && pathname === '/api/sim/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*'
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, uiVersion: '2026-11-29-aix1', time: Date.now() })}\n\n`);

      const unsub = exchange.subscribe((evt) => {
        res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt.payload)}\n\n`);
      });
      const heartbeat = setInterval(() => {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      }, 20000);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();

      req.on('close', () => {
        clearInterval(heartbeat);
        unsub();
      });
      return true;
    }

    if (method === 'GET' && pathname === '/api/sim/overview') {
      return sendJson(res, 200, {
        ...exchange.getOverview(scheduler),
        scheduleMeta: {
          speedMultiplier: scheduler.speedMultiplier,
          paused: scheduler.paused,
          effectiveCycleMs: scheduler.effectiveCycleMs(),
          slotSpacingMs: scheduler.slotIntervalMs()
        }
      });
    }

    if (method === 'GET' && pathname === '/api/sim/export/all.csv') {
      const validInterval = urlObj.searchParams.get('interval') === '1m' ? '1m' : '15m';
      const symbols = exchange.getAllSymbols();
      const byTime = new Map();

      for (const sym of symbols) {
        const asset = exchange.assets.get(sym);
        const rows = exchange.store.getCandles(sym, validInterval, null);
        for (const c of rows) {
          if (!byTime.has(c.openTime)) byTime.set(c.openTime, new Map());
          byTime.get(c.openTime).set(sym, formatStep(c.close, asset.pricePrecision));
        }
      }

      const times = Array.from(byTime.keys()).sort((a, b) => a - b);
      const lines = [`Timestamp,Date_UTC,${symbols.join(',')}`];
      for (const ts of times) {
        const rowMap = byTime.get(ts);
        const vals = symbols.map((sym) => rowMap.get(sym) ?? '');
        lines.push(`${ts},${formatUtcForSheets(ts)},${vals.join(',')}`);
      }
      return sendCsv(res, `0xnet_all_assets_${validInterval}_closes.csv`, lines.join('\n') + '\n');
    }

    if (method === 'GET' && pathname.startsWith('/api/sim/asset/') && pathname.endsWith('/csv')) {
      const rawSymbol = decodeURIComponent(pathname.slice('/api/sim/asset/'.length, -'/csv'.length));
      const cleanSymbol = exchange.normalizeTicker(rawSymbol);
      if (!cleanSymbol) {
        return sendJson(res, 404, { error: `Unknown symbol: ${rawSymbol}` });
      }
      const asset = exchange.assets.get(cleanSymbol);
      const validInterval = urlObj.searchParams.get('interval') === '1m' ? '1m' : '15m';
      const candles = exchange.store.getCandles(cleanSymbol, validInterval, null);

      const sma20 = computeSmaSeries(candles, 20);
      const sma50 = computeSmaSeries(candles, 50);
      const sma100 = computeSmaSeries(candles, 100);
      const sma200 = computeSmaSeries(candles, 200);

      const lines = ['Timestamp,Date_UTC,Symbol,Interval,Open,High,Low,Close,Volume,SMA20,SMA50,SMA100,SMA200'];
      for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        const fmtSma = (arr) => (arr[i] !== null ? formatStep(arr[i], asset.pricePrecision) : '');
        lines.push([
          c.openTime,
          formatUtcForSheets(c.openTime),
          cleanSymbol,
          validInterval,
          formatStep(c.open, asset.pricePrecision),
          formatStep(c.high, asset.pricePrecision),
          formatStep(c.low, asset.pricePrecision),
          formatStep(c.close, asset.pricePrecision),
          formatStep(c.volume, asset.qtyPrecision),
          fmtSma(sma20),
          fmtSma(sma50),
          fmtSma(sma100),
          fmtSma(sma200)
        ].join(','));
      }
      return sendCsv(res, `${cleanSymbol}_${validInterval}_prices.csv`, lines.join('\n') + '\n');
    }

    // ---- Authentication & Account Provisioning ----

    if (method === 'POST' && pathname === '/api/sim/auth/login') {
      const params = await parseRequestParams(req, urlObj);
      const resAuth = exchange.auth.login({ username: params.username, password: params.password });
      if (resAuth?.token) {
        res.setHeader(
          'Set-Cookie',
          `aix_session=${encodeURIComponent(resAuth.token)}; Path=/; HttpOnly; SameSite=Lax`
        );
      }
      return sendJson(res, 200, resAuth);
    }

    if (method === 'POST' && pathname === '/api/sim/auth/logout') {
      const token = exchange.auth.extractToken(req);
      res.setHeader('Set-Cookie', 'aix_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
      return sendJson(res, 200, exchange.auth.logout(token));
    }

    if (method === 'GET' && pathname === '/api/sim/auth/me') {
      const auth = exchange.auth.resolveRequestAuth(req);
      if (!auth.authenticated) {
        return sendJson(res, 200, { authenticated: false, account: null });
      }
      return sendJson(res, 200, {
        authenticated: true,
        account: {
          id: auth.accountId,
          displayName: auth.displayName,
          role: auth.role,
          accountNumber: auth.accountNumber,
          isGovernor: Boolean(auth.isGovernor)
        }
      });
    }

    if (method === 'POST' && pathname === '/api/sim/auth/register') {
      const params = await parseRequestParams(req, urlObj);
      const resAuth = exchange.auth.registerWithInvite({
        username: params.username || params.id,
        displayName: params.displayName,
        password: params.password,
        inviteCode: params.inviteCode
      });
      if (resAuth?.token) {
        res.setHeader(
          'Set-Cookie',
          `aix_session=${encodeURIComponent(resAuth.token)}; Path=/; HttpOnly; SameSite=Lax`
        );
      }
      return sendJson(res, 201, resAuth);
    }

    if (method === 'GET' && pathname.startsWith('/api/sim/asset/')) {
      const symbol = decodeURIComponent(pathname.slice('/api/sim/asset/'.length));
      return sendJson(res, 200, exchange.getAssetDossier(symbol, scheduler, { includeWeights: false }));
    }

    if (method === 'GET' && pathname === '/api/sim/interconnections') {
      return sendJson(res, 200, exchange.getInterconnectionsGraph({ includeWeights: false }));
    }

    if (method === 'GET' && pathname === '/api/sim/accounts') {
      return sendJson(res, 200, exchange.getAccounts());
    }

    if (method === 'POST' && pathname === '/api/sim/accounts') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const portfolio = exchange.registerAccount({
        id: params.id,
        displayName: params.displayName,
        password: params.password || null
      });
      return sendJson(res, 201, portfolio);
    }

    if (method === 'POST' && pathname === '/api/sim/admin/accounts') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const created = exchange.auth.createAccount({
        id: params.id,
        displayName: params.displayName,
        password: params.password,
        role: params.role || 'STUDENT',
        initialDelta: params.initialDelta
      });
      return sendJson(res, 201, { ok: true, account: created, portfolio: exchange.getPortfolio(created.id) });
    }

    if (method === 'POST' && pathname === '/api/sim/admin/accounts/password') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      return sendJson(res, 200, exchange.auth.resetPassword(params.accountId, params.password));
    }

    if (method === 'POST' && pathname === '/api/sim/admin/accounts/governor') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const isGovernor =
        params.isGovernor === true || params.isGovernor === 'true' || params.isGovernor === 1 || params.isGovernor === '1';
      return sendJson(res, 200, exchange.auth.setGovernor(params.accountId, isGovernor));
    }

    if (method === 'POST' && pathname === '/api/sim/admin/accounts/delete') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const auth = exchange.auth.resolveRequestAuth(req);
      const params = await parseRequestParams(req, urlObj);
      const resDel = exchange.auth.deleteAccount(params.accountId || params.id, { actorId: auth.accountId });
      return sendJson(res, 200, { ...resDel, accounts: exchange.getAccounts() });
    }

    if (method === 'DELETE' && pathname.startsWith('/api/sim/admin/accounts/')) {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const auth = exchange.auth.resolveRequestAuth(req);
      const accountId = decodeURIComponent(pathname.slice('/api/sim/admin/accounts/'.length));
      const resDel = exchange.auth.deleteAccount(accountId, { actorId: auth.accountId });
      return sendJson(res, 200, { ...resDel, accounts: exchange.getAccounts() });
    }

    if (method === 'GET' && pathname === '/api/sim/admin/invites') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      return sendJson(res, 200, { invites: exchange.auth.listInviteCodes() });
    }

    if (method === 'POST' && pathname === '/api/sim/admin/invites') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const auth = exchange.auth.resolveRequestAuth(req);
      const params = await parseRequestParams(req, urlObj);
      const invite = exchange.auth.createInviteCode({
        code: params.code,
        label: params.label,
        maxUses: params.maxUses,
        expiresInHours: params.expiresInHours,
        createdBy: auth.accountId || 'admin'
      });
      return sendJson(res, 201, {
        ok: true,
        invite,
        invites: exchange.auth.listInviteCodes()
      });
    }

    if (method === 'POST' && pathname === '/api/sim/admin/invites/revoke') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const invite = exchange.auth.revokeInviteCode(params.code);
      return sendJson(res, 200, {
        ok: true,
        invite,
        invites: exchange.auth.listInviteCodes()
      });
    }

    if (method === 'GET' && pathname.startsWith('/api/sim/accounts/') && pathname.endsWith('/portfolio')) {
      const parts = pathname.split('/');
      const requestedId = decodeURIComponent(parts[4]);
      const auth = exchange.auth.resolveRequestAuth(req);
      if (auth.invalidToken) {
        return sendJson(res, 401, { error: 'Session expired or invalid. Please sign in again.' });
      }
      if (auth.authenticated && auth.isStudent && requestedId !== auth.accountId) {
        return sendJson(res, 403, { error: 'You may only view your own account portfolio.' });
      }
      return sendJson(res, 200, exchange.getPortfolio(requestedId));
    }

    if (method === 'GET' && pathname === '/api/sim/leaderboard') {
      return sendJson(res, 200, exchange.getLeaderboard());
    }

    if (method === 'GET' && pathname === '/api/sim/schedule') {
      return sendJson(res, 200, scheduler.getSchedule());
    }

    if (method === 'GET' && pathname === '/api/sim/events') {
      const limit = Number(urlObj.searchParams.get('limit') || 50);
      return sendJson(res, 200, exchange.store.getRecentEvents(limit));
    }

    if (method === 'GET' && pathname === '/api/sim/teacher/scenarios') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      return sendJson(res, 200, exchange.scenarios);
    }

    if (method === 'POST' && pathname === '/api/sim/news/impact') {
      const expectedKey = process.env.NEWS_API_KEY || '0xnews-local-key';
      const providedKey = req.headers['x-news-api-key'];
      if (providedKey && providedKey !== expectedKey) {
        return sendJson(res, 401, { error: 'Invalid X-News-Api-Key' });
      }
      const params = await parseRequestParams(req, urlObj);
      if (!params.targetSymbol || !params.headline) {
        return sendJson(res, 400, { error: 'targetSymbol and headline are required' });
      }
      const impact = exchange.applyExternalNewsImpact(params);
      return sendJson(res, 200, impact);
    }

    if (method === 'POST' && pathname.startsWith('/api/sim/teacher/scenarios/')) {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const id = decodeURIComponent(pathname.slice('/api/sim/teacher/scenarios/'.length));
      const result = exchange.triggerScenario(id);
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && pathname === '/api/sim/teacher/tick') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const result = params.symbol
        ? scheduler.triggerSymbolNow(params.symbol)
        : scheduler.triggerNextNow();
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && pathname === '/api/sim/teacher/speed') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      if (params.speedMultiplier !== undefined) {
        scheduler.setSpeed(Number(params.speedMultiplier));
      }
      if (params.paused !== undefined) {
        scheduler.setPaused(params.paused === true || params.paused === 'true');
      }
      const schedule = scheduler.getSchedule();
      exchange._emit('schedule', {
        speedMultiplier: schedule.speedMultiplier,
        paused: schedule.paused,
        effectiveCycleMs: schedule.effectiveCycleMs,
        slotSpacingMs: schedule.slotSpacingMs
      });

      // Fire-and-forget speed + operating hours sync notification to standalone 0xNews service
      pushNewsSync(schedule, exchange);

      return sendJson(res, 200, schedule);
    }

    if (method === 'GET' && pathname === '/api/sim/market-hours') {
      const status = exchange.marketHours.getStatus();
      const auth = exchange.auth.resolveRequestAuth(req);
      const acctFilter = auth.authenticated && auth.isStudent ? auth.accountId : null;
      return sendJson(res, 200, {
        ...status,
        recentOrders: exchange.store.getRecentAfterHoursOrders(40, acctFilter)
      });
    }

    if (method === 'POST' && pathname === '/api/sim/market-hours') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const status = exchange.marketHours.setMode(params.mode);
      const schedule = scheduler.getSchedule();
      pushNewsSync(schedule, exchange);
      return sendJson(res, 200, {
        ok: true,
        ...status,
        recentOrders: exchange.store.getRecentAfterHoursOrders(40)
      });
    }

    if (method === 'POST' && pathname === '/api/sim/market-hours/drain-now') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const drained = exchange.marketHours.drainAllNow();
      return sendJson(res, 200, {
        ok: true,
        ...drained,
        status: exchange.marketHours.getStatus()
      });
    }

    if (method === 'GET' && pathname === '/api/sim/backorders') {
      const auth = exchange.auth.resolveRequestAuth(req);
      if (auth.invalidToken) {
        return sendJson(res, 401, { error: 'Session expired or invalid.' });
      }
      const accountId =
        auth.authenticated && auth.isStudent ? auth.accountId : urlObj.searchParams.get('accountId') || null;
      const limit = Number(urlObj.searchParams.get('limit') || 100);
      return sendJson(res, 200, {
        counts: exchange.store.getAfterHoursQueueCounts(),
        orders: exchange.store.getRecentAfterHoursOrders(limit, accountId)
      });
    }

    if (method === 'POST' && pathname === '/api/sim/backorders/cancel') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange, null);
      const cancelled = exchange.store.cancelAfterHoursOrder(Number(params.queueId), accountId);
      if (!cancelled) {
        return sendJson(res, 404, { error: `Queued order #${params.queueId} not found or already processed` });
      }
      const counts = exchange.store.getAfterHoursQueueCounts();
      exchange._emit('backorder_queue', { action: 'CANCELLED', order: cancelled, queue: counts });
      return sendJson(res, 200, { ok: true, order: cancelled, queue: counts });
    }

    if (method === 'GET' && pathname === '/api/sim/etfs') {
      const accountId = resolveEffectiveAccountId(req, {}, exchange);
      return sendJson(res, 200, {
        etfs: exchange.etfs.getAllEtfs(accountId),
        aiIndex: exchange.getAiExchangeIndex()
      });
    }

    if (method === 'GET' && pathname.startsWith('/api/sim/etfs/') && pathname.endsWith('/chart')) {
      const symbol = decodeURIComponent(pathname.slice('/api/sim/etfs/'.length, -'/chart'.length));
      const accountId = resolveEffectiveAccountId(req, {}, exchange);
      return sendJson(res, 200, exchange.etfs.getEtfChartData(symbol, accountId));
    }

    if (method === 'GET' && pathname.startsWith('/api/sim/etfs/') && pathname.endsWith('/csv')) {
      const symbol = decodeURIComponent(pathname.slice('/api/sim/etfs/'.length, -'/csv'.length)).toUpperCase();
      const validInterval = urlObj.searchParams.get('interval') === '1m' ? '1m' : '15m';
      const candles = exchange.etfs.getEtfCandles(symbol, validInterval, null);
      const sma20 = computeSmaSeries(candles, 20);
      const sma50 = computeSmaSeries(candles, 50);
      const sma100 = computeSmaSeries(candles, 100);
      const sma200 = computeSmaSeries(candles, 200);

      const lines = ['Timestamp,Date_UTC,Symbol,Interval,Open,High,Low,Close,Volume,SMA20,SMA50,SMA100,SMA200'];
      for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        const fmtSma = (arr) => (arr[i] !== null ? formatStep(arr[i], 0.01) : '');
        lines.push([
          c.openTime,
          formatUtcForSheets(c.openTime),
          symbol,
          validInterval,
          formatStep(c.open, 0.01),
          formatStep(c.high, 0.01),
          formatStep(c.low, 0.01),
          formatStep(c.close, 0.01),
          formatStep(c.volume, 0.01),
          fmtSma(sma20),
          fmtSma(sma50),
          fmtSma(sma100),
          fmtSma(sma200)
        ].join(','));
      }
      return sendCsv(res, `${symbol}_${validInterval}_prices.csv`, lines.join('\n') + '\n');
    }

    if (method === 'POST' && pathname === '/api/sim/etfs/buy') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      const etfSymbol = String(params.etfSymbol || params.symbol || '0XAI').trim().toUpperCase();
      if (exchange.marketHours) {
        const gate = exchange.marketHours.checkOrderGate();
        if (gate.action === 'REJECT_CUTOFF') {
          return sendJson(res, 423, { error: gate.error, phase: gate.status.phase, marketHours: gate.status });
        }
        if (gate.action === 'QUEUE_BACKORDER') {
          const queuedRes = exchange.marketHours.enqueueBackOrder({
            accountId,
            orderKind: 'ETF_BUY',
            symbol: etfSymbol,
            payload: { etfSymbol, amountDelta: Number(params.amountDelta) }
          });
          return sendJson(res, 202, queuedRes);
        }
      }
      return sendJson(res, 201, exchange.etfs.buyEtf({ accountId, etfSymbol, amountDelta: Number(params.amountDelta) }));
    }

    if (method === 'POST' && pathname === '/api/sim/etfs/sell') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      const etfSymbol = String(params.etfSymbol || params.symbol || '0XAI').trim().toUpperCase();
      if (exchange.marketHours) {
        const gate = exchange.marketHours.checkOrderGate();
        if (gate.action === 'REJECT_CUTOFF') {
          return sendJson(res, 423, { error: gate.error, phase: gate.status.phase, marketHours: gate.status });
        }
        if (gate.action === 'QUEUE_BACKORDER') {
          const queuedRes = exchange.marketHours.enqueueBackOrder({
            accountId,
            orderKind: 'ETF_SELL',
            symbol: etfSymbol,
            payload: { etfSymbol, shares: Number(params.shares) }
          });
          return sendJson(res, 202, queuedRes);
        }
      }
      return sendJson(res, 200, exchange.etfs.sellEtf({ accountId, etfSymbol, shares: Number(params.shares) }));
    }

    // ---- Peer-to-Peer Fund Transfers ----

    if (method === 'GET' && pathname === '/api/sim/transfers') {
      const auth = exchange.auth.resolveRequestAuth(req);
      if (auth.invalidToken) {
        return sendJson(res, 401, { error: 'Session expired or invalid.' });
      }
      const wantAll = urlObj.searchParams.get('all') === '1';
      if (wantAll && auth.isAdmin) {
        return sendJson(res, 200, exchange.store.getAllP2PTransfers(100));
      }
      const accountId = resolveEffectiveAccountId(req, {}, exchange);
      return sendJson(res, 200, exchange.store.getP2PTransfersForAccount(accountId, 50));
    }

    if (method === 'POST' && pathname === '/api/sim/transfers') {
      const params = await parseRequestParams(req, urlObj);
      const fromAccountId = resolveEffectiveAccountId(req, params, exchange);
      const result = exchange.transferFunds({
        fromAccountId,
        toIdentifier: params.toIdentifier || params.to || params.recipient,
        amountDelta: Number(params.amountDelta),
        memo: params.memo || '',
        initiatedBy: fromAccountId,
        allowCentralReserve: false
      });
      return sendJson(res, 201, result);
    }

    if (method === 'POST' && pathname === '/api/sim/admin/transfers') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const result = exchange.transferFunds({
        fromAccountId: params.fromAccountId || 'CENTRAL_RESERVE',
        toIdentifier: params.toIdentifier || params.toAccountId,
        amountDelta: Number(params.amountDelta),
        memo: params.memo || 'Admin transfer',
        initiatedBy: 'admin',
        allowCentralReserve: true
      });
      return sendJson(res, 201, result);
    }

    // ---- Admin DeepSeek API Key Dialog Proxy ----

    if (method === 'GET' && pathname === '/api/sim/admin/deepseek') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const newsUrl = (exchange.newsUrl || process.env.NEWS_URL || 'http://127.0.0.1:8095').replace(/\/$/, '');
      try {
        const nr = await fetch(`${newsUrl}/api/admin/deepseek`, {
          headers: exchange.newsSecret ? { 'x-internal-news-secret': exchange.newsSecret } : {},
          signal: AbortSignal.timeout(2000)
        });
        if (nr.ok) {
          return sendJson(res, 200, await nr.json());
        }
      } catch {
        // Fallback to local saved settings
      }
      const savedKey = exchange.store.getSetting('deepseek_api_key', '');
      const savedModel = exchange.store.getSetting('deepseek_model', 'deepseek-v4-pro');
      return sendJson(res, 200, {
        model: savedModel,
        hasApiKey: Boolean(savedKey),
        maskedApiKey: savedKey ? `${savedKey.slice(0, 4)}...${savedKey.slice(-4)}` : null,
        offlineFallback: true
      });
    }

    if (method === 'POST' && pathname === '/api/sim/admin/deepseek') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      if (params.apiKey !== undefined && params.apiKey !== null && String(params.apiKey).trim() !== '') {
        exchange.store.setSetting('deepseek_api_key', String(params.apiKey).trim());
      }
      if (params.model) {
        exchange.store.setSetting('deepseek_model', String(params.model).trim());
      }
      const newsUrl = (exchange.newsUrl || process.env.NEWS_URL || 'http://127.0.0.1:8095').replace(/\/$/, '');
      try {
        const nr = await fetch(`${newsUrl}/api/admin/deepseek`, {
          method: 'POST',
          signal: AbortSignal.timeout(2500),
          headers: {
            'Content-Type': 'application/json',
            ...(exchange.newsSecret ? { 'x-internal-news-secret': exchange.newsSecret } : {})
          },
          body: JSON.stringify({ model: params.model, apiKey: params.apiKey })
        });
        if (nr.ok) {
          return sendJson(res, 200, { ok: true, syncedToNews: true, ...(await nr.json()) });
        }
      } catch {
        // 0xNews unreachable; stored locally
      }
      const savedKey = exchange.store.getSetting('deepseek_api_key', '');
      return sendJson(res, 200, {
        ok: true,
        syncedToNews: false,
        model: exchange.store.getSetting('deepseek_model', 'deepseek-v4-pro'),
        hasApiKey: Boolean(savedKey),
        maskedApiKey: savedKey ? `${savedKey.slice(0, 4)}...${savedKey.slice(-4)}` : null
      });
    }

    // ---- Admin Monetary Supply Time-Series & Hourly Backups ----

    if (method === 'GET' && pathname === '/api/sim/admin/monetary-history') {
      const denial = exchange.auth.requireCentralBankAccess(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const limit = Number(urlObj.searchParams.get('limit') || 240);
      return sendJson(res, 200, {
        current: exchange.bonds.getMonetarySupplyMetrics(),
        history: exchange.store.getMonetarySupplyHistory(limit)
      });
    }

    if (method === 'GET' && pathname === '/api/sim/admin/backups') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      return sendJson(res, 200, {
        enabled: exchange.backups.isEnabled(),
        retentionHours: 48,
        intervalMinutes: 60,
        backups: exchange.backups.listBackups()
      });
    }

    if (method === 'POST' && pathname === '/api/sim/admin/backups') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const customReason = String(params.reason || 'manual').trim().slice(0, 48) || 'manual';
      const backup = exchange.backups.createBackup({ reason: customReason });
      return sendJson(res, 201, {
        ok: true,
        backup,
        backups: exchange.backups.listBackups()
      });
    }

    if (method === 'POST' && pathname === '/api/sim/admin/backups/restore') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const params = await parseRequestParams(req, urlObj);
      const resRestore = exchange.backups.restoreBackup(params.filename, scheduler);
      return sendJson(res, 200, {
        ...resRestore,
        overview: exchange.getOverview(scheduler),
        backups: exchange.backups.listBackups()
      });
    }

    if (method === 'GET' && pathname === '/api/sim/index') {
      const accountId = resolveEffectiveAccountId(req, {}, exchange);
      const idx = exchange.getAiExchangeIndex();
      let holding = null;
      try {
        holding = exchange.getPortfolio(accountId).indexFund;
      } catch {
        // ignore unknown account
      }
      return sendJson(res, 200, { ...idx, holding });
    }

    if (method === 'POST' && pathname === '/api/sim/index/buy') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      if (exchange.marketHours) {
        const gate = exchange.marketHours.checkOrderGate();
        if (gate.action === 'REJECT_CUTOFF') {
          return sendJson(res, 423, { error: gate.error, phase: gate.status.phase, marketHours: gate.status });
        }
        if (gate.action === 'QUEUE_BACKORDER') {
          const queuedRes = exchange.marketHours.enqueueBackOrder({
            accountId,
            orderKind: 'INDEX_BUY',
            symbol: '0XAI',
            payload: { amountDelta: Number(params.amountDelta) }
          });
          return sendJson(res, 202, queuedRes);
        }
      }
      return sendJson(res, 201, exchange.buyIndexFund({ accountId, amountDelta: Number(params.amountDelta) }));
    }

    if (method === 'POST' && pathname === '/api/sim/index/sell') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      if (exchange.marketHours) {
        const gate = exchange.marketHours.checkOrderGate();
        if (gate.action === 'REJECT_CUTOFF') {
          return sendJson(res, 423, { error: gate.error, phase: gate.status.phase, marketHours: gate.status });
        }
        if (gate.action === 'QUEUE_BACKORDER') {
          const queuedRes = exchange.marketHours.enqueueBackOrder({
            accountId,
            orderKind: 'INDEX_SELL',
            symbol: '0XAI',
            payload: { shares: Number(params.shares) }
          });
          return sendJson(res, 202, queuedRes);
        }
      }
      return sendJson(res, 200, exchange.sellIndexFund({ accountId, shares: Number(params.shares) }));
    }

    if (method === 'GET' && pathname === '/api/sim/margin/rates') {
      return sendJson(res, 200, exchange.margin.getBorrowRates());
    }

    if (method === 'GET' && pathname === '/api/sim/margin/positions') {
      const accountId = resolveEffectiveAccountId(req, {}, exchange);
      return sendJson(res, 200, exchange.margin.getPortfolioMargin(accountId));
    }

    if (method === 'POST' && pathname === '/api/sim/margin/preview') {
      const params = await parseRequestParams(req, urlObj);
      return sendJson(res, 200, exchange.margin.previewPosition({
        symbol: params.symbol,
        side: params.side,
        leverage: Number(params.leverage),
        quantity: Number(params.quantity)
      }));
    }

    if (method === 'POST' && pathname === '/api/sim/margin/open') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      const rawTp = params.takeProfitPrice ?? params.limitSellPrice ?? null;
      const rawSl = params.stopLossPrice ?? null;
      const takeProfitPrice = rawTp !== null && rawTp !== undefined && rawTp !== '' ? Number(rawTp) : null;
      const stopLossPrice = rawSl !== null && rawSl !== undefined && rawSl !== '' ? Number(rawSl) : null;
      if (exchange.marketHours) {
        const gate = exchange.marketHours.checkOrderGate();
        if (gate.action === 'REJECT_CUTOFF') {
          return sendJson(res, 423, { error: gate.error, phase: gate.status.phase, marketHours: gate.status });
        }
        if (gate.action === 'QUEUE_BACKORDER') {
          const queuedRes = exchange.marketHours.enqueueBackOrder({
            accountId,
            orderKind: 'MARGIN_OPEN',
            symbol: params.symbol,
            payload: {
              side: params.side,
              leverage: Number(params.leverage),
              quantity: Number(params.quantity),
              takeProfitPrice,
              stopLossPrice
            }
          });
          return sendJson(res, 202, queuedRes);
        }
      }
      const result = exchange.margin.openPosition({
        accountId,
        symbol: params.symbol,
        side: params.side,
        leverage: Number(params.leverage),
        quantity: Number(params.quantity),
        takeProfitPrice,
        stopLossPrice
      });
      return sendJson(res, 201, { ok: true, ...result });
    }

    if (method === 'POST' && pathname === '/api/sim/margin/update-stops') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      const rawTp = params.takeProfitPrice ?? params.limitSellPrice ?? null;
      const rawSl = params.stopLossPrice ?? null;
      const takeProfitPrice = rawTp !== null && rawTp !== undefined && rawTp !== '' ? Number(rawTp) : null;
      const stopLossPrice = rawSl !== null && rawSl !== undefined && rawSl !== '' ? Number(rawSl) : null;
      return sendJson(
        res,
        200,
        exchange.margin.updatePositionStops({
          accountId,
          positionId: params.positionId,
          takeProfitPrice,
          stopLossPrice
        })
      );
    }

    if (method === 'POST' && pathname === '/api/sim/brackets/cancel') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      return sendJson(
        res,
        200,
        exchange.cancelSpotBracket({
          accountId,
          bracketId: params.bracketId
        })
      );
    }

    if (method === 'POST' && pathname === '/api/sim/orders/cancel-all') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      return sendJson(
        res,
        200,
        exchange.cancelAllOrders({
          accountId,
          symbol: params.symbol || null
        })
      );
    }

    if (method === 'POST' && pathname === '/api/sim/margin/close') {
      const params = await parseRequestParams(req, urlObj);
      const accountId = resolveEffectiveAccountId(req, params, exchange);
      if (exchange.marketHours) {
        const gate = exchange.marketHours.checkOrderGate();
        if (gate.action === 'REJECT_CUTOFF') {
          return sendJson(res, 423, { error: gate.error, phase: gate.status.phase, marketHours: gate.status });
        }
        if (gate.action === 'QUEUE_BACKORDER') {
          const pos = exchange.store.getMarginPosition(params.positionId);
          const queuedRes = exchange.marketHours.enqueueBackOrder({
            accountId,
            orderKind: 'MARGIN_CLOSE',
            symbol: pos?.symbol || 'VRTX',
            payload: { positionId: params.positionId }
          });
          return sendJson(res, 202, queuedRes);
        }
      }
      const result = exchange.margin.closePosition({
        accountId,
        positionId: params.positionId
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (method === 'POST' && pathname === '/api/sim/teacher/reset') {
      const denial = exchange.auth.requireAdmin(req);
      if (denial) return sendJson(res, denial.status, { error: denial.error });
      const overview = exchange.resetSimulation();
      scheduler._initSlots(Date.now());
      return sendJson(res, 200, {
        ok: true,
        overview,
        schedule: scheduler.getSchedule(),
        backups: exchange.backups.isEnabled() ? exchange.backups.listBackups() : []
      });
    }

    return false;
  } catch (err) {
    return sendJson(res, err.statusCode || 400, { error: err.message });
  }
}
