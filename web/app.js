const UI_VERSION = '2026-11-29-aix1';

const state = {
  activeView: 'trade',
  activeSymbol: 'VRTX',
  activeAccountId: 'alice',
  authToken: typeof localStorage !== 'undefined' ? localStorage.getItem('aix_session_token') || null : null,
  currentUser: null,
  tradeMode: 'SPOT', // SPOT | MARGIN_LONG | SHORT
  marginLeverage: 2,
  orderSide: 'BUY',
  orderType: 'LIMIT',
  chartInterval: '15m',
  chartZoomPreset: 'ALL',
  chartNeedsFit: true,
  lastChartKey: null,
  smaOverlays: { 20: true, 50: false, 100: false, 200: false },
  bbOverlays: { 20: false, 50: false, 100: false, 200: false },
  activeSubTab: 'tape',
  overview: null,
  dossier: null,
  portfolio: null,
  etfs: [],
  activeEtfSymbol: '0XAI',
  etfChartData: null,
  etfChartInterval: '15m',
  etfChartZoomPreset: 'ALL',
  etfChartNeedsFit: true,
  lastEtfChartKey: null,
  etfSmaOverlays: { 20: true, 50: false, 100: false, 200: false },
  etfBbOverlays: { 20: false, 50: false, 100: false, 200: false },
  graph: null,
  accountsList: [],
  scenarios: [],
  schedule: null,
  marketHours: null,
  backOrderRecent: [],
  backups: [],
  invites: [],
  monetaryHistory: [],
  events: [],
  leaderboard: [],
  centralBank: null,
  bondOfferings: [],
  selectedBondSeries: 'TB-2Y',
  cbUseNative: false,
  mapFocusSymbol: 'NRG',
  tourIndex: 0
};

function isAdmin() {
  return state.currentUser?.role === 'ADMIN';
}

function isGovernor() {
  return Boolean(state.currentUser?.isGovernor);
}

function canAccessCentralBank() {
  return isAdmin() || isGovernor();
}

const $ = (id) => document.getElementById(id);

function fmtNum(val, decimals = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  });
}

function stepDecimals(step) {
  const s = String(step || 0.01);
  return s.includes('.') ? s.split('.')[1].length : 0;
}

function fmtPrice(val, asset) {
  const dec = asset ? stepDecimals(asset.pricePrecision) : 2;
  return fmtNum(val, dec);
}

function fmtDelta(val, decimals = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 'Δ—';
  const sign = n < 0 ? '-' : '';
  return `${sign}Δ${fmtNum(Math.abs(n), decimals)}`;
}

function fmtSignedDelta(val, decimals = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 'Δ—';
  const sign = n >= 0 ? '+' : '-';
  return `${sign}Δ${fmtNum(Math.abs(n), decimals)}`;
}

function fmtDeltaPrice(val, asset) {
  const dec = asset ? stepDecimals(asset.pricePrecision) : 2;
  return fmtDelta(val, dec);
}

function fmtCountdown(ms) {
  if (ms === null || ms === undefined) return '—';
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function showToast(msg, type = 'info') {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

async function api(url, options = {}) {
  const headers = {
    'X-Account-Id': state.activeAccountId,
    ...(state.authToken ? { 'X-Session-Token': state.authToken } : {}),
    ...(options.headers || {})
  };
  const res = await fetch(url, { ...options, headers });
  const data = await res.json();
  if (!res.ok) {
    if (res.status === 401 && state.authToken && !url.includes('/api/sim/auth/')) {
      setSessionAuth(null, null);
      showLandingScreen();
    }
    throw new Error(data.msg || data.error || `HTTP ${res.status}`);
  }
  return data;
}

function setSessionAuth(token, user) {
  state.authToken = token || null;
  state.currentUser = user || null;
  if (typeof localStorage !== 'undefined') {
    if (token) localStorage.setItem('aix_session_token', token);
    else localStorage.removeItem('aix_session_token');
  }
  if (user && user.role !== 'ADMIN') {
    state.activeAccountId = user.id;
  }
}

let landingTickerTimer = null;
let landingTickerKeys = '';

function buildLandingTickerGroup(items, ariaHidden = false) {
  const group = document.createElement('div');
  group.className = 'landing-ticker-group';
  if (ariaHidden) group.setAttribute('aria-hidden', 'true');

  for (const item of items) {
    const row = document.createElement('span');
    row.className = 'landing-ticker-item';
    row.dataset.tickerSym = item.symbol;
    row.title = item.name || item.symbol;

    const symEl = document.createElement('span');
    symEl.className = 'landing-ticker-sym';
    symEl.textContent = item.symbol;
    row.appendChild(symEl);

    if (item.isEtf) {
      const tag = document.createElement('span');
      tag.className = 'landing-ticker-etf-tag';
      tag.textContent = 'ETF';
      row.appendChild(tag);
    }

    const priceEl = document.createElement('span');
    priceEl.className = 'landing-ticker-price';
    priceEl.textContent = item.priceText;
    row.appendChild(priceEl);

    const chgEl = document.createElement('span');
    const up = item.changePct >= 0;
    const arrow = up ? '▲' : '▼';
    const sign = up ? '+' : '';
    chgEl.className = `landing-ticker-chg ${up ? 'up' : 'down'}`;
    chgEl.textContent = `${arrow}${sign}${item.changePct.toFixed(2)}%`;
    row.appendChild(chgEl);

    group.appendChild(row);
  }
  return group;
}

function renderLandingTicker(markets = [], etfs = []) {
  const track = $('landing-ticker-track');
  if (!track) return;

  const items = [
    ...markets.map((m) => ({
      symbol: m.symbol,
      name: m.name,
      priceText: fmtDeltaPrice(m.currentPrice, m),
      changePct: Number(m.changePct || 0),
      isEtf: false
    })),
    ...etfs.map((e) => ({
      symbol: e.symbol,
      name: e.name,
      priceText: fmtDelta(e.nav, 2),
      changePct: Number(e.changePct || 0),
      isEtf: true
    }))
  ];

  if (!items.length) return;

  const keys = items.map((i) => i.symbol).join(',');
  if (keys !== landingTickerKeys) {
    track.innerHTML = '';
    track.appendChild(buildLandingTickerGroup(items, false));
    track.appendChild(buildLandingTickerGroup(items, true));
    landingTickerKeys = keys;
    return;
  }

  const bySym = new Map(items.map((i) => [i.symbol, i]));
  for (const el of track.querySelectorAll('.landing-ticker-item[data-ticker-sym]')) {
    const item = bySym.get(el.dataset.tickerSym);
    if (!item) continue;
    const priceEl = el.querySelector('.landing-ticker-price');
    const chgEl = el.querySelector('.landing-ticker-chg');
    if (priceEl) priceEl.textContent = item.priceText;
    if (chgEl) {
      const up = item.changePct >= 0;
      const arrow = up ? '▲' : '▼';
      const sign = up ? '+' : '';
      chgEl.className = `landing-ticker-chg ${up ? 'up' : 'down'}`;
      chgEl.textContent = `${arrow}${sign}${item.changePct.toFixed(2)}%`;
    }
  }
}

async function refreshLandingTicker() {
  try {
    const [ovRes, etfRes] = await Promise.all([
      fetch('/api/sim/overview'),
      fetch('/api/sim/etfs')
    ]);
    const ov = ovRes.ok ? await ovRes.json() : null;
    const etfData = etfRes.ok ? await etfRes.json() : null;
    const markets = ov?.markets || [];
    const etfs = etfData?.etfs || [];

    if (ov?.aiIndex && $('landing-index-pill')) {
      const sign = ov.aiIndex.changePct >= 0 ? '+' : '';
      $('landing-index-pill').textContent = `0XAI Composite: ${fmtDelta(ov.aiIndex.indexValue, 2)} (${sign}${ov.aiIndex.changePct.toFixed(2)}%) · ${markets.length} Markets · ${etfs.length} ETFs`;
    }

    renderLandingTicker(markets, etfs);
  } catch {
    // Keep existing tape on transient network errors
  }
}

function showLandingScreen() {
  $('landing-screen')?.classList.remove('hidden');
  $('app-shell')?.classList.add('hidden');
  refreshLandingTicker();
  if (landingTickerTimer) clearInterval(landingTickerTimer);
  landingTickerTimer = setInterval(refreshLandingTicker, 5000);
}

function showAppShell() {
  if (landingTickerTimer) {
    clearInterval(landingTickerTimer);
    landingTickerTimer = null;
  }
  $('landing-screen')?.classList.add('hidden');
  $('app-shell')?.classList.remove('hidden');
  applyRoleUi();
}

function applyRoleUi() {
  const admin = isAdmin();
  const cbAccess = canAccessCentralBank();
  $('nav-tab-admin')?.classList.toggle('hidden', !admin);
  $('admin-account-switcher')?.classList.toggle('hidden', !admin);
  $('student-account-badge')?.classList.toggle('hidden', admin);
  $('cb-admin-actions')?.classList.toggle('hidden', !cbAccess);
  $('cb-admin-section')?.classList.toggle('hidden', !cbAccess);
  $('btn-bonds-sync')?.classList.toggle('hidden', !admin);
  $('topbar-role-badge')?.classList.toggle('hidden', !admin);
  $('topbar-governor-badge')?.classList.toggle('hidden', admin || !isGovernor());

  if (state.currentUser) {
    if ($('topbar-user-name')) $('topbar-user-name').textContent = state.currentUser.displayName || state.currentUser.id;
    if ($('topbar-user-acctnum')) $('topbar-user-acctnum').textContent = `#${state.currentUser.accountNumber || '—'}`;
  }

  if (!admin && state.activeView === 'teacher') {
    switchView('trade');
  }
}

// ---- Data Loaders ----

async function loadAccounts() {
  const accounts = await api('/api/sim/accounts');
  state.accountsList = accounts;
  const students = accounts.filter((a) => a.role === 'STUDENT' || a.role === 'ADMIN');
  const sel = $('account-select');
  if (sel) {
    sel.innerHTML = students
      .map((a) => `<option value="${a.id}">${a.displayName} (${a.id} · #${a.accountNumber || '—'})</option>`)
      .join('');
    if (!students.some((s) => s.id === state.activeAccountId) && students.length > 0) {
      state.activeAccountId = students[0].id;
    }
    sel.value = state.activeAccountId;
  }
}

async function loadEtfs() {
  const data = await api('/api/sim/etfs');
  state.etfs = data.etfs || [];
  if (state.activeView === 'etfs') {
    renderEtfsView();
    if (!state.etfChartData || state.etfChartData.etf?.symbol !== state.activeEtfSymbol) {
      await loadActiveEtfChart(state.activeEtfSymbol);
    }
  }
}

async function loadActiveEtfChart(symbol = state.activeEtfSymbol) {
  const clean = symbol || '0XAI';
  state.activeEtfSymbol = clean;
  state.etfChartData = await api(`/api/sim/etfs/${encodeURIComponent(clean)}/chart`);
  renderEtfChartHeader();
  renderEtfChart();
}

async function loadOverview() {
  state.overview = await api('/api/sim/overview');
  if (state.overview.marketHours) {
    state.marketHours = state.overview.marketHours;
    renderMarketSessionUi();
  }
  renderTopBenchmarks();
  renderWatchlist();
  if (state.activeView === 'dossiers') renderDossierCatalog();
}

async function loadActiveAsset() {
  state.dossier = await api(`/api/sim/asset/${state.activeSymbol}`);
  renderActiveAsset();
  renderOrderBook();
  renderChart();
  renderActivityTab();
  syncTicketBounds();
}

async function loadPortfolio() {
  state.portfolio = await api(`/api/sim/accounts/${encodeURIComponent(state.activeAccountId)}/portfolio`);
  const pnlSign = state.portfolio.pnlPct >= 0 ? '+' : '';
  $('header-nav-value').textContent = `${fmtDelta(state.portfolio.netAssetValueDelta, 2)} (${pnlSign}${state.portfolio.pnlPct.toFixed(2)}%)`;
  syncTicketAvailable();
  if (state.activeView === 'portfolio') renderPortfolioView();
  if (state.activeView === 'bonds') renderBondsView();
  if (state.activeView === 'central-bank') renderCentralBankView();
  if (
    state.activeSubTab === 'open-orders' ||
    state.activeSubTab === 'my-trades' ||
    state.activeSubTab === 'margin-positions'
  ) {
    renderActivityTab();
  }
}

async function loadCentralBankAndBonds(refresh = false) {
  const [cbState, offerData] = await Promise.all([
    api(`/api/sim/central-bank/state${refresh ? '?refresh=1' : ''}`),
    api('/api/sim/bonds/offerings')
  ]);
  state.centralBank = cbState;
  state.bondOfferings = offerData.offerings || cbState.offerings || [];
  renderTopBenchmarks();
  recalcTicketTotal();
  if (state.activeView === 'bonds') renderBondsView();
  if (state.activeView === 'central-bank') renderCentralBankView();
  if (state.activeView === 'teacher') renderTeacherView();
}

async function loadEvents() {
  state.events = await api('/api/sim/events?limit=40');
  const latestNews = state.events.find((e) => e.eventType === 'NEWS' || e.eventType === 'CENTRAL_BANK');
  if (latestNews) {
    $('latest-headline').textContent = latestNews.headline;
  }
  if (state.activeSubTab === 'feed') renderActivityTab();
}

async function loadInterconnections() {
  state.graph = await api('/api/sim/interconnections');
  const sel = $('map-focus-select');
  if (sel.options.length === 0) {
    sel.innerHTML = state.graph.nodes
      .map((n) => `<option value="${n.symbol}">${n.symbol} — ${n.name}</option>`)
      .join('');
    sel.value = state.mapFocusSymbol;
  }
  if (state.activeView === 'interconnections') renderInterconnectionMap();
}

async function loadLeaderboard() {
  state.leaderboard = await api('/api/sim/leaderboard');
  if (state.activeView === 'portfolio') renderPortfolioView();
}

async function loadTeacherData() {
  if (!isAdmin()) return;
  const [scenarios, schedule, marketHours, backupsRes, monHistRes, invitesRes] = await Promise.all([
    api('/api/sim/teacher/scenarios'),
    api('/api/sim/schedule'),
    api('/api/sim/market-hours'),
    api('/api/sim/admin/backups').catch(() => ({ backups: [] })),
    api('/api/sim/admin/monetary-history?limit=180').catch(() => ({ history: [] })),
    api('/api/sim/admin/invites').catch(() => ({ invites: [] }))
  ]);
  state.scenarios = scenarios;
  state.schedule = schedule;
  state.marketHours = marketHours;
  state.backOrderRecent = marketHours.recentOrders || [];
  state.backups = backupsRes.backups || [];
  state.monetaryHistory = monHistRes.history || [];
  state.invites = invitesRes.invites || [];
  renderMarketSessionUi();
  if (state.activeView === 'teacher') renderTeacherView();
  if (state.activeView === 'central-bank') renderCentralBankView();
}

function renderMarketSessionUi() {
  const mh = state.marketHours || state.overview?.marketHours || state.schedule?.marketHours;
  if (!mh) return;

  const pill = $('market-session-pill');
  const label = $('market-session-label');
  if (pill && label) {
    pill.classList.remove('open', 'after-hours', 'cutoff');
    if (mh.phase === 'PRE_OPEN_BATCH') {
      pill.classList.add('cutoff');
      label.textContent = 'Pre-Open Cutoff · 7:00–7:45 AM ET';
      pill.title = `${mh.etTime} — Processing queued back-orders; no new trades until 7:45 AM EST`;
    } else if (mh.phase === 'CLOSED_ACCEPTING_BACKORDERS') {
      pill.classList.add('after-hours');
      const qCount = mh.queue?.pendingTotal || 0;
      label.textContent = qCount > 0 ? `After-Hours · ${qCount} Queued` : 'After-Hours · Queue Open';
      pill.title = `${mh.etTime} — Mon–Fri 7:45 AM–2:45 PM EST session closed; orders queue in FIFO order`;
    } else if (mh.mode === 'MARKET_HOURS_MF') {
      pill.classList.add('open');
      label.textContent = 'Market Open · 7:45–2:45 ET';
      pill.title = `${mh.etTime} — Regular Mon–Fri trading session active`;
    } else {
      pill.classList.add('open');
      label.textContent = '24/7 Live';
      pill.title = `${mh.etTime} — Continuous 24/7 markets & news`;
    }
  }

  const banner = $('ticket-session-banner');
  if (banner) {
    banner.classList.remove('hidden', 'after-hours', 'cutoff');
    if (mh.phase === 'PRE_OPEN_BATCH') {
      banner.classList.add('cutoff');
      banner.textContent = `Pre-Open Cutoff (7:00–7:45 AM EST): No new trades accepted while ${mh.queue?.pendingTotal || 0} queued back-orders process in FIFO order. Markets open at 7:45 AM EST.`;
    } else if (mh.phase === 'CLOSED_ACCEPTING_BACKORDERS') {
      banner.classList.add('after-hours');
      banner.textContent = `After-Hours Mode (Mon–Fri 7:45 AM–2:45 PM EST): Live trading is halted. Submitted orders queue in FIFO receipt order for 7:00–7:45 AM EST pre-open processing (${mh.queue?.pendingTotal || 0} queued).`;
    } else {
      banner.classList.add('hidden');
    }
  }

  updateTicketButtonText();
}

// ---- Renderers ----

function renderTopBenchmarks() {
  if (!state.overview) return;
  const bar = $('topbar-benchmarks');
  const cbRateStr = state.centralBank ? `${Number(state.centralBank.policyRate).toFixed(2)}%` : '4.25%';
  const cbPill = `
    <div class="bench-pill bench-cb" id="topbar-cb-pill" title="Central Bank Policy Rate (Click to view Treasury Bonds)">
      <span class="bench-sym">CB Rate</span>
      <span class="mono" id="topbar-cb-rate">${cbRateStr}</span>
      <span class="bench-tag">CENTRAL BANK</span>
    </div>
  `;
  const aiIdx = state.overview.aiIndex;
  const idxPill = aiIdx
    ? (() => {
        const cls = aiIdx.changePct >= 0 ? 'up' : 'down';
        const sign = aiIdx.changePct >= 0 ? '+' : '';
        return `
          <div class="bench-pill" id="topbar-index-pill" title="0XAI Composite Index ETF (Click to view ETFs)">
            <span class="bench-sym" style="color:#67e8f9;">0XAI</span>
            <span class="mono">${fmtDelta(aiIdx.indexValue, 2)}</span>
            <span class="${cls} mono">${fmtSignedDelta(aiIdx.changeDelta, 2)} (${sign}${aiIdx.changePct.toFixed(2)}%)</span>
          </div>
        `;
      })()
    : '';

  const benchTickers = ['OHM', 'ZTA', 'NRG', 'CMP'];
  const pills = benchTickers
    .map((sym) => {
      const m = state.overview.markets.find((x) => x.symbol === sym);
      if (!m) return '';
      const rawDiff = Number(m.currentPrice) - Number(m.openPrice || m.initialPrice || m.currentPrice);
      const cls = m.changePct >= 0 ? 'up' : 'down';
      const sign = m.changePct >= 0 ? '+' : '';
      return `
        <div class="bench-pill" data-jump-symbol="${m.symbol}">
          <span class="bench-sym">${m.symbol}</span>
          <span class="mono">${fmtDeltaPrice(m.currentPrice, m)}</span>
          <span class="${cls} mono">${fmtSignedDelta(rawDiff, stepDecimals(m.pricePrecision))} (${sign}${m.changePct.toFixed(2)}%)</span>
        </div>
      `;
    })
    .join('');
  bar.innerHTML = cbPill + idxPill + pills;
  $('topbar-cb-pill')?.addEventListener('click', () => switchView('bonds'));
  $('topbar-index-pill')?.addEventListener('click', () => {
    state.activeEtfSymbol = '0XAI';
    state.etfChartNeedsFit = true;
    switchView('etfs');
  });
  bar.querySelectorAll('[data-jump-symbol]').forEach((el) => {
    el.addEventListener('click', () => selectSymbol(el.dataset.jumpSymbol, true));
  });
}

function renderWatchlist() {
  if (!state.overview) return;
  const query = ($('watchlist-search').value || '').trim().toLowerCase();
  const sector = $('watchlist-sector').value;
  const now = Date.now();

  const filtered = state.overview.markets.filter((m) => {
    const matchesSector = sector === 'ALL' || m.category === sector || m.sector === sector;
    const matchesQuery =
      !query ||
      m.symbol.toLowerCase().includes(query) ||
      m.name.toLowerCase().includes(query) ||
      m.sector.toLowerCase().includes(query);
    return matchesSector && matchesQuery;
  });

  $('watchlist-items').innerHTML = filtered
    .map((m) => {
      const active = m.symbol === state.activeSymbol ? 'active' : '';
      const cls = m.changePct >= 0 ? 'up' : 'down';
      const sign = m.changePct >= 0 ? '+' : '';
      const msLeft = m.nextTickAt ? Math.max(0, m.nextTickAt - now) : m.msUntilTick;
      const rawDiff = Number(m.currentPrice) - Number(m.openPrice || m.initialPrice || m.currentPrice);
      return `
        <div class="watch-row ${active}" data-symbol="${m.symbol}">
          <div>
            <div class="watch-top">
              <span class="watch-sym">${m.symbol}</span>
              <span class="watch-cat">${m.sector}</span>
            </div>
            <div class="small muted">${m.name}</div>
          </div>
          <div class="watch-right">
            <div>${fmtDeltaPrice(m.currentPrice, m)}</div>
            <div class="small ${cls}">${fmtSignedDelta(rawDiff, stepDecimals(m.pricePrecision))} (${sign}${m.changePct.toFixed(2)}%)</div>
          </div>
        </div>
      `;
    })
    .join('');

  $('watchlist-items').querySelectorAll('.watch-row').forEach((el) => {
    el.addEventListener('click', () => selectSymbol(el.dataset.symbol));
  });
}

function renderActiveAsset() {
  if (!state.dossier) return;
  const { asset, market } = state.dossier;
  $('active-symbol').textContent = asset.symbol;
  const newsBtn = $('btn-open-news');
  if (newsBtn) {
    newsBtn.href = `/news/?symbol=${encodeURIComponent(asset.symbol)}`;
  }
  $('active-category').textContent = asset.category;
  $('active-sector').textContent = asset.sector;
  $('active-name').textContent = asset.name;
  $('active-tagline').textContent = asset.tagline;
  $('active-price').textContent = fmtDeltaPrice(market.currentPrice, asset);

  const chgEl = $('active-change');
  const rawDiff = Number(market.currentPrice) - Number(market.openPrice || asset.initialPrice || market.currentPrice);
  const sign = market.changePct >= 0 ? '+' : '';
  chgEl.textContent = `${fmtSignedDelta(rawDiff, stepDecimals(asset.pricePrecision))} (${sign}${market.changePct.toFixed(2)}%)`;
  chgEl.className = `stat-value ${market.changePct >= 0 ? 'up' : 'down'}`;

  $('active-highlow').textContent = `${fmtDeltaPrice(market.highPrice, asset)} / ${fmtDeltaPrice(market.lowPrice, asset)}`;
  $('active-volume').textContent = `${fmtNum(market.volume24h, stepDecimals(asset.qtyPrecision))} ${asset.symbol}`;

  const msLeft = market.nextTickAt ? Math.max(0, market.nextTickAt - Date.now()) : market.msUntilTick;
  $('active-countdown').textContent = fmtCountdown(msLeft);

  document.querySelectorAll('.ticket-ticker').forEach((el) => {
    el.textContent = asset.symbol;
  });
  updateTicketButtonText();
}

function renderOrderBook() {
  if (!state.dossier) return;
  const { asset, orderBook } = state.dossier;
  const mid = orderBook.currentPrice;

  const asksSorted = [...orderBook.asks].sort((a, b) => b.price - a.price).slice(-12);
  const bidsSorted = [...orderBook.bids].sort((a, b) => b.price - a.price).slice(0, 12);

  const maxAskQty = Math.max(1e-9, ...asksSorted.map((o) => o.remaining));
  const maxBidQty = Math.max(1e-9, ...bidsSorted.map((o) => o.remaining));

  $('ob-asks').innerHTML = asksSorted
    .map((o) => {
      const pctBar = Math.min(100, Math.round((o.remaining / maxAskQty) * 100));
      return `
        <div class="ob-row ask" data-ob-price="${o.price}">
          <div class="ob-depth-bar" style="width:${pctBar}%"></div>
          <span class="down">${fmtDeltaPrice(o.price, asset)}</span>
          <span>${fmtNum(o.remaining, stepDecimals(asset.qtyPrecision))}</span>
          <span>${fmtDelta(o.totalDelta, 2)}</span>
          <span class="muted">${o.pctFromPrice >= 0 ? '+' : ''}${o.pctFromPrice.toFixed(1)}%</span>
        </div>
      `;
    })
    .join('');

  $('ob-bids').innerHTML = bidsSorted
    .map((o) => {
      const pctBar = Math.min(100, Math.round((o.remaining / maxBidQty) * 100));
      return `
        <div class="ob-row bid" data-ob-price="${o.price}">
          <div class="ob-depth-bar" style="width:${pctBar}%"></div>
          <span class="up">${fmtDeltaPrice(o.price, asset)}</span>
          <span>${fmtNum(o.remaining, stepDecimals(asset.qtyPrecision))}</span>
          <span>${fmtDelta(o.totalDelta, 2)}</span>
          <span class="muted">${o.pctFromPrice >= 0 ? '+' : ''}${o.pctFromPrice.toFixed(1)}%</span>
        </div>
      `;
    })
    .join('');

  $('ob-mid-price').textContent = fmtDeltaPrice(mid, asset);
  const bestAsk = orderBook.asks[0]?.price;
  const bestBid = orderBook.bids[0]?.price;
  if (bestAsk && bestBid) {
    const spreadPct = (((bestAsk - bestBid) / mid) * 100).toFixed(2);
    $('ob-spread-pct').textContent = `Spread: ${spreadPct}%`;
  } else {
    $('ob-spread-pct').textContent = 'Spread: —';
  }

  document.querySelectorAll('.ob-row').forEach((row) => {
    row.addEventListener('click', () => {
      $('order-price').value = row.dataset.obPrice;
      recalcTicketTotal();
    });
  });
}

const SMA_CONFIGS = [
  { period: 20, color: '#38bdf8', label: 'SMA20' },
  { period: 50, color: '#f59e0b', label: 'SMA50' },
  { period: 100, color: '#c084fc', label: 'SMA100' },
  { period: 200, color: '#f472b6', label: 'SMA200' }
];

function createTvState() {
  return {
    chart: null,
    candleSeries: null,
    volumeSeries: null,
    smaSeries: {},
    bbSeries: {},
    candles: [],
    smaByTime: {},
    bbByTime: {},
    candleByTime: new Map()
  };
}

const tv = createTvState();
const etfTv = createTvState();

function computeSMA(candles, period) {
  const out = [];
  if (candles.length < period) return out;
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    sum += candles[i].close;
    if (i >= period) sum -= candles[i - period].close;
    if (i >= period - 1) {
      out.push({ time: candles[i].time, value: sum / period });
    }
  }
  return out;
}

function computeBollingerBands(candles, period, stdDevMult = 2) {
  const upper = [];
  const lower = [];
  const byTime = new Map();
  if (candles.length < period) return { upper, lower, byTime };
  for (let i = period - 1; i < candles.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += candles[j].close;
    const mean = sum / period;
    let sqSum = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const diff = candles[j].close - mean;
      sqSum += diff * diff;
    }
    const std = Math.sqrt(sqSum / period);
    const u = mean + stdDevMult * std;
    const l = Math.max(0.01, mean - stdDevMult * std);
    const t = candles[i].time;
    upper.push({ time: t, value: u });
    lower.push({ time: t, value: l });
    byTime.set(t, { upper: u, lower: l, mid: mean });
  }
  return { upper, lower, byTime };
}

