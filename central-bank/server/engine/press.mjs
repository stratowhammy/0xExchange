import { computeYieldCurve } from './simulation.mjs';

const PUBLISHER_BYLINES = {
  gloomberg: 'By Alistair Finch, Senior Fixed Income & Macro Correspondent',
  doll_street: 'By Victoria Vance, 0xNet Capital Markets Editor',
  gotham: 'By Rosa Morales, Living Standards & Labor Desk',
  cashington: 'By Eleanor Sterling, Parliamentary & Treasury Bureau Chief'
};

export function classifyEconomicReality(state) {
  const cpi = Number(state.inflation_cpi ?? 2.0);
  const flexCpi = Number(state.flexible_cpi ?? cpi);
  const stickyCpi = Number(state.sticky_cpi ?? state.core_inflation ?? cpi);
  const rate = Number(state.interest_rate ?? 4.25);
  const lending = Number(state.bank_lending_rate ?? Number((rate + 2.5).toFixed(2)));
  const gdp = Number(state.gdp_growth ?? 2.1);
  const unemp = Number(state.unemployment_rate ?? 4.2);
  const realWage = Number(state.real_wage_growth ?? 0.0);
  const yield10y = Number(state.bond_yield_10y ?? 4.4);
  const yield2y = Number(state.bond_yield_2y ?? 4.55);
  const spread2s10s = Number((yield10y - yield2y).toFixed(2));
  const parlApproval = Number(state.parliamentary_approval ?? 62);

  let inflationRegime = 'on_target';
  if (cpi < 1.35) inflationRegime = 'deflation_risk';
  else if (cpi <= 2.45 && stickyCpi <= 2.55) inflationRegime = 'on_target';
  else if (cpi <= 2.55 && stickyCpi > 2.55) inflationRegime = 'sticky_divergence';
  else if (cpi <= 3.35) inflationRegime = 'moderately_above_target';
  else if (cpi <= 5.0) inflationRegime = 'elevated_inflation';
  else inflationRegime = 'severe_inflation';

  let rateRegime = 'neutral_moderate';
  if (rate <= 2.5) rateRegime = 'accommodative';
  else if (rate <= 3.85) rateRegime = 'neutral_moderate';
  else if (rate <= 5.1) rateRegime = 'restrictive';
  else rateRegime = 'tight_punitive';

  let growthRegime = 'healthy_expansion';
  if (gdp < 0.25 || unemp >= 5.9) growthRegime = 'recession';
  else if (gdp < 1.45 || unemp >= 4.9) growthRegime = 'slowdown';
  else if (gdp <= 3.1 && unemp < 4.9) growthRegime = 'healthy_expansion';
  else growthRegime = 'boom_overheating';

  const curveRegime = spread2s10s < -0.05 ? 'inverted' : (spread2s10s <= 0.22 ? 'flat' : 'upward_normal');

  return {
    cpi,
    flexCpi,
    stickyCpi,
    rate,
    lending,
    gdp,
    unemp,
    realWage,
    yield10y,
    yield2y,
    spread2s10s,
    parlApproval,
    inflationRegime,
    rateRegime,
    growthRegime,
    curveRegime
  };
}

