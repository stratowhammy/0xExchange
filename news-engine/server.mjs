import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NewsService } from './engine/news-service.mjs';
import { DEEPSEEK_REVISION_SCHEMA } from './engine/revision-schema.mjs';
import { NPCS, OUTLETS, REPORTERS } from './engine/story-generator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const webDir = path.join(__dirname, 'web');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(data));
}

async function parseJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function serveStatic(res, reqPath) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(webDir, '.' + safePath);
  if (!resolved.startsWith(webDir) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    const fallback = path.join(webDir, 'index.html');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });
    fs.createReadStream(fallback).pipe(res);
    return;
  }
  const ext = path.extname(resolved);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store, no-cache, must-revalidate'
  });
  fs.createReadStream(resolved).pipe(res);
}

export { NewsService };

export function createNewsRequestHandler(newsService, { authorizeAdmin = null } = {}) {
  return async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Session-Token'
      });
      res.end();
      return;
    }

    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const method = req.method;
    const checkAdmin = () => (typeof authorizeAdmin === 'function' ? authorizeAdmin(req) : null);
    const isAdminRequest = () => checkAdmin() === null;

    try {
      if (method === 'GET' && pathname === '/health') {
        const exchangeStatus = await newsService.bridge.fetchAssets();
        return sendJson(res, 200, {
          status: 'UP',
          service: '0xNews Engine',
          exchangeUrl: newsService.bridge.exchangeUrl,
          exchangeConnected: exchangeStatus.connected,
          storyCount: newsService.store.countStories(),
          queueSummary: newsService.getQueueSummary(),
          deepseekModel: newsService.getDeepSeekConfig().model
        });
      }

      if (method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, time: Date.now() })}\n\n`);
        const unsub = newsService.subscribe((evt) => {
          res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt.payload)}\n\n`);
        });
        const hb = setInterval(() => res.write(`: heartbeat ${Date.now()}\n\n`), 20000);
        if (typeof hb.unref === 'function') hb.unref();
        req.on('close', () => {
          clearInterval(hb);
          unsub();
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        const exchangeStatus = await newsService.bridge.fetchAssets();
        if (exchangeStatus.scheduleMeta || exchangeStatus.marketHours) {
          const mh = exchangeStatus.marketHours;
          newsService.applyExchangeSpeed({
            speedMultiplier: exchangeStatus.scheduleMeta?.speedMultiplier,
            paused: exchangeStatus.scheduleMeta?.paused,
            marketHoursMode: mh ? mh.mode : null,
            marketPhase: mh ? mh.phase : null,
            newsOpen: mh ? mh.newsOpen : null,
            marketOpen: mh ? mh.marketOpen : null
          });
        }
        const isAdmin = isAdminRequest();
        const payload = {
          exchangeUrl: newsService.bridge.exchangeUrl,
          exchangeConnected: exchangeStatus.connected,
          markets: exchangeStatus.markets,
          marketHours: exchangeStatus.marketHours || null,
          schedule: newsService.getScheduleState(),
          storyCount: newsService.store.countStories()
        };
        if (isAdmin) {
          payload.activeArcs = newsService.store.getActiveArcs();
          payload.queueSummary = newsService.getQueueSummary();
          payload.deepseek = newsService.getDeepSeekConfig();
        }
        return sendJson(res, 200, payload);
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        return sendJson(res, 200, { isAdmin: isAdminRequest() });
      }

      if (method === 'GET' && pathname === '/api/npcs') {
        return sendJson(res, 200, NPCS);
      }

      if (method === 'GET' && pathname === '/api/outlets') {
        return sendJson(res, 200, { outlets: OUTLETS, reporters: REPORTERS });
      }

      if (method === 'GET' && pathname === '/api/arcs') {
        const arcs = newsService.store.getAllArcs(40);
        if (isAdminRequest()) {
          return sendJson(res, 200, arcs);
        }
        return sendJson(
          res,
          200,
          arcs.map((a) => ({
            id: a.id,
            symbol: a.symbol,
            sector: a.sector,
            niche: a.niche,
            type: a.type,
            active: a.active,
            history: a.history,
            updatedAt: a.updatedAt
          }))
        );
      }

      if (method === 'GET' && pathname === '/api/schema/deepseek') {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        return sendJson(res, 200, DEEPSEEK_REVISION_SCHEMA);
      }

      if (method === 'GET' && pathname === '/api/admin/deepseek') {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        return sendJson(res, 200, newsService.getDeepSeekConfig());
      }

      if (method === 'POST' && pathname === '/api/admin/deepseek') {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        const body = await parseJsonBody(req);
        const cfg = newsService.setDeepSeekConfig({
          model: body.model,
          apiKey: body.apiKey,
          apiUrl: body.apiUrl
        });
        return sendJson(res, 200, cfg);
      }

      if (method === 'GET' && pathname === '/api/queue') {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        return sendJson(res, 200, {
          summary: newsService.getQueueSummary(),
          stories: newsService.getQueue()
        });
      }

      if (method === 'POST' && pathname === '/api/queue/publish-next') {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        const body = await parseJsonBody(req);
        const result = await newsService.publishNextQueuedStory({
          forceRevision: Boolean(body.forceRevision)
        });
        return sendJson(res, 201, result);
      }

      if (method === 'GET' && pathname.startsWith('/api/queue/') && pathname.endsWith('/schema')) {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        const key = decodeURIComponent(pathname.slice('/api/queue/'.length, -'/schema'.length));
        const preview = await newsService.previewRevisionSchema(key);
        return sendJson(res, 200, preview);
      }

      if (method === 'POST' && pathname.startsWith('/api/queue/') && pathname.endsWith('/publish')) {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        const key = decodeURIComponent(pathname.slice('/api/queue/'.length, -'/publish'.length));
        const body = await parseJsonBody(req);
        const result = await newsService.publishQueuedStoryByKey(key, {
          forceRevision: Boolean(body.forceRevision)
        });
        return sendJson(res, 201, result);
      }

      if (method === 'POST' && pathname.startsWith('/api/queue/') && pathname.endsWith('/flag')) {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        const key = decodeURIComponent(pathname.slice('/api/queue/'.length, -'/flag'.length));
        const body = await parseJsonBody(req);
        const updated = newsService.flagQueuedStory(key, body.reason);
        return sendJson(res, 200, updated);
      }

      if (method === 'GET' && pathname === '/api/revisions') {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        const limit = Number(urlObj.searchParams.get('limit') || 50);
        return sendJson(res, 200, newsService.getRevisions(limit));
      }

      if (method === 'GET' && pathname === '/api/news') {
        const stories = newsService.store.queryStories({
          symbol: urlObj.searchParams.get('symbol'),
          sector: urlObj.searchParams.get('sector'),
          direction: urlObj.searchParams.get('direction'),
          outlet: urlObj.searchParams.get('outlet'),
          tag: urlObj.searchParams.get('tag'),
          type: urlObj.searchParams.get('type'),
          limit: Number(urlObj.searchParams.get('limit') || 100)
        });
        return sendJson(res, 200, stories);
      }

      if (method === 'GET' && pathname.startsWith('/api/news/symbol/')) {
        const sym = decodeURIComponent(pathname.slice('/api/news/symbol/'.length)).toUpperCase();
        return sendJson(res, 200, newsService.store.queryStories({ symbol: sym, limit: 50 }));
      }

      if (method === 'GET' && pathname.startsWith('/api/news/')) {
        const id = Number(pathname.slice('/api/news/'.length));
        const story = newsService.store.getStoryById(id);
        if (!story) return sendJson(res, 404, { error: 'Story not found' });
        return sendJson(res, 200, {
          story,
          related: newsService.getRelatedStories(story, 5)
        });
      }

      if (method === 'POST' && pathname === '/api/news/publish') {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        const body = await parseJsonBody(req);
        const result = await newsService.publishBreakingStory(body);
        return sendJson(res, 201, result);
      }

      if (method === 'POST' && pathname === '/api/news/daily-edition') {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        const result = await newsService.publishDailyEdition();
        return sendJson(res, 201, result);
      }

      if (method === 'POST' && pathname === '/api/news/earnings') {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        const body = await parseJsonBody(req);
        const result = await newsService.publishEarningsReport(body.symbol);
        return sendJson(res, 201, result);
      }

      if (method === 'POST' && pathname === '/api/news/schedule') {
        const denial = checkAdmin();
        if (denial) return sendJson(res, denial.status, { error: denial.error });
        const body = await parseJsonBody(req);
        const state = newsService.setSchedule(body);
        return sendJson(res, 200, state);
      }

      if (method === 'POST' && pathname === '/api/news/sync-speed') {
        const body = await parseJsonBody(req);
        const state = newsService.applyExchangeSpeed({
          speedMultiplier: body.speedMultiplier,
          paused: body.paused,
          marketHoursMode: body.marketHoursMode,
          marketPhase: body.marketPhase,
          newsOpen: body.newsOpen,
          marketOpen: body.marketOpen
        });
        return sendJson(res, 200, state);
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: `Unknown 0xNews endpoint: ${pathname}` });
      }

      serveStatic(res, pathname);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  };
}