function normalizeTvCandles(rawCandles) {
  const sorted = [...rawCandles].sort((a, b) => a.openTime - b.openTime);
  const bySec = new Map();
  for (const c of sorted) {
    const t = Math.floor(c.openTime / 1000);
    const prev = bySec.get(t);
    if (!prev) {
      bySec.set(t, {
        time: t,
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close),
        volume: Number(c.volume || 0)
      });
    } else {
      prev.high = Math.max(prev.high, Number(c.high));
      prev.low = Math.min(prev.low, Number(c.low));
      prev.close = Number(c.close);
      prev.volume += Number(c.volume || 0);
    }
  }
  return Array.from(bySec.values()).sort((a, b) => a.time - b.time);
}

function formatAxisTime(sec) {
  const d = new Date(sec * 1000);
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function renderLegendBar(legendEl, instance, asset, smaOverlays, bbOverlays, timeSec = null) {
  if (!legendEl || instance.candles.length === 0 || !asset) return;
  const c = (timeSec !== null && instance.candleByTime.get(timeSec)) || instance.candles[instance.candles.length - 1];
  const cls = c.close >= c.open ? 'up' : 'down';

  const barDiff = c.close - c.open;
  const barPct = c.open > 0 ? (barDiff / c.open) * 100 : 0;

  const smaItems = SMA_CONFIGS.filter((cfg) => smaOverlays[cfg.period])
    .map((cfg) => {
      const val = instance.smaByTime[cfg.period]?.get(c.time);
      return `<span style="color:${cfg.color}">${cfg.label}: ${val !== undefined ? fmtDeltaPrice(val, asset) : 'n/a'}</span>`;
    })
    .join('');

  const bbItems = SMA_CONFIGS.filter((cfg) => bbOverlays[cfg.period])
    .map((cfg) => {
      const b = instance.bbByTime[cfg.period]?.get(c.time);
      return `<span style="color:${cfg.color};opacity:0.85;">BB${cfg.period}: ${b ? `${fmtDeltaPrice(b.upper, asset)} / ${fmtDeltaPrice(b.lower, asset)}` : 'n/a'}</span>`;
    })
    .join('');

  legendEl.innerHTML = `
    <span>${formatAxisTime(c.time)}</span>
    <span>O <strong class="${cls}">${fmtDeltaPrice(c.open, asset)}</strong></span>
    <span>H <strong class="${cls}">${fmtDeltaPrice(c.high, asset)}</strong></span>
    <span>L <strong class="${cls}">${fmtDeltaPrice(c.low, asset)}</strong></span>
    <span>C <strong class="${cls}">${fmtDeltaPrice(c.close, asset)}</strong></span>
    <span class="${cls}"><strong>${fmtSignedDelta(barDiff, stepDecimals(asset.pricePrecision))} (${barPct >= 0 ? '+' : ''}${barPct.toFixed(2)}%)</strong></span>
    <span>Vol <strong>${fmtNum(c.volume, stepDecimals(asset.qtyPrecision))}</strong></span>
    <span class="muted">(${instance.candles.length} bars)</span>
    ${smaItems}
    ${bbItems}
  `;
}

function renderChartLegend(timeSec = null) {
  renderLegendBar($('chart-legend-bar'), tv, state.dossier?.asset, state.smaOverlays, state.bbOverlays, timeSec);
}

function renderEtfChartLegend(timeSec = null) {
  const etf = state.etfChartData?.etf || state.etfs.find((e) => e.symbol === state.activeEtfSymbol);
  if (!etf) return;
  renderLegendBar(
    $('etf-chart-legend-bar'),
    etfTv,
    { pricePrecision: 0.01, qtyPrecision: 0.01 },
    state.etfSmaOverlays,
    state.etfBbOverlays,
    timeSec
  );
}

function initTvInstance(instance, containerId, smaOverlays, bbOverlays, onCrosshair) {
  if (instance.chart) return;
  const container = $(containerId);
  if (!container || !window.LightweightCharts) return;

  instance.chart = window.LightweightCharts.createChart(container, {
    width: Math.max(300, container.clientWidth),
    height: Math.max(240, container.clientHeight || 335),
    layout: {
      background: { color: '#131722' },
      textColor: '#9aa5be',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      fontSize: 11
    },
    grid: {
      vertLines: { color: 'rgba(36, 43, 61, 0.55)' },
      horzLines: { color: 'rgba(36, 43, 61, 0.55)' }
    },
    crosshair: {
      mode: window.LightweightCharts.CrosshairMode.Normal
    },
    rightPriceScale: {
      borderColor: '#242b3d',
      scaleMargins: { top: 0.08, bottom: 0.22 }
    },
    timeScale: {
      borderColor: '#242b3d',
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 4,
      barSpacing: 6,
      minBarSpacing: 0.6
    },
    handleScroll: {
      mouseWheel: true,
      pressedMouseMove: true,
      horzTouchDrag: true,
      vertTouchDrag: false
    },
    handleScale: {
      mouseWheel: true,
      pinch: true,
      axisPressedMouseMove: { time: true, price: true }
    }
  });

  instance.candleSeries = instance.chart.addCandlestickSeries({
    upColor: '#16c784',
    downColor: '#ea3943',
    borderVisible: false,
    wickUpColor: '#16c784',
    wickDownColor: '#ea3943'
  });

  instance.volumeSeries = instance.chart.addHistogramSeries({
    priceFormat: { type: 'volume' },
    priceScaleId: ''
  });
  instance.volumeSeries.priceScale().applyOptions({
    scaleMargins: { top: 0.8, bottom: 0 }
  });

  for (const cfg of SMA_CONFIGS) {
    instance.smaSeries[cfg.period] = instance.chart.addLineSeries({
      color: cfg.color,
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      crosshairMarkerVisible: true,
      visible: Boolean(smaOverlays[cfg.period])
    });
    instance.bbSeries[cfg.period] = {
      upper: instance.chart.addLineSeries({
        color: cfg.color,
        lineWidth: 1,
        lineStyle: 2,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        visible: Boolean(bbOverlays[cfg.period])
      }),
      lower: instance.chart.addLineSeries({
        color: cfg.color,
        lineWidth: 1,
        lineStyle: 2,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        visible: Boolean(bbOverlays[cfg.period])
      })
    };
  }

  instance.chart.subscribeCrosshairMove((param) => {
    onCrosshair(param && param.time ? Number(param.time) : null);
  });

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (!instance.chart || !container) return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w > 50 && h > 50) {
        instance.chart.resize(w, h);
      }
    });
    ro.observe(container);
  }
}

function ensureTvChart() {
  initTvInstance(tv, 'tv-chart-container', state.smaOverlays, state.bbOverlays, renderChartLegend);
}

function ensureEtfTvChart() {
  initTvInstance(etfTv, 'etf-tv-chart-container', state.etfSmaOverlays, state.etfBbOverlays, renderEtfChartLegend);
}

function applyZoomPresetTo(instance, preset, chipSelector) {
  if (!instance.chart || instance.candles.length === 0) return;
  document.querySelectorAll(chipSelector).forEach((b) => {
    const key = b.dataset.range ?? b.dataset.etfRange;
    b.classList.toggle('active', key === preset);
  });
  if (preset === 'ALL') {
    instance.chart.timeScale().fitContent();
  } else {
    const count = Number(preset);
    const total = instance.candles.length;
    instance.chart.timeScale().setVisibleLogicalRange({
      from: Math.max(0, total - count),
      to: total + 2
    });
  }
}

function applyChartZoomPreset(preset) {
  state.chartZoomPreset = preset;
  applyZoomPresetTo(tv, preset, '.chart-ranges:not(.etf-chart-ranges) .btn-chip');
}

function applyEtfChartZoomPreset(preset) {
  state.etfChartZoomPreset = preset;
  applyZoomPresetTo(etfTv, preset, '.etf-chart-ranges .btn-chip');
}

function zoomChartInstanceBy(instance, factor, chipSelector) {
  if (!instance.chart || instance.candles.length === 0) return;
  const range = instance.chart.timeScale().getVisibleLogicalRange();
  if (!range) return;
  const span = Math.max(8, range.to - range.from);
  const nextSpan = Math.max(8, Math.min(instance.candles.length + 10, span * factor));
  const center = (range.from + range.to) / 2;
  instance.chart.timeScale().setVisibleLogicalRange({
    from: center - nextSpan / 2,
    to: center + nextSpan / 2
  });
  document.querySelectorAll(chipSelector).forEach((b) => b.classList.remove('active'));
}

function zoomChartBy(factor) {
  state.chartZoomPreset = null;
  zoomChartInstanceBy(tv, factor, '.chart-ranges:not(.etf-chart-ranges) .btn-chip');
}

function zoomEtfChartBy(factor) {
  state.etfChartZoomPreset = null;
  zoomChartInstanceBy(etfTv, factor, '.etf-chart-ranges .btn-chip');
}

function populateChartInstance(instance, raw, pricePrecision, smaOverlays, bbOverlays) {
  const dec = stepDecimals(pricePrecision);
  const candles = normalizeTvCandles(raw);
  instance.candles = candles;
  instance.candleByTime = new Map(candles.map((c) => [c.time, c]));

  instance.candleSeries.applyOptions({
    priceFormat: { type: 'price', precision: dec, minMove: pricePrecision }
  });

  instance.candleSeries.setData(
    candles.map((c) => ({
      time: c.time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close
    }))
  );

  instance.volumeSeries.setData(
    candles.map((c) => ({
      time: c.time,
      value: c.volume,
      color: c.close >= c.open ? 'rgba(22, 199, 132, 0.28)' : 'rgba(234, 57, 67, 0.28)'
    }))
  );

  for (const cfg of SMA_CONFIGS) {
    const smaData = computeSMA(candles, cfg.period);
    instance.smaByTime[cfg.period] = new Map(smaData.map((pt) => [pt.time, pt.value]));
    instance.smaSeries[cfg.period].setData(smaData);
    instance.smaSeries[cfg.period].applyOptions({ visible: Boolean(smaOverlays[cfg.period]) });

    const bbData = computeBollingerBands(candles, cfg.period, 2);
    instance.bbByTime[cfg.period] = bbData.byTime;
    if (instance.bbSeries[cfg.period]) {
      instance.bbSeries[cfg.period].upper.setData(bbData.upper);
      instance.bbSeries[cfg.period].lower.setData(bbData.lower);
      instance.bbSeries[cfg.period].upper.applyOptions({ visible: Boolean(bbOverlays[cfg.period]) });
      instance.bbSeries[cfg.period].lower.applyOptions({ visible: Boolean(bbOverlays[cfg.period]) });
    }
  }
}

function renderChart() {
  if (!state.dossier) return;
  ensureTvChart();
  if (!tv.chart) return;

  const raw = state.chartInterval === '1m' ? state.dossier.candles1m : state.dossier.candles15m;
  if (!raw || raw.length === 0) return;

  const asset = state.dossier.asset;
  populateChartInstance(tv, raw, asset.pricePrecision, state.smaOverlays, state.bbOverlays);

  const chartKey = `${asset.symbol}:${state.chartInterval}`;
  if (state.chartNeedsFit || state.lastChartKey !== chartKey) {
    state.lastChartKey = chartKey;
    state.chartNeedsFit = false;
    applyChartZoomPreset(state.chartZoomPreset || 'ALL');
  }

  renderChartLegend(null);
}

function renderEtfChartHeader() {
  const etf = state.etfChartData?.etf || state.etfs.find((e) => e.symbol === state.activeEtfSymbol);
  if (!etf) return;
  if ($('etf-chart-symbol')) $('etf-chart-symbol').textContent = etf.symbol;
  if ($('etf-chart-name')) $('etf-chart-name').textContent = etf.name;
  if ($('etf-chart-nav')) $('etf-chart-nav').textContent = fmtDelta(etf.nav, 2);
  if ($('etf-chart-change')) {
    const sign = etf.changePct >= 0 ? '+' : '';
    const el = $('etf-chart-change');
    el.textContent = `${fmtSignedDelta(etf.changeDelta, 2)} (${sign}${etf.changePct.toFixed(2)}%)`;
    el.className = `mono small ${etf.changePct >= 0 ? 'up' : 'down'}`;
  }
  if ($('etf-chart-vault')) {
    $('etf-chart-vault').textContent = `${etf.collateralRatioPct}% Vaulted · ${etf.constituentsCount} Holdings`;
  }
  const raw = state.etfChartInterval === '1m' ? state.etfChartData?.candles1m : state.etfChartData?.candles15m;
  if ($('etf-chart-highlow') && raw && raw.length > 0) {
    const hi = Math.max(...raw.map((c) => Number(c.high)));
    const lo = Math.min(...raw.map((c) => Number(c.low)));
    $('etf-chart-highlow').textContent = `Range: ${fmtDelta(hi, 2)} / ${fmtDelta(lo, 2)}`;
  }
}

function renderEtfChart() {
  if (!state.etfChartData) return;
  ensureEtfTvChart();
  if (!etfTv.chart) return;

  const raw = state.etfChartInterval === '1m' ? state.etfChartData.candles1m : state.etfChartData.candles15m;
  if (!raw || raw.length === 0) return;

  populateChartInstance(etfTv, raw, 0.01, state.etfSmaOverlays, state.etfBbOverlays);

  const chartKey = `${state.activeEtfSymbol}:${state.etfChartInterval}`;
  if (state.etfChartNeedsFit || state.lastEtfChartKey !== chartKey) {
    state.lastEtfChartKey = chartKey;
    state.etfChartNeedsFit = false;
    applyEtfChartZoomPreset(state.etfChartZoomPreset || 'ALL');
  }

  renderEtfChartLegend(null);
}

function getLivePriceForOrder(symbol, fallbackPrice = null) {
  const m = state.overview?.markets?.find((x) => x.symbol === symbol);
  return {
    currentPrice: m ? Number(m.currentPrice) : Number(fallbackPrice ?? 0),
    pricePrecision: m?.pricePrecision ?? 0.01
  };
}

async function cancelAllUserOrders(symbol = null) {
  const res = await api('/api/sim/orders/cancel-all', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(symbol ? { symbol } : {})
  });
  showToast(
    res.totalCancelled > 0
      ? `Cancelled ${res.totalCancelled} pending order${res.totalCancelled === 1 ? '' : 's'}`
      : 'No pending orders to cancel',
    res.totalCancelled > 0 ? 'info' : 'info'
  );
  await Promise.all([loadActiveAsset(), loadOverview(), loadPortfolio()]);
  return res;
}

