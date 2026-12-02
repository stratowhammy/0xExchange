import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DeltaCbStore, DeltaCentralBankService, createDeltaCbRequestHandler } from '../central-bank/server/index.mjs';
import { NewsService, createNewsRequestHandler } from '../news-engine/server.mjs';
import { handleCentralBankRoute } from './api/central-bank-routes.mjs';
import { handleOpexRoute, sendJson } from './api/opex-routes.mjs';
import { handleSimRoute } from './api/sim-routes.mjs';
import { ExchangeEngine } from './engine/exchange.mjs';
import { StaggeredScheduler } from './engine/scheduler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const webDir = path.join(rootDir, 'web');
const lightweightChartsBundle = path.join(
  rootDir,
  'node_modules',
  'lightweight-charts',
  'dist',
  'lightweight-charts.standalone.production.js'
);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function serveStaticFile(res, reqPath) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(webDir, '.' + safePath);
  if (!resolved.startsWith(webDir)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    const fallback = path.join(webDir, 'index.html');
    if (fs.existsSync(fallback)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Pragma: 'no-cache'
      });
      fs.createReadStream(fallback).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(resolved);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache'
  });
  fs.createReadStream(resolved).pipe(res);
}

export async function createServer({
  dbPath = path.join(rootDir, 'data', 'exchange.db'),
  host = process.env.HOST || '0.0.0.0',
  port = Number(process.env.PORT || 8080),
  startScheduler = true,
  speedMultiplier = Number(process.env.SIM_SPEED || 1),
  deltaCbUrl = process.env.DELTA_CB_URL || null,
  newsUrl = process.env.NEWS_URL || null,
  enableCentralBankSync = true,
  backupDir = null,
  mountCompanionApps = true
} = {}) {
  const exchange = new ExchangeEngine({
    dbPath,
    deltaCbUrl: deltaCbUrl || 'http://127.0.0.1:8090',
    backupDir
  });
  exchange.newsUrl = newsUrl ? newsUrl.replace(/\/+$/, '') : null;

  const mountNews = mountCompanionApps && !newsUrl;
  const mountCentralBank = mountCompanionApps && !deltaCbUrl;

  let newsService = null;
  let newsHandler = null;
  const internalNewsSecret = mountNews ? crypto.randomBytes(24).toString('hex') : null;
  exchange.newsSecret = internalNewsSecret;
  if (mountNews) {
    const newsDbPath = dbPath === ':memory:' ? ':memory:' : path.join(path.dirname(dbPath), 'news-engine.db');
    newsService = new NewsService({
      dbPath: newsDbPath,
      exchangeUrl: 'http://127.0.0.1:8080',
      newsBaseUrl: 'http://127.0.0.1:8080/news',
      seedInitial: true,
      autoIntervalMs: Number(process.env.NEWS_AUTO_INTERVAL_MS || 20 * 60 * 1000),
      deepseekModel: process.env.DEEPSEEK_MODEL || null,
      deepseekApiKey: process.env.DEEPSEEK_API_KEY || null,
      deepseekApiUrl: process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/v1/chat/completions'
    });
    if (startScheduler) {
      newsService.startScheduler();
    }
    newsHandler = createNewsRequestHandler(newsService, {
      authorizeAdmin: (req) => {
        if (internalNewsSecret && req.headers['x-internal-news-secret'] === internalNewsSecret) {
          return null;
        }
        const auth = exchange.auth.resolveRequestAuth(req);
        if (auth.invalidToken) {
          return { status: 401, error: 'Session expired or invalid. Please sign in again.' };
        }
        if (!auth.authenticated || !auth.isAdmin) {
          return { status: 403, error: 'Administrator privileges required.' };
        }
        return null;
      }
    });
  }

  let cbStore = null;
  let cbService = null;
  let cbHandler = null;
  const internalCbSecret = mountCentralBank ? crypto.randomBytes(24).toString('hex') : null;
  if (mountCentralBank) {
    const cbDbPath =
      dbPath === ':memory:'
        ? ':memory:'
        : process.env.DELTA_CB_DB_PATH || path.join(rootDir, 'central-bank', 'data', 'deltacb.db');
    cbStore = new DeltaCbStore(cbDbPath);
    cbService = new DeltaCentralBankService({
      store: cbStore,
      oxnetUrl: 'http://127.0.0.1:8080',
      enableSync: false
    });
    cbHandler = createDeltaCbRequestHandler({ store: cbStore, service: cbService });
  }

  const scheduler = new StaggeredScheduler(exchange, { speedMultiplier });
  if (startScheduler) {
    scheduler.start();
  }

  // Record initial circulating Δ snapshot + every 60s for Admin time-series chart
  try {
    exchange.bonds.recordMonetarySupplySnapshot(Date.now());
  } catch {
    // ignore
  }
  const monetaryInterval = setInterval(() => {
    try {
      exchange.bonds.recordMonetarySupplySnapshot(Date.now());
    } catch {
      // ignore
    }
  }, 60_000);
  if (typeof monetaryInterval.unref === 'function') monetaryInterval.unref();

  // Start automatic hourly SQLite backups (retains last 48 hours)
  if (exchange.backups && exchange.backups.isEnabled()) {
    exchange.backups.startHourlySchedule();
  }

  let cbInterval = null;

  // Speed-synced Central Bank Autopilot & Margin Liquidation check loop
  const autopilotInterval = setInterval(() => {
    try {
      const marketOpen = exchange.marketHours ? exchange.marketHours.getStatus().marketOpen : true;
      if (!marketOpen) return;
      exchange.margin.checkLiquidations();
      const ap = exchange.bonds.getAutopilotConfig();
      if (!ap.enabled || scheduler.paused) return;
      const effectiveStepMs = Math.max(3000, Math.round((ap.baseIntervalMs || 180_000) / Math.max(0.1, scheduler.speedMultiplier || 1)));
      const now = Date.now();
      if (!ap.lastStepAt || now - ap.lastStepAt >= effectiveStepMs) {
        exchange.bonds.runAutopilotStep({ now, propagateToMarkets: true });
      }
    } catch (err) {
      console.error('[AIX] Central Bank Autopilot error:', err.message);
    }
  }, 1000);
  if (typeof autopilotInterval.unref === 'function') autopilotInterval.unref();

  // Paced FIFO Pre-Open Back-Order Batch Processor (7:00–7:45 AM ET window, spaced to avoid DB contention)
  const backOrderInterval = setInterval(() => {
    try {
      if (exchange.marketHours) {
        exchange.marketHours.tick(Date.now());
      }
    } catch (err) {
      console.error('[AIX] Pre-Open Back-Order processor error:', err.message);
    }
  }, 250);
  if (typeof backOrderInterval.unref === 'function') backOrderInterval.unref();

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Account-Id, X-Session-Token'
      });
      res.end();
      return;
    }

    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    if (pathname === '/health') {
      return sendJson(res, 200, {
        status: 'UP',
        exchange: exchange.catalog.exchangeName,
        fiat: exchange.fiat.symbol,
        markets: exchange.getAllSymbols().length
      });
    }

    if (newsHandler && (pathname === '/news' || pathname.startsWith('/news/'))) {
      if (pathname === '/news') {
        res.writeHead(302, { Location: '/news/' });
        res.end();
        return;
      }
      const stripped = pathname.slice('/news'.length) || '/';
      req.url = stripped + urlObj.search;
      return newsHandler(req, res);
    }

    if (cbHandler && (pathname === '/central-bank' || pathname.startsWith('/central-bank/'))) {
      const hasInternalSecret = internalCbSecret && req.headers['x-internal-cb-secret'] === internalCbSecret;
      if (!hasInternalSecret) {
        const auth = exchange.auth.resolveRequestAuth(req);
        if (!auth.authenticated || !auth.canAccessCentralBank) {
          return sendJson(res, 403, {
            error: 'Forbidden: Central Bank Governor or Administrator access required.'
          });
        }
      }
      if (pathname === '/central-bank') {
        res.writeHead(302, { Location: '/central-bank/' });
        res.end();
        return;
      }
      const stripped = pathname.slice('/central-bank'.length) || '/';
      req.url = stripped + urlObj.search;
      return cbHandler(req, res);
    }

    if (pathname.startsWith('/api/v3/') || pathname.startsWith('/api/v1/')) {
      const handled = await handleOpexRoute(req, res, urlObj, exchange);
      if (handled !== false) return;
      return sendJson(res, 404, { code: -1001, msg: `Unknown OPEX endpoint: ${pathname}` });
    }

    if (pathname.startsWith('/api/sim/central-bank/') || pathname.startsWith('/api/sim/bonds/')) {
      const handled = await handleCentralBankRoute(req, res, urlObj, exchange);
      if (handled !== false) return;
      return sendJson(res, 404, { error: `Unknown central bank or bond endpoint: ${pathname}` });
    }

    if (pathname.startsWith('/api/sim/')) {
      const handled = await handleSimRoute(req, res, urlObj, exchange, scheduler);
      if (handled !== false) return;
      return sendJson(res, 404, { error: `Unknown simulator endpoint: ${pathname}` });
    }

    if (pathname === '/vendor/lightweight-charts.standalone.production.js') {
      if (!fs.existsSync(lightweightChartsBundle)) {
        res.writeHead(404);
        res.end('lightweight-charts bundle not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Pragma: 'no-cache'
      });
      fs.createReadStream(lightweightChartsBundle).pipe(res);
      return;
    }

    serveStaticFile(res, pathname);
  });

  await new Promise((resolve) => {
    server.listen(port, host, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const boundHost = typeof addr === 'object' && addr ? addr.address : host;
  const baseUrl = `http://127.0.0.1:${actualPort}`;

  if (newsService) {
    newsService.bridge.exchangeUrl = baseUrl;
    newsService.bridge.newsBaseUrl = `${baseUrl}/news`;
    exchange.newsUrl = `${baseUrl}/news`;
  }

  if (cbService) {
    cbService.bridge.oxnetUrl = baseUrl;
    exchange.bonds.deltaCbUrl = `${baseUrl}/central-bank`;
    exchange.bonds.internalSecret = internalCbSecret;
  }

  if (enableCentralBankSync) {
    if (cbService) {
      cbService.bridge.pullTelemetryFromOxNet().catch(() => {});
    }
    exchange.bonds.syncFromDeltaCb({ propagateToMarkets: false }).catch(() => {});
    exchange.bonds.pushTelemetryToDeltaCb().catch(() => {});
    cbInterval = setInterval(() => {
      exchange.bonds.settleMaturedBonds();
      exchange.bonds.pushTelemetryToDeltaCb().catch(() => {});
      exchange.bonds.syncFromDeltaCb({ propagateToMarkets: false }).catch(() => {});
    }, 15000);
    if (typeof cbInterval.unref === 'function') cbInterval.unref();
  }

  return {
    server,
    exchange,
    scheduler,
    newsService,
    cbService,
    host: boundHost,
    port: actualPort,
    url: baseUrl,
    listenUrl: `http://${boundHost}:${actualPort}`,
    async close() {
      if (cbInterval) clearInterval(cbInterval);
      clearInterval(monetaryInterval);
      clearInterval(autopilotInterval);
      clearInterval(backOrderInterval);
      if (newsService) newsService.close();
      if (cbStore) cbStore.close();
      if (exchange.backups) exchange.backups.stop();
      scheduler.stop();
      exchange.close();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createServer()
    .then(({ listenUrl, exchange, scheduler }) => {
      console.log(`0xNet AI Securities Exchange (OPEX Simulator) running at ${listenUrl}`);
      console.log(`  - Constant Fiat: 1 ${exchange.fiat.symbol} = 1.00 ${exchange.fiat.symbol}`);
      console.log(`  - Tradable Markets: ${exchange.getAllSymbols().length}`);
      console.log(
        `  - Staggered 15m Schedule: ${scheduler.slotIntervalMs()} ms spacing (${scheduler.speedMultiplier}x speed)`
      );
    })
    .catch((err) => {
      console.error('Failed to start 0xNet Exchange:', err);
      process.exit(1);
    });
}
