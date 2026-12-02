import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDeltaCbServer } from '../server/index.mjs';
import {
  calculateMpcVote,
  calculateTaylorRule,
  computeBondOfferings,
  computeYieldCurve,
  evolveEconomy,
  generateDotPlot,
  getEventCatalog,
  getInitialChairState,
  getInitialEconomicState,
  injectEvent
} from '../server/engine/simulation.mjs';
import { createServer as createOxNetServer } from '/Users/sean/Documents/0xNet/server/index.mjs';

describe('Delta Central Bank (DeltaCB) & 0xNet Integration Suite', () => {
  it('1. CentralBankBonanza simulation engine: Taylor Rule, 9-member MPC vote, Dot-Plot, yield curve & 50-event catalog', () => {
    const econ = getInitialEconomicState('normal', 'large_hegemon', 'normal', 'normal');
    const chair = getInitialChairState('first_person', 'Helena Vance');

    assert.equal(econ.interest_rate, 4.25);
    assert.equal(econ.currency_symbol, 'Δ');

    const taylor = calculateTaylorRule(econ);
    assert.ok(taylor > 4.0 && taylor < 6.5, `Expected realistic Taylor rule rate, got ${taylor}`);

    const mpcVote = calculateMpcVote(econ, 50);
    assert.equal(mpcVote.member_votes.length, 9);
    assert.equal(mpcVote.proposed_rate, 4.75);

    const dotPlot = generateDotPlot(econ);
    assert.equal(dotPlot.dots.length, 9);
    assert.ok(dotPlot.median_projections.long_run > 2.5);

    const curve = computeYieldCurve(econ);
    const offerings = computeBondOfferings(econ);
    assert.equal(offerings.length, 5);
    assert.equal(offerings[0].seriesCode, 'DTB-3M');
    assert.equal(offerings[0].annualRatePct, curve['3M']);

    const evolved = evolveEconomy(econ, { action_type: 'mpc_rate_decision', action_value: '50' }, 'first_person', 'normal', chair);
    assert.equal(evolved.interest_rate, 4.75);
    assert.ok(evolved.transmission_pipeline.length === 4, 'Friedman lag pipeline should queue 4 quarterly impulses');

    const catalog = getEventCatalog();
    assert.equal(catalog.events.length, 50);

    const shocked = injectEvent(evolved, 'NEG-01');
    assert.ok(shocked.state.active_events.length >= 1);
  });

  it('2. DeltaCB HTTP server serves Tabler vendor assets, HTML UI, and policy endpoints', async () => {
    const cb = await createDeltaCbServer({ dbPath: ':memory:', port: 0, enableSync: false });
    try {
      const health = await (await fetch(`${cb.url}/health`)).json();
      assert.equal(health.status, 'UP');
      assert.equal(health.currency, 'Δ');

      const uiHtml = await (await fetch(`${cb.url}/`)).text();
      assert.ok(uiHtml.includes('Delta Central Bank'));
      assert.ok(uiHtml.includes('/vendor/tabler/tabler.min.css'));

      const tablerCss = await fetch(`${cb.url}/vendor/tabler/tabler.min.css`);
      assert.equal(tablerCss.status, 200);

      const iconsCss = await fetch(`${cb.url}/vendor/tabler-icons/tabler-icons.min.css`);
      assert.equal(iconsCss.status, 200);

      const chartJs = await fetch(`${cb.url}/vendor/chart.umd.min.js`);
      assert.equal(chartJs.status, 200);

      const curPolicy = await (await fetch(`${cb.url}/api/v1/policy/current`)).json();
      assert.equal(curPolicy.policyRate, 4.25);
      assert.equal(curPolicy.bondOfferings.length, 5);
    } finally {
      await cb.close();
    }
  });

  it('3. Full bidirectional DeltaCB <-> 0xNet flow: rate changes drive bond yields, bond purchases & redemptions sync back', async () => {
    const oxnet = await createOxNetServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    const cb = await createDeltaCbServer({
      dbPath: ':memory:',
      port: 0,
      oxnetUrl: oxnet.url,
      enableSync: true
    });
    // Wire 0xNet's bond manager to the ephemeral DeltaCB server URL
    oxnet.exchange.bonds.deltaCbUrl = cb.url;

    try {
      // 1) Central Banker raises Delta policy rate by +75 bps (4.25% -> 5.00%)
      const rateRes = await (await fetch(`${cb.url}/api/v1/actions/rate-decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deltaBps: 75, statement: 'Curbing AI demand inflation', forceMpc: true })
      })).json();

      assert.equal(rateRes.ok, true);
      assert.equal(rateRes.policy.policyRate, 5.00);
      assert.equal(rateRes.oxnetSync.ok, true);

      // 2) Verify 0xNet bond offerings immediately correlate to the new 5.00% CB rate
      const oxOfferings = await (await fetch(`${oxnet.url}/api/sim/bonds/offerings`)).json();
      assert.equal(oxOfferings.policyRate, 5.00);
      const dtb3m = oxOfferings.offerings.find((o) => o.seriesCode === 'DTB-3M');
      const dtb2y = oxOfferings.offerings.find((o) => o.seriesCode === 'DTB-2Y');
      assert.equal(dtb3m.annualRatePct, 5.05);
      assert.ok(dtb2y.annualRatePct >= 5.15, `Expected 2Y yield >= 5.15%, got ${dtb2y.annualRatePct}`);

      // 3) Student Alice buys 10,000 Δ of DTB-2Y on 0xNet
      const buyRes = await (await fetch(`${oxnet.url}/api/sim/bonds/buy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
        body: JSON.stringify({ seriesCode: 'DTB-2Y', principalDelta: 10000 })
      })).json();

      assert.equal(buyRes.ok, true);
      assert.equal(buyRes.bond.principalDelta, 10000);
      assert.equal(buyRes.bond.annualRatePct, dtb2y.annualRatePct);
      assert.equal(buyRes.portfolio.cashDelta.available, 90000);
      assert.equal(buyRes.portfolio.bondsPrincipalDelta, 10000);

      // Allow non-blocking webhook to land on DeltaCB
      await new Promise((r) => setTimeout(r, 100));

      // 4) Verify DeltaCB currency supply & bond ledger reflect Alice's 10,000 Δ Treasury bond
      const cbLedger = await (await fetch(`${cb.url}/api/v1/bonds/ledger`)).json();
      assert.equal(cbLedger.bonds.length, 1);
      assert.equal(cbLedger.bonds[0].bondId, buyRes.bond.bondId);
      assert.equal(cbLedger.supply.activeBondPrincipalDelta, 10000);
      assert.equal(cbLedger.supply.weightedAvgCouponPct, dtb2y.annualRatePct);

      // 5) Central Banker cuts rates by -50 bps (5.00% -> 4.50%):
      //    New offerings drop, while Alice's locked 2Y bond gains secondary MTM value (inverse duration effect)
      const cutRes = await (await fetch(`${cb.url}/api/v1/actions/rate-decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deltaBps: -50, statement: 'Accommodating growth', forceMpc: true })
      })).json();
      assert.equal(cutRes.policy.policyRate, 4.50);

      const aliceBonds = await (await fetch(`${oxnet.url}/api/sim/bonds/portfolio`, {
        headers: { 'X-Account-Id': 'alice' }
      })).json();
      assert.equal(aliceBonds.activeBonds[0].annualRatePct, dtb2y.annualRatePct);
      assert.ok(aliceBonds.activeBonds[0].marketPrincipalDelta > 10000, 'Lower CB rates should boost existing bond MTM principal');

      // 6) Alice redeems the bond on 0xNet and DeltaCB ledger updates to REDEEMED_EARLY
      const redeemRes = await (await fetch(`${oxnet.url}/api/sim/bonds/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
        body: JSON.stringify({ bondId: buyRes.bond.bondId })
      })).json();
      assert.equal(redeemRes.ok, true);
      assert.ok(redeemRes.settlementDelta > 10000);

      await new Promise((r) => setTimeout(r, 100));
      const cbLedgerAfter = await (await fetch(`${cb.url}/api/v1/bonds/ledger`)).json();
      assert.equal(cbLedgerAfter.bonds[0].status, 'REDEEMED_EARLY');
      assert.equal(cbLedgerAfter.supply.activeBondPrincipalDelta, 0);
    } finally {
      await cb.close();
      await oxnet.close();
    }
  });
});