function renderPendingOrdersTable(container, { showCancelAllBar = false } = {}) {
  if (!container) return 0;
  const orders = state.portfolio?.openOrders || [];
  const brackets = (state.portfolio?.spotBrackets || []).filter((b) => !b.entryOrderId && !b.tpOrderId);
  const backOrders = (state.portfolio?.queuedBackOrders || []).filter(
    (q) => q.status === 'QUEUED' || q.status === 'SCHEDULED'
  );
  const totalCount = orders.length + brackets.length + backOrders.length;

  if (totalCount === 0) {
    container.innerHTML = '<div class="muted">No pending or queued orders on this account.</div>';
    return 0;
  }

  const barHtml = showCancelAllBar
    ? `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
         <span class="small muted">Showing ${totalCount} pending order${totalCount === 1 ? '' : 's'} with live % divergence</span>
         <button type="button" class="btn btn-danger btn-sm" id="btn-trade-cancel-all">Cancel All Orders</button>
       </div>`
    : '';

  const openHtml =
    orders.length > 0
      ? `
      <table>
        <thead>
          <tr>
            <th>Symbol</th>
            <th>Side</th>
            <th>Current (Δ)</th>
            <th>Limit (Δ)</th>
            <th>% Divergence</th>
            <th>TP / Stop-Loss</th>
            <th>Remaining</th>
            <th>Status</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${orders
            .map((o) => {
              const live = getLivePriceForOrder(o.symbol, o.currentPrice);
              const curPrice = live.currentPrice;
              const divPct = curPrice > 0 ? ((o.price - curPrice) / curPrice) * 100 : Number(o.divergencePct || 0);
              const divSign = divPct >= 0 ? '+' : '';
              const divCls = divPct > 0.01 ? 'up' : divPct < -0.01 ? 'down' : 'muted';
              const prec = o.pricePrecision || live.pricePrecision || 0.01;
              const dec = stepDecimals(prec);
              const exitTags = [];
              if (o.takeProfitPrice !== null && o.takeProfitPrice !== undefined && o.side === 'BUY') {
                exitTags.push(`Limit Sell ${fmtDelta(o.takeProfitPrice, dec)}`);
              }
              if (o.stopLossPrice !== null && o.stopLossPrice !== undefined) {
                exitTags.push(`SL ${fmtDelta(o.stopLossPrice, dec)}`);
              }
              return `
              <tr>
                <td><strong data-jump="${o.symbol}" style="cursor:pointer;color:#93c5fd;">${o.symbol}</strong></td>
                <td class="${o.side === 'BUY' ? 'up' : 'down'}">${o.side}</td>
                <td class="mono">${fmtDelta(curPrice, dec)}</td>
                <td class="mono">${fmtDelta(o.price, dec)}</td>
                <td class="mono ${divCls}"><strong>${divSign}${divPct.toFixed(2)}%</strong></td>
                <td class="mono small muted">${exitTags.length ? exitTags.join(' · ') : '—'}</td>
                <td class="mono">${o.remaining} / ${o.quantity}</td>
                <td><span class="badge">${o.status}</span></td>
                <td><button type="button" class="btn btn-danger btn-sm" data-cancel-order="${o.orderId}" data-cancel-sym="${o.symbol}">Cancel</button></td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>`
      : '';

  const slOnlyHtml =
    brackets.length > 0
      ? `
      <div class="small muted" style="margin:${orders.length > 0 ? '10px' : '0'} 0 6px;font-weight:700;">
        Active Stop-Loss Protections
      </div>
      <table>
        <thead><tr><th>Symbol</th><th>Current (Δ)</th><th>Stop-Loss</th><th>% Divergence</th><th>Qty</th><th>Status</th><th></th></tr></thead>
        <tbody>
          ${brackets
            .map((b) => {
              const live = getLivePriceForOrder(b.symbol);
              const curPrice = live.currentPrice;
              const dec = stepDecimals(live.pricePrecision);
              const divPct = curPrice > 0 && b.stopLossPrice ? ((b.stopLossPrice - curPrice) / curPrice) * 100 : 0;
              const divSign = divPct >= 0 ? '+' : '';
              return `
              <tr>
                <td><strong data-jump="${b.symbol}" style="cursor:pointer;color:#93c5fd;">${b.symbol}</strong></td>
                <td class="mono">${fmtDelta(curPrice, dec)}</td>
                <td class="mono down">${fmtDelta(b.stopLossPrice, dec)}</td>
                <td class="mono down"><strong>${divSign}${divPct.toFixed(2)}%</strong></td>
                <td class="mono">${b.remainingQty}</td>
                <td><span class="badge">${b.status}</span></td>
                <td><button type="button" class="btn btn-danger btn-sm" data-cancel-bracket="${b.bracketId}">Cancel SL</button></td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>`
      : '';

  const backHtml =
    backOrders.length > 0
      ? `
      <div class="small muted" style="margin:${orders.length > 0 || brackets.length > 0 ? '10px' : '0'} 0 6px;font-weight:700;">
        After-Hours FIFO Queue (Processes 7:00–7:45 AM EST)
      </div>
      <table>
        <thead><tr><th>Queue #</th><th>Type</th><th>Symbol</th><th>Details</th><th>% Divergence</th><th>Status</th><th></th></tr></thead>
        <tbody>
          ${backOrders
            .map((q) => {
              const p = q.payload || {};
              const live = getLivePriceForOrder(q.symbol);
              const curPrice = live.currentPrice;
              const limitP = p.type === 'LIMIT' && Number(p.price) > 0 ? Number(p.price) : null;
              const divPct = limitP && curPrice > 0 ? ((limitP - curPrice) / curPrice) * 100 : null;
              const divText = divPct !== null ? `${divPct >= 0 ? '+' : ''}${divPct.toFixed(2)}%` : '—';
              const exitNote = [
                p.takeProfitPrice ? `TP Δ${p.takeProfitPrice}` : null,
                p.stopLossPrice ? `SL Δ${p.stopLossPrice}` : null
              ]
                .filter(Boolean)
                .join(' ');
              const detail =
                q.orderKind === 'SPOT'
                  ? `${p.side} ${p.quantity} ${p.type === 'LIMIT' ? `@ Δ${p.price}` : '(MKT)'}${exitNote ? ` [${exitNote}]` : ''}`
                  : q.orderKind === 'MARGIN_OPEN'
                    ? `${p.side} ${p.leverage}x · Qty ${p.quantity}${exitNote ? ` [${exitNote}]` : ''}`
                    : q.orderKind === 'INDEX_BUY'
                      ? `Invest Δ${p.amountDelta}`
                      : q.orderKind === 'INDEX_SELL'
                        ? `Redeem ${p.shares} units`
                        : `Close ${p.positionId}`;
              return `
              <tr>
                <td class="mono">#${q.queueId}</td>
                <td><span class="badge">${q.orderKind}</span></td>
                <td><strong data-jump="${q.symbol}" style="cursor:pointer;color:#93c5fd;">${q.symbol}</strong></td>
                <td class="mono small">${detail}</td>
                <td class="mono ${divPct !== null ? (divPct >= 0 ? 'up' : 'down') : 'muted'}">${divText}</td>
                <td><span class="badge">${q.status}</span></td>
                <td><button type="button" class="btn btn-danger btn-sm" data-cancel-backorder="${q.queueId}">Cancel</button></td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>`
      : '';

  container.innerHTML = barHtml + openHtml + slOnlyHtml + backHtml;

  container.querySelector('#btn-trade-cancel-all')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    try {
      btn.disabled = true;
      await cancelAllUserOrders();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  container.querySelectorAll('[data-jump]').forEach((el) => {
    el.addEventListener('click', () => selectSymbol(el.dataset.jump, true));
  });

  container.querySelectorAll('[data-cancel-order]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        btn.disabled = true;
        await api(`/api/v3/order?symbol=${btn.dataset.cancelSym}&orderId=${btn.dataset.cancelOrder}`, {
          method: 'DELETE'
        });
        showToast(`Cancelled order #${btn.dataset.cancelOrder}`, 'info');
        await Promise.all([loadActiveAsset(), loadOverview(), loadPortfolio()]);
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll('[data-cancel-bracket]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        btn.disabled = true;
        await api('/api/sim/brackets/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bracketId: btn.dataset.cancelBracket })
        });
        showToast('Cancelled stop-loss protection', 'info');
        await Promise.all([loadActiveAsset(), loadOverview(), loadPortfolio()]);
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll('[data-cancel-backorder]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        btn.disabled = true;
        await api('/api/sim/backorders/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ queueId: Number(btn.dataset.cancelBackorder) })
        });
        showToast(`Cancelled queued back-order #${btn.dataset.cancelBackorder}`, 'info');
        await Promise.all([loadOverview(), loadPortfolio()]);
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false;
      }
    });
  });

  return totalCount;
}