export async function createNewsServer({
  dbPath = path.join(rootDir, 'data', 'news-engine.db'),
  host = process.env.HOST || '0.0.0.0',
  port = Number(process.env.NEWS_PORT || 8095),
  exchangeUrl = process.env.EXCHANGE_URL || 'http://127.0.0.1:8080',
  newsBaseUrl = process.env.NEWS_PUBLIC_URL || `http://127.0.0.1:${Number(process.env.NEWS_PORT || 8095)}`,
  startScheduler = true,
  seedInitial = true,
  autoIntervalMs = Number(process.env.NEWS_AUTO_INTERVAL_MS || 20 * 60 * 1000),
  deepseekModel = process.env.DEEPSEEK_MODEL || null,
  deepseekApiKey = process.env.DEEPSEEK_API_KEY || null,
  deepseekApiUrl = process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/v1/chat/completions'
} = {}) {
  const newsService = new NewsService({
    dbPath,
    exchangeUrl,
    newsBaseUrl,
    seedInitial,
    autoIntervalMs,
    deepseekModel,
    deepseekApiKey,
    deepseekApiUrl
  });
  if (startScheduler) {
    newsService.startScheduler();
  }

  const server = http.createServer(createNewsRequestHandler(newsService));

  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const boundHost = typeof addr === 'object' && addr ? addr.address : host;
  newsService.bridge.newsBaseUrl = `http://127.0.0.1:${actualPort}`;

  return {
    server,
    newsService,
    host: boundHost,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    listenUrl: `http://${boundHost}:${actualPort}`,
    async close() {
      newsService.close();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createNewsServer()
    .then(({ listenUrl, newsService }) => {
      console.log(`0xNews Engine (Separate Newspaper & Market Impact Server) running at ${listenUrl}`);
      console.log(`  - Connected AIX Target: ${newsService.bridge.exchangeUrl}`);
      console.log(`  - Seeded Stories: ${newsService.store.countStories()}`);
      console.log(`  - Prewritten Queue: ${newsService.getQueueSummary().queued}/${newsService.getQueueSummary().total} queued`);
      console.log(`  - DeepSeek Rewrite Model: ${newsService.getDeepSeekConfig().model}`);
    })
    .catch((err) => {
      console.error('Failed to start 0xNews Engine:', err);
      process.exit(1);
    });
}