export function generatePressDispatches(state, year = 1, month = 1, context = {}) {
  const r = classifyEconomicReality(state);
  const curve = computeYieldCurve(state);
  const activeEvent = state.active_events?.[0] || null;
  const lastAction = context.lastAction || {};

  const dispatches = [];

  // 1. Gloomberg News — Sovereign Bonds, Delta Yields & MPC Policy
  let gloomHeadline = `Treasury Auctions Clear Near ${curve['10Y'].toFixed(2)}% as Policy Holds at ${r.rate.toFixed(2)}%`;
  let gloomTone = 'neutral';
  let gloomUrgency = 'low';

  if (state.credibility_warning) {
    gloomHeadline = `Bond Vigilantes Hammer 2Y Notes After Surprise Guidance Reversal`;
    gloomTone = 'alarmist';
    gloomUrgency = 'critical';
  } else if (lastAction.action_type === 'mpc_rate_decision' && Number(lastAction.action_value) > 0) {
    gloomHeadline = `Central Bank Tightens +${lastAction.action_value} bps to ${r.rate.toFixed(2)}%, Lifting AIX T-Bill Yields to ${curve['3M'].toFixed(2)}%`;
    gloomTone = 'hawkish';
    gloomUrgency = 'high';
  } else if (lastAction.action_type === 'mpc_rate_decision' && Number(lastAction.action_value) < 0) {
    gloomHeadline = `Central Bank Cuts ${lastAction.action_value} bps to ${r.rate.toFixed(2)}%; Duration Rallies on AIX`;
    gloomTone = 'dovish';
    gloomUrgency = 'high';
  } else if (r.curveRegime === 'inverted') {
    gloomHeadline = `2s10s Curve Inverts to ${r.spread2s10s.toFixed(2)}% as Fixed-Income Desks Price Growth Slowdown`;
    gloomTone = 'hawkish';
    gloomUrgency = 'high';
  }

  dispatches.push({
    publisher: 'gloomberg',
    headline: gloomHeadline,
    body: `Fixed-income desks across AIX repriced Treasury Bonds immediately after the Central Bank set its policy rate at ${r.rate.toFixed(2)}%. ` +
      `The 3-Month Treasury Bill (TB-3M) now offers ${curve['3M'].toFixed(2)}% APY while the 10-Year benchmark (TB-10Y) sits at ${curve['10Y'].toFixed(2)}%. ` +
      `Headline CPI prints at ${r.cpi.toFixed(2)}% (Sticky core ${r.stickyCpi.toFixed(2)}%, Flexible ${r.flexCpi.toFixed(2)}%), leaving market credibility at ${(state.market_credibility ?? 75).toFixed(1)}/100.` +
      (activeEvent ? ` Traders continue monitoring ${activeEvent.name} (${activeEvent.polarity}).` : ''),
    tone: gloomTone,
    urgency: gloomUrgency,
    featured_variable: 'bond_yield_10y',
    byline: PUBLISHER_BYLINES.gloomberg
  });

  // 2. The Doll Street Journal — AIX AI Equities & Credit Transmission
  let dsHeadline = `AIX AI Equities Navigate ${r.lending.toFixed(2)}% Prime Credit Amid ${r.gdp.toFixed(2)}% Growth`;
  let dsTone = 'neutral';
  let dsUrgency = 'low';

  if (r.rateRegime === 'tight_punitive') {
    dsHeadline = `Restrictive ${r.rate.toFixed(2)}% Rates Squeeze Datacenter CapEx & Draw Capital Into T-Bonds`;
    dsTone = 'critical';
    dsUrgency = 'high';
  } else if (r.growthRegime === 'healthy_expansion' || r.growthRegime === 'boom_overheating') {
    dsHeadline = `AI Compute & Silicon Desks Expand Margins on ${r.gdp.toFixed(2)}% Real GDP Momentum`;
    dsTone = 'bullish';
    dsUrgency = 'low';
  }

  dispatches.push({
    publisher: 'doll_street',
    headline: dsHeadline,
    body: `Institutional desks on AIX are weighing risk-free Treasury Bond yields (${curve['2Y'].toFixed(2)}% on TB-2Y) against AI equity multiples with the 0XAI composite index at Δ${Number(state.stock_market_index).toLocaleString()}. ` +
      `Commercial prime lending rates stand at ${r.lending.toFixed(2)}%, shaping capital expenditure across compute, foundry, and hyperscale datacenter operators.`,
    tone: dsTone,
    urgency: dsUrgency,
    featured_variable: 'stock_market_index',
    byline: PUBLISHER_BYLINES.doll_street
  });

  // 3. Gotham News Tribune — Wages, Housing & Main Street
  const wageDirection = r.realWage >= 0 ? 'Outpace' : 'Lag';
  dispatches.push({
    publisher: 'gotham',
    headline: `Household Real Wages (${r.realWage >= 0 ? '+' : ''}${r.realWage.toFixed(2)}%) ${wageDirection} ${r.cpi.toFixed(2)}% Inflation`,
    body: `With unemployment at ${r.unemployment_rate?.toFixed(2) ?? r.unemp.toFixed(2)}% and housing costs indexing at ${Number(state.housing_cost_index ?? 148).toFixed(1)}, ` +
      `household purchasing power reflects the tug-of-war between nominal wage gains and headline CPI (${r.cpi.toFixed(2)}%). Consumer confidence registers ${Number(state.consumer_confidence ?? 54).toFixed(1)}/100.`,
    tone: r.realWage < -0.5 || r.unemp > 5.0 ? 'critical' : 'neutral',
    urgency: r.cpi > 4.5 ? 'high' : 'low',
    featured_variable: 'inflation_cpi',
    byline: PUBLISHER_BYLINES.gotham
  });

  // 4. The Cashington Post — Parliamentary Oversight & Debt Service
  dispatches.push({
    publisher: 'cashington',
    headline: `Treasury Oversight Tracks ${Number(state.debt_to_gdp ?? 106).toFixed(1)}% Debt-to-GDP as Policy Rate Sits at ${r.rate.toFixed(2)}%`,
    body: `Lawmakers on the Select Economic Committee noted fiscal deficit pressure at ${Number(state.fiscal_deficit ?? -4.1).toFixed(2)}% of GDP in Year ${year}, Month ${month}. ` +
      `Parliamentary approval stands at ${r.parlApproval.toFixed(1)}% with Governor job security at ${Number(state.job_security ?? 68).toFixed(1)}%.`,
    tone: r.parlApproval < 45 ? 'critical' : 'neutral',
    urgency: r.parlApproval < 40 ? 'high' : 'low',
    featured_variable: 'parliamentary_approval',
    byline: PUBLISHER_BYLINES.cashington
  });

  return dispatches;
}