function renderActivityTab() {
  const container = $('activity-body');
  if (state.portfolio) {
    const pendingBackOrders = (state.portfolio.queuedBackOrders || []).filter(
      (q) => q.status === 'QUEUED' || q.status === 'SCHEDULED'
    );
    const bracketsCount = (state.portfolio.spotBrackets || []).filter((b) => !b.entryOrderId && !b.tpOrderId).length;
    $('open-orders-count').textContent = state.portfolio.openOrders.length + bracketsCount + pendingBackOrders.length;
    const mCountEl = $('open-margin-count');
    if (mCountEl) mCountEl.textContent = (state.portfolio.openMarginPositions || []).length;
  }

  if (state.activeSubTab === 'margin-positions') {
    const positions = state.portfolio?.openMarginPositions || [];
    if (positions.length === 0) {
      container.innerHTML = '<div class="muted">No open leveraged margin or short positions. Switch the order ticket to Margin (2x–5x) or Short (1x–5x) to open one.</div>';
      return;
    }
    container.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>Symbol</th>
            <th>Position</th>
            <th>Qty</th>
            <th>Entry</th>
            <th>Mark</th>
            <th>TP / SL</th>
            <th>Liq. Price</th>
            <th>Collateral</th>
            <th>Borrow APY</th>
            <th>Unrealized P&amp;L</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${positions
            .map(
              (p) => {
                const tpSlParts = [];
                if (p.takeProfitPrice !== null && p.takeProfitPrice !== undefined) tpSlParts.push(`TP ${fmtDelta(p.takeProfitPrice, 2)}`);
                if (p.stopLossPrice !== null && p.stopLossPrice !== undefined) tpSlParts.push(`SL ${fmtDelta(p.stopLossPrice, 2)}`);
                return `
              <tr>
                <td><strong>${p.symbol}</strong></td>
                <td class="${p.side === 'LONG' ? 'up' : 'down'}"><strong>${p.side} ${p.leverage}x</strong></td>
                <td class="mono">${p.quantity}</td>
                <td class="mono">${fmtDelta(p.entryPrice, 2)}</td>
                <td class="mono">${fmtDelta(p.markPrice, 2)}</td>
                <td class="mono small">${tpSlParts.length ? tpSlParts.join(' · ') : '—'}</td>
                <td class="mono" style="color:var(--amber);"><strong>${fmtDelta(p.liquidationPrice, 2)}</strong></td>
                <td class="mono">${fmtDelta(p.collateralDelta, 2)}</td>
                <td class="mono">${Number(p.liveBorrowRatePct ?? p.borrowRatePct).toFixed(2)}%</td>
                <td class="mono ${p.unrealizedPnlDelta >= 0 ? 'up' : 'down'}">${fmtSignedDelta(p.unrealizedPnlDelta, 2)} (${p.roePct >= 0 ? '+' : ''}${p.roePct.toFixed(1)}%)</td>
                <td><button class="btn btn-danger btn-sm" data-close-margin="${p.positionId}">${p.side === 'SHORT' ? 'Cover' : 'Close'}</button></td>
              </tr>`;
              }
            )
            .join('')}
        </tbody>
      </table>
    `;
    container.querySelectorAll('[data-close-margin]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          btn.disabled = true;
          const res = await api('/api/sim/margin/close', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ positionId: btn.dataset.closeMargin })
          });
          if (res.queued) {
            showToast(res.message, 'info');
          } else {
            showToast(
              `Closed ${res.position.side} ${res.position.leverage}x ${res.position.symbol} (${fmtSignedDelta(res.realizedPnlDelta, 2)})`,
              res.realizedPnlDelta >= 0 ? 'success' : 'info'
            );
          }
          await Promise.all([loadOverview(), loadActiveAsset(), loadPortfolio()]);
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          btn.disabled = false;
        }
      });
    });
    return;
  }

  if (state.activeSubTab === 'tape') {
    const trades = state.dossier?.recentTrades || [];
    if (trades.length === 0) {
      container.innerHTML = '<div class="muted">No recent trades recorded for this security.</div>';
      return;
    }
    const formatParty = (id) => (id === 'MARKET_MAKER' ? 'Liquidity Desk' : id);
    container.innerHTML = `
      <table>
        <thead><tr><th>Time</th><th>Price</th><th>Qty</th><th>Total</th><th>Buyer</th><th>Seller</th></tr></thead>
        <tbody>
          ${trades
            .map(
              (t) => `
              <tr>
                <td class="mono muted">${new Date(t.timestamp).toLocaleTimeString()}</td>
                <td class="mono ${t.isMakerBuyer ? 'down' : 'up'}">${fmtDeltaPrice(t.price, state.dossier.asset)}</td>
                <td class="mono">${fmtNum(t.quantity, stepDecimals(state.dossier.asset.qtyPrecision))}</td>
                <td class="mono">${fmtDelta(t.quoteQuantity, 2)}</td>
                <td>${formatParty(t.buyerId)}</td>
                <td>${formatParty(t.sellerId)}</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  } else if (state.activeSubTab === 'open-orders') {
    renderPendingOrdersTable(container, { showCancelAllBar: true });
  } else if (state.activeSubTab === 'my-trades') {
    const trades = state.portfolio?.recentTrades || [];
    if (trades.length === 0) {
      container.innerHTML = '<div class="muted">No trade executions on this account yet.</div>';
      return;
    }
    container.innerHTML = `
      <table>
        <thead><tr><th>Time</th><th>Market</th><th>Side</th><th>Price (Δ)</th><th>Qty</th><th>Total (Δ)</th></tr></thead>
        <tbody>
          ${trades
            .map((t) => {
              const side = t.buyerId === state.activeAccountId ? 'BUY' : 'SELL';
              return `
                <tr>
                  <td class="mono muted">${new Date(t.timestamp).toLocaleTimeString()}</td>
                  <td><strong>${t.symbol}</strong></td>
                  <td class="${side === 'BUY' ? 'up' : 'down'}">${side}</td>
                  <td class="mono">${t.price}</td>
                  <td class="mono">${t.quantity}</td>
                  <td class="mono">${fmtNum(t.quoteQuantity, 2)}</td>
                </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    `;
  } else if (state.activeSubTab === 'feed') {
    const publicEvents = state.events.filter((e) => e.eventType !== 'TICK');
    if (publicEvents.length === 0) {
      container.innerHTML = '<div class="muted">No market wire announcements yet.</div>';
      return;
    }
    const labelMap = { NEWS: 'WIRE', CENTRAL_BANK: 'CENTRAL BANK', CONTAGION: 'SECTOR', SCENARIO: 'ALERT' };
    container.innerHTML = publicEvents
      .map(
        (e) => `
        <div class="feed-item">
          <span class="badge">${labelMap[e.eventType] || e.eventType}</span>
          <div>
            <div>${e.headline}</div>
            <div class="small muted">${new Date(e.timestamp).toLocaleTimeString()}</div>
          </div>
        </div>`
      )
      .join('');
  }
}

function syncTicketBounds() {
  if (!state.dossier) return;
  const { asset, market } = state.dossier;
  const dec = stepDecimals(asset.pricePrecision);
  $('band-bounds-hint').textContent = `Last: ${fmtDeltaPrice(market.currentPrice, asset)} · Any Limit Price`;

  const priceInput = $('order-price');
  if (!priceInput.value || priceInput.dataset.symbol !== asset.symbol) {
    priceInput.value = market.currentPrice.toFixed(dec);
    priceInput.dataset.symbol = asset.symbol;
    $('order-qty').value = asset.baseOrderQty;
  }
  syncTicketAvailable();
  recalcTicketTotal();
}

function getClientMaintenanceMarginRatio(notional) {
  if (notional > 300000) return 0.08;
  if (notional > 150000) return 0.07;
  if (notional > 50000) return 0.06;
  return 0.05;
}

function renderLeverageButtons() {
  const wrap = $('leverage-buttons');
  if (!wrap) return;
  const levels = state.tradeMode === 'SHORT' ? [1, 2, 3, 4, 5] : [2, 3, 4, 5];
  if (!levels.includes(state.marginLeverage)) {
    state.marginLeverage = levels[0];
  }
  wrap.style.gridTemplateColumns = `repeat(${levels.length}, 1fr)`;
  wrap.innerHTML = levels
    .map(
      (lv) =>
        `<button type="button" class="lev-btn ${lv === state.marginLeverage ? 'active' : ''}" data-lev="${lv}">${lv}x</button>`
    )
    .join('');
  wrap.querySelectorAll('[data-lev]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.marginLeverage = Number(btn.dataset.lev);
      renderLeverageButtons();
      updateTicketButtonText();
      recalcTicketTotal();
    });
  });
}

function syncBracketInputsUi() {
  const group = $('bracket-inputs-group');
  if (!group) return;
  const grid = $('bracket-grid');
  const tpWrap = $('order-tp-wrap');
  const tpLabel = $('order-tp-label');
  const slLabel = $('order-sl-label');
  const hint = $('bracket-box-hint');

  if (state.tradeMode === 'SPOT') {
    if (state.orderSide === 'SELL' && state.orderType === 'MARKET') {
      group.classList.add('hidden');
      return;
    }
    group.classList.remove('hidden');
    if (state.orderSide === 'SELL') {
      tpWrap?.classList.add('hidden');
      grid?.classList.add('single-col');
      if (slLabel) slLabel.textContent = 'Stop-Loss (Δ)';
      if (hint) hint.textContent = 'Triggers market exit if price hits SL';
    } else {
      tpWrap?.classList.remove('hidden');
      grid?.classList.remove('single-col');
      if (tpLabel) tpLabel.textContent = 'Limit Sell / TP (Δ)';
      if (slLabel) slLabel.textContent = 'Stop-Loss (Δ)';
      if (hint) hint.textContent = 'Placed together with buy';
    }
    return;
  }

  group.classList.remove('hidden');
  tpWrap?.classList.remove('hidden');
  grid?.classList.remove('single-col');
  if (state.tradeMode === 'MARGIN_LONG') {
    if (tpLabel) tpLabel.textContent = 'Limit Sell / TP (Δ)';
    if (slLabel) slLabel.textContent = 'Stop-Loss (Δ)';
    if (hint) hint.textContent = 'Above / below entry';
  } else {
    if (tpLabel) tpLabel.textContent = 'Limit Cover / TP (Δ)';
    if (slLabel) slLabel.textContent = 'Stop-Loss (Δ)';
    if (hint) hint.textContent = 'Below / above entry';
  }
}

function syncTradeModeUi() {
  const isSpot = state.tradeMode === 'SPOT';
  document.querySelectorAll('[data-trade-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tradeMode === state.tradeMode);
  });
  $('spot-sides-row')?.classList.toggle('hidden', !isSpot);
  $('spot-type-row')?.classList.toggle('hidden', !isSpot);
  $('leverage-group')?.classList.toggle('hidden', isSpot);
  $('margin-preview-rows')?.classList.toggle('hidden', isSpot);
  $('price-input-group')?.classList.toggle('hidden', !isSpot || state.orderType === 'MARKET');
  $('order-price').required = isSpot && state.orderType === 'LIMIT';

  syncBracketInputsUi();
  if (!isSpot) {
    renderLeverageButtons();
  }
  updateTicketButtonText();
  syncTicketAvailable();
  recalcTicketTotal();
}

function syncTicketAvailable() {
  if (!state.portfolio || !state.dossier) return;
  const sym = state.dossier.asset.symbol;
  if (state.tradeMode !== 'SPOT' || state.orderSide === 'BUY') {
    $('ticket-available').textContent = fmtDelta(state.portfolio.cashDelta.available, 2);
  } else {
    const h = state.portfolio.holdings.find((x) => x.symbol === sym);
    $('ticket-available').textContent = `${h ? h.available : 0} ${sym}`;
  }
}

function updateTicketButtonText() {
  const btn = $('btn-submit-order');
  if (!btn) return;
  const mh = state.marketHours || state.overview?.marketHours;
  if (mh && mh.phase === 'PRE_OPEN_BATCH') {
    btn.disabled = true;
    btn.textContent = 'Pre-Open Cutoff (Opens 7:45 AM EST)';
    btn.className = 'btn btn-block btn-ghost';
    return;
  }
  btn.disabled = false;
  const isQueued = mh && mh.phase === 'CLOSED_ACCEPTING_BACKORDERS';
  const verbPrefix = isQueued ? 'Queue After-Hours ' : '';

  if (state.tradeMode === 'MARGIN_LONG') {
    btn.textContent = `${verbPrefix}${isQueued ? '' : 'Open '}${state.marginLeverage}x Margin Long ${state.activeSymbol}`;
    btn.className = 'btn btn-block btn-buy';
  } else if (state.tradeMode === 'SHORT') {
    btn.textContent = `${verbPrefix}${isQueued ? '' : 'Open '}${state.marginLeverage}x Short Sell ${state.activeSymbol}`;
    btn.className = 'btn btn-block btn-sell';
  } else {
    btn.textContent = isQueued
      ? `Queue ${state.orderSide === 'BUY' ? 'Buy' : 'Sell'} ${state.activeSymbol} (Pre-Open FIFO)`
      : `${state.orderSide === 'BUY' ? 'Place Buy' : 'Place Sell'} ${state.activeSymbol} Order`;
    btn.className = `btn btn-block ${state.orderSide === 'BUY' ? 'btn-buy' : 'btn-sell'}`;
  }
}

function recalcTicketTotal() {
  const qty = Number($('order-qty').value || 0);
  const markPrice = state.dossier?.market?.currentPrice || 0;
  const asset = state.dossier?.asset;

  if (state.tradeMode === 'SPOT') {
    const price = state.orderType === 'MARKET' ? markPrice : Number($('order-price').value || 0);
    if ($('ticket-total-label')) $('ticket-total-label').textContent = 'Estimated Total';
    $('ticket-total').textContent = fmtDelta(qty * price, 2);
    $('ticket-execution-hint').textContent = 'Crossing best ask/bid executes immediately.';
    return;
  }

  const lev = state.marginLeverage;
  const notional = qty * markPrice;
  const collateral = lev > 0 ? notional / lev : notional;
  const isLong = state.tradeMode === 'MARGIN_LONG';
  const borrowed = isLong ? Math.max(0, notional - collateral) : notional;
  const mmr = getClientMaintenanceMarginRatio(notional);
  const liqPrice = markPrice > 0
    ? Math.max(
        asset?.pricePrecision || 0.01,
        isLong ? markPrice * (1 - 1 / lev + mmr) : markPrice * (1 + 1 / lev - mmr)
      )
    : 0;
  const rates = state.centralBank?.borrowRates || state.portfolio?.borrowRates || {
    inflationCpi: 3.4,
    longBorrowRatePct: 6.76,
    shortBorrowRatePct: 7.94
  };
  const borrowApy = isLong ? rates.longBorrowRatePct : rates.shortBorrowRatePct;

  if ($('ticket-total-label')) $('ticket-total-label').textContent = 'Position Size (Notional)';
  $('ticket-total').textContent = fmtDelta(notional, 2);
  if ($('margin-collateral-val')) $('margin-collateral-val').textContent = fmtDelta(collateral, 2);
  if ($('margin-borrowed-val')) $('margin-borrowed-val').textContent = fmtDelta(borrowed, 2);
  if ($('margin-liq-val')) {
    const distPct = markPrice > 0 ? (((liqPrice - markPrice) / markPrice) * 100).toFixed(1) : '0.0';
    $('margin-liq-val').textContent = `${fmtDeltaPrice(liqPrice, asset)} (${Number(distPct) >= 0 ? '+' : ''}${distPct}%)`;
  }
  if ($('margin-borrow-rate-hint')) {
    $('margin-borrow-rate-hint').textContent = `Borrow: ${Number(borrowApy).toFixed(2)}% APY (CPI ${Number(rates.inflationCpi).toFixed(2)}%)`;
  }
  $('ticket-execution-hint').textContent = isLong
    ? `Auto-liquidates if price falls to ${fmtDeltaPrice(liqPrice, asset)} (${Math.round(mmr * 100)}% maint. margin).`
    : `Auto-liquidates if price rises to ${fmtDeltaPrice(liqPrice, asset)} (${Math.round(mmr * 100)}% maint. margin).`;
}

// ---- Dossiers View ----

function renderDossierCatalog(selectedSymbol = state.activeSymbol) {
  if (!state.overview) return;
  const query = ($('dossier-search').value || '').trim().toLowerCase();
  const cat = $('dossier-category').value;

  const allEntries = [state.overview.fiatCurrency, ...state.overview.markets];
  const filtered = allEntries.filter((item) => {
    const matchesCat = cat === 'ALL' || item.category === cat;
    const matchesQ =
      !query ||
      item.symbol.toLowerCase().includes(query) ||
      item.name.toLowerCase().includes(query) ||
      (item.backstory || '').toLowerCase().includes(query) ||
      (item.sector || '').toLowerCase().includes(query);
    return matchesCat && matchesQ;
  });

  $('dossier-grid').innerHTML = filtered
    .map((item) => {
      const isFiat = Boolean(item.isFiat);
      const isActive = item.symbol === selectedSymbol ? 'active' : '';
      const priceText = isFiat ? 'Δ1.00 (Fixed)' : fmtDeltaPrice(item.currentPrice, item);
      const chg = isFiat
        ? '<span class="badge badge-band">Settlement Unit</span>'
        : `<span class="${item.changePct >= 0 ? 'up' : 'down'} mono">${item.changePct >= 0 ? '+' : ''}${item.changePct.toFixed(2)}%</span>`;

      return `
        <div class="dossier-card ${isActive}" data-dossier-sym="${item.symbol}">
          <div class="watch-top" style="justify-content:space-between;">
            <div>
              <strong>${isFiat ? 'Δ' : item.symbol}</strong>
              <span class="badge">${item.category}</span>
            </div>
            ${chg}
          </div>
          <div style="font-weight:600;">${item.name}</div>
          <div class="small muted">${item.tagline}</div>
          <div class="mono" style="margin-top:auto;">${priceText}</div>
        </div>
      `;
    })
    .join('');

  $('dossier-grid').querySelectorAll('.dossier-card').forEach((card) => {
    card.addEventListener('click', () => renderDossierDetail(card.dataset.dossierSym));
  });

  renderDossierDetail(selectedSymbol);
}

async function renderDossierDetail(symbol) {
  const detailEl = $('dossier-detail');
  if (state.overview && (symbol === state.overview.fiatCurrency.symbol || symbol === 'DLT') && state.overview) {
    const f = state.overview.fiatCurrency;
    detailEl.innerHTML = `
      <h3>Δ — ${f.name}</h3>
      <span class="badge badge-band">${f.category}</span>
      <p style="margin-top:10px;"><strong>Settlement Unit:</strong> Δ1.00 (Exchange Unit of Account)</p>
      <p>${f.backstory.replace(/\n\n/g, '</p><p>')}</p>
    `;
    return;
  }

  const d = await api(`/api/sim/asset/${encodeURIComponent(symbol)}`);
  const a = d.asset;
  const m = d.market;
  detailEl.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
      <h3 style="margin:0;">${a.symbol} — ${a.name}</h3>
      <div style="display:flex;gap:6px;">
        <button class="btn btn-ghost btn-sm" id="dossier-export-btn">Export CSV</button>
        <button class="btn btn-primary btn-sm" id="dossier-trade-btn">Trade ${a.symbol}</button>
      </div>
    </div>
    <div class="small muted" style="margin:4px 0 8px;">${a.category} · ${a.sector} · ${a.marketCapTier}</div>
    <div class="mono" style="font-size:16px;font-weight:700;margin-bottom:8px;">
      ${fmtDeltaPrice(m.currentPrice, a)}
      <span class="${m.changePct >= 0 ? 'up' : 'down'} small">(${m.changePct >= 0 ? '+' : ''}${m.changePct.toFixed(2)}%)</span>
    </div>
    <div class="small muted"><strong>CEO:</strong> ${a.ceo} · <strong>HQ:</strong> ${a.headquarters} · <strong>Founded:</strong> ${a.foundedYear}</div>
    <hr style="border-color:var(--border);margin:10px 0;" />
    <p>${a.backstory.replace(/\n\n/g, '</p><p>')}</p>
    <p><strong>Revenue Model:</strong> ${a.revenueModel}</p>
    <p><strong>Key Catalysts:</strong> ${a.keyCatalysts}</p>
    <p><strong>Key Risks:</strong> ${a.keyRisks}</p>
    <hr style="border-color:var(--border);margin:10px 0;" />
    <div><strong>Driven By (Upstream Inputs):</strong></div>
    <div class="dep-pills">
      ${d.incomingConnections
        .map((e) => {
          const isPos = e.direction ? e.direction === 'positive' : Number(e.weight ?? 1) >= 0;
          const relLabel = (e.relationship || '').replace(/_/g, ' ');
          return `<span class="dep-pill ${isPos ? 'pos' : 'neg'}" data-jump-dossier="${e.from}" title="${e.rationale}">${e.from} · ${relLabel}</span>`;
        })
        .join('') || '<span class="small muted">None</span>'}
    </div>
    <div style="margin-top:10px;"><strong>Impacts (Downstream Spillovers):</strong></div>
    <div class="dep-pills">
      ${d.outgoingConnections
        .map((e) => {
          const isPos = e.direction ? e.direction === 'positive' : Number(e.weight ?? 1) >= 0;
          const relLabel = (e.relationship || '').replace(/_/g, ' ');
          return `<span class="dep-pill ${isPos ? 'pos' : 'neg'}" data-jump-dossier="${e.to}" title="${e.rationale}">${e.to} · ${relLabel}</span>`;
        })
        .join('') || '<span class="small muted">None</span>'}
    </div>
  `;

  $('dossier-trade-btn')?.addEventListener('click', () => {
    selectSymbol(a.symbol, true);
  });
  $('dossier-export-btn')?.addEventListener('click', () => {
    triggerCsvDownload(
      `/api/sim/asset/${encodeURIComponent(a.symbol)}/csv?interval=${encodeURIComponent(state.chartInterval)}`,
      `${a.symbol} (${state.chartInterval})`
    );
  });
  detailEl.querySelectorAll('[data-jump-dossier]').forEach((pill) => {
    pill.addEventListener('click', () => renderDossierDetail(pill.dataset.jumpDossier));
  });
}

// ---- Interconnection Map View ----

function renderInterconnectionMap() {
  if (!state.graph) return;
  const svg = $('interconnection-svg');
  const focus = state.mapFocusSymbol;

  const layers = [0, 1, 2, 3].map((l) => state.graph.nodes.filter((n) => n.layer === l));
  const layerLabels = [
    'L0: Crypto & Commodities',
    'L1: Energy & Silicon',
    'L2: Cloud & Foundation Models',
    'L3: Applied AI & Agent Economy'
  ];
  const colX = [125, 395, 685, 975];
  const posBySym = new Map();

  layers.forEach((nodes, lIdx) => {
    const spacing = 540 / (nodes.length + 1);
    nodes.forEach((n, idx) => {
      posBySym.set(n.symbol, { x: colX[lIdx], y: 55 + (idx + 1) * spacing, node: n });
    });
  });

  const parts = [];
  // Layer background headers
  layerLabels.forEach((label, idx) => {
    parts.push(
      `<text x="${colX[idx]}" y="28" text-anchor="middle" fill="#8b95ad" font-size="12" font-weight="700">${label}</text>`
    );
  });

  // Edges (direction only — weights withheld for market realism)
  for (const edge of state.graph.edges) {
    const a = posBySym.get(edge.from);
    const b = posBySym.get(edge.to);
    if (!a || !b) continue;
    const isConnected = edge.from === focus || edge.to === focus;
    const isPos = edge.direction ? edge.direction === 'positive' : Number(edge.weight ?? 1) >= 0;
    const opacity = isConnected ? 0.9 : 0.14;
    const stroke = isPos ? '#16c784' : '#ea3943';
    const dash = !isPos ? 'stroke-dasharray="5,4"' : '';
    const strokeWidth = isConnected ? 2.4 : 1;
    const dx = (b.x - a.x) * 0.45;
    const d = `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
    parts.push(`<path d="${d}" fill="none" stroke="${stroke}" stroke-opacity="${opacity}" stroke-width="${strokeWidth}" ${dash} />`);
  }

  // Nodes
  for (const [sym, pos] of posBySym.entries()) {
    const isFocus = sym === focus;
    const isNeighbor = state.graph.edges.some(
      (e) => (e.from === focus && e.to === sym) || (e.to === focus && e.from === sym)
    );
    const fill = isFocus ? '#2563eb' : isNeighbor ? '#1e293b' : '#131722';
    const stroke = isFocus ? '#93c5fd' : isNeighbor ? '#3b82f6' : '#2c354b';
    const chgColor = pos.node.changePct >= 0 ? '#16c784' : '#ea3943';

    parts.push(`
      <g class="map-node" data-map-sym="${sym}" style="cursor:pointer;">
        <rect x="${pos.x - 52}" y="${pos.y - 19}" width="104" height="38" rx="7" fill="${fill}" stroke="${stroke}" stroke-width="${isFocus ? 2.5 : 1.2}" />
        <text x="${pos.x - 42}" y="${pos.y - 2}" fill="#e6ebf5" font-size="12" font-weight="700">${sym}</text>
        <text x="${pos.x + 42}" y="${pos.y - 2}" text-anchor="end" fill="${chgColor}" font-size="10" font-family="monospace">${pos.node.changePct >= 0 ? '+' : ''}${pos.node.changePct.toFixed(1)}%</text>
        <text x="${pos.x}" y="${pos.y + 13}" text-anchor="middle" fill="#8b95ad" font-size="9">${pos.node.name.slice(0, 17)}</text>
      </g>
    `);
  }

  svg.innerHTML = parts.join('');
  svg.querySelectorAll('.map-node').forEach((g) => {
    g.addEventListener('click', () => {
      state.mapFocusSymbol = g.dataset.mapSym;
      $('map-focus-select').value = state.mapFocusSymbol;
      renderInterconnectionMap();
    });
  });

  // Inspector panel
  const node = posBySym.get(focus)?.node;
  const outgoing = state.graph.edges.filter((e) => e.from === focus);
  const incoming = state.graph.edges.filter((e) => e.to === focus);

  $('map-inspector').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <h3 style="margin:0;">${focus} — ${node?.name || ''}</h3>
      <button class="btn btn-primary btn-sm" id="map-trade-focus">Trade ${focus}</button>
    </div>
    <p class="small muted">${node?.sector || ''} · Current: ${node ? fmtDelta(node.currentPrice, 2) : 'Δ—'}</p>
    <h4>Downstream Connections from ${focus}:</h4>
    <table>
      <thead><tr><th>Target</th><th>Relationship</th><th>Mechanism</th></tr></thead>
      <tbody>
        ${outgoing
          .map((e) => {
            const isPos = e.direction ? e.direction === 'positive' : Number(e.weight ?? 1) >= 0;
            return `<tr>
              <td><strong data-map-jump="${e.to}" style="cursor:pointer;color:#93c5fd;">${e.to}</strong></td>
              <td><span class="badge ${isPos ? 'up' : 'down'}">${isPos ? 'Positive' : 'Inverse'}</span></td>
              <td class="small">${e.rationale}</td>
            </tr>`;
          })
          .join('')}
      </tbody>
    </table>
    <h4 style="margin-top:12px;">Upstream Drivers Affecting ${focus}:</h4>
    <table>
      <thead><tr><th>Source</th><th>Relationship</th><th>Mechanism</th></tr></thead>
      <tbody>
        ${incoming
          .map((e) => {
            const isPos = e.direction ? e.direction === 'positive' : Number(e.weight ?? 1) >= 0;
            return `<tr>
              <td><strong data-map-jump="${e.from}" style="cursor:pointer;color:#93c5fd;">${e.from}</strong></td>
              <td><span class="badge ${isPos ? 'up' : 'down'}">${isPos ? 'Positive' : 'Inverse'}</span></td>
              <td class="small">${e.rationale}</td>
            </tr>`;
          })
          .join('')}
      </tbody>
    </table>
  `;

  $('map-trade-focus')?.addEventListener('click', () => selectSymbol(focus, true));
  $('map-inspector').querySelectorAll('[data-map-jump]').forEach((el) => {
    el.addEventListener('click', () => {
      state.mapFocusSymbol = el.dataset.mapJump;
      $('map-focus-select').value = state.mapFocusSymbol;
      renderInterconnectionMap();
    });
  });
}

function renderEtfsView() {
  const grid = $('etfs-grid');
  const pillsEl = $('etf-selector-pills');
  if (!grid) return;
  if ($('etf-cash-avail') && state.portfolio) {
    $('etf-cash-avail').textContent = `Available Cash: ${fmtDelta(state.portfolio.cashDelta.available, 2)}`;
  }
  const etfs = state.etfs || [];
  if (etfs.length === 0) {
    grid.innerHTML = '<div class="muted">Loading collateralized ETF suite...</div>';
    return;
  }

  if (!etfs.some((e) => e.symbol === state.activeEtfSymbol)) {
    state.activeEtfSymbol = etfs[0].symbol;
  }

  if (pillsEl) {
    pillsEl.innerHTML = etfs
      .map((e) => {
        const active = e.symbol === state.activeEtfSymbol ? 'active' : '';
        const cls = e.changePct >= 0 ? 'up' : 'down';
        const sign = e.changePct >= 0 ? '+' : '';
        return `
          <button type="button" class="etf-pill-btn ${active}" data-select-etf-pill="${e.symbol}">
            <strong>${e.symbol}</strong>
            <span class="mono">${fmtDelta(e.nav, 2)}</span>
            <span class="mono small ${cls}">${sign}${e.changePct.toFixed(2)}%</span>
          </button>
        `;
      })
      .join('');
    pillsEl.querySelectorAll('[data-select-etf-pill]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.etfChartNeedsFit = true;
        state.activeEtfSymbol = btn.dataset.selectEtfPill;
        renderEtfsView();
        loadActiveEtfChart(state.activeEtfSymbol);
      });
    });
  }

  renderEtfChartHeader();

  grid.innerHTML = etfs
    .map((e) => {
      const cls = e.changePct >= 0 ? 'up' : 'down';
      const sign = e.changePct >= 0 ? '+' : '';
      const activeCard = e.symbol === state.activeEtfSymbol ? 'active' : '';
      return `
        <div class="etf-card ${activeCard}">
          <div class="etf-card-top">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <h3 style="margin:0;">${e.symbol}</h3>
                <span class="badge badge-band">${e.category}</span>
                <span class="badge up" title="Collateralized 1:1 with vaulted underlying shares">${e.collateralRatioPct}% Vaulted</span>
              </div>
              <div style="font-weight:600;margin-top:2px;">${e.name}</div>
            </div>
            <div style="text-align:right;">
              <div class="mono" style="font-size:18px;font-weight:700;">${fmtDelta(e.nav, 2)}</div>
              <div class="mono small ${cls}">${fmtSignedDelta(e.changeDelta, 2)} (${sign}${e.changePct.toFixed(2)}%)</div>
            </div>
          </div>

          <p class="small muted" style="margin:0;">${e.description}</p>

          <div class="small muted mono">
            My Position: <strong>${Number(e.userShares || 0).toFixed(4)} units (${fmtDelta(e.userValueDelta || 0, 2)})</strong> · Vault Reserve: ${fmtDelta(e.totalVaultValueDelta || 0, 2)}
          </div>

          <div class="etf-components-wrap">
            <table>
              <thead><tr><th>Constituent</th><th>Price</th><th>Wt %</th><th>Vaulted Qty</th></tr></thead>
              <tbody>
                ${(e.constituents || [])
                  .map(
                    (c) => `<tr>
                      <td><strong>${c.symbol}</strong></td>
                      <td class="mono">${fmtDelta(c.currentPrice, 2)}</td>
                      <td class="mono">${c.weightPct.toFixed(1)}%</td>
                      <td class="mono muted">${Number(c.vaultedQuantity || 0).toFixed(4)}</td>
                    </tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>

          <div class="inline-form" style="margin-top:auto;">
            <input type="number" class="etf-buy-input" data-etf-input="${e.symbol}" min="10" step="100" value="2500" style="width:110px;" />
            <button type="button" class="btn btn-buy btn-sm" data-buy-etf="${e.symbol}">Buy ${e.symbol}</button>
            <button type="button" class="btn btn-sell btn-sm" data-sell-etf="${e.symbol}" data-user-shares="${e.userShares || 0}" ${(e.userShares || 0) <= 0 ? 'disabled' : ''}>Redeem All</button>
            <button type="button" class="btn btn-ghost btn-sm" data-chart-etf="${e.symbol}" style="margin-left:auto;">Chart</button>
          </div>
        </div>
      `;
    })
    .join('');

  grid.querySelectorAll('[data-chart-etf]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.activeEtfSymbol = btn.dataset.chartEtf;
      state.etfChartNeedsFit = true;
      renderEtfsView();
      await loadActiveEtfChart(state.activeEtfSymbol);
      $('etf-chart-panel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  });

  grid.querySelectorAll('[data-buy-etf]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sym = btn.dataset.buyEtf;
      const input = grid.querySelector(`[data-etf-input="${sym}"]`);
      const amountDelta = Number(input?.value || 0);
      try {
        btn.disabled = true;
        const res = await api('/api/sim/etfs/buy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ etfSymbol: sym, amountDelta })
        });
        if (res.queued) {
          showToast(res.message, 'info');
        } else {
          showToast(`Invested ${fmtDelta(res.amountDelta, 2)} in ${sym} (${res.shares} shares @ ${fmtDelta(res.nav, 2)})`, 'success');
        }
        await Promise.all([loadEtfs(), loadPortfolio(), loadOverview(), loadEvents()]);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  grid.querySelectorAll('[data-sell-etf]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sym = btn.dataset.sellEtf;
      const shares = Number(btn.dataset.userShares || 0);
      if (shares <= 0) return;
      try {
        btn.disabled = true;
        const res = await api('/api/sim/etfs/sell', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ etfSymbol: sym, shares })
        });
        if (res.queued) {
          showToast(res.message, 'info');
        } else {
          showToast(`Redeemed ${res.shares} ${sym} shares for ${fmtDelta(res.proceedsDelta, 2)}`, 'success');
        }
        await Promise.all([loadEtfs(), loadPortfolio(), loadOverview(), loadEvents()]);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });
}

// ---- Portfolio, P2P Transfers & Leaderboard View ----

