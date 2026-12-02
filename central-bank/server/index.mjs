import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DeltaCbStore } from './db/store.mjs';
import { generatePressDispatches } from './engine/press.mjs';
import {
  calculateTaylorRule,
  computeBondOfferings,
  computeYieldCurve,
  evolveEconomy,
  generateDotPlot,
  getEventCatalog,
  getInitialChairState,
  getInitialEconomicState,
  injectEvent
} from './engine/simulation.mjs';
import { OxNetBridge } from './integrations/oxnet-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const webDir = path.join(rootDir, 'web');

const tablerCssPath = path.join(rootDir, 'node_modules', '@tabler', 'core', 'dist', 'css', 'tabler.min.css');
const tablerJsPath = path.join(rootDir, 'node_modules', '@tabler', 'core', 'dist', 'js', 'tabler.min.js');
const tablerIconsCssPath = path.join(rootDir, 'node_modules', '@tabler', 'icons-webfont', 'dist', 'tabler-icons.min.css');
const tablerIconsFontsDir = path.join(rootDir, 'node_modules', '@tabler', 'icons-webfont', 'dist', 'fonts');
const chartJsPath = path.join(rootDir, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf'
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Delta-Api-Key, X-Account-Id'
  });
  res.end(JSON.stringify(data));
}

function serveFile(res, filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Access-Control-Allow-Origin': '*'
  });
  fs.createReadStream(filePath).pipe(res);
}

