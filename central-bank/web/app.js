const urlParams = new URLSearchParams(window.location.search);
if (urlParams.get('embed') === '1') {
  document.body.classList.add('embed-mode');
}

const state = {
  activeTab: 'policy',
  selectedBps: 0,
  policy: null,
  history: [],
  supply: null,
  ledger: [],
  catalog: [],
  logs: [],
  oxnetStatus: null
};

const charts = {
  yieldCurve: null,
  macroTrends: null,
  dotPlot: null
};

const $ = (id) => document.getElementById(id);

function fmtNum(val, dec = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function showBannerToast(msg, variant = 'success') {
  const area = $('toast-area');
  const el = document.createElement('div');
  el.className = `alert alert-${variant} alert-dismissible mb-2`;
  el.role = 'alert';
  el.innerHTML = `
    <div class="d-flex justify-content-between align-items-center">
      <div>${msg}</div>
      <button type="button" class="btn-close" aria-label="Close"></button>
    </div>
  `;
  el.querySelector('.btn-close').addEventListener('click', () => el.remove());
  area.prepend(el);
  setTimeout(() => {
    if (el.parentNode) el.remove();
  }, 5500);
}

async function api(url, options = {}) {
  const targetUrl = url.startsWith('/') ? url.slice(1) : url;
  const res = await fetch(targetUrl, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---- Data Loaders ----

async function loadPolicyAndHistory() {
  const [policy, histData] = await Promise.all([
    api('/api/v1/policy/current'),
    api('/api/v1/policy/history?limit=60')
  ]);
  state.policy = policy;
  state.history = histData.history || [];
  renderPolicyDesk();
  renderPressDispatches();
}

async function loadTreasuryData() {
  const [supply, ledgerData, oxStatus] = await Promise.all([
    api('/api/v1/currency/supply'),
    api('/api/v1/bonds/ledger?limit=200'),
    api('/api/v1/integrations/oxnet/status')
  ]);
  state.supply = supply;
  state.ledger = ledgerData.bonds || [];
  state.oxnetStatus = oxStatus;
  renderTreasuryTab();
  renderOxnetBadge();
}

async function loadCatalogAndLogs() {
  const [catalog, logsData] = await Promise.all([
    state.catalog.length ? Promise.resolve({ events: state.catalog }) : api('/api/v1/events/catalog'),
    api('/api/v1/integrations/log?limit=40')
  ]);
  state.catalog = catalog.events || [];
  state.logs = logsData.logs || [];
  renderEventsCatalog();
  renderIntegrationLogs();
}

async function refreshAll() {
  await Promise.all([loadPolicyAndHistory(), loadTreasuryData(), loadCatalogAndLogs()]);
}

// ---- Renderers ----

function renderOxnetBadge() {
  const dot = $('nav-oxnet-dot');
  const txt = $('nav-oxnet-text');
  const connected = state.supply?.oxnetConnected && state.oxnetStatus?.lastPullResult?.ok !== false;
  dot.classList.remove('connected', 'offline');
  if (connected) {
    dot.classList.add('connected');
    txt.textContent = '0xNet Linked';
  } else {
    dot.classList.add('offline');
    txt.textContent = '0xNet Standby';
  }
  if (state.oxnetStatus?.oxnetUrl) {
    $('btn-open-oxnet').href = state.oxnetStatus.oxnetUrl;
  }
}

function renderPolicyDesk() {
  const p = state.policy;
  if (!p) return;
  const s = p.economicState;

  $('nav-calendar-text').textContent = `Year ${p.calendar.year} · Month ${p.calendar.month} (Q${p.calendar.quarter})`;
  $('nav-policy-rate').textContent = `${p.policyRate.toFixed(2)}%`;
  $('header-chair-badge').textContent = `Governor: ${p.chairName}`;
  $('header-econ-badge').textContent = s.central_bank_name || p.economyType;
  $('header-rev-badge').textContent = `Rev #${p.revision}`;
  $('cadence-badge').textContent = `Month ${p.calendar.monthInQuarter} of Q${p.calendar.quarter}`;

  // Alerts
  const alertsHtml = [];
  if (s.credibility_warning) {
    alertsHtml.push(`
      <div class="alert alert-danger mb-2">
        <strong><i class="ti ti-alert-octagon me-1"></i>Market Credibility Shock:</strong> ${s.credibility_warning}
      </div>
    `);
  }
  if (s.active_events && s.active_events.length > 0) {
    for (const ev of s.active_events) {
      const cls = ev.polarity === 'Negative' ? 'alert-warning' : 'alert-success';
      alertsHtml.push(`
        <div class="alert ${cls} mb-2 d-flex justify-content-between align-items-center">
          <div>
            <span class="badge ${ev.polarity === 'Negative' ? 'bg-danger-lt' : 'bg-success-lt'} me-2">${ev.id} · ${ev.category}</span>
            <strong>${ev.name}</strong> — ${ev.summary}
          </div>
          <span class="badge bg-secondary-lt ms-2">${ev.duration_remaining} mo left</span>
        </div>
      `);
    }
  }
  $('policy-alerts').innerHTML = alertsHtml.join('');

  // 6 KPI cards
  $('kpi-policy-rate').textContent = `${s.interest_rate.toFixed(2)}%`;
  $('kpi-taylor-rate').textContent = `${p.taylorRule.toFixed(2)}%`;
  $('control-taylor-hint').textContent = `${p.taylorRule.toFixed(2)}%`;

  const cpiEl = $('kpi-cpi');
  cpiEl.textContent = `${s.inflation_cpi.toFixed(2)}%`;
  cpiEl.className = `h1 mb-1 font-mono ${s.inflation_cpi > 4.0 ? 'text-danger' : s.inflation_cpi <= 2.4 ? 'text-success' : 'text-warning'}`;
  $('kpi-cpi-flex').textContent = `Flex: ${(s.flexible_cpi ?? s.inflation_cpi).toFixed(1)}%`;
  $('kpi-cpi-sticky').textContent = `Core: ${(s.sticky_cpi ?? s.core_inflation).toFixed(1)}%`;

  const gdpEl = $('kpi-gdp');
  gdpEl.textContent = `${s.gdp_growth >= 0 ? '+' : ''}${s.gdp_growth.toFixed(2)}%`;
  gdpEl.className = `h1 mb-1 font-mono ${s.gdp_growth < 0 ? 'text-danger' : 'text-success'}`;

  const unempEl = $('kpi-unemployment');
  unempEl.textContent = `${s.unemployment_rate.toFixed(2)}%`;
  unempEl.className = `h1 mb-1 font-mono ${s.unemployment_rate > 5.5 ? 'text-danger' : ''}`;

  const syncedIdx = state.supply?.aiIndex || null;
  const syncedIndexVal = syncedIdx?.indexValue ?? state.supply?.telemetry?.exchangeIndex ?? null;
  if (syncedIndexVal !== null && syncedIndexVal !== undefined) {
    $('kpi-stock').textContent = `Δ${fmtNum(syncedIndexVal, 2)}`;
    const chgEl = $('kpi-stock-chg');
    if (chgEl && syncedIdx) {
      const sign = syncedIdx.changePct >= 0 ? '+' : '';
      chgEl.textContent = `0XAI ${sign}${syncedIdx.changePct.toFixed(2)}%`;
      chgEl.className = syncedIdx.changePct >= 0 ? 'text-success fw-bold' : 'text-danger fw-bold';
    }
  } else {
    $('kpi-stock').textContent = `Δ${fmtNum(s.stock_market_index, 0)}`;
  }
  const syncedBorrow = state.supply?.borrowRates?.longBorrowRatePct;
  $('kpi-lending').textContent = `${Number(syncedBorrow ?? s.bank_lending_rate).toFixed(2)}%`;

  const spread = s.bond_yield_10y - s.bond_yield_2y;
  const inverted = spread < 0;
  $('kpi-10y').textContent = `${s.bond_yield_10y.toFixed(2)}%`;
  $('kpi-2y').textContent = `2Y: ${s.bond_yield_2y.toFixed(2)}%`;
  $('kpi-spread').textContent = `${spread >= 0 ? '+' : ''}${spread.toFixed(2)}%`;
  const curveBadge = $('kpi-curve-badge');
  curveBadge.textContent = inverted ? 'Inverted' : 'Normal';
  curveBadge.className = `badge ${inverted ? 'bg-danger-lt' : 'bg-success-lt'}`;

  const ycBadge = $('yield-curve-status-badge');
  ycBadge.textContent = inverted ? `2s10s Inverted (${spread.toFixed(2)}%)` : `Normal (+${spread.toFixed(2)}%)`;
  ycBadge.className = `badge ms-auto ${inverted ? 'bg-danger-lt' : 'bg-success-lt'}`;

  // Sync Target Rate input to current rate + selectedBps
  syncTargetInputFromBps();

  // Correlated 0xNet Bond Offerings Preview
  $('policy-bond-preview-tbody').innerHTML = (p.bondOfferings || [])
    .map(
      (b) => `
      <tr>
        <td><strong>${b.seriesCode}</strong><div class="text-secondary small">${b.seriesName}</div></td>
        <td class="font-mono">${b.tenorLabel}</td>
        <td class="font-mono fw-bold text-warning">${b.annualRatePct.toFixed(2)}%</td>
        <td class="font-mono">${b.spreadVsPolicyBps >= 0 ? '+' : ''}${b.spreadVsPolicyBps} bps</td>
      </tr>
    `
    )
    .join('');

  // MPC Voting Table
  const vote = p.lastMpcVote;
  if (vote) {
    $('mpc-consensus-subtitle').textContent = vote.consensus_summary;
    $('mpc-tally-badge').textContent = vote.tally_label;
    $('mpc-votes-tbody').innerHTML = vote.member_votes
      .map((m) => {
        const voteBadge =
          m.vote === 'AYE'
            ? '<span class="badge bg-success-lt">AYE</span>'
            : m.vote === 'DISSENT_HAWK'
              ? '<span class="badge bg-danger-lt">HAWK DISSENT</span>'
              : '<span class="badge bg-info-lt">DOVE DISSENT</span>';
        return `
          <tr>
            <td><strong>${m.name}</strong><div class="text-secondary small">${m.rationale}</div></td>
            <td><span class="badge bg-secondary-lt">${m.role}</span></td>
            <td class="font-mono">${m.preferred_rate.toFixed(2)}%</td>
            <td>${voteBadge}</td>
          </tr>
        `;
      })
      .join('');
  } else {
    $('mpc-consensus-subtitle').textContent = 'Enact a rate decision to record the 9-member MPC roll-call';
    $('mpc-tally-badge').textContent = 'Pending Vote';
    $('mpc-votes-tbody').innerHTML = '<tr><td colspan="4" class="text-secondary text-center py-3">No MPC rate vote recorded yet.</td></tr>';
  }

  // Balance Sheet & FX Desk
  $('inst-bs-size').textContent = `Δ${(s.balance_sheet_size ?? 7.2).toFixed(2)}T`;
  $('inst-credibility').textContent = `${(s.market_credibility ?? 78).toFixed(1)} / 100`;
  $('input-qt-pace').value = s.qt_monthly_pace ?? -25;
  $('label-qt-pace').textContent = `${s.qt_monthly_pace > 0 ? '+' : ''}${s.qt_monthly_pace}B/mo`;
  $('toggle-discount-window').checked = Boolean(s.discount_window_active);

  const isOpenEcon = p.economyType === 'middle_advanced' || p.economyType === 'small_emerging';
  $('fx-desk-box').classList.toggle('d-none', !isOpenEcon);
  if (isOpenEcon) {
    $('fx-reserves-val').textContent = `Δ${(s.fx_reserves_billions ?? 0).toFixed(1)}B`;
    $('fx-spread-val').textContent = `+${s.sovereign_risk_spread ?? 0} bps`;
  }

  // Social & Household Health
  $('social-metrics-body').innerHTML = `
    <div class="mb-2 d-flex justify-content-between">
      <span class="text-secondary">Real Wage Growth</span>
      <strong class="font-mono ${s.real_wage_growth < 0 ? 'text-danger' : 'text-success'}">${s.real_wage_growth >= 0 ? '+' : ''}${s.real_wage_growth.toFixed(2)}%</strong>
    </div>
    <div class="mb-2 d-flex justify-content-between">
      <span class="text-secondary">Housing Cost Index</span>
      <strong class="font-mono">${s.housing_cost_index.toFixed(1)}</strong>
    </div>
    <div class="mb-2">
      <div class="d-flex justify-content-between small mb-1">
        <span>Consumer Confidence</span>
        <strong class="font-mono">${s.consumer_confidence.toFixed(1)} / 100</strong>
      </div>
      <div class="progress progress-sm"><div class="progress-bar bg-azure" style="width: ${Math.min(100, s.consumer_confidence)}%"></div></div>
    </div>
    <div class="mb-2">
      <div class="d-flex justify-content-between small mb-1">
        <span>Poverty &amp; Cost Discontent</span>
        <strong class="font-mono">${s.poverty_discontent.toFixed(1)} / 100</strong>
      </div>
      <div class="progress progress-sm"><div class="progress-bar bg-warning" style="width: ${Math.min(100, s.poverty_discontent)}%"></div></div>
    </div>
    <div class="d-flex justify-content-between small text-secondary pt-1">
      <span>Currency Index: <strong class="font-mono">${s.currency_index.toFixed(1)}</strong></span>
      <span>Gini: <strong class="font-mono">${(s.wealth_inequality_gini ?? 43).toFixed(1)}</strong></span>
    </div>
  `;

  // Governance & Fiscal Telemetry
  $('governance-metrics-body').innerHTML = `
    <div class="mb-2">
      <div class="d-flex justify-content-between small mb-1">
        <span>Parliamentary Approval</span>
        <strong class="font-mono">${s.parliamentary_approval.toFixed(1)}%</strong>
      </div>
      <div class="progress progress-sm"><div class="progress-bar bg-indigo" style="width: ${Math.min(100, s.parliamentary_approval)}%"></div></div>
    </div>
    <div class="mb-2">
      <div class="d-flex justify-content-between small mb-1">
        <span>Governor Job Security</span>
        <strong class="font-mono">${s.job_security.toFixed(1)}%</strong>
      </div>
      <div class="progress progress-sm"><div class="progress-bar ${s.job_security < 35 ? 'bg-danger' : 'bg-success'}" style="width: ${Math.min(100, s.job_security)}%"></div></div>
    </div>
    <div class="d-flex justify-content-between mb-1">
      <span class="text-secondary">Public Approval</span>
      <strong class="font-mono">${s.public_approval.toFixed(1)}%</strong>
    </div>
    <div class="d-flex justify-content-between mb-1">
      <span class="text-secondary">Fiscal Deficit / Debt-to-GDP</span>
      <strong class="font-mono">${s.fiscal_deficit.toFixed(2)}% / ${s.debt_to_gdp.toFixed(1)}%</strong>
    </div>
    <div class="d-flex justify-content-between small text-secondary">
      <span>Autonomy: <strong class="font-mono">${s.central_bank_autonomy.toFixed(0)}%</strong></span>
      <span>Election in: <strong class="font-mono">${s.months_to_election} mos</strong></span>
    </div>
  `;

  renderCharts();
}

function renderCharts() {
  if (!window.Chart || !state.policy) return;
  const p = state.policy;
  const curve = p.yieldCurve;
  const isInverted = curve['2Y'] > curve['10Y'];

  // 1. Yield Curve Chart
  const ycCanvas = $('chart-yield-curve');
  if (ycCanvas) {
    const labels = ['3M', '1Y', '2Y', '5Y', '10Y', '30Y'];
    const data = labels.map((k) => curve[k]);
    if (charts.yieldCurve) charts.yieldCurve.destroy();
    charts.yieldCurve = new window.Chart(ycCanvas.getContext('2d'), {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: 'Treasury Yield (%)',
            data,
            borderColor: isInverted ? '#d63939' : '#f59f00',
            backgroundColor: isInverted ? 'rgba(214, 57, 57, 0.14)' : 'rgba(245, 159, 0, 0.14)',
            fill: true,
            tension: 0.3,
            pointRadius: 5
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          y: { ticks: { callback: (v) => `${Number(v).toFixed(1)}%` } }
        }
      }
    });
  }

  // 2. Macro Trends Chart
  const mtCanvas = $('chart-macro-trends');
  if (mtCanvas && state.history.length > 0) {
    const labels = state.history.map((h) => `Y${h.year}M${h.month}`);
    const rates = state.history.map((h) => h.economicSnapshot.interest_rate);
    const cpis = state.history.map((h) => h.economicSnapshot.inflation_cpi);
    const gdps = state.history.map((h) => h.economicSnapshot.gdp_growth);
    const unemps = state.history.map((h) => h.economicSnapshot.unemployment_rate);

    if (charts.macroTrends) charts.macroTrends.destroy();
    charts.macroTrends = new window.Chart(mtCanvas.getContext('2d'), {
      type: 'line',
      data: {
        labels,
        datasets: [
          { label: 'Policy Rate %', data: rates, borderColor: '#f59f00', tension: 0.25 },
          { label: 'CPI %', data: cpis, borderColor: '#d63939', tension: 0.25 },
          { label: 'Real GDP %', data: gdps, borderColor: '#2fb344', tension: 0.25 },
          { label: 'Unemployment %', data: unemps, borderColor: '#4299e1', tension: 0.25 }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: 'bottom' } }
      }
    });
  }

  // 3. FOMC Dot-Plot Chart
  const dpCanvas = $('chart-dot-plot');
  if (dpCanvas && p.dotPlot) {
    const med = p.dotPlot.median_projections;
    $('dotplot-medians-subtitle').textContent = `Medians — 1Y: ${med.year_1.toFixed(2)}% | 2Y: ${med.year_2.toFixed(2)}% | Long Run r*: ${med.long_run.toFixed(2)}%`;

    const scatterPoints = [];
    const grouped = { 1: {}, 2: {}, 3: {} };
    for (const d of p.dotPlot.dots) {
      for (const [colIdx, valStr] of [
        [1, d.year_1],
        [2, d.year_2],
        [3, d.long_run]
      ]) {
        const y = parseFloat(valStr);
        const key = y.toFixed(2);
        grouped[colIdx][key] = (grouped[colIdx][key] || 0) + 1;
        const count = grouped[colIdx][key];
        const xOffset = ((count - 1) - 1) * 0.06;
        scatterPoints.push({ x: colIdx + xOffset, y, label: `${d.name}: ${y.toFixed(2)}%` });
      }
    }

    if (charts.dotPlot) charts.dotPlot.destroy();
    charts.dotPlot = new window.Chart(dpCanvas.getContext('2d'), {
      type: 'scatter',
      data: {
        datasets: [
          {
            label: 'MPC Member Projection',
            data: scatterPoints,
            backgroundColor: '#ae3ec9',
            pointRadius: 6
          },
          {
            label: 'Median Path',
            type: 'line',
            data: [
              { x: 1, y: med.year_1 },
              { x: 2, y: med.year_2 },
              { x: 3, y: med.long_run }
            ],
            borderColor: '#f59f00',
            borderDash: [5, 4],
            pointRadius: 4
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          tooltip: {
            callbacks: {
              label: (ctx) => ctx.raw.label || `Median: ${ctx.parsed.y.toFixed(2)}%`
            }
          }
        },
        scales: {
          x: {
            min: 0.5,
            max: 3.5,
            ticks: {
              stepSize: 1,
              callback: (v) => (v === 1 ? 'Year 1' : v === 2 ? 'Year 2' : v === 3 ? 'Long Run' : '')
            }
          },
          y: { ticks: { callback: (v) => `${Number(v).toFixed(2)}%` } }
        }
      }
    });
  }
}

function renderTreasuryTab() {
  const sup = state.supply;
  const p = state.policy;
  if (sup) {
    $('cur-monetary-base').textContent = `Δ${fmtNum(sup.estimatedTotalDeltaInCirculation ?? sup.totalMonetaryBaseDelta, 2)}`;
    const t = sup.telemetry;
    $('cur-oxnet-vol').textContent = `Maker/Taker Float: Δ${fmtNum(sup.marketMakerFloatDelta || 0, 0)} · 24h Vol: Δ${fmtNum(t?.totalVolumeDelta || 0, 0)}`;
    $('cur-circulating').textContent = `Δ${fmtNum(sup.userCirculatingDelta ?? sup.circulatingCashDelta, 2)}`;
    $('cur-locked').textContent = `Locked in Orders: Δ${fmtNum(sup.lockedOrderDelta, 2)}`;
    $('cur-bonds-principal').textContent = `Δ${fmtNum(sup.totalDebtTransactedDelta ?? sup.activeBondPrincipalDelta, 2)}`;
    $('cur-bonds-count').textContent = `Active: Δ${fmtNum(sup.activeEconomyDebtDelta ?? sup.activeBondPrincipalDelta, 0)} (Bonds Δ${fmtNum(sup.activeBondPrincipalDelta, 0)} + Margin Δ${fmtNum(sup.activeMarginDebtDelta || 0, 0)})`;
    $('cur-avg-coupon').textContent = `${sup.weightedAvgCouponPct.toFixed(2)}%`;
    $('cur-accrued-liab').textContent = `Accrued: Δ${fmtNum(sup.accruedInterestLiabilityDelta, 2)} · Paid: Δ${fmtNum(sup.totalPaidInterestDelta, 2)}`;
    $('bench-ohm').textContent = t?.ohmPrice ? `Δ${fmtNum(t.ohmPrice, 1)}` : '—';
    $('bench-zta').textContent = t?.ztaPrice ? `Δ${fmtNum(t.ztaPrice, 1)}` : '—';
    $('bench-nrg').textContent = t?.nrgPrice ? `Δ${fmtNum(t.nrgPrice, 2)}` : '—';
    $('bench-cmp').textContent = t?.cmpPrice ? `Δ${fmtNum(t.cmpPrice, 2)}` : '—';
    $('telemetry-updated-at').textContent = t?.receivedAt
      ? `Last telemetry: ${new Date(t.receivedAt).toLocaleTimeString()}`
      : 'Waiting for AIX telemetry...';
  }

  if (p) {
    $('treasury-offerings-tbody').innerHTML = (p.bondOfferings || [])
      .map(
        (b) => `
        <tr>
          <td><strong>${b.seriesCode}</strong><div class="text-secondary small">${b.seriesName}</div></td>
          <td class="font-mono">${b.durationYears.toFixed(2)}y</td>
          <td class="font-mono fw-bold text-warning">${b.annualRatePct.toFixed(2)}%</td>
          <td class="font-mono">Δ${fmtNum(b.minPrincipalDelta, 0)}</td>
        </tr>
      `
      )
      .join('');
  }

  if (state.ledger.length === 0) {
    $('treasury-ledger-tbody').innerHTML =
      '<tr><td colspan="8" class="text-center text-secondary py-4">No Treasury Bonds purchased on 0xNet yet. Buy a bond from the 0xNet Treasury Bonds tab to see live issuance here.</td></tr>';
  } else {
    $('treasury-ledger-tbody').innerHTML = state.ledger
      .map((b) => {
        const badgeCls = b.status === 'ACTIVE' ? 'bg-success-lt' : b.status === 'MATURED' ? 'bg-azure-lt' : 'bg-secondary-lt';
        const interestShown = b.status === 'ACTIVE' ? b.accruedInterestDelta : b.paidInterestDelta;
        return `
          <tr>
            <td class="font-mono small">${b.bondId}</td>
            <td><strong>${b.displayName || b.accountId}</strong> <span class="text-secondary small">(${b.accountId})</span></td>
            <td class="font-mono">${b.seriesCode}</td>
            <td class="font-mono fw-bold">${fmtNum(b.principalDelta, 2)} Δ</td>
            <td class="font-mono text-warning">${Number(b.annualRatePct).toFixed(2)}%</td>
            <td class="font-mono text-success">${fmtNum(interestShown, 2)} Δ</td>
            <td><span class="badge ${badgeCls}">${b.status}</span></td>
            <td class="small text-secondary">${new Date(b.purchasedAt).toLocaleTimeString()}</td>
          </tr>
        `;
      })
      .join('');
  }
}

function renderPressDispatches() {
  const dispatches = state.policy?.newsDispatches || [];
  const pubLabels = {
    gloomberg: { title: 'Gloomberg News', color: 'primary' },
    doll_street: { title: 'The Doll Street Journal', color: 'warning' },
    gotham: { title: 'Gotham News Tribune', color: 'info' },
    cashington: { title: 'The Cashington Post', color: 'purple' }
  };

  $('press-dispatches-grid').innerHTML = dispatches
    .slice(0, 4)
    .map((d) => {
      const meta = pubLabels[d.publisher] || { title: d.publisher, color: 'secondary' };
      return `
        <div class="col-md-6">
          <div class="card">
            <div class="card-header">
              <span class="badge bg-${meta.color}-lt me-2">${meta.title}</span>
              <span class="badge bg-secondary-lt ms-auto">Y${d.year} M${d.month} · ${d.tone}</span>
            </div>
            <div class="card-body">
              <h4 class="mb-2">${d.headline}</h4>
              <p class="text-secondary mb-2">${d.body}</p>
              <div class="small text-muted">${d.byline || ''}</div>
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderEventsCatalog() {
  const q = ($('event-search').value || '').trim().toLowerCase();
  const pol = $('event-polarity').value;
  const filtered = state.catalog.filter((ev) => {
    const matchPol = pol === 'ALL' || ev.polarity === pol;
    const matchQ = !q || ev.id.toLowerCase().includes(q) || ev.name.toLowerCase().includes(q) || ev.category.toLowerCase().includes(q);
    return matchPol && matchQ;
  });

  $('events-catalog-tbody').innerHTML = filtered
    .map((ev) => {
      const polBadge = ev.polarity === 'Positive' ? 'bg-success-lt' : 'bg-danger-lt';
      return `
        <tr>
          <td class="font-mono small">${ev.id}</td>
          <td><strong>${ev.name}</strong><div class="text-secondary small">${ev.summary}</div></td>
          <td><span class="badge bg-secondary-lt">${ev.category}</span></td>
          <td><span class="badge ${polBadge}">${ev.polarity}</span></td>
          <td class="font-mono small">${ev.impact_tier} (${ev.impact_min}–${ev.impact_max})</td>
          <td><button type="button" class="btn btn-sm btn-outline-danger btn-inject-event" data-event-id="${ev.id}">Inject Shock</button></td>
        </tr>
      `;
    })
    .join('');

  document.querySelectorAll('.btn-inject-event').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await api('/api/v1/actions/inject-event', {
          method: 'POST',
          body: JSON.stringify({ eventId: btn.dataset.eventId })
        });
        showBannerToast(`Injected macroeconomic shock: <strong>${res.event.name}</strong>`, res.event.polarity === 'Negative' ? 'warning' : 'success');
        await refreshAll();
      } catch (err) {
        showBannerToast(err.message, 'danger');
      }
    });
  });
}

function renderIntegrationLogs() {
  $('integration-logs-tbody').innerHTML = (state.logs || [])
    .map((l) => {
      const dirCls = l.direction === 'OUTBOUND' ? 'bg-primary-lt' : l.direction === 'INBOUND' ? 'bg-success-lt' : 'bg-info-lt';
      const stCls = l.statusCode >= 200 && l.statusCode < 300 ? 'bg-success-lt' : 'bg-danger-lt';
      return `
        <tr>
          <td class="small text-secondary font-mono">${new Date(l.createdAt).toLocaleTimeString()}</td>
          <td><span class="badge ${dirCls}">${l.direction}</span></td>
          <td class="font-mono small">${l.endpoint}</td>
          <td><span class="badge ${stCls}">${l.statusCode || 'ERR'}</span></td>
          <td>${l.summary}</td>
        </tr>
      `;
    })
    .join('');
}

// ---- Interactions ----

function syncTargetInputFromBps() {
  if (!state.policy) return;
  const next = Math.max(0, state.policy.policyRate + state.selectedBps / 100);
  $('input-target-rate').value = next.toFixed(2);
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('#primary-tabs .nav-item').forEach((item) => {
    item.classList.toggle('active', item.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-pane-custom').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `tab-${tabName}`);
  });
  if (tabName === 'policy') renderCharts();
  if (tabName === 'treasury') loadTreasuryData();
  if (tabName === 'api' || tabName === 'press') loadCatalogAndLogs();
}

function bindEvents() {
  document.querySelectorAll('#primary-tabs .nav-item').forEach((item) => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      switchTab(item.dataset.tab);
    });
  });

  $('btn-theme-toggle').addEventListener('click', () => {
    const html = document.documentElement;
    const current = html.getAttribute('data-bs-theme') || 'dark';
    const next = current === 'dark' ? 'light' : 'dark';
    html.setAttribute('data-bs-theme', next);
    $('theme-icon').className = next === 'dark' ? 'ti ti-sun' : 'ti ti-moon';
  });

  document.querySelectorAll('#bps-buttons button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedBps = Number(btn.dataset.bps);
      document.querySelectorAll('#bps-buttons button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      syncTargetInputFromBps();
    });
  });

  $('btn-enact-rate').addEventListener('click', async () => {
    const btn = $('btn-enact-rate');
    btn.disabled = true;
    try {
      const targetRate = Number($('input-target-rate').value);
      const statement = $('input-policy-statement').value.trim();
      const res = await api('/api/v1/actions/rate-decision', {
        method: 'POST',
        body: JSON.stringify({ targetRate, statement, forceMpc: true })
      });
      state.selectedBps = 0;
      document.querySelectorAll('#bps-buttons button').forEach((b) => b.classList.toggle('active', b.dataset.bps === '0'));
      $('input-policy-statement').value = '';
      const pushNote = res.oxnetSync?.ok ? 'Synced to 0xNet Treasury Bonds!' : 'Saved locally (0xNet offline)';
      showBannerToast(`Policy rate set to <strong>${res.policy.policyRate.toFixed(2)}%</strong> (${res.rateDeltaBps >= 0 ? '+' : ''}${res.rateDeltaBps} bps). ${pushNote}`, 'success');
      await refreshAll();
    } catch (err) {
      showBannerToast(err.message, 'danger');
    } finally {
      btn.disabled = false;
    }
  });

  document.querySelectorAll('[data-guidance]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const stance = btn.dataset.guidance;
        const statement = $('input-policy-statement').value.trim();
        await api('/api/v1/actions/guidance', {
          method: 'POST',
          body: JSON.stringify({ stance, statement })
        });
        showBannerToast(`Issued <strong>${stance}</strong> forward guidance and advanced 1 month.`, 'info');
        await refreshAll();
      } catch (err) {
        showBannerToast(err.message, 'danger');
      }
    });
  });

  $('input-qt-pace').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    $('label-qt-pace').textContent = `${v > 0 ? '+' : ''}${v}B/mo`;
  });

  $('btn-apply-bs').addEventListener('click', async () => {
    try {
      await api('/api/v1/actions/balance-sheet', {
        method: 'POST',
        body: JSON.stringify({
          qtMonthlyPace: Number($('input-qt-pace').value),
          discountWindowActive: $('toggle-discount-window').checked
        })
      });
      showBannerToast('Updated Central Bank balance sheet operations and synced 0xNet yields.', 'success');
      await refreshAll();
    } catch (err) {
      showBannerToast(err.message, 'danger');
    }
  });

  $('btn-fx-defend').addEventListener('click', async () => {
    await api('/api/v1/actions/fx-intervention', { method: 'POST', body: JSON.stringify({ mode: 'defend_currency' }) });
    showBannerToast('Sold FX reserves to defend Delta currency index.', 'info');
    await refreshAll();
  });

  $('btn-fx-accum').addEventListener('click', async () => {
    await api('/api/v1/actions/fx-intervention', { method: 'POST', body: JSON.stringify({ mode: 'accumulate_reserves' }) });
    showBannerToast('Accumulated FX reserves.', 'info');
    await refreshAll();
  });

  const doSync = async () => {
    try {
      const res = await api('/api/v1/integrations/oxnet/sync', { method: 'POST', body: '{}' });
      showBannerToast(
        res.ok ? 'Bidirectional 0xNet sync completed.' : 'Sync attempted (0xNet offline).',
        res.ok ? 'success' : 'warning'
      );
      await refreshAll();
    } catch (err) {
      showBannerToast(err.message, 'danger');
    }
  };
  $('btn-sync-now').addEventListener('click', doSync);
  $('btn-treasury-sync').addEventListener('click', doSync);

  $('event-search').addEventListener('input', renderEventsCatalog);
  $('event-polarity').addEventListener('change', renderEventsCatalog);

  $('form-reset-sim').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/v1/actions/reset', {
        method: 'POST',
        body: JSON.stringify({
          chairName: $('reset-chair-name').value.trim() || 'Helena Vance',
          difficulty: $('reset-difficulty').value,
          economyType: $('reset-econ-type').value,
          volatility: $('reset-volatility').value
        })
      });
      showBannerToast('Central Bank simulation reset and synced with 0xNet.', 'info');
      await refreshAll();
      switchTab('policy');
    } catch (err) {
      showBannerToast(err.message, 'danger');
    }
  });
}

function connectSSE() {
  const es = new EventSource('api/v1/stream');
  es.addEventListener('policy_update', () => refreshAll());
  es.addEventListener('bond_activity', () => loadTreasuryData());
  es.addEventListener('oxnet_sync', () => loadTreasuryData());
}

async function init() {
  bindEvents();
  await refreshAll();
  connectSSE();
}

init().catch((err) => {
  console.error(err);
  showBannerToast(`Initialization error: ${err.message}`, 'danger');
});