function renderPortfolioView() {
  if (!state.portfolio) return;
  const p = state.portfolio;
  $('port-student-name').textContent = `${p.account.displayName} (${p.account.id})`;
  if ($('port-account-number')) {
    $('port-account-number').textContent = p.accountNumber || p.account?.accountNumber || '—';
  }
  const pnlSign = p.pnlDelta >= 0 ? '+' : '';
  const badge = $('port-pnl-badge');
  badge.textContent = `${pnlSign}${p.pnlPct.toFixed(2)}%`;
  badge.className = `badge ${p.pnlDelta >= 0 ? 'up' : 'down'}`;

  $('port-kpis').innerHTML = `
    <div class="kpi-card">
      <div class="stat-label">Net Asset Value</div>
      <div class="stat-value">${fmtDelta(p.netAssetValueDelta, 2)}</div>
    </div>
    <div class="kpi-card">
      <div class="stat-label">Cash (Avail / Locked)</div>
      <div class="stat-value">${fmtDelta(p.cashDelta.available, 2)} / ${fmtDelta(p.cashDelta.locked, 2)}</div>
    </div>
    <div class="kpi-card">
      <div class="stat-label">Stocks / ETFs / Bonds</div>
      <div class="stat-value">${fmtDelta(p.holdingsValueDelta, 2)} / ${fmtDelta(p.etfsValueDelta || 0, 2)} / ${fmtDelta(p.bondsValueDelta || 0, 2)}</div>
    </div>
    <div class="kpi-card">
      <div class="stat-label">Total P&amp;L vs Δ100k</div>
      <div class="stat-value ${p.pnlDelta >= 0 ? 'up' : 'down'}">${fmtSignedDelta(p.pnlDelta, 2)}</div>
    </div>
  `;

  const etfPositions = (p.etfHoldings || []).filter((e) => Number(e.userShares || 0) > 0);
  const etfHoldingsHtml =
    etfPositions.length > 0
      ? `<h4 class="section-subhead" style="margin-top:14px;">Collateralized ETF Holdings</h4>
         <table>
           <thead><tr><th>ETF</th><th>Name</th><th>Shares</th><th>NAV</th><th>Value</th></tr></thead>
           <tbody>
             ${etfPositions
               .map(
                 (e) => `<tr>
                   <td><strong>${e.symbol}</strong></td>
                   <td>${e.name}</td>
                   <td class="mono">${Number(e.userShares).toFixed(4)}</td>
                   <td class="mono">${fmtDelta(e.nav, 2)}</td>
                   <td class="mono"><strong>${fmtDelta(e.userValueDelta, 2)}</strong></td>
                 </tr>`
               )
               .join('')}
           </tbody>
         </table>`
      : '';

  const openMargins = p.openMarginPositions || [];
  const marginHoldingsHtml =
    openMargins.length > 0
      ? `<h4 class="section-subhead" style="margin-top:14px;">Open Margin &amp; Short Positions</h4>
         <table>
           <thead><tr><th>Ticker</th><th>Position</th><th>Qty</th><th>Entry</th><th>Mark</th><th>Liq. Price</th><th>Collateral</th><th>P&amp;L</th><th></th></tr></thead>
           <tbody>
             ${openMargins
               .map(
                 (m) => `<tr>
                   <td><strong>${m.symbol}</strong></td>
                   <td class="${m.side === 'LONG' ? 'up' : 'down'}"><strong>${m.side} ${m.leverage}x</strong></td>
                   <td class="mono">${m.quantity}</td>
                   <td class="mono">${fmtDelta(m.entryPrice, 2)}</td>
                   <td class="mono">${fmtDelta(m.markPrice, 2)}</td>
                   <td class="mono" style="color:var(--amber);"><strong>${fmtDelta(m.liquidationPrice, 2)}</strong></td>
                   <td class="mono">${fmtDelta(m.collateralDelta, 2)}</td>
                   <td class="mono ${m.unrealizedPnlDelta >= 0 ? 'up' : 'down'}">${fmtSignedDelta(m.unrealizedPnlDelta, 2)}</td>
                   <td><button class="btn btn-danger btn-sm" data-port-close-margin="${m.positionId}">${m.side === 'SHORT' ? 'Cover' : 'Close'}</button></td>
                 </tr>`
               )
               .join('')}
           </tbody>
         </table>`
      : '';

  const bondHoldingsHtml =
    (p.bonds || []).filter((b) => b.status === 'ACTIVE').length > 0
      ? `<h4 class="section-subhead" style="margin-top:14px;">Active Treasury Bonds</h4>
         <table>
           <thead><tr><th>Bond ID</th><th>Series</th><th>Principal</th><th>Coupon</th><th>Accrued</th><th>MTM Value</th></tr></thead>
           <tbody>
             ${p.bonds
               .filter((b) => b.status === 'ACTIVE')
               .map(
                 (b) => `<tr>
                   <td class="mono small">${b.bondId}</td>
                   <td><strong>${b.seriesCode}</strong></td>
                   <td class="mono">${fmtDelta(b.principalDelta, 2)}</td>
                   <td class="mono">${b.annualRatePct.toFixed(2)}%</td>
                   <td class="mono up">${fmtSignedDelta(b.accruedInterestDelta, 2)}</td>
                   <td class="mono"><strong>${fmtDelta(b.marketValueDelta, 2)}</strong></td>
                 </tr>`
               )
               .join('')}
           </tbody>
         </table>`
      : '';

  $('port-holdings-table').innerHTML =
    (p.holdings.length === 0
      ? '<div class="muted" style="padding:12px;">No spot security holdings yet.</div>'
      : `<table>
          <thead><tr><th>Ticker</th><th>Security</th><th>Qty (Avail/Locked)</th><th>Price</th><th>Value</th></tr></thead>
          <tbody>
            ${p.holdings
              .map(
                (h) => `<tr>
                  <td><strong data-jump="${h.symbol}" style="cursor:pointer;color:#93c5fd;">${h.symbol}</strong></td>
                  <td>${h.name}</td>
                  <td class="mono">${h.available} / ${h.locked}</td>
                  <td class="mono">${fmtDelta(h.currentPrice, 2)}</td>
                  <td class="mono"><strong>${fmtDelta(h.marketValueDelta, 2)}</strong></td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>`) +
    etfHoldingsHtml +
    marginHoldingsHtml +
    bondHoldingsHtml;

  const pendingBody = $('port-pending-orders-body');
  if (pendingBody) {
    const pendingCount = renderPendingOrdersTable(pendingBody, { showCancelAllBar: false });
    if ($('port-pending-count')) $('port-pending-count').textContent = pendingCount;
    const cancelAllBtn = $('btn-port-cancel-all');
    if (cancelAllBtn) cancelAllBtn.disabled = pendingCount === 0;
  }

  const p2pTable = $('p2p-history-table');
  if (p2pTable) {
    const txs = p.recentTransfers || [];
    if (txs.length === 0) {
      p2pTable.innerHTML = '<div class="small muted">No P2P Delta transfers recorded yet.</div>';
    } else {
      p2pTable.innerHTML = `
        <table>
          <thead><tr><th>Direction</th><th>Counterparty</th><th>Amount (Δ)</th><th>Memo</th><th>Time</th></tr></thead>
          <tbody>
            ${txs
              .map((t) => {
                const isSent = t.fromAccountId === p.account.id;
                const peer = isSent
                  ? `${t.toAccountId} (#${t.toAccountNumber || '—'})`
                  : `${t.fromAccountId} (#${t.fromAccountNumber || '—'})`;
                return `<tr>
                  <td class="${isSent ? 'down' : 'up'}"><strong>${isSent ? 'SENT' : 'RECEIVED'}</strong></td>
                  <td class="small">${peer}</td>
                  <td class="mono ${isSent ? 'down' : 'up'}">${isSent ? '-' : '+'}${fmtDelta(t.amountDelta, 2)}</td>
                  <td class="small muted">${t.memo || '—'}</td>
                  <td class="mono small muted">${new Date(t.timestamp).toLocaleTimeString()}</td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      `;
    }
  }

  $('port-holdings-table').querySelectorAll('[data-jump]').forEach((el) => {
    el.addEventListener('click', () => selectSymbol(el.dataset.jump, true));
  });
  $('port-holdings-table').querySelectorAll('[data-port-close-margin]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        btn.disabled = true;
        const res = await api('/api/sim/margin/close', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ positionId: btn.dataset.portCloseMargin })
        });
        showToast(`Closed ${res.position.side} ${res.position.symbol} (${fmtSignedDelta(res.realizedPnlDelta, 2)})`, 'success');
        await Promise.all([loadPortfolio(), loadOverview()]);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  $('leaderboard-table').innerHTML = `
    <table>
      <thead><tr><th>#</th><th>Account</th><th>NAV</th><th>P&amp;L %</th><th>Cash</th><th>Top Asset</th><th>Trades</th></tr></thead>
      <tbody>
        ${state.leaderboard
          .map(
            (r) => `<tr>
              <td class="mono"><strong>${r.rank}</strong></td>
              <td>${r.displayName} <span class="muted small">(${r.id})</span></td>
              <td class="mono"><strong>${fmtDelta(r.netAssetValueDelta, 2)}</strong></td>
              <td class="mono ${r.pnlPct >= 0 ? 'up' : 'down'}">${r.pnlPct >= 0 ? '+' : ''}${r.pnlPct.toFixed(2)}%</td>
              <td class="mono">${fmtDelta(r.cashDelta, 2)}</td>
              <td>${r.topHolding || '—'}</td>
              <td class="mono">${r.tradesCount}</td>
            </tr>`
          )
          .join('')}
      </tbody>
    </table>
  `;
}

function drawSupplyHistoryChart(canvasId, history) {
  const canvas = $(canvasId);
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#0b0f17';
  ctx.fillRect(0, 0, w, h);

  const pts = Array.isArray(history) && history.length > 0 ? history : [];
  if (pts.length === 0) {
    ctx.fillStyle = '#8b95ad';
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillText('Recording initial Delta circulation telemetry...', 20, h / 2);
    return;
  }

  const series = pts.length === 1 ? [pts[0], pts[0]] : pts;
  const valsTotal = series.map((p) => Number(p.estimatedTotalDeltaInCirculation || 0));
  const valsUser = series.map((p) => Number(p.userCirculatingDelta || 0));
  const allVals = [...valsTotal, ...valsUser];
  const minVal = Math.min(...allVals) * 0.96;
  const maxVal = Math.max(...allVals, minVal + 1) * 1.03;

  const padL = 78;
  const padR = 20;
  const padT = 24;
  const padB = 30;
  const plotW = Math.max(40, w - padL - padR);
  const plotH = Math.max(40, h - padT - padB);

  const xOf = (i) => padL + (i / Math.max(1, series.length - 1)) * plotW;
  const yOf = (v) => padT + plotH - ((v - minVal) / Math.max(1, maxVal - minVal)) * plotH;

  // Grid & Y labels
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#8b95ad';
  ctx.font = '11px monospace';
  for (let g = 0; g <= 4; g++) {
    const val = minVal + ((maxVal - minVal) * g) / 4;
    const y = yOf(val);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
    ctx.fillText(`Δ${Math.round(val).toLocaleString()}`, 8, y + 4);
  }

  // User circulating cash line
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 2;
  ctx.beginPath();
  series.forEach((p, idx) => {
    const x = xOf(idx);
    const y = yOf(Number(p.userCirculatingDelta || 0));
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // Est. Total Δ in Circulation line
  ctx.strokeStyle = '#16c784';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  series.forEach((p, idx) => {
    const x = xOf(idx);
    const y = yOf(Number(p.estimatedTotalDeltaInCirculation || 0));
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // Legend & time bounds
  ctx.fillStyle = '#16c784';
  ctx.fillRect(padL, 8, 10, 3);
  ctx.fillStyle = '#e6ebf5';
  ctx.font = '11px system-ui, sans-serif';
  ctx.fillText(`Est. Total Circulating Δ (${fmtDelta(valsTotal[valsTotal.length - 1], 0)})`, padL + 16, 13);

  ctx.fillStyle = '#38bdf8';
  ctx.fillRect(padL + 290, 8, 10, 3);
  ctx.fillStyle = '#e6ebf5';
  ctx.fillText(`User Cash (${fmtDelta(valsUser[valsUser.length - 1], 0)})`, padL + 306, 13);

  ctx.fillStyle = '#8b95ad';
  ctx.font = '10px monospace';
  ctx.fillText(new Date(series[0].timestamp).toLocaleTimeString(), padL, h - 8);
  ctx.fillText(new Date(series[series.length - 1].timestamp).toLocaleTimeString(), w - padR - 70, h - 8);
}

// ---- Admin Control Panel ----

function renderTeacherView() {
  if (!isAdmin()) return;
  $('scenarios-grid').innerHTML = state.scenarios
    .map(
      (s) => `
      <div class="scenario-card">
        <div>
          <span class="badge badge-sector">${s.lessonTopic}</span>
          <h4 style="margin:6px 0 4px;">${s.title}</h4>
          <p class="small muted" style="margin:0;">${s.summary}</p>
        </div>
        <button class="btn btn-primary btn-sm" data-scenario-id="${s.id}">Broadcast News &amp; Trigger Shock</button>
      </div>
    `
    )
    .join('');

  $('scenarios-grid').querySelectorAll('[data-scenario-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        btn.disabled = true;
        const res = await api(`/api/sim/teacher/scenarios/${encodeURIComponent(btn.dataset.scenarioId)}`, {
          method: 'POST'
        });
        showToast(
          `Scenario "${res.scenario.title}" triggered (${res.spillovers.length} contagion ripples)!`,
          'news'
        );
        await refreshAll();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  if (state.marketHours) {
    const mh = state.marketHours;
    const q = mh.queue || { QUEUED: 0, SCHEDULED: 0, EXECUTED: 0, FAILED: 0, pendingTotal: 0 };
    const phaseBadge = $('mh-phase-badge');
    if (phaseBadge) {
      phaseBadge.textContent = mh.label || mh.phase;
      phaseBadge.className = `badge ${mh.marketOpen ? 'up' : mh.preOpenCutoff ? 'down' : ''}`;
    }
    const etClock = $('mh-et-clock');
    if (etClock) {
      etClock.textContent = `Eastern Time: ${mh.etTime || '—'} · Mode: ${mh.mode === 'MARKET_HOURS_MF' ? 'Mon–Fri 7:45 AM–2:45 PM EST' : '24/7 Continuous'}`;
    }
    document.querySelectorAll('[data-operating-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.operatingMode === mh.mode);
    });
    const statsEl = $('mh-queue-stats');
    if (statsEl) {
      const estSpacingSec =
        q.pendingTotal > 1
          ? ((44.75 * 60) / q.pendingTotal).toFixed(2)
          : mh.lastBatchSpacingMs
            ? (mh.lastBatchSpacingMs / 1000).toFixed(2)
            : '—';
      statsEl.innerHTML = `
        <div class="kpi-card"><div class="stat-label">Waiting FIFO (QUEUED)</div><div class="stat-value">${q.QUEUED}</div></div>
        <div class="kpi-card"><div class="stat-label">Scheduled (7:00–7:45 AM)</div><div class="stat-value" style="color:var(--amber);">${q.SCHEDULED}</div></div>
        <div class="kpi-card"><div class="stat-label">Executed / Failed</div><div class="stat-value"><span class="up">${q.EXECUTED}</span> / <span class="${q.FAILED > 0 ? 'down' : 'muted'}">${q.FAILED}</span></div></div>
        <div class="kpi-card"><div class="stat-label">45m Pacing Interval</div><div class="stat-value mono">${estSpacingSec === '—' ? '—' : `${estSpacingSec}s`}</div></div>
      `;
    }
    const wrap = $('mh-queue-table-wrap');
    if (wrap) {
      const recent = state.backOrderRecent || [];
      if (recent.length === 0) {
        wrap.innerHTML = '<div class="small muted">No after-hours back-orders in queue.</div>';
      } else {
        wrap.innerHTML = `
          <table>
            <thead><tr><th>Queue #</th><th>Account</th><th>Kind</th><th>Symbol</th><th>Status</th><th>Received</th><th>Scheduled / Executed</th></tr></thead>
            <tbody>
              ${recent
                .slice(0, 25)
                .map(
                  (o) => `<tr>
                    <td class="mono">#${o.queueId}</td>
                    <td>${o.accountId}</td>
                    <td><span class="badge">${o.orderKind}</span></td>
                    <td><strong>${o.symbol}</strong></td>
                    <td><span class="badge ${o.status === 'EXECUTED' ? 'up' : o.status === 'FAILED' ? 'down' : ''}">${o.status}</span></td>
                    <td class="mono small muted">${new Date(o.receivedAt).toLocaleTimeString()}</td>
                    <td class="mono small muted">${o.executedAt ? new Date(o.executedAt).toLocaleTimeString() : o.scheduledForAt ? new Date(o.scheduledForAt).toLocaleTimeString() : 'Waiting 7:00 AM ET'}</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        `;
      }
    }
  }

  if (state.centralBank) {
    const ap = state.centralBank.autopilot || { enabled: false, mode: 'MODERATE' };
    const rates = state.centralBank.borrowRates || { longBorrowRatePct: 6.76, shortBorrowRatePct: 7.94 };
    const statusBadge = $('cb-autopilot-status-badge');
    if (statusBadge) {
      statusBadge.textContent = ap.enabled ? `Autopilot: ON (${ap.mode})` : `Autopilot: OFF (${ap.mode})`;
      statusBadge.className = `badge ${ap.enabled ? 'up' : ''}`;
    }
    const toggleBtn = $('btn-cb-autopilot-toggle');
    if (toggleBtn) {
      toggleBtn.textContent = ap.enabled ? 'Disable Autopilot' : 'Enable Autopilot';
    }
    const metricsEl = $('cb-autopilot-metrics');
    if (metricsEl) {
      metricsEl.textContent = `CPI: ${Number(state.centralBank.inflationCpi).toFixed(2)}% · Rate: ${Number(state.centralBank.policyRate).toFixed(2)}% · Long Borrow: ${Number(rates.longBorrowRatePct).toFixed(2)}% · Short Borrow: ${Number(rates.shortBorrowRatePct).toFixed(2)}%`;
    }
    const lastEl = $('cb-autopilot-last-action');
    if (lastEl && ap.lastActionSummary) {
      lastEl.textContent = `Last Action (#${ap.stepCount || 1}): ${ap.lastActionSummary}`;
    }
    document.querySelectorAll('[data-cb-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.cbMode === ap.mode);
    });
  }

  if (state.schedule) {
    document.querySelectorAll('[data-speed]').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.speed) === state.schedule.speedMultiplier);
    });
    $('btn-toggle-pause').textContent = state.schedule.paused ? 'Resume Schedule' : 'Pause';

    const now = Date.now();
    $('schedule-table-wrap').innerHTML = `
      <table>
        <thead><tr><th>Slot</th><th>Security</th><th>Next 15m Tick</th><th>Ticks Run</th><th>Last Processed</th><th>Action</th></tr></thead>
        <tbody>
          ${state.schedule.slots
            .map(
              (s) => `<tr>
                <td class="mono">#${s.slotIndex + 1}</td>
                <td><strong>${s.symbol}</strong></td>
                <td class="mono">${fmtCountdown(Math.max(0, s.nextTickAt - now))}</td>
                <td class="mono">${s.tickCount}</td>
                <td class="small muted">${s.lastTickAt ? new Date(s.lastTickAt).toLocaleTimeString() : 'Pending'}</td>
                <td><button class="btn btn-ghost btn-sm" data-tick-sym="${s.symbol}">Tick Now</button></td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;

    $('schedule-table-wrap').querySelectorAll('[data-tick-sym]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await api('/api/sim/teacher/tick', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ symbol: btn.dataset.tickSym })
          });
          showToast(
            `Tick ${res.symbol}: Filled ${res.executedOrder.side} @ Δ${res.executedOrder.price} -> Replaced @ Δ${res.replacementOrder.price}`,
            'info'
          );
          await refreshAll();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  }

  // Admin Monetary Supply Chart
  drawSupplyHistoryChart('admin-supply-chart-canvas', state.monetaryHistory);

  // Admin Database Backups & Rollback Table
  const bQuickStatus = $('backups-quick-status');
  const bWrap = $('backups-table-wrap');
  const bList = state.backups || [];
  if (bQuickStatus) {
    bQuickStatus.textContent =
      bList.length > 0
        ? `${bList.length} backup${bList.length === 1 ? '' : 's'} saved (48h retention) · Latest: ${new Date(bList[0].createdAt).toLocaleString()} (${bList[0].reason}) · Security prices & full DB snapshotted hourly and before every reset.`
        : 'Full SQLite + live security prices backed up automatically every hour & before every simulation reset.';
  }
  if (bWrap) {
    if (bList.length === 0) {
      bWrap.innerHTML = '<div class="small muted">No database backups created yet (automatic hourly backups run continuously).</div>';
    } else {
      bWrap.innerHTML = `
        <table>
          <thead><tr><th>Timestamp</th><th>Reason</th><th>0XAI Index</th><th>Security Prices</th><th>Trades</th><th>Size</th><th>Rollback</th></tr></thead>
          <tbody>
            ${bList
              .map((b, idx) => {
                const sp = b.securityPrices || null;
                const priceKeys = sp ? Object.keys(sp) : [];
                const preview = priceKeys.length
                  ? (['OHM', 'ZTA', 'NRG', 'CMP'].every((k) => sp[k]) ? ['OHM', 'ZTA', 'NRG', 'CMP'] : priceKeys.slice(0, 4))
                      .map((k) => `${k} ${fmtDelta(sp[k].currentPrice, 2)}`)
                      .join(' · ')
                  : 'Stored in .db snapshot';
                return `<tr>
                  <td class="mono small">${new Date(b.createdAt).toLocaleString()}</td>
                  <td><span class="badge">${b.reason}</span></td>
                  <td class="mono">${b.aiIndexValue ? fmtDelta(b.aiIndexValue, 2) : '—'}</td>
                  <td class="small">
                    <div>${priceKeys.length ? `<strong>${priceKeys.length} recorded</strong>` : 'In SQLite DB'}</div>
                    <div class="muted mono" style="font-size:0.75rem;">${preview}</div>
                    ${
                      priceKeys.length
                        ? `<button type="button" class="btn btn-ghost btn-xs" style="margin-top:3px;" data-toggle-backup-prices="${idx}">View All Prices</button>`
                        : ''
                    }
                  </td>
                  <td class="mono">${b.tradesCount ?? '—'}</td>
                  <td class="mono small muted">${Math.round((b.sizeBytes || 0) / 1024)} KB</td>
                  <td><button type="button" class="btn btn-danger btn-sm" data-restore-backup="${b.filename}">Rollback</button></td>
                </tr>
                ${
                  priceKeys.length
                    ? `<tr class="hidden" id="backup-prices-row-${idx}"><td colspan="7" style="background:rgba(15,23,42,0.55);padding:8px 10px;">
                        <div class="small" style="display:flex;flex-wrap:wrap;gap:8px 14px;">
                          ${priceKeys
                            .map((k) => `<span class="mono"><strong>${k}</strong>: ${fmtDelta(sp[k].currentPrice, 2)}</span>`)
                            .join('')}
                        </div>
                      </td></tr>`
                    : ''
                }`;
              })
              .join('')}
          </tbody>
        </table>
      `;
      bWrap.querySelectorAll('[data-toggle-backup-prices]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const row = $(`backup-prices-row-${btn.dataset.toggleBackupPrices}`);
          if (!row) return;
          const hidden = row.classList.toggle('hidden');
          btn.textContent = hidden ? 'View All Prices' : 'Hide Prices';
        });
      });
      bWrap.querySelectorAll('[data-restore-backup]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const fname = btn.dataset.restoreBackup;
          try {
            btn.disabled = true;
            await api('/api/sim/admin/backups/restore', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ filename: fname })
            });
            showToast(`Rolled back exchange state & security prices to ${fname}!`, 'success');
            await refreshAll();
          } catch (err) {
            showToast(err.message, 'error');
          } finally {
            btn.disabled = false;
          }
        });
      });
    }
  }

  // Admin Self-Registration Invite Codes Table
  const invWrap = $('admin-invites-table');
  if (invWrap) {
    const invList = state.invites || [];
    if (invList.length === 0) {
      invWrap.innerHTML = '<div class="small muted" style="padding:10px;">No invite codes created yet. Create one above to enable trader self-registration.</div>';
    } else {
      invWrap.innerHTML = `
        <table>
          <thead><tr><th>Invite Code</th><th>Label</th><th>Uses</th><th>Expires</th><th>Status</th><th>Action</th></tr></thead>
          <tbody>
            ${invList
              .map((inv) => {
                const statusText = inv.revoked
                  ? 'REVOKED'
                  : inv.expired
                    ? 'EXPIRED'
                    : inv.exhausted
                      ? 'EXHAUSTED'
                      : 'ACTIVE';
                const statusColor = inv.active ? 'color:var(--green);' : 'color:var(--red);';
                const maxStr = Number(inv.maxUses) === 0 ? '∞' : inv.maxUses;
                const expStr = inv.expiresAt ? new Date(inv.expiresAt).toLocaleString() : 'Never';
                return `<tr>
                  <td class="mono"><strong>${inv.code}</strong> <button type="button" class="btn btn-ghost btn-xs" data-copy-invite="${inv.code}">Copy</button></td>
                  <td>${inv.label || '<span class="muted">—</span>'}</td>
                  <td class="mono">${inv.usesCount} / ${maxStr}</td>
                  <td class="small muted mono">${expStr}</td>
                  <td><span class="badge" style="${statusColor}">${statusText}</span></td>
                  <td>${
                    inv.revoked
                      ? '<span class="muted small">Revoked</span>'
                      : `<button type="button" class="btn btn-danger btn-xs" data-revoke-invite="${inv.code}">Revoke</button>`
                  }</td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      `;
      invWrap.querySelectorAll('[data-copy-invite]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(btn.dataset.copyInvite);
            showToast(`Copied invite code ${btn.dataset.copyInvite}`, 'success');
          } catch {
            showToast(`Invite code: ${btn.dataset.copyInvite}`, 'info');
          }
        });
      });
      invWrap.querySelectorAll('[data-revoke-invite]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const res = await api('/api/sim/admin/invites/revoke', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ code: btn.dataset.revokeInvite })
            });
            state.invites = res.invites || [];
            renderTeacherView();
            showToast(`Revoked invite code ${btn.dataset.revokeInvite}`, 'info');
          } catch (err) {
            showToast(err.message, 'error');
          } finally {
            btn.disabled = false;
          }
        });
      });
    }
  }

  // Admin Fund Transfer Dropdowns & Account Credentials Table
  const accounts = (state.accountsList || []).filter((a) => a.role !== 'MARKET_MAKER' && a.role !== 'SYSTEM');
  const fromSel = $('admin-transfer-from');
  const toSel = $('admin-transfer-to');
  if (fromSel && toSel) {
    const prevFrom = fromSel.value;
    const prevTo = toSel.value;
    const optsHtml = accounts
      .map((a) => `<option value="${a.id}">${a.displayName} (${a.id} · #${a.accountNumber || '—'})</option>`)
      .join('');
    fromSel.innerHTML = `<option value="CENTRAL_RESERVE">Central Reserve (Disbursement)</option>` + optsHtml;
    toSel.innerHTML = optsHtml;
    if (prevFrom) fromSel.value = prevFrom;
    if (prevTo && accounts.some((a) => a.id === prevTo)) toSel.value = prevTo;
  }

  const acctTbl = $('admin-accounts-table');
  if (acctTbl) {
    acctTbl.innerHTML = `
      <table>
        <thead><tr><th>Username</th><th>Display Name</th><th>6-Digit Account #</th><th>Role</th><th>Central Bank</th><th>Actions</th></tr></thead>
        <tbody>
          ${accounts
            .map(
              (a) => `<tr>
                <td class="mono"><strong>${a.id}</strong></td>
                <td>${a.displayName}</td>
                <td class="mono">#${a.accountNumber || '—'}</td>
                <td><span class="badge">${a.role}</span>${a.isGovernor ? ' <span class="badge" style="background:rgba(245,158,11,0.18);color:#fbbf24;border:1px solid rgba(245,158,11,0.4);">GOVERNOR</span>' : ''}</td>
                <td>${
                  a.role === 'ADMIN'
                    ? '<span class="muted small">Full Access</span>'
                    : `<button class="btn btn-xs ${a.isGovernor ? 'btn-danger' : 'btn-ghost'} btn-toggle-governor" data-account-id="${a.id}" data-next="${a.isGovernor ? '0' : '1'}">${a.isGovernor ? 'Revoke Governor' : 'Make Governor'}</button>`
                }</td>
                <td>${
                  a.id === 'admin' || a.id === state.currentUser?.id
                    ? '<span class="muted small">Protected</span>'
                    : `<button class="btn btn-xs btn-danger btn-delete-account" data-account-id="${a.id}" data-account-name="${a.displayName || a.id}">Delete</button>`
                }</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
    acctTbl.querySelectorAll('.btn-toggle-governor').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const accountId = btn.dataset.accountId;
        const isGovernor = btn.dataset.next === '1';
        btn.disabled = true;
        try {
          await api('/api/sim/admin/accounts/governor', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accountId, isGovernor })
          });
          await loadAccounts();
          renderTeacherView();
        } catch (err) {
          alert(err.message || 'Failed to update Governor status');
        } finally {
          btn.disabled = false;
        }
      });
    });
    acctTbl.querySelectorAll('.btn-delete-account').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const accountId = btn.dataset.accountId;
        const accountName = btn.dataset.accountName || accountId;
        if (!window.confirm(`Delete user "${accountName}" (${accountId})? This will cancel their open orders and permanently remove their account, balances, positions, and sessions.`)) {
          return;
        }
        btn.disabled = true;
        try {
          await api(`/api/sim/admin/accounts/${encodeURIComponent(accountId)}`, {
            method: 'DELETE'
          });
          if (state.activeAccountId === accountId) {
            state.activeAccountId = state.currentUser?.id || 'admin';
          }
          await Promise.all([loadAccounts(), loadLeaderboard(), loadTeacherData()]);
          showToast(`Deleted user ${accountName} (${accountId}).`, 'info');
        } catch (err) {
          showToast(err.message || 'Failed to delete user', 'error');
        } finally {
          btn.disabled = false;
        }
      });
    });
  }
}