async function parseBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return {};
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export class DeltaCentralBankService {
  constructor({ store, oxnetUrl = null, enableSync = true } = {}) {
    this.store = store;
    this.subscribers = new Set();
    this.enableSync = enableSync;

    this.ensureSession();

    this.bridge = new OxNetBridge({
      store: this.store,
      oxnetUrl,
      emit: (type, payload) => this._emit(type, payload),
      getCurrentPolicyPayload: () => this.getCurrentPolicyPayload(),
      onTelemetryUpdate: (telemetry) => this.syncCompositeIndexFromTelemetry(telemetry)
    });
  }

  syncCompositeIndexFromTelemetry(telemetry) {
    if (!telemetry) return;
    const raw = telemetry.raw || telemetry.payload || {};
    const aiIdx = raw.aiIndex || raw.bondsSummary?.aiIndex || null;
    const idxVal = Number(aiIdx?.indexValue ?? telemetry.exchangeIndex);
    if (!Number.isFinite(idxVal) || idxVal <= 0) return;

    const session = this.ensureSession();
    const econ = session.economic_state;
    const prevIdx = Number(econ.stock_market_index || 1000);
    econ.stock_market_index = Number(idxVal.toFixed(2));
    if (aiIdx && Number.isFinite(Number(aiIdx.changePct))) {
      econ.aix_index_change_pct = Number(aiIdx.changePct);
    }
    if (aiIdx && Number.isFinite(Number(aiIdx.changeFromBasePct))) {
      econ.aix_index_from_base_pct = Number(aiIdx.changeFromBasePct);
    }
    if (raw.borrowRates && Number.isFinite(Number(raw.borrowRates.longBorrowRatePct))) {
      econ.bank_lending_rate = Number(raw.borrowRates.longBorrowRatePct);
    }
    if (Math.abs(prevIdx - econ.stock_market_index) >= 0.01) {
      // Do NOT bump session.updated_at / policy_updated_at for stock ticker telemetry updates
      this.store.saveSession(session);
      this._emit('policy_update', this.getCurrentPolicyPayload());
    }
  }

  subscribe(fn) {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  _emit(type, payload) {
    for (const fn of this.subscribers) {
      try {
        fn({ type, payload, timestamp: Date.now() });
      } catch {
        // ignore broken SSE subscriber
      }
    }
  }

  ensureSession() {
    let session = this.store.getActiveSession();
    if (!session) {
      session = this._createFreshSession();
    }
    return session;
  }

  _createFreshSession({
    difficulty = 'normal',
    economyType = 'large_hegemon',
    volatility = 'normal',
    chairName = 'Helena Vance',
    playMode = 'first_person'
  } = {}) {
    this.store.resetSessionStorage();
    const economicState = getInitialEconomicState(difficulty, economyType, difficulty, volatility);
    const chairState = getInitialChairState(playMode, chairName);
    const session = {
      id: `delta_cb_${Date.now()}`,
      chair_name: chairState.active_chair.name,
      play_mode: playMode,
      difficulty,
      economy_type: economyType,
      volatility,
      status: 'active',
      current_year: 1,
      current_month: 1,
      total_months_elapsed: 0,
      revision: 1,
      economic_state: economicState,
      chair_state: chairState,
      updated_at: Date.now()
    };
    this.store.saveSession(session);
    this.store.insertTurnHistory({
      year: 1,
      month: 1,
      quarter: 1,
      monthInQuarter: 1,
      actionType: 'inaugural',
      actionValue: String(economicState.interest_rate),
      statement: 'Central Bank initialized with AIX Treasury integration.',
      economicState
    });
    const dispatches = generatePressDispatches(economicState, 1, 1);
    this.store.insertPressDispatches(1, 1, dispatches);
    return session;
  }

  getCurrentPolicyPayload() {
    const session = this.ensureSession();
    const econ = session.economic_state;
    const monthInQuarter = ((session.current_month - 1) % 3) + 1;
    const currentQuarter = Math.floor((session.current_month - 1) / 3) + 1;
    const yieldCurve = computeYieldCurve(econ);
    const bondOfferings = computeBondOfferings(econ);
    const taylorRule = calculateTaylorRule(econ);
    const dotPlot = generateDotPlot(econ);

    return {
      sessionId: session.id,
      revision: session.revision,
      status: session.status,
      chairName: session.chair_name,
      playMode: session.play_mode,
      difficulty: session.difficulty,
      economyType: session.economy_type,
      volatility: session.volatility,
      calendar: {
        year: session.current_year,
        month: session.current_month,
        quarter: currentQuarter,
        monthInQuarter,
        totalMonthsElapsed: session.total_months_elapsed
      },
      policyRate: econ.interest_rate,
      taylorRule,
      yieldCurve,
      bondOfferings,
      economicState: econ,
      chairState: session.chair_state,
      dotPlot,
      lastMpcVote: econ.last_mpc_vote || null,
      newsDispatches: this.store.getLatestPressDispatches(8),
      policyUpdatedAt: Number(econ.policy_updated_at || session.updated_at),
      updatedAt: session.updated_at
    };
  }

  _advanceCalendar(session) {
    let nextMonth = session.current_month + 1;
    let nextYear = session.current_year;
    if (nextMonth > 12) {
      nextMonth = 1;
      nextYear += 1;
    }
    session.current_month = nextMonth;
    session.current_year = nextYear;
    session.total_months_elapsed += 1;
    session.revision += 1;
    const now = Date.now();
    session.updated_at = now;
    if (session.economic_state) {
      session.economic_state.policy_updated_at = now;
    }
  }

  async applyRateDecision({ deltaBps = null, targetRate = null, statement = '', forceMpc = true } = {}) {
    const session = this.ensureSession();
    const prevRate = session.economic_state.interest_rate;

    let effectiveBps = 0;
    if (targetRate !== null && targetRate !== undefined && targetRate !== '') {
      const parsedTarget = Math.max(0, Math.min(20, Number(targetRate)));
      if (!Number.isFinite(parsedTarget)) {
        throw new Error('targetRate must be a valid number between 0 and 20');
      }
      effectiveBps = Math.round((parsedTarget - prevRate) * 100);
    } else if (deltaBps !== null && deltaBps !== undefined && deltaBps !== '') {
      effectiveBps = parseInt(deltaBps, 10);
      if (!Number.isFinite(effectiveBps)) {
        throw new Error('deltaBps must be an integer');
      }
    }

    const monthInQuarter = ((session.current_month - 1) % 3) + 1;
    const currentQuarter = Math.floor((session.current_month - 1) / 3) + 1;
    if (!forceMpc && monthInQuarter !== 3) {
      throw new Error('MPC rate decisions require Month 3 unless forceMpc is enabled');
    }

    const newEcon = evolveEconomy(
      session.economic_state,
      { action_type: 'mpc_rate_decision', action_value: String(effectiveBps), statement },
      session.play_mode,
      session.difficulty,
      session.chair_state
    );

    if (session.chair_state?.active_chair) {
      session.chair_state.active_chair.tenure_months = (session.chair_state.active_chair.tenure_months || 0) + 1;
    }

    const prevYear = session.current_year;
    const prevMonth = session.current_month;
    session.economic_state = newEcon;
    this._advanceCalendar(session);
    this.store.saveSession(session);

    this.store.insertTurnHistory({
      year: prevYear,
      month: prevMonth,
      quarter: currentQuarter,
      monthInQuarter,
      actionType: 'mpc_rate_decision',
      actionValue: String(effectiveBps),
      statement: statement || `MPC set policy rate to ${newEcon.interest_rate.toFixed(2)}% (${effectiveBps >= 0 ? '+' : ''}${effectiveBps} bps)`,
      economicState: newEcon
    });

    const dispatches = generatePressDispatches(newEcon, session.current_year, session.current_month, {
      lastAction: { action_type: 'mpc_rate_decision', action_value: effectiveBps, statement }
    });
    this.store.insertPressDispatches(session.current_year, session.current_month, dispatches);

    const payload = this.getCurrentPolicyPayload();
    this._emit('policy_update', payload);

    let oxnetSync = null;
    if (this.enableSync) {
      oxnetSync = await this.bridge.pushPolicyToOxNet(payload, {
        rateDeltaBps: effectiveBps,
        actionType: 'mpc_rate_decision',
        statement,
        propagateToMarkets: true
      });
    }

    return { ok: true, rateDeltaBps: effectiveBps, policy: payload, oxnetSync };
  }

  async applyGuidance({ stance = 'neutral', statement = '' } = {}) {
    const session = this.ensureSession();
    const valid = ['hawkish', 'dovish', 'neutral', 'silence'];
    const cleanStance = valid.includes(String(stance).toLowerCase()) ? String(stance).toLowerCase() : 'neutral';

    const monthInQuarter = ((session.current_month - 1) % 3) + 1;
    const currentQuarter = Math.floor((session.current_month - 1) / 3) + 1;

    const actionType = cleanStance === 'silence' ? 'silence' : 'guidance';
    const newEcon = evolveEconomy(
      session.economic_state,
      { action_type: actionType, action_value: cleanStance, statement },
      session.play_mode,
      session.difficulty,
      session.chair_state
    );

    if (session.chair_state?.active_chair) {
      session.chair_state.active_chair.tenure_months = (session.chair_state.active_chair.tenure_months || 0) + 1;
    }

    const prevYear = session.current_year;
    const prevMonth = session.current_month;
    session.economic_state = newEcon;
    this._advanceCalendar(session);
    this.store.saveSession(session);

    this.store.insertTurnHistory({
      year: prevYear,
      month: prevMonth,
      quarter: currentQuarter,
      monthInQuarter,
      actionType,
      actionValue: cleanStance,
      statement: statement || `Forward guidance: ${cleanStance}`,
      economicState: newEcon
    });

    const dispatches = generatePressDispatches(newEcon, session.current_year, session.current_month, {
      lastAction: { action_type: actionType, action_value: cleanStance, statement }
    });
    this.store.insertPressDispatches(session.current_year, session.current_month, dispatches);

    const payload = this.getCurrentPolicyPayload();
    this._emit('policy_update', payload);

    let oxnetSync = null;
    if (this.enableSync) {
      oxnetSync = await this.bridge.pushPolicyToOxNet(payload, {
        rateDeltaBps: 0,
        actionType,
        statement,
        propagateToMarkets: false
      });
    }

    return { ok: true, policy: payload, oxnetSync };
  }

  async applyBalanceSheet({ qtMonthlyPace, discountWindowActive } = {}) {
    const session = this.ensureSession();
    let econ = JSON.parse(JSON.stringify(session.economic_state));

    if (qtMonthlyPace !== undefined) {
      econ.qt_monthly_pace = Math.max(-100, Math.min(100, Number(qtMonthlyPace)));
      const delta = econ.qt_monthly_pace / 1000.0;
      econ.balance_sheet_size = Number(Math.max(0.1, econ.balance_sheet_size + delta).toFixed(3));
      if (econ.qt_monthly_pace < 0) {
        econ.bond_yield_10y = Number((econ.bond_yield_10y + Math.abs(econ.qt_monthly_pace) * 0.0012).toFixed(2));
      } else if (econ.qt_monthly_pace > 0) {
        econ.bond_yield_10y = Number(Math.max(0.30, econ.bond_yield_10y - econ.qt_monthly_pace * 0.0012).toFixed(2));
      }
    }
    if (discountWindowActive !== undefined) {
      econ.discount_window_active = Boolean(discountWindowActive);
    }

    session.economic_state = econ;
    session.revision += 1;
    session.updated_at = Date.now();
    this.store.saveSession(session);

    const payload = this.getCurrentPolicyPayload();
    this._emit('policy_update', payload);
    const oxnetSync = this.enableSync
      ? await this.bridge.pushPolicyToOxNet(payload, { rateDeltaBps: 0, actionType: 'balance_sheet', propagateToMarkets: false })
      : null;

    return { ok: true, policy: payload, oxnetSync };
  }

  async applyFxIntervention({ mode = 'defend_currency' } = {}) {
    const session = this.ensureSession();
    const econ = JSON.parse(JSON.stringify(session.economic_state));

    if (mode === 'defend_currency' || mode === 'sell_reserves') {
      const spend = Math.min(econ.fx_reserves_billions || 0, econ.economy_type === 'small_emerging' ? 5.0 : 10.0);
      econ.fx_reserves_billions = Number(Math.max(0, (econ.fx_reserves_billions || 0) - spend).toFixed(1));
      econ.currency_index = Number((econ.currency_index + spend * 0.45).toFixed(1));
      econ.market_credibility = Number(Math.min(95, (econ.market_credibility || 75) + 2.0).toFixed(1));
    } else {
      econ.fx_reserves_billions = Number(((econ.fx_reserves_billions || 0) + 5.0).toFixed(1));
      econ.currency_index = Number((econ.currency_index - 1.2).toFixed(1));
    }

    session.economic_state = econ;
    session.revision += 1;
    session.updated_at = Date.now();
    this.store.saveSession(session);

    const payload = this.getCurrentPolicyPayload();
    this._emit('policy_update', payload);
    const oxnetSync = this.enableSync
      ? await this.bridge.pushPolicyToOxNet(payload, { rateDeltaBps: 0, actionType: 'fx_intervention', propagateToMarkets: false })
      : null;

    return { ok: true, policy: payload, oxnetSync };
  }

  async applyInjectEvent({ eventId } = {}) {
    const session = this.ensureSession();
    const res = injectEvent(session.economic_state, eventId);
    if (!res) {
      throw new Error(`Unknown eventId: ${eventId}`);
    }

    session.economic_state = res.state;
    session.revision += 1;
    session.updated_at = Date.now();
    this.store.saveSession(session);

    const dispatches = generatePressDispatches(res.state, session.current_year, session.current_month);
    this.store.insertPressDispatches(session.current_year, session.current_month, dispatches);

    const payload = this.getCurrentPolicyPayload();
    this._emit('policy_update', payload);
    const oxnetSync = this.enableSync
      ? await this.bridge.pushPolicyToOxNet(payload, {
          rateDeltaBps: 0,
          actionType: 'shock_event',
          statement: `${res.event.name} (${res.event.polarity})`,
          propagateToMarkets: false
        })
      : null;

    return { ok: true, event: res.event, policy: payload, oxnetSync };
  }

  async resetSimulation({ difficulty = 'normal', economyType = 'large_hegemon', volatility = 'normal', chairName = 'Helena Vance' } = {}) {
    this._createFreshSession({ difficulty, economyType, volatility, chairName });
    const payload = this.getCurrentPolicyPayload();
    this._emit('policy_update', payload);
    const oxnetSync = this.enableSync
      ? await this.bridge.pushPolicyToOxNet(payload, { rateDeltaBps: 0, actionType: 'reset', propagateToMarkets: false })
      : null;
    return { ok: true, policy: payload, oxnetSync };
  }

  applyExternalPolicySync(payload = {}) {
    const session = this.ensureSession();
    const econ = session.economic_state;
    const prevRate = Number(econ.interest_rate || 4.25);
    const nextRateRaw = Number(payload.policyRate ?? payload.interest_rate ?? prevRate);
    if (!Number.isFinite(nextRateRaw) || nextRateRaw < 0 || nextRateRaw > 20) {
      throw new Error('policyRate must be a valid number between 0 and 20');
    }

    const nextRate = Number(nextRateRaw.toFixed(2));
    const yc = payload.yieldCurve || {};
    econ.interest_rate = nextRate;

    const nextInf = Number(payload.inflationCpi ?? payload.inflation_cpi);
    if (Number.isFinite(nextInf) && nextInf > 0) {
      const infShift = nextInf - Number(econ.inflation_cpi ?? nextInf);
      econ.inflation_cpi = Number(nextInf.toFixed(2));
      if (Number.isFinite(Number(econ.flexible_cpi))) {
        econ.flexible_cpi = Number(Math.max(0.2, Number(econ.flexible_cpi) + infShift * 1.15).toFixed(2));
      }
      if (Number.isFinite(Number(econ.sticky_cpi))) {
        econ.sticky_cpi = Number(Math.max(0.2, Number(econ.sticky_cpi) + infShift * 0.85).toFixed(2));
      }
      econ.core_inflation = Number(((Number(econ.sticky_cpi || nextInf) * 0.7) + (Number(econ.flexible_cpi || nextInf) * 0.3)).toFixed(2));
    }

    const nextGdp = Number(payload.gdpGrowth ?? payload.gdp_growth);
    if (Number.isFinite(nextGdp)) econ.gdp_growth = Number(nextGdp.toFixed(2));

    const nextUnemp = Number(payload.unemploymentRate ?? payload.unemployment_rate);
    if (Number.isFinite(nextUnemp)) econ.unemployment_rate = Number(nextUnemp.toFixed(2));

    const nextCred = Number(payload.marketCredibility ?? payload.market_credibility);
    if (Number.isFinite(nextCred)) econ.market_credibility = Number(nextCred.toFixed(1));

    const nextFx = Number(payload.currencyIndex ?? payload.currency_index);
    if (Number.isFinite(nextFx)) econ.currency_index = Number(nextFx.toFixed(1));

    if (Number.isFinite(Number(yc['2Y']))) econ.bond_yield_2y = Number(Number(yc['2Y']).toFixed(2));
    if (Number.isFinite(Number(yc['10Y']))) econ.bond_yield_10y = Number(Number(yc['10Y']).toFixed(2));

    const bps = payload.rateDeltaBps !== undefined && payload.rateDeltaBps !== null
      ? Number(payload.rateDeltaBps)
      : Math.round((nextRate - prevRate) * 100);

    session.revision = Number(session.revision || 1) + 1;
    const syncedAt = Number(payload.updatedAt || Date.now());
    session.updated_at = syncedAt;
    econ.policy_updated_at = syncedAt;
    this.store.saveSession(session);

    if (bps !== 0 || payload.statement) {
      const currentQuarter = Math.floor((session.current_month - 1) / 3) + 1;
      const monthInQuarter = ((session.current_month - 1) % 3) + 1;
      this.store.insertTurnHistory({
        year: session.current_year,
        month: session.current_month,
        quarter: currentQuarter,
        monthInQuarter,
        actionType: 'autopilot_policy',
        actionValue: String(bps),
        statement: payload.statement || `AIX Autopilot set policy rate to ${nextRate.toFixed(2)}% (${bps >= 0 ? '+' : ''}${bps} bps)`,
        economicState: econ
      });
    }

    this.store.insertIntegrationLog({
      direction: 'INBOUND',
      endpoint: '/api/v1/integrations/oxnet/policy-sync',
      statusCode: 200,
      summary: `Synced policy rate ${nextRate.toFixed(2)}% from AIX Autopilot`,
      payload: { policyRate: nextRate, rateDeltaBps: bps, botMode: payload.botMode || null }
    });

    const out = this.getCurrentPolicyPayload();
    this._emit('policy_update', out);
    return out;
  }
}

export { DeltaCbStore };

export function createDeltaCbRequestHandler({ store, service }) {
  return async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Delta-Api-Key, X-Account-Id'
      });
      res.end();
      return;
    }

    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const method = req.method;

    try {
      if (method === 'GET' && pathname === '/health') {
        const policy = service.getCurrentPolicyPayload();
        return sendJson(res, 200, {
          status: 'UP',
          service: 'Central Bank',
          currency: 'Δ',
          policyRate: policy.policyRate,
          revision: policy.revision,
          oxnetUrl: service.bridge.oxnetUrl
        });
      }

      // Vendor static assets (Tabler, Tabler Icons, Chart.js)
      if (method === 'GET' && pathname === '/vendor/tabler/tabler.min.css') {
        return serveFile(res, tablerCssPath);
      }
      if (method === 'GET' && pathname === '/vendor/tabler/tabler.min.js') {
        return serveFile(res, tablerJsPath);
      }
      if (method === 'GET' && pathname === '/vendor/tabler-icons/tabler-icons.min.css') {
        return serveFile(res, tablerIconsCssPath);
      }
      if (method === 'GET' && pathname.startsWith('/vendor/tabler-icons/fonts/')) {
        const fontName = path.basename(pathname);
        return serveFile(res, path.join(tablerIconsFontsDir, fontName));
      }
      if (method === 'GET' && pathname === '/vendor/chart.umd.min.js') {
        return serveFile(res, chartJsPath);
      }

      // SSE Live Stream
      if (method === 'GET' && pathname === '/api/v1/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, time: Date.now() })}\n\n`);
        const unsub = service.subscribe((evt) => {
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
        return;
      }

      // Central Bank Policy & Simulator APIs
      if (method === 'GET' && pathname === '/api/v1/policy/current') {
        return sendJson(res, 200, service.getCurrentPolicyPayload());
      }
      if (method === 'GET' && pathname === '/api/v1/policy/history') {
        const limit = Number(urlObj.searchParams.get('limit') || 60);
        return sendJson(res, 200, { history: store.getTurnHistory(limit) });
      }
      if (method === 'GET' && pathname === '/api/v1/policy/dot-plot') {
        const payload = service.getCurrentPolicyPayload();
        return sendJson(res, 200, payload.dotPlot);
      }
      if (method === 'GET' && pathname === '/api/v1/policy/news') {
        const limit = Number(urlObj.searchParams.get('limit') || 16);
        return sendJson(res, 200, { dispatches: store.getLatestPressDispatches(limit) });
      }
      if (method === 'GET' && pathname === '/api/v1/events/catalog') {
        return sendJson(res, 200, getEventCatalog());
      }

      // Central Banker Actions
      if (method === 'POST' && pathname === '/api/v1/actions/rate-decision') {
        const body = await parseBody(req);
        return sendJson(res, 200, await service.applyRateDecision(body));
      }
      if (method === 'POST' && pathname === '/api/v1/actions/guidance') {
        const body = await parseBody(req);
        return sendJson(res, 200, await service.applyGuidance(body));
      }
      if (method === 'POST' && pathname === '/api/v1/actions/balance-sheet') {
        const body = await parseBody(req);
        return sendJson(res, 200, await service.applyBalanceSheet(body));
      }
      if (method === 'POST' && pathname === '/api/v1/actions/fx-intervention') {
        const body = await parseBody(req);
        return sendJson(res, 200, await service.applyFxIntervention(body));
      }
      if (method === 'POST' && pathname === '/api/v1/actions/inject-event') {
        const body = await parseBody(req);
        return sendJson(res, 200, await service.applyInjectEvent(body));
      }
      if (method === 'POST' && pathname === '/api/v1/actions/reset') {
        const body = await parseBody(req);
        return sendJson(res, 200, await service.resetSimulation(body));
      }

      // Delta Currency & Treasury Bond Endpoints
      if (method === 'GET' && pathname === '/api/v1/currency/supply') {
        const session = service.ensureSession();
        return sendJson(res, 200, service.bridge.getCurrencySupplySummary(session));
      }
      if (method === 'GET' && pathname === '/api/v1/bonds/offerings') {
        const payload = service.getCurrentPolicyPayload();
        return sendJson(res, 200, {
          policyRate: payload.policyRate,
          yieldCurve: payload.yieldCurve,
          revision: payload.revision,
          offerings: payload.bondOfferings
        });
      }
      if (method === 'GET' && pathname === '/api/v1/bonds/ledger') {
        const limit = Number(urlObj.searchParams.get('limit') || 200);
        return sendJson(res, 200, {
          bonds: store.getBondLedger(limit),
          supply: service.bridge.getCurrencySupplySummary(service.ensureSession())
        });
      }

      // Bidirectional 0xNet Integration Endpoints
      if (method === 'GET' && pathname === '/api/v1/integrations/oxnet/status') {
        return sendJson(res, 200, service.bridge.getStatus());
      }
      if (method === 'POST' && pathname === '/api/v1/integrations/oxnet/sync') {
        const pull = await service.bridge.pullTelemetryFromOxNet();
        const push = await service.bridge.pushPolicyToOxNet(service.getCurrentPolicyPayload(), {
          rateDeltaBps: 0,
          actionType: 'sync',
          propagateToMarkets: false
        });
        return sendJson(res, 200, {
          ok: Boolean(pull.ok || push.ok),
          pull,
          push,
          supply: service.bridge.getCurrencySupplySummary(service.ensureSession())
        });
      }
      if (method === 'POST' && pathname === '/api/v1/integrations/oxnet/policy-sync') {
        const body = await parseBody(req);
        return sendJson(res, 200, { ok: true, policy: service.applyExternalPolicySync(body) });
      }
      if (method === 'POST' && pathname === '/api/v1/integrations/oxnet/telemetry') {
        const body = await parseBody(req);
        return sendJson(res, 200, { ok: true, telemetry: service.bridge.recordInboundTelemetry(body) });
      }
      if (method === 'POST' && pathname === '/api/v1/integrations/oxnet/bond-event') {
        const body = await parseBody(req);
        return sendJson(res, 200, service.bridge.recordBondEvent(body));
      }
      if (method === 'GET' && pathname === '/api/v1/integrations/log') {
        const limit = Number(urlObj.searchParams.get('limit') || 40);
        return sendJson(res, 200, { logs: store.getIntegrationLogs(limit) });
      }

      // Static Web UI
      if (method === 'GET') {
        const safePath = pathname === '/' ? '/index.html' : pathname;
        const resolved = path.resolve(webDir, '.' + safePath);
        if (!resolved.startsWith(webDir)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
          return serveFile(res, resolved);
        }
        return serveFile(res, path.join(webDir, 'index.html'));
      }

      return sendJson(res, 404, { error: `Unknown endpoint: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  };
}

export async function createDeltaCbServer({
  dbPath = path.join(rootDir, 'data', 'deltacb.db'),
  host = process.env.HOST || '0.0.0.0',
  port = Number(process.env.PORT || 8090),
  oxnetUrl = process.env.OXNET_URL || 'http://127.0.0.1:8080',
  enableSync = true
} = {}) {
  const store = new DeltaCbStore(dbPath);
  const service = new DeltaCentralBankService({ store, oxnetUrl, enableSync });

  const server = http.createServer(createDeltaCbRequestHandler({ store, service }));

  await new Promise((resolve) => {
    server.listen(port, host, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const boundHost = typeof addr === 'object' && addr ? addr.address : host;

  let syncInterval = null;
  if (enableSync) {
    // Initial non-blocking handshake with 0xNet
    service.bridge.pullTelemetryFromOxNet().catch(() => {});
    service.bridge.pushPolicyToOxNet(service.getCurrentPolicyPayload(), { actionType: 'startup', propagateToMarkets: false }).catch(() => {});
    syncInterval = setInterval(() => {
      service.bridge.pullTelemetryFromOxNet().catch(() => {});
    }, 15000);
    if (typeof syncInterval.unref === 'function') syncInterval.unref();
  }

  return {
    server,
    store,
    service,
    bridge: service.bridge,
    host: boundHost,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    listenUrl: `http://${boundHost}:${actualPort}`,
    async close() {
      if (syncInterval) clearInterval(syncInterval);
      store.close();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createDeltaCbServer()
    .then(({ listenUrl, service }) => {
      const p = service.getCurrentPolicyPayload();
      console.log(`Central Bank running at ${listenUrl}`);
      console.log(`  - Currency: Delta (Δ) | Initial Policy Rate: ${p.policyRate.toFixed(2)}%`);
      console.log(`  - AIX Integration Target: ${service.bridge.oxnetUrl}`);
    })
    .catch((err) => {
      console.error('Failed to start Central Bank:', err);
      process.exit(1);
    });
}