// ---- Treasury Bonds & Central Bank Views ----

function renderBondsView() {
  const cb = state.centralBank;
  const offerings = state.bondOfferings || [];
  if (cb) {
    const yc = cb.yieldCurve || {};
    $('bonds-macro-strip').innerHTML = `
      <div class="kpi-card">
        <div class="stat-label">CB Policy Rate</div>
        <div class="stat-value" style="color:var(--amber)">${Number(cb.policyRate).toFixed(2)}%</div>
      </div>
      <div class="kpi-card">
        <div class="stat-label">Taylor Rule Benchmark</div>
        <div class="stat-value">${Number(cb.taylorRule ?? 4.5).toFixed(2)}%</div>
      </div>
      <div class="kpi-card">
        <div class="stat-label">CPI Inflation</div>
        <div class="stat-value">${Number(cb.inflationCpi ?? 3.4).toFixed(2)}%</div>
      </div>
      <div class="kpi-card">
        <div class="stat-label">2Y / 10Y Treasury</div>
        <div class="stat-value">${Number(yc['2Y'] ?? 4.55).toFixed(2)}% / ${Number(yc['10Y'] ?? 4.4).toFixed(2)}%</div>
      </div>
      <div class="kpi-card">
        <div class="stat-label">Real GDP / Unemp</div>
        <div class="stat-value">${Number(cb.gdpGrowth ?? 2.3).toFixed(2)}% / ${Number(cb.unemploymentRate ?? 4.1).toFixed(2)}%</div>
      </div>
    `;
  }

  $('bond-offerings-grid').innerHTML = offerings
    .map((o) => {
      const active = o.seriesCode === state.selectedBondSeries ? 'active' : '';
      return `
        <div class="bond-card ${active}" data-bond-series="${o.seriesCode}">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>${o.seriesCode}</strong>
            <span class="badge">${o.tenorLabel} · ${o.durationYears}y dur</span>
          </div>
          <div class="small muted">${o.seriesName}</div>
          <div class="bond-card-apy">${o.annualRatePct.toFixed(2)}% APY</div>
          <div class="small muted">${o.spreadVsPolicyBps >= 0 ? '+' : ''}${o.spreadVsPolicyBps} bps vs Policy Rate</div>
          <div class="small muted" style="margin-top:6px;">${o.description}</div>
        </div>
      `;
    })
    .join('');

  $('bond-offerings-grid').querySelectorAll('[data-bond-series]').forEach((card) => {
    card.addEventListener('click', () => {
      state.selectedBondSeries = card.dataset.bondSeries;
      $('bond-series-select').value = state.selectedBondSeries;
      renderBondsView();
    });
  });

  const sel = $('bond-series-select');
  sel.innerHTML = offerings
    .map((o) => `<option value="${o.seriesCode}">${o.seriesCode} — ${o.seriesName} (${o.annualRatePct.toFixed(2)}% APY)</option>`)
    .join('');
  if (offerings.some((o) => o.seriesCode === state.selectedBondSeries)) {
    sel.value = state.selectedBondSeries;
  } else if (offerings[0]) {
    state.selectedBondSeries = offerings[0].seriesCode;
    sel.value = state.selectedBondSeries;
  }

  if (state.portfolio) {
    $('bond-cash-avail').textContent = fmtDelta(state.portfolio.cashDelta.available, 2);
  }
  updateBondPayoutPreview();

  const bonds = state.portfolio?.bonds || [];
  $('my-bonds-count').textContent = bonds.filter((b) => b.status === 'ACTIVE').length;
  $('my-bonds-table').innerHTML =
    bonds.length === 0
      ? '<div class="muted" style="padding:14px;">No Treasury Bonds purchased yet. Select a series above to invest.</div>'
      : `<table>
          <thead>
            <tr>
              <th>Bond ID</th>
              <th>Series</th>
              <th>Principal</th>
              <th>Locked APY</th>
              <th>Current Mkt Yield</th>
              <th>Accrued Interest</th>
              <th>MTM Value</th>
              <th>Status / Progress</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            ${bonds
              .map((b) => {
                const pct = Math.round((b.progress || 0) * 100);
                const statusBadge = b.status === 'ACTIVE' ? (b.matured ? 'MATURED_READY' : `ACTIVE (${pct}%)`) : b.status;
                const actionBtn =
                  b.status === 'ACTIVE'
                    ? `<button class="btn btn-sm ${b.matured ? 'btn-buy' : 'btn-ghost'}" data-redeem-bond="${b.bondId}">${b.matured ? 'Collect Maturity' : 'Redeem Early'}</button>`
                    : `<span class="small muted">Settled ${fmtDelta(b.settlementDelta, 2)}</span>`;
                return `
                  <tr>
                    <td class="mono small">${b.bondId}</td>
                    <td><strong>${b.seriesCode}</strong></td>
                    <td class="mono">${fmtDelta(b.principalDelta, 2)}</td>
                    <td class="mono" style="color:var(--amber)">${b.annualRatePct.toFixed(2)}%</td>
                    <td class="mono">${Number(b.currentMarketRatePct ?? b.annualRatePct).toFixed(2)}%</td>
                    <td class="mono up">${fmtSignedDelta(b.accruedInterestDelta, 2)}</td>
                    <td class="mono"><strong>${fmtDelta(b.marketValueDelta, 2)}</strong></td>
                    <td class="mono small">${statusBadge}</td>
                    <td>${actionBtn}</td>
                  </tr>
                `;
              })
              .join('')}
          </tbody>
        </table>`;

  $('my-bonds-table').querySelectorAll('[data-redeem-bond]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        btn.disabled = true;
        const res = await api('/api/sim/bonds/redeem', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bondId: btn.dataset.redeemBond })
        });
        showToast(`Settled ${res.bond.seriesCode} for ${fmtDelta(res.settlementDelta, 2)} (incl. ${fmtDelta(res.paidInterestDelta, 2)} interest)!`, 'success');
        await Promise.all([loadPortfolio(), loadEvents()]);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function updateBondPayoutPreview() {
  const offering = (state.bondOfferings || []).find((o) => o.seriesCode === state.selectedBondSeries);
  const principal = Number($('bond-principal-input')?.value || 0);
  if (!offering) return;
  $('bond-ticket-rate-badge').textContent = `${offering.annualRatePct.toFixed(2)}% APY`;
  const termInterest = principal > 0 ? principal * (offering.annualRatePct / 100) * offering.tenorYears : 0;
  const maturityTotal = principal + termInterest;
  $('bond-payout-preview').innerHTML = `
    <div class="summary-line"><span>Locked Coupon Rate</span><strong style="color:var(--amber)">${offering.annualRatePct.toFixed(2)}% APY</strong></div>
    <div class="summary-line"><span>Maturity Interest (${offering.tenorLabel})</span><strong class="up">${fmtSignedDelta(termInterest, 2)}</strong></div>
    <div class="summary-line"><span>Total Payout at Maturity</span><strong>${fmtDelta(maturityTotal, 2)}</strong></div>
  `;
}

function resolveCompanionUrl(rawUrl, fallbackPort) {
  const host = window.location.hostname || '127.0.0.1';
  const proto = window.location.protocol || 'http:';
  if (!rawUrl) return `${proto}//${host}:${fallbackPort}`;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
      parsed.hostname = host;
      return parsed.origin;
    }
    return parsed.origin;
  } catch {
    return `${proto}//${host}:${fallbackPort}`;
  }
}

function renderCentralBankView() {
  const cb = state.centralBank;
  const cbAccess = canAccessCentralBank();
  const deltaCbUrl = '/central-bank';
  if ($('btn-cb-open-standalone')) $('btn-cb-open-standalone').href = `${deltaCbUrl}/`;

  const supplyStrip = $('cb-supply-strip');
  if (supplyStrip && cb) {
    const ms = cb.monetarySupply || {};
    const idx = cb.aiIndex || state.overview?.aiIndex;
    const rates = cb.borrowRates || { longBorrowRatePct: 6.76, shortBorrowRatePct: 7.94 };
    const idxCls = (idx?.changePct ?? 0) >= 0 ? 'up' : 'down';
    const idxSign = (idx?.changePct ?? 0) >= 0 ? '+' : '';
    supplyStrip.innerHTML = `
      <div class="kpi-card" title="${ms.algorithmFormula || ''}">
        <div class="stat-label">Est. Total Δ in Circulation (Makers + Takers)</div>
        <div class="stat-value" style="color:#67e8f9;">${fmtDelta(ms.estimatedTotalDeltaInCirculation || 0, 2)}</div>
        <div class="small muted">Maker/Taker Float: ${fmtDelta(ms.marketMakerFloatDelta || 0, 0)} · Depth: ${fmtDelta(ms.orderBookLiquidityDelta || 0, 0)}</div>
      </div>
      <div class="kpi-card">
        <div class="stat-label">User-Circulating Δ Cash</div>
        <div class="stat-value">${fmtDelta(ms.userCirculatingDelta || 0, 2)}</div>
        <div class="small muted">Avail: ${fmtDelta(ms.userAvailableDelta || 0, 0)} · Locked: ${fmtDelta(ms.userLockedDelta || 0, 0)}</div>
      </div>
      <div class="kpi-card">
        <div class="stat-label">Economy Debt Transacted in Δ</div>
        <div class="stat-value" style="color:var(--amber);">${fmtDelta(ms.totalDebtTransactedDelta || 0, 2)}</div>
        <div class="small muted">Active Debt: ${fmtDelta(ms.activeEconomyDebtDelta || 0, 0)} (Bonds ${fmtDelta(ms.activeSovereignDebtDelta || 0, 0)} + Margin ${fmtDelta(ms.activeMarginDebtDelta || 0, 0)})</div>
      </div>
      <div class="kpi-card">
        <div class="stat-label">Market &amp; Credit — 0XAI Index</div>
        <div class="stat-value ${idxCls}">${idx ? fmtDelta(idx.indexValue, 2) : 'Δ1,000.00'}</div>
        <div class="small muted">${idx ? `${fmtSignedDelta(idx.changeDelta, 2)} (${idxSign}${idx.changePct.toFixed(2)}%)` : ''} · Borrow ${Number(rates.longBorrowRatePct).toFixed(2)}% / ${Number(rates.shortBorrowRatePct).toFixed(2)}%</div>
      </div>
    `;
  }

  // Read-only Central Bank transparency metrics visible to all users
  const transBody = $('cb-transparency-body');
  if (transBody && cb) {
    const yc = cb.yieldCurve || {};
    const rates = cb.borrowRates || { longBorrowRatePct: 6.76, shortBorrowRatePct: 7.94 };
    const cbEvents = (state.events || []).filter((e) => e.eventType === 'CENTRAL_BANK').slice(0, 5);
    transBody.innerHTML = `
      <div class="bonds-macro-strip">
        <div class="kpi-card"><div class="stat-label">Benchmark Policy Rate</div><div class="stat-value" style="color:var(--amber)">${Number(cb.policyRate).toFixed(2)}%</div></div>
        <div class="kpi-card"><div class="stat-label">Taylor Rule Benchmark</div><div class="stat-value">${Number(cb.taylorRule ?? 4.5).toFixed(2)}%</div></div>
        <div class="kpi-card"><div class="stat-label">CPI Inflation</div><div class="stat-value">${Number(cb.inflationCpi ?? 3.4).toFixed(2)}%</div></div>
        <div class="kpi-card"><div class="stat-label">Real GDP / Unemp</div><div class="stat-value">${Number(cb.gdpGrowth ?? 2.3).toFixed(2)}% / ${Number(cb.unemploymentRate ?? 4.1).toFixed(2)}%</div></div>
        <div class="kpi-card"><div class="stat-label">2Y / 10Y Treasury</div><div class="stat-value">${Number(yc['2Y'] ?? 4.55).toFixed(2)}% / ${Number(yc['10Y'] ?? 4.4).toFixed(2)}%</div></div>
        <div class="kpi-card"><div class="stat-label">Margin Borrow (Long / Short)</div><div class="stat-value">${Number(rates.longBorrowRatePct).toFixed(2)}% / ${Number(rates.shortBorrowRatePct).toFixed(2)}%</div></div>
      </div>
      <div style="margin-top:8px;">
        <strong class="small">Recent Central Bank Statements:</strong>
        ${cbEvents.length > 0
          ? cbEvents.map((e) => `<div class="feed-item"><span class="badge">CENTRAL BANK</span><div class="small">${e.headline} <span class="muted">(${new Date(e.timestamp).toLocaleTimeString()})</span></div></div>`).join('')
          : '<div class="small muted" style="margin-top:4px;">Policy rate steady at current target.</div>'}
      </div>
    `;
  }

  // Stop here for normal users — remove all Central Bank panel controls & iframes
  if (!cbAccess) {
    return;
  }

  drawSupplyHistoryChart('cb-supply-chart-canvas', state.monetaryHistory);

  const iframePanel = $('cb-iframe-panel');
  const nativePanel = $('cb-native-panel');
  iframePanel.classList.toggle('hidden', state.cbUseNative);
  nativePanel.classList.toggle('hidden', !state.cbUseNative);
  $('btn-cb-toggle-mode').textContent = state.cbUseNative ? 'Full Central Bank View' : 'Summary View';

  if (!state.cbUseNative) {
    const iframe = $('cb-dashboard-iframe');
    const desiredSrc = `${deltaCbUrl}/?embed=1`;
    if (iframe.src !== desiredSrc) {
      iframe.src = desiredSrc;
    }
    return;
  }

  if (!cb) return;
  const yc = cb.yieldCurve || {};
  $('cb-native-status').textContent = `Policy: ${Number(cb.policyRate).toFixed(2)}% · Rev #${cb.revision || 1}`;
  $('cb-native-body').innerHTML = `
    <div class="bonds-macro-strip">
      <div class="kpi-card"><div class="stat-label">Policy Rate</div><div class="stat-value" style="color:var(--amber)">${Number(cb.policyRate).toFixed(2)}%</div></div>
      <div class="kpi-card"><div class="stat-label">Taylor Rule</div><div class="stat-value">${Number(cb.taylorRule ?? 4.5).toFixed(2)}%</div></div>
      <div class="kpi-card"><div class="stat-label">CPI Inflation</div><div class="stat-value">${Number(cb.inflationCpi ?? 3.4).toFixed(2)}%</div></div>
      <div class="kpi-card"><div class="stat-label">Real GDP</div><div class="stat-value">${Number(cb.gdpGrowth ?? 2.3).toFixed(2)}%</div></div>
      <div class="kpi-card"><div class="stat-label">Unemployment</div><div class="stat-value">${Number(cb.unemploymentRate ?? 4.1).toFixed(2)}%</div></div>
      <div class="kpi-card"><div class="stat-label">2Y / 10Y Yields</div><div class="stat-value">${Number(yc['2Y'] ?? 4.55).toFixed(2)}% / ${Number(yc['10Y'] ?? 4.4).toFixed(2)}%</div></div>
    </div>
    <div class="inline-form" style="margin-top:12px;">
      <input type="number" id="cb-native-target-rate" step="0.25" min="0" max="20" value="${Number(cb.policyRate).toFixed(2)}" />
      <input type="text" id="cb-native-statement" placeholder="Policy rationale..." style="min-width:260px;" />
      <button type="button" class="btn btn-primary btn-sm" id="cb-native-enact">Set Policy Rate &amp; Update Bonds</button>
    </div>
  `;

  $('cb-native-enact')?.addEventListener('click', async () => {
    try {
      const targetRate = Number($('cb-native-target-rate').value);
      const statement = $('cb-native-statement').value;
      const res = await api('/api/sim/central-bank/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'rate-decision', payload: { targetRate, statement, forceMpc: true } })
      });
      showToast(`Central Bank rate set to ${Number(res.localPolicy.policyRate).toFixed(2)}%! Bond rates updated.`, 'success');
      await loadCentralBankAndBonds(false);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// ---- Actions & Event Listeners ----

function switchView(viewName) {
  if (viewName === 'teacher' && !isAdmin()) {
    viewName = 'trade';
  }
  state.activeView = viewName;
  document.querySelectorAll('.nav-tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('active', v.id === `view-${viewName}`);
  });

  if (viewName === 'trade') {
    renderChart();
    const c = $('tv-chart-container');
    if (tv.chart && c && c.clientWidth > 50) tv.chart.resize(c.clientWidth, c.clientHeight || 335);
  }
  if (viewName === 'etfs') {
    Promise.all([loadEtfs(), loadActiveEtfChart(state.activeEtfSymbol), loadPortfolio()]).then(() => {
      const c = $('etf-tv-chart-container');
      if (etfTv.chart && c && c.clientWidth > 50) etfTv.chart.resize(c.clientWidth, c.clientHeight || 340);
    });
  }
  if (viewName === 'bonds') {
    Promise.all([loadCentralBankAndBonds(true), loadPortfolio()]);
  }
  if (viewName === 'central-bank') {
    Promise.all([
      loadCentralBankAndBonds(true),
      canAccessCentralBank()
        ? api('/api/sim/admin/monetary-history?limit=180')
            .then((r) => {
              state.monetaryHistory = r.history || [];
            })
            .catch(() => {})
        : Promise.resolve(),
      isAdmin() ? loadTeacherData() : Promise.resolve()
    ]);
  }
  if (viewName === 'dossiers') renderDossierCatalog(state.activeSymbol);
  if (viewName === 'interconnections') renderInterconnectionMap();
  if (viewName === 'portfolio') Promise.all([loadPortfolio(), loadLeaderboard()]);
  if (viewName === 'teacher') loadTeacherData();
}

async function selectSymbol(symbol, jumpToTrade = false) {
  state.activeSymbol = symbol;
  state.mapFocusSymbol = symbol;
  state.chartNeedsFit = true;
  $('order-price').dataset.symbol = '';
  if ($('order-tp-price')) $('order-tp-price').value = '';
  if ($('order-sl-price')) $('order-sl-price').value = '';
  if (jumpToTrade && state.activeView !== 'trade') {
    switchView('trade');
  }
  renderWatchlist();
  await loadActiveAsset();
}

async function refreshAll() {
  await Promise.all([
    loadOverview(),
    loadActiveAsset(),
    loadPortfolio(),
    loadEtfs(),
    loadEvents(),
    loadInterconnections(),
    loadLeaderboard(),
    loadTeacherData(),
    loadCentralBankAndBonds(false)
  ]);
}

function connectSSE() {
  const statusEl = $('sse-status');
  const labelEl = statusEl.querySelector('.sse-label');
  const es = new EventSource('/api/sim/stream');

  es.addEventListener('connected', (ev) => {
    try {
      const info = JSON.parse(ev.data);
      if (info.uiVersion && info.uiVersion !== UI_VERSION) {
        window.location.reload();
        return;
      }
    } catch {
      // ignore
    }
    statusEl.classList.add('connected');
    labelEl.textContent = 'LIVE';
  });

  const handleUpdate = async () => {
    await Promise.all([loadOverview(), loadActiveAsset(), loadPortfolio(), loadEvents()]);
    if (state.activeView === 'etfs') await Promise.all([loadEtfs(), loadActiveEtfChart(state.activeEtfSymbol)]);
    if (state.activeView === 'teacher') await loadTeacherData();
    if (state.activeView === 'portfolio') await loadLeaderboard();
  };

  es.addEventListener('trade', handleUpdate);
  es.addEventListener('book', handleUpdate);
  es.addEventListener('tick', async () => {
    await handleUpdate();
  });
  es.addEventListener('news', async (ev) => {
    const data = JSON.parse(ev.data);
    $('latest-headline').textContent = data.headline;
    showToast(data.headline, 'news');
    await handleUpdate();
  });
  es.addEventListener('contagion', async (ev) => {
    const data = JSON.parse(ev.data);
    await handleUpdate();
  });
  es.addEventListener('central_bank', async (ev) => {
    const data = JSON.parse(ev.data);
    if (data.event?.headline) {
      $('latest-headline').textContent = data.event.headline;
      showToast(data.event.headline, 'news');
    }
    await Promise.all([loadCentralBankAndBonds(false), loadPortfolio(), loadEvents()]);
  });
  es.addEventListener('bonds', async () => {
    await Promise.all([loadCentralBankAndBonds(false), loadPortfolio()]);
  });
  es.addEventListener('margin', async (ev) => {
    const data = JSON.parse(ev.data);
    if (data.action === 'LIQUIDATED' && data.accountId === state.activeAccountId) {
      showToast(
        `Liquidated ${data.position.side} ${data.position.leverage}x ${data.position.symbol} @ ${fmtDelta(data.position.closePrice, 2)}`,
        'error'
      );
    } else if (data.action === 'CLOSED_TP' && data.accountId === state.activeAccountId) {
      showToast(
        `Take-Profit hit: ${data.position.side} ${data.position.symbol} closed @ ${fmtDelta(data.position.closePrice, 2)}`,
        'success'
      );
    } else if (data.action === 'CLOSED_SL' && data.accountId === state.activeAccountId) {
      showToast(
        `Stop-Loss hit: ${data.position.side} ${data.position.symbol} closed @ ${fmtDelta(data.position.closePrice, 2)}`,
        'info'
      );
    }
    await Promise.all([loadPortfolio(), loadOverview(), loadActiveAsset()]);
  });
  es.addEventListener('bracket', async (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.action === 'TRIGGERED_SL' && data.accountId === state.activeAccountId && data.bracket) {
        showToast(
          `Spot Stop-Loss executed: ${data.bracket.symbol} @ ${fmtDelta(data.bracket.triggerPrice, 2)}`,
          'info'
        );
      } else if (data.action === 'FILLED_TP' && data.accountId === state.activeAccountId && data.bracket) {
        showToast(
          `Limit Sell Take-Profit filled on ${data.bracket.symbol} — Stop-Loss disarmed`,
          'success'
        );
      }
    } catch {
      // ignore
    }
    await Promise.all([loadPortfolio(), loadOverview(), loadActiveAsset()]);
  });
  es.addEventListener('market_hours', async (ev) => {
    try {
      state.marketHours = JSON.parse(ev.data);
      renderMarketSessionUi();
      if (state.activeView === 'teacher') await loadTeacherData();
    } catch {
      // ignore
    }
  });
  es.addEventListener('backorder_queue', async () => {
    await Promise.all([loadOverview(), loadPortfolio()]);
    if (state.activeView === 'teacher') await loadTeacherData();
  });
  es.addEventListener('index', async () => {
    await Promise.all([loadEtfs(), loadOverview(), loadPortfolio()]);
  });
  es.addEventListener('transfer', async () => {
    await Promise.all([loadPortfolio(), loadEvents()]);
  });
  es.addEventListener('reset', async () => {
    showToast('Exchange simulation reset to initial state.', 'info');
    await refreshAll();
  });

  es.onerror = () => {
    statusEl.classList.remove('connected');
    labelEl.textContent = 'Reconnecting...';
  };
}

function triggerCsvDownload(url, label) {
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  document.body.appendChild(link);
  link.click();
  link.remove();
  showToast(`Exporting ${label} pricing data (.csv) for Google Sheets`, 'info');
}

function bindEvents() {
  document.querySelectorAll('.nav-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchView(tab.dataset.view));
  });

  $('account-select').addEventListener('change', async (e) => {
    state.activeAccountId = e.target.value;
    await loadPortfolio();
    renderActivityTab();
  });

  $('watchlist-search').addEventListener('input', renderWatchlist);
  $('watchlist-sector').addEventListener('change', renderWatchlist);

  $('dossier-search').addEventListener('input', () => renderDossierCatalog(state.activeSymbol));
  $('dossier-category').addEventListener('change', () => renderDossierCatalog(state.activeSymbol));

  $('map-focus-select').addEventListener('change', (e) => {
    state.mapFocusSymbol = e.target.value;
    renderInterconnectionMap();
  });

  $('btn-open-dossier').addEventListener('click', () => {
    switchView('dossiers');
    renderDossierCatalog(state.activeSymbol);
  });

  $('btn-open-map').addEventListener('click', () => {
    state.mapFocusSymbol = state.activeSymbol;
    $('map-focus-select').value = state.activeSymbol;
    switchView('interconnections');
  });

  document.querySelectorAll('.chart-intervals:not(.etf-chart-intervals) .btn-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.chartInterval = btn.dataset.interval;
      state.chartNeedsFit = true;
      document.querySelectorAll('.chart-intervals:not(.etf-chart-intervals) .btn-chip').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      renderChart();
    });
  });

  document.querySelectorAll('.chart-ranges:not(.etf-chart-ranges) .btn-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyChartZoomPreset(btn.dataset.range);
    });
  });

  $('btn-zoom-in')?.addEventListener('click', () => zoomChartBy(0.7));
  $('btn-zoom-out')?.addEventListener('click', () => zoomChartBy(1.4));
  $('btn-zoom-fit')?.addEventListener('click', () => applyChartZoomPreset('ALL'));
  $('btn-export-csv')?.addEventListener('click', () => {
    triggerCsvDownload(
      `/api/sim/asset/${encodeURIComponent(state.activeSymbol)}/csv?interval=${encodeURIComponent(state.chartInterval)}`,
      `${state.activeSymbol} (${state.chartInterval})`
    );
  });
  $('btn-export-all-csv')?.addEventListener('click', () => {
    triggerCsvDownload(
      `/api/sim/export/all.csv?interval=${encodeURIComponent(state.chartInterval)}`,
      `All 24 Assets (${state.chartInterval})`
    );
  });

  document.querySelectorAll('.sma-toggles:not(.etf-sma-toggles) .sma-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const period = Number(btn.dataset.sma);
      state.smaOverlays[period] = !state.smaOverlays[period];
      btn.classList.toggle('active', state.smaOverlays[period]);
      if (tv.smaSeries[period]) {
        tv.smaSeries[period].applyOptions({ visible: Boolean(state.smaOverlays[period]) });
      }
      renderChartLegend(null);
    });
  });

  document.querySelectorAll('.sma-toggles:not(.etf-sma-toggles) .bb-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const period = Number(btn.dataset.bb);
      state.bbOverlays[period] = !state.bbOverlays[period];
      btn.classList.toggle('active', state.bbOverlays[period]);
      if (tv.bbSeries[period]) {
        tv.bbSeries[period].upper.applyOptions({ visible: Boolean(state.bbOverlays[period]) });
        tv.bbSeries[period].lower.applyOptions({ visible: Boolean(state.bbOverlays[period]) });
      }
      renderChartLegend(null);
    });
  });

  // ETF Interactive Chart Controls
  document.querySelectorAll('.etf-chart-intervals .btn-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.etfChartInterval = btn.dataset.etfInterval;
      state.etfChartNeedsFit = true;
      document.querySelectorAll('.etf-chart-intervals .btn-chip').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      renderEtfChartHeader();
      renderEtfChart();
    });
  });

  document.querySelectorAll('.etf-chart-ranges .btn-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyEtfChartZoomPreset(btn.dataset.etfRange);
    });
  });

  $('btn-etf-zoom-in')?.addEventListener('click', () => zoomEtfChartBy(0.7));
  $('btn-etf-zoom-out')?.addEventListener('click', () => zoomEtfChartBy(1.4));
  $('btn-etf-zoom-fit')?.addEventListener('click', () => applyEtfChartZoomPreset('ALL'));
  $('btn-etf-export-csv')?.addEventListener('click', () => {
    triggerCsvDownload(
      `/api/sim/etfs/${encodeURIComponent(state.activeEtfSymbol)}/csv?interval=${encodeURIComponent(state.etfChartInterval)}`,
      `${state.activeEtfSymbol} (${state.etfChartInterval})`
    );
  });

  document.querySelectorAll('.etf-sma-toggles .sma-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const period = Number(btn.dataset.etfSma);
      state.etfSmaOverlays[period] = !state.etfSmaOverlays[period];
      btn.classList.toggle('active', state.etfSmaOverlays[period]);
      if (etfTv.smaSeries[period]) {
        etfTv.smaSeries[period].applyOptions({ visible: Boolean(state.etfSmaOverlays[period]) });
      }
      renderEtfChartLegend(null);
    });
  });

  document.querySelectorAll('.etf-sma-toggles .bb-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const period = Number(btn.dataset.etfBb);
      state.etfBbOverlays[period] = !state.etfBbOverlays[period];
      btn.classList.toggle('active', state.etfBbOverlays[period]);
      if (etfTv.bbSeries[period]) {
        etfTv.bbSeries[period].upper.applyOptions({ visible: Boolean(state.etfBbOverlays[period]) });
        etfTv.bbSeries[period].lower.applyOptions({ visible: Boolean(state.etfBbOverlays[period]) });
      }
      renderEtfChartLegend(null);
    });
  });

  $('btn-buy-index')?.addEventListener('click', async () => {
    try {
      const amountDelta = Number($('index-buy-amount').value);
      const res = await api('/api/sim/index/buy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountDelta })
      });
      if (res.queued) {
        showToast(res.message, 'info');
      } else {
        showToast(`Invested ${fmtDelta(res.amountDelta, 2)} in 0XAI (${res.shares} units @ ${fmtDelta(res.index.indexValue, 2)})`, 'success');
      }
      await Promise.all([loadPortfolio(), loadCentralBankAndBonds(false), loadOverview()]);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btn-sell-index-all')?.addEventListener('click', async () => {
    try {
      const shares = Number(state.portfolio?.indexFund?.shares || 0);
      if (shares <= 0) {
        showToast('No 0XAI Index Fund units to redeem.', 'info');
        return;
      }
      const res = await api('/api/sim/index/sell', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shares })
      });
      if (res.queued) {
        showToast(res.message, 'info');
      } else {
        showToast(`Redeemed ${res.shares} 0XAI units for ${fmtDelta(res.proceedsDelta, 2)}`, 'success');
      }
      await Promise.all([loadPortfolio(), loadCentralBankAndBonds(false), loadOverview()]);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.querySelectorAll('.sub-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.activeSubTab = tab.dataset.subtab;
      document.querySelectorAll('.sub-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      renderActivityTab();
    });
  });

  document.querySelectorAll('[data-trade-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tradeMode = btn.dataset.tradeMode;
      state.marginLeverage = state.tradeMode === 'SHORT' ? 1 : 2;
      syncTradeModeUi();
    });
  });

  document.querySelectorAll('.side-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.orderSide = btn.dataset.side;
      document.querySelectorAll('.side-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      syncBracketInputsUi();
      updateTicketButtonText();
      syncTicketAvailable();
    });
  });

  document.querySelectorAll('.type-toggle .btn-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.orderType = btn.dataset.type;
      document.querySelectorAll('.type-toggle .btn-chip').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      $('price-input-group').classList.toggle('hidden', state.orderType === 'MARKET');
      $('order-price').required = state.orderType === 'LIMIT';
      syncBracketInputsUi();
      recalcTicketTotal();
    });
  });

  document.querySelectorAll('.quick-pcts .btn-mini').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.dossier) return;
      const pct = Number(btn.dataset.pct);
      const dec = stepDecimals(state.dossier.asset.pricePrecision);
      const val = (state.dossier.market.currentPrice * (1 + pct / 100)).toFixed(dec);
      $('order-price').value = val;
      recalcTicketTotal();
    });
  });

  $('order-price').addEventListener('input', recalcTicketTotal);
  $('order-qty').addEventListener('input', recalcTicketTotal);

  $('order-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const rawTp = $('order-tp-price')?.value;
      const rawSl = $('order-sl-price')?.value;
      const takeProfitPrice = rawTp !== undefined && rawTp !== '' ? Number(rawTp) : undefined;
      const stopLossPrice = rawSl !== undefined && rawSl !== '' ? Number(rawSl) : undefined;

      if (state.tradeMode === 'MARGIN_LONG' || state.tradeMode === 'SHORT') {
        const res = await api('/api/sim/margin/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            symbol: state.activeSymbol,
            side: state.tradeMode === 'MARGIN_LONG' ? 'LONG' : 'SHORT',
            leverage: state.marginLeverage,
            quantity: Number($('order-qty').value),
            takeProfitPrice,
            stopLossPrice
          })
        });
        if (res.queued) {
          showToast(res.message, 'info');
        } else {
          const p = res.position;
          const exitInfo = [
            p.takeProfitPrice ? `TP ${fmtDelta(p.takeProfitPrice, 2)}` : null,
            p.stopLossPrice ? `SL ${fmtDelta(p.stopLossPrice, 2)}` : null
          ]
            .filter(Boolean)
            .join(', ');
          showToast(
            `Opened ${p.side} ${p.leverage}x ${p.symbol} @ ${fmtDelta(p.entryPrice, 2)} (Liq: ${fmtDelta(p.liquidationPrice, 2)}${exitInfo ? ` | ${exitInfo}` : ''})`,
            'success'
          );
        }
        if ($('order-tp-price')) $('order-tp-price').value = '';
        if ($('order-sl-price')) $('order-sl-price').value = '';
        await Promise.all([loadOverview(), loadActiveAsset(), loadPortfolio(), loadEvents()]);
        return;
      }

      const payload = {
        symbol: state.activeSymbol,
        side: state.orderSide,
        type: state.orderType,
        quantity: Number($('order-qty').value),
        price: state.orderType === 'LIMIT' ? Number($('order-price').value) : undefined,
        takeProfitPrice: state.orderSide === 'BUY' ? takeProfitPrice : undefined,
        stopLossPrice: state.orderSide === 'BUY' || state.orderType === 'LIMIT' ? stopLossPrice : undefined
      };
      const res = await api('/api/v3/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.queued) {
        showToast(res.message, 'info');
      } else {
        const exitTags = [
          payload.takeProfitPrice ? `Limit Sell ${fmtDelta(payload.takeProfitPrice, 2)}` : null,
          payload.stopLossPrice ? `SL ${fmtDelta(payload.stopLossPrice, 2)}` : null
        ]
          .filter(Boolean)
          .join(' · ');
        const fillMsg =
          res.fills && res.fills.length > 0
            ? `Executed ${res.executedQty} ${state.activeSymbol}${exitTags ? ` (${exitTags})` : ''}`
            : `Placed ${res.side} limit order @ ${fmtDelta(res.price, 2)}${exitTags ? ` (${exitTags})` : ''}`;
        showToast(fillMsg, 'success');
      }
      if ($('order-tp-price')) $('order-tp-price').value = '';
      if ($('order-sl-price')) $('order-sl-price').value = '';
      await Promise.all([loadOverview(), loadActiveAsset(), loadPortfolio(), loadEvents()]);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Student Modal (Admin provision)
  $('btn-new-student')?.addEventListener('click', () => $('student-modal').classList.remove('hidden'));
  $('btn-close-modal')?.addEventListener('click', () => $('student-modal').classList.add('hidden'));
  $('modal-student-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const created = await api('/api/sim/admin/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: $('modal-stu-id').value,
          displayName: $('modal-stu-name').value,
          password: $('modal-stu-password').value
        })
      });
      state.activeAccountId = created.account.id;
      await loadAccounts();
      await loadPortfolio();
      $('student-modal').classList.add('hidden');
      $('modal-student-form').reset();
      showToast(`Provisioned ${created.account.displayName} (#${created.account.accountNumber}) with Δ100,000.00!`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Portfolio Pending Orders Cancel All
  $('btn-port-cancel-all')?.addEventListener('click', async () => {
    const btn = $('btn-port-cancel-all');
    try {
      btn.disabled = true;
      await cancelAllUserOrders();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      renderPortfolioView();
    }
  });

  // Portfolio P2P Transfer (Normal & Admin users: typed username or 6-digit account #)
  $('btn-copy-acct-num')?.addEventListener('click', () => {
    const num = $('port-account-number')?.textContent || '';
    if (num && num !== '—' && navigator.clipboard) {
      navigator.clipboard.writeText(num).catch(() => {});
      showToast(`Copied 6-digit account number #${num}`, 'info');
    }
  });

  $('p2p-transfer-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/sim/transfers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toIdentifier: $('p2p-recipient-input').value.trim(),
          amountDelta: Number($('p2p-amount-input').value),
          memo: $('p2p-memo-input').value.trim()
        })
      });
      $('p2p-transfer-form').reset();
      showToast(
        `Transferred ${fmtDelta(res.transfer.amountDelta, 2)} to ${res.recipient.displayName} (#${res.recipient.accountNumber})`,
        'success'
      );
      await Promise.all([loadPortfolio(), loadLeaderboard(), loadEvents()]);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Admin Fund Transfer (Dropdown selector)
  $('admin-transfer-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/sim/admin/transfers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fromAccountId: $('admin-transfer-from').value,
          toIdentifier: $('admin-transfer-to').value,
          amountDelta: Number($('admin-transfer-amount').value),
          memo: $('admin-transfer-memo').value.trim() || 'Admin Transfer'
        })
      });
      $('admin-transfer-form').reset();
      showToast(
        `Admin transfer executed: ${fmtDelta(res.transfer.amountDelta, 2)} -> ${res.recipient.displayName} (#${res.recipient.accountNumber})`,
        'success'
      );
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Admin Database Backups
  const runManualBackup = async () => {
    const btnTop = $('btn-admin-init-backup');
    const btnPanel = $('btn-backup-now');
    const reasonEl = $('backup-reason-input');
    const reason = (reasonEl?.value || '').trim() || 'manual';
    if (btnTop) btnTop.disabled = true;
    if (btnPanel) btnPanel.disabled = true;
    try {
      const res = await api('/api/sim/admin/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason })
      });
      if (reasonEl) reasonEl.value = '';
      state.backups = res.backups || [];
      renderTeacherView();
      showToast(`Backup initialized (${res.backup.securitiesCount || 24} security prices recorded): ${res.backup.filename}`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btnTop) btnTop.disabled = false;
      if (btnPanel) btnPanel.disabled = false;
    }
  };
  $('btn-backup-now')?.addEventListener('click', runManualBackup);
  $('btn-admin-init-backup')?.addEventListener('click', runManualBackup);

  // DeepSeek API Key Dialog (Admin)
  const closeDeepSeekModal = () => $('deepseek-modal')?.classList.add('hidden');
  $('btn-open-deepseek-modal')?.addEventListener('click', async () => {
    $('deepseek-modal')?.classList.remove('hidden');
    try {
      const cfg = await api('/api/sim/admin/deepseek');
      $('deepseek-model-select').value = cfg.model || 'deepseek-v4-pro';
      $('deepseek-key-status').textContent = cfg.hasApiKey
        ? `Active Key: ${cfg.maskedApiKey} · Model: ${cfg.model}`
        : 'No DeepSeek API key configured yet.';
      $('deepseek-key-input').value = '';
    } catch (err) {
      $('deepseek-key-status').textContent = `Unable to load current key status: ${err.message}`;
    }
  });
  $('btn-close-deepseek-modal')?.addEventListener('click', closeDeepSeekModal);
  $('btn-cancel-deepseek-modal')?.addEventListener('click', closeDeepSeekModal);
  $('deepseek-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const apiKey = $('deepseek-key-input').value.trim();
      const model = $('deepseek-model-select').value;
      const res = await api('/api/sim/admin/deepseek', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, ...(apiKey ? { apiKey } : {}) })
      });
      closeDeepSeekModal();
      showToast(
        `Saved DeepSeek settings (Model: ${res.model}${res.syncedToNews ? ' · synced to 0xNews' : ''})`,
        'success'
      );
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Interactive Welcome Tour with SVG Arrows
  $('btn-welcome-tour')?.addEventListener('click', () => startWelcomeTour(0));
  $('btn-tour-close')?.addEventListener('click', closeWelcomeTour);
  $('btn-tour-prev')?.addEventListener('click', () => {
    if (state.tourIndex > 0) renderTourStep(state.tourIndex - 1);
  });
  $('btn-tour-next')?.addEventListener('click', () => {
    if (state.tourIndex < WELCOME_TOUR_STEPS.length - 1) {
      renderTourStep(state.tourIndex + 1);
    } else {
      closeWelcomeTour();
    }
  });
  window.addEventListener('resize', () => {
    if (!$('welcome-tour-overlay')?.classList.contains('hidden')) {
      positionTourStep(state.tourIndex);
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('welcome-tour-overlay')?.classList.contains('hidden')) {
      closeWelcomeTour();
    }
  });

  // Sign In, Invite Self-Registration & Logout handlers
  const setLandingMode = (mode) => {
    const isReg = mode === 'register';
    $('landing-login-form')?.classList.toggle('hidden', isReg);
    $('landing-register-form')?.classList.toggle('hidden', !isReg);
    if ($('landing-auth-title')) $('landing-auth-title').textContent = isReg ? 'Create Trader Account' : 'Trader Sign In';
    if ($('landing-auth-badge')) $('landing-auth-badge').textContent = isReg ? 'Invite Code Required' : 'Invite-Code Registration';
    $('login-error')?.classList.add('hidden');
    $('register-error')?.classList.add('hidden');
  };

  $('btn-landing-signup')?.addEventListener('click', () => setLandingMode('register'));
  $('btn-landing-back-signin')?.addEventListener('click', () => setLandingMode('signin'));

  $('landing-register-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('register-error');
    errEl?.classList.add('hidden');
    try {
      const res = await fetch('/api/sim/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inviteCode: $('reg-invite-code').value.trim(),
          username: $('reg-username').value.trim(),
          displayName: $('reg-display-name').value.trim() || null,
          password: $('reg-password').value
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setSessionAuth(data.token, data.account);
      $('landing-register-form').reset();
      setLandingMode('signin');
      showAppShell();
      await bootstrapAuthenticatedSession();
      showToast(`Account created! Signed in as ${data.account.displayName} (#${data.account.accountNumber})`, 'success');
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    }
  });

  $('admin-invite-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const code = $('invite-code-input')?.value.trim() || null;
      const label = $('invite-label-input')?.value.trim() || '';
      const maxUsesVal = $('invite-max-uses')?.value;
      const expiresVal = $('invite-expires-hours')?.value;
      const res = await api('/api/sim/admin/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(code ? { code } : {}),
          label,
          maxUses: maxUsesVal === '' ? 1 : Number(maxUsesVal),
          ...(expiresVal ? { expiresInHours: Number(expiresVal) } : {})
        })
      });
      $('admin-invite-form').reset();
      if ($('invite-max-uses')) $('invite-max-uses').value = '1';
      state.invites = res.invites || [];
      renderTeacherView();
      showToast(`Created invite code ${res.invite.code}`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('landing-login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('login-error');
    errEl?.classList.add('hidden');
    try {
      const res = await fetch('/api/sim/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: $('login-username').value.trim(),
          password: $('login-password').value
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setSessionAuth(data.token, data.account);
      $('landing-login-form').reset();
      showAppShell();
      await bootstrapAuthenticatedSession();
      showToast(`Signed in as ${data.account.displayName} (#${data.account.accountNumber})`, 'success');
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    }
  });

  $('btn-logout')?.addEventListener('click', async () => {
    try {
      if (state.authToken) {
        await fetch('/api/sim/auth/logout', {
          method: 'POST',
          headers: { 'X-Session-Token': state.authToken }
        }).catch(() => {});
      }
    } finally {
      setSessionAuth(null, null);
      closeWelcomeTour();
      showLandingScreen();
    }
  });

  // Market & News Operating Hours Controls (Admin)
  document.querySelectorAll('[data-operating-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const mode = btn.dataset.operatingMode;
        const res = await api('/api/sim/market-hours', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode })
        });
        state.marketHours = res;
        state.backOrderRecent = res.recentOrders || [];
        renderMarketSessionUi();
        renderTeacherView();
        showToast(
          mode === 'MARKET_HOURS_MF'
            ? 'Operating hours set to Mon–Fri 7:45 AM–2:45 PM EST (7:00–7:45 AM pre-open FIFO batch)'
            : 'Operating hours set to 24/7 Continuous (markets & news never stop)',
          'info'
        );
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  $('btn-mh-drain-now')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/sim/market-hours/drain-now', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      showToast(`Processed ${res.executedCount} queued back-orders in FIFO order (${res.failedCount} failed).`, 'success');
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Central Bank Autopilot Controls (Admin)
  $('btn-cb-autopilot-toggle')?.addEventListener('click', async () => {
    try {
      const currentlyEnabled = Boolean(state.centralBank?.autopilot?.enabled);
      const res = await api('/api/sim/central-bank/autopilot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !currentlyEnabled })
      });
      state.centralBank = res.policy;
      renderTeacherView();
      showToast(`Central Bank Autopilot ${res.autopilot.enabled ? 'ENABLED' : 'DISABLED'} (${res.autopilot.mode})`, 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.querySelectorAll('[data-cb-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const mode = btn.dataset.cbMode;
        const res = await api('/api/sim/central-bank/autopilot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode })
        });
        state.centralBank = res.policy;
        renderTeacherView();
        showToast(`Central Bank Bot mode set to ${res.autopilot.mode}`, 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  $('btn-cb-autopilot-step')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/sim/central-bank/autopilot/step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      state.centralBank = res.policy;
      await Promise.all([loadOverview(), loadActiveAsset(), loadPortfolio(), loadCentralBankAndBonds(false), loadEvents()]);
      renderTeacherView();
      showToast(res.autopilot?.lastActionSummary || 'Policy step executed', 'news');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Teacher Controls
  document.querySelectorAll('[data-speed]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.schedule = await api('/api/sim/teacher/speed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ speedMultiplier: Number(btn.dataset.speed) })
      });
      renderTeacherView();
      await loadOverview();
      showToast(`Schedule speed set to ${btn.dataset.speed}x`, 'info');
    });
  });

  $('btn-toggle-pause').addEventListener('click', async () => {
    const nextPaused = !(state.schedule?.paused);
    state.schedule = await api('/api/sim/teacher/speed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: nextPaused })
    });
    renderTeacherView();
  });

  $('btn-tick-next').addEventListener('click', async () => {
    const res = await api('/api/sim/teacher/tick', { method: 'POST', body: '{}' });
    showToast(
      `Next tick ${res.symbol}: ${res.executedOrder.side} @ Δ${res.executedOrder.price} -> replaced @ Δ${res.replacementOrder.price}`,
      'info'
    );
    await refreshAll();
  });

  $('teacher-add-student-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const created = await api('/api/sim/admin/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: $('new-stu-id').value,
          displayName: $('new-stu-name').value,
          password: $('new-stu-password').value
        })
      });
      await loadAccounts();
      await loadLeaderboard();
      renderTeacherView();
      e.target.reset();
      showToast(`Created ${created.account.displayName} (#${created.account.accountNumber}) with Δ100,000.00`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btn-reset-exchange').addEventListener('click', async () => {
    const res = await api('/api/sim/teacher/reset', { method: 'POST' });
    if (Array.isArray(res?.backups)) {
      state.backups = res.backups;
    }
    showToast('Pre-reset security prices backed up, and exchange reset to initial +/-5% order books!', 'info');
    await refreshAll();
  });

  // Treasury Bonds & Central Bank View Listeners
  $('bond-series-select')?.addEventListener('change', (e) => {
    state.selectedBondSeries = e.target.value;
    renderBondsView();
  });
  $('bond-principal-input')?.addEventListener('input', updateBondPayoutPreview);
  document.querySelectorAll('.bond-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('bond-principal-input').value = btn.dataset.amount;
      updateBondPayoutPreview();
    });
  });
  $('bond-buy-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/sim/bonds/buy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seriesCode: $('bond-series-select').value,
          principalDelta: Number($('bond-principal-input').value)
        })
      });
      showToast(`Purchased ${fmtDelta(res.bond.principalDelta, 2)} of ${res.bond.seriesCode} @ ${res.bond.annualRatePct.toFixed(2)}% APY!`, 'success');
      await Promise.all([loadPortfolio(), loadEvents()]);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  $('btn-bonds-sync')?.addEventListener('click', async () => {
    await api('/api/sim/central-bank/sync', { method: 'POST', body: '{}' });
    await loadCentralBankAndBonds(false);
    showToast('Synchronized Treasury Bond yields with Central Bank.', 'info');
  });
  $('btn-bonds-fastforward')?.addEventListener('click', async () => {
    const res = await api('/api/sim/bonds/settle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: state.activeAccountId, advanceMs: 15 * 60 * 1000 })
    });
    showToast(`Fast-forwarded bonds +15m (${res.settledCount} matured & settled).`, 'info');
    await Promise.all([loadPortfolio(), loadEvents()]);
  });
  $('btn-cb-toggle-mode')?.addEventListener('click', () => {
    state.cbUseNative = !state.cbUseNative;
    renderCentralBankView();
  });

  window.addEventListener('resize', () => {
    if (state.activeView === 'trade') renderChart();
  });
}

// 1-second countdown refresh
setInterval(() => {
  if (state.activeView === 'trade') {
    renderWatchlist();
    if (state.dossier?.market?.nextTickAt) {
      $('active-countdown').textContent = fmtCountdown(Math.max(0, state.dossier.market.nextTickAt - Date.now()));
    }
  } else if (state.activeView === 'teacher' && state.schedule) {
    renderTeacherView();
  }
}, 1000);

// ---- Welcome Guided Walkthrough (with SVG Arrows) ----

const WELCOME_TOUR_STEPS = [
  {
    view: 'trade',
    selector: '.watchlist-panel',
    title: '1. Listed Securities Watchlist',
    desc: 'Browse all 24 markets across AI Equities, Digital Currencies (OHM, ZTA), and Energy/Compute Commodities (NRG, CMP). Click any row to load its chart and live book.'
  },
  {
    view: 'trade',
    selector: '.chart-panel',
    title: '2. Price Chart, SMAs & Bollinger Bands',
    desc: 'Inspect 15m or 1m candlesticks, toggle SMA20/50/100/200 and individual Bollinger Bands (BB), zoom history, or click Export CSV to download OHLCV data for analysis.'
  },
  {
    view: 'trade',
    selector: '.orderbook-panel',
    title: '3. Level 2 Order Book',
    desc: 'View live resting Bids and Asks quoted in constant Delta (Δ). Orders crossing the best opposing price execute immediately against the book.'
  },
  {
    view: 'trade',
    selector: '.ticket-panel',
    title: '4. Order Entry: Spot, Margin & Short',
    desc: 'Trade Spot (Limit/Market), open 2x–5x Margin Long positions, or open 1x–5x Short Sales. Leveraged tickets display live CPI-linked borrow APY and estimated liquidation prices.'
  },
  {
    view: 'trade',
    selector: '.activity-panel',
    title: '5. Trades, Positions & Order Management',
    desc: 'Track real-time executions, close or cover open margin/short positions, cancel resting limit orders or after-hours queued orders, and read live wire announcements.'
  },
  {
    view: 'trade',
    selector: '[data-view="etfs"]',
    title: '6. Collateralized Index & Sector ETFs',
    desc: 'Invest in 0XAI (the 20-company marketwide Composite Index ETF) or 5 related-security cluster ETFs. Share NAV equals live underlying component costs backed 1:1 in the ETF vault.'
  },
  {
    view: 'trade',
    selector: '[data-view="bonds"]',
    title: '7. Sovereign Treasury Bonds',
    desc: 'Lock in yields across 3M–10Y Treasury maturities issued in Δ. Mark-to-market values react dynamically to Central Bank interest rate changes.'
  },
  {
    view: 'trade',
    selector: '[data-view="central-bank"]',
    title: '8. Central Bank Transparency & Liquidity',
    desc: 'Monitor real-time benchmark rates, inflation, GDP, margin borrow rates, estimated total Δ in circulation, economy debt, and the 0XAI Index.'
  },
  {
    view: 'trade',
    selector: '[data-view="interconnections"]',
    title: '9. Sector Map & Company Profiles',
    desc: 'Explore supply-chain relationships and qualitative positive/inverse linkages across companies alongside full financial profiles—without revealing hidden market edge.'
  },
  {
    view: 'trade',
    selector: '[data-view="portfolio"]',
    title: '10. Portfolio, 6-Digit Account # & P2P Transfers',
    desc: 'Check your Net Asset Value, holdings, and unique 6-digit clearing account number, and send instant Delta (Δ) transfers to peers by typing their username or 6-digit account #.'
  }
];

function startWelcomeTour(idx = 0) {
  state.tourIndex = idx;
  $('welcome-tour-overlay')?.classList.remove('hidden');
  renderTourStep(idx);
}

function closeWelcomeTour() {
  $('welcome-tour-overlay')?.classList.add('hidden');
}

function renderTourStep(idx) {
  state.tourIndex = Math.max(0, Math.min(WELCOME_TOUR_STEPS.length - 1, idx));
  const step = WELCOME_TOUR_STEPS[state.tourIndex];
  if (step.view && state.activeView !== step.view) {
    switchView(step.view);
  }
  $('tour-step-counter').textContent = `Step ${state.tourIndex + 1} of ${WELCOME_TOUR_STEPS.length}`;
  $('tour-title').textContent = step.title;
  $('tour-desc').textContent = step.desc;
  $('btn-tour-prev').disabled = state.tourIndex === 0;
  $('btn-tour-next').textContent = state.tourIndex === WELCOME_TOUR_STEPS.length - 1 ? 'Finish Tour ✓' : 'Next →';
  requestAnimationFrame(() => positionTourStep(state.tourIndex));
}

function positionTourStep(idx) {
  const step = WELCOME_TOUR_STEPS[idx];
  const target = document.querySelector(step.selector);
  const hl = $('tour-highlight-box');
  const card = $('tour-card');
  const arrowPath = $('tour-arrow-path');
  if (!target || !hl || !card || !arrowPath) return;

  const r = target.getBoundingClientRect();
  const pad = 6;
  hl.style.left = `${Math.max(4, r.left - pad)}px`;
  hl.style.top = `${Math.max(4, r.top - pad)}px`;
  hl.style.width = `${Math.max(24, r.width + pad * 2)}px`;
  hl.style.height = `${Math.max(24, r.height + pad * 2)}px`;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const cardW = 340;
  const cardH = card.offsetHeight || 190;

  let cardX = r.right + 28;
  let cardY = r.top + r.height / 2 - cardH / 2;
  if (cardX + cardW > vw - 16) {
    cardX = r.left - cardW - 28;
  }
  if (cardX < 16) {
    cardX = Math.max(16, Math.min(vw - cardW - 16, r.left + r.width / 2 - cardW / 2));
    cardY = r.bottom + 26 + cardH < vh ? r.bottom + 26 : Math.max(16, r.top - cardH - 26);
  }
  cardY = Math.max(16, Math.min(vh - cardH - 16, cardY));
  card.style.left = `${cardX}px`;
  card.style.top = `${cardY}px`;

  // Draw curved SVG arrow from the nearest edge of the card to the center of the target edge
  const cr = card.getBoundingClientRect();
  const tx = r.left + r.width / 2;
  const ty = r.top + r.height / 2;
  let sx = cr.left + cr.width / 2;
  let sy = cr.top + cr.height / 2;
  let ex = tx;
  let ey = ty;

  if (cr.right < r.left) {
    sx = cr.right;
    sy = cr.top + cr.height / 2;
    ex = r.left - 8;
    ey = r.top + Math.min(r.height * 0.5, 48);
  } else if (cr.left > r.right) {
    sx = cr.left;
    sy = cr.top + cr.height / 2;
    ex = r.right + 8;
    ey = r.top + Math.min(r.height * 0.5, 48);
  } else if (cr.top > r.bottom) {
    sx = cr.left + cr.width / 2;
    sy = cr.top;
    ex = tx;
    ey = r.bottom + 8;
  } else {
    sx = cr.left + cr.width / 2;
    sy = cr.bottom;
    ex = tx;
    ey = r.top - 8;
  }

  const cx = (sx + ex) / 2;
  const cy = Math.min(sy, ey) - 18;
  arrowPath.setAttribute('d', `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`);
}

let sseStarted = false;
async function bootstrapAuthenticatedSession() {
  if (isAdmin()) {
    await loadAccounts();
  }
  await Promise.all([
    loadOverview(),
    loadActiveAsset(),
    loadPortfolio(),
    loadEtfs(),
    loadEvents(),
    loadInterconnections(),
    loadLeaderboard(),
    loadTeacherData(),
    loadCentralBankAndBonds(false)
  ]);
  if (!sseStarted) {
    sseStarted = true;
    connectSSE();
  }
}

async function init() {
  const newsLink = $('nav-news-link');
  if (newsLink) {
    newsLink.href = '/news/';
  }
  const urlParams = new URLSearchParams(window.location.search);
  const requestedSymbol = urlParams.get('symbol') || urlParams.get('search');
  if (requestedSymbol) {
    state.activeSymbol = requestedSymbol.trim().toUpperCase();
    state.mapFocusSymbol = state.activeSymbol;
  }
  bindEvents();

  if (state.authToken) {
    try {
      const me = await api('/api/sim/auth/me');
      if (me.authenticated && me.account) {
        setSessionAuth(state.authToken, me.account);
        showAppShell();
        await bootstrapAuthenticatedSession();
        return;
      }
    } catch {
      // Token invalid or expired; fall through to landing screen
    }
    setSessionAuth(null, null);
  }

  showLandingScreen();
}

init().catch((err) => {
  console.error(err);
  showToast(`Initialization failed: ${err.message}`, 'error');
});
