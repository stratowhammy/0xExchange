import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ExchangeEngine } from '../server/engine/exchange.mjs';
import { getEasternClock } from '../server/engine/market-hours.mjs';
import { CYCLE_DURATION_MS, StaggeredScheduler } from '../server/engine/scheduler.mjs';
import { roundToStep } from '../server/engine/precision.mjs';
import { createServer } from '../server/index.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

describe('0xNet AI Securities Exchange Simulator', () => {
  it('1. Catalog & interconnections integrity: Δ constant, OHM, ZTA, NRG, CMP, and 20 AI companies', () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(rootDir, 'config', 'exchange-catalog.json'), 'utf8'));
    const inter = JSON.parse(fs.readFileSync(path.join(rootDir, 'config', 'interconnections.json'), 'utf8'));

    assert.equal(catalog.fiatCurrency.symbol, 'Δ');
    assert.equal(catalog.fiatCurrency.constantValue, 1.0);
    assert.equal(catalog.fiatCurrency.isFiat, true);

    assert.equal(catalog.assets.length, 24);
    const aiCompanies = catalog.assets.filter((a) => a.category === 'AI Equity');
    assert.equal(aiCompanies.length, 20);

    const symbols = new Set(catalog.assets.map((a) => a.symbol));
    for (const required of ['OHM', 'ZTA', 'NRG', 'CMP']) {
      assert.ok(symbols.has(required), `Missing required asset ${required}`);
    }
    for (const a of catalog.assets) {
      assert.ok(a.backstory && a.backstory.length > 100, `Backstory missing for ${a.symbol}`);
      assert.equal(a.pair, a.symbol);
    }

    const degree = new Map([...symbols].map((s) => [s, 0]));
    for (const edge of inter.edges) {
      assert.ok(symbols.has(edge.from), `Unknown edge.from: ${edge.from}`);
      assert.ok(symbols.has(edge.to), `Unknown edge.to: ${edge.to}`);
      assert.notEqual(edge.from, edge.to);
      assert.ok(edge.weight >= -1 && edge.weight <= 1 && edge.weight !== 0);
      degree.set(edge.from, degree.get(edge.from) + 1);
      degree.set(edge.to, degree.get(edge.to) + 1);
    }
    for (const [sym, deg] of degree.entries()) {
      assert.ok(deg >= 2, `Security ${sym} should have >=2 connections, got ${deg}`);
    }
  });

  it('2. Transparent +/-5% order book initialization across all 24 securities', () => {
    const exchange = new ExchangeEngine({ dbPath: ':memory:' });
    try {
      for (const sym of exchange.getAllSymbols()) {
        const dossier = exchange.getAssetDossier(sym);
        const { bids, asks, currentPrice } = dossier.orderBook;
        assert.equal(bids.length, 10, `${sym} should start with 10 resting bids`);
        assert.equal(asks.length, 10, `${sym} should start with 10 resting asks`);

        for (const o of [...bids, ...asks]) {
          assert.ok(o.price > 0 && o.quantity > 0 && o.remaining > 0);
          assert.ok(
            Math.abs(o.pctFromPrice) <= 5.05,
            `${sym} order ${o.orderId} at ${o.pctFromPrice}% exceeded +/-5% band`
          );
        }

        for (let i = 1; i < bids.length; i++) {
          assert.ok(bids[i - 1].price >= bids[i].price, `${sym} bids must be sorted descending`);
        }
        for (let i = 1; i < asks.length; i++) {
          assert.ok(asks[i - 1].price <= asks[i].price, `${sym} asks must be sorted ascending`);
        }
        assert.ok(bids[0].price < currentPrice && asks[0].price > currentPrice);
      }
    } finally {
      exchange.close();
    }
  });

  it('3. Real-time crossing execution, balance settlement, and open user limits vs +/-5% automated orders', () => {
    const exchange = new ExchangeEngine({ dbPath: ':memory:' });
    try {
      const before = exchange.getAssetDossier('VRTX');
      const bestAsk = before.orderBook.asks[0];
      const bestBid = before.orderBook.bids[0];

      // Non-crossing user limit order outside +/-5% band (-20%) IS allowed to rest OPEN
      const wideBuyPrice = roundToStep(before.market.currentPrice * 0.80, 0.01);
      const wideBuy = exchange.submitOrder({
        accountId: 'alice',
        symbol: 'VRTX',
        side: 'BUY',
        type: 'LIMIT',
        price: wideBuyPrice,
        quantity: 1,
        propagate: false
      });
      assert.equal(wideBuy.order.status, 'OPEN');
      assert.equal(wideBuy.order.price, wideBuyPrice);

      // Non-crossing automated MARKET_MAKER order outside +/-5% band MUST be rejected
      assert.throws(
        () =>
          exchange.submitOrder({
            accountId: 'MARKET_MAKER',
            symbol: 'VRTX',
            side: 'BUY',
            type: 'LIMIT',
            price: roundToStep(before.market.currentPrice * 0.90, 0.01),
            quantity: 1
          }),
        /outside the \+\/-5% order book band/
      );

      // Crossing BUY order at bestAsk executes immediately in real time
      const buyRes = exchange.submitOrder({
        accountId: 'alice',
        symbol: 'VRTX',
        side: 'BUY',
        type: 'LIMIT',
        price: bestAsk.price,
        quantity: 2,
        propagate: false
      });

      assert.equal(buyRes.trades.length, 1);
      assert.equal(buyRes.order.status, 'FILLED');
      assert.equal(buyRes.priceAfter, bestAsk.price);

      // Non-crossing user SELL limit order outside +/-5% band (+25%) IS allowed to rest OPEN
      const wideSellPrice = roundToStep(before.market.currentPrice * 1.25, 0.01);
      const wideSell = exchange.submitOrder({
        accountId: 'alice',
        symbol: 'VRTX',
        side: 'SELL',
        type: 'LIMIT',
        price: wideSellPrice,
        quantity: 1,
        propagate: false
      });
      assert.equal(wideSell.order.status, 'OPEN');
      assert.equal(wideSell.order.price, wideSellPrice);

      // Liquidity maintenance and scheduled tick keep automated orders within +/-5% and preserve out-of-band user limits
      exchange._ensureBookLiquidity('VRTX');
      const bookAfter = exchange.getAssetDossier('VRTX');
      for (const ord of [...bookAfter.orderBook.bids, ...bookAfter.orderBook.asks]) {
        if (ord.ownerId === 'MARKET_MAKER') {
          const pctDiff = Math.abs(ord.price - bookAfter.market.currentPrice) / bookAfter.market.currentPrice;
          assert.ok(pctDiff <= 0.05 + 1e-6, `Automated order ${ord.orderId} drifted outside 5%: ${pctDiff}`);
        }
      }
      assert.ok(bookAfter.orderBook.bids.some((o) => o.orderId === wideBuy.order.orderId));
      assert.ok(bookAfter.orderBook.asks.some((o) => o.orderId === wideSell.order.orderId));

      // Cancel wide orders so balance assertions reflect filled trades cleanly
      exchange.cancelOrder({ accountId: 'alice', symbol: 'VRTX', orderId: wideBuy.order.orderId });
      exchange.cancelOrder({ accountId: 'alice', symbol: 'VRTX', orderId: wideSell.order.orderId });

      const alicePort = exchange.getPortfolio('alice');
      const vrtxHolding = alicePort.holdings.find((h) => h.symbol === 'VRTX');
      assert.equal(vrtxHolding.available, 2);
      assert.equal(alicePort.cashDelta.available, roundToStep(100000 - 2 * bestAsk.price, 0.01));

      // Crossing SELL order at bestBid executes immediately
      const sellRes = exchange.submitOrder({
        accountId: 'alice',
        symbol: 'VRTX',
        side: 'SELL',
        type: 'LIMIT',
        price: bestBid.price,
        quantity: 1,
        propagate: false
      });
      assert.equal(sellRes.trades.length, 1);
      assert.equal(sellRes.priceAfter, bestBid.price);
    } finally {
      exchange.close();
    }
  });

  it('4. Staggered 15-minute scheduler processes closest order and replaces 5% from new price', () => {
    const exchange = new ExchangeEngine({ dbPath: ':memory:' });
    try {
      const scheduler = new StaggeredScheduler(exchange, { speedMultiplier: 1, epochStart: 1_000_000 });
      const schedule = scheduler.getSchedule(1_000_000);
      assert.equal(schedule.cycleDurationMs, CYCLE_DURATION_MS);
      assert.equal(schedule.slotSpacingMs, 37_500);
      assert.equal(schedule.slots.length, 24);

      // Place a tight resting BUY order on OHM closer to currentPrice (42000) than any +/-0.5% seeded order
      const tightPrice = 41950;
      const tightBuy = exchange.submitOrder({
        accountId: 'bob',
        symbol: 'OHM',
        side: 'BUY',
        type: 'LIMIT',
        price: tightPrice,
        quantity: 0.1,
        propagate: false
      });
      assert.equal(tightBuy.order.status, 'OPEN');

      const tickRes = scheduler.triggerSymbolNow('OHM');
      assert.equal(tickRes.executedOrder.orderId, tightBuy.order.orderId);
      assert.equal(tickRes.executedOrder.side, 'BUY');
      assert.equal(tickRes.priceAfter, tightPrice);

      // Replacement order must be on the same side (BUY) at exactly 5% from new price (41950 * 0.95 = 39852.5 -> 39853)
      const expectedReplPrice = roundToStep(tightPrice * 0.95, 1.0);
      assert.equal(tickRes.replacementOrder.side, 'BUY');
      assert.equal(tickRes.replacementOrder.price, expectedReplPrice);
      assert.equal(tickRes.replacementOrder.status, 'OPEN');
    } finally {
      exchange.close();
    }
  });

  it('5. Interconnection contagion engine propagates commodity shocks via real order execution', () => {
    const exchange = new ExchangeEngine({ dbPath: ':memory:' });
    try {
      const beforeSMRN = exchange.getAssetDossier('SMRN').market.currentPrice;
      const beforeMGLM = exchange.getAssetDossier('MGLM').market.currentPrice;
      const beforePHOT = exchange.getAssetDossier('PHOT').market.currentPrice;
      const beforeCMP = exchange.getAssetDossier('CMP').market.currentPrice;

      const scenarioResult = exchange.triggerScenario('pacific-grid-blackout');
      assert.ok(scenarioResult.spillovers.length >= 6);

      const afterNRG = exchange.getAssetDossier('NRG').market.currentPrice;
      const afterSMRN = exchange.getAssetDossier('SMRN').market.currentPrice;
      const afterMGLM = exchange.getAssetDossier('MGLM').market.currentPrice;
      const afterPHOT = exchange.getAssetDossier('PHOT').market.currentPrice;
      const afterCMP = exchange.getAssetDossier('CMP').market.currentPrice;

      assert.ok(afterNRG > 85.0, 'NRG should rise on grid blackout');
      assert.ok(afterSMRN > beforeSMRN, 'SMRN nuclear should rally on NRG spike');
      assert.ok(afterMGLM < beforeMGLM, 'MGLM datacenters should fall on NRG margin squeeze');
      assert.ok(afterPHOT > beforePHOT, 'PHOT low-power chips should rally on NRG spike');
      assert.ok(afterCMP > beforeCMP, 'CMP compute futures should rise on higher NRG input cost');
    } finally {
      exchange.close();
    }
  });

  it('6. OPEX REST API, classroom endpoints, static UI, and standalone bot integration', async () => {
    const app = await createServer({ dbPath: ':memory:', port: 0, startScheduler: false });
    try {
      const quotesRes = await fetch(`${app.url}/api/v3/currencyInfo/quotes`);
      assert.equal(quotesRes.status, 200);
      assert.deepEqual(await quotesRes.json(), ['Δ']);

      const pricesRes = await fetch(`${app.url}/api/v3/ticker/price`);
      const prices = await pricesRes.json();
      assert.equal(prices.length, 24);

      const depthRes = await fetch(`${app.url}/api/v3/depth?symbol=VRTX&limit=20`);
      const depth = await depthRes.json();
      assert.equal(depth.bids.length, 10);
      assert.equal(depth.asks.length, 10);

      // Place OPEX form-urlencoded order as student charlie
      const form = new URLSearchParams({
        symbol: 'ZTA',
        side: 'BUY',
        type: 'LIMIT',
        quantity: '1',
        price: depth.bids ? '2814.0' : '2814.0'
      });
      const orderRes = await fetch(`${app.url}/api/v3/order`, {
        method: 'POST',
        headers: {
          'X-Account-Id': 'charlie',
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: form.toString()
      });
      assert.equal(orderRes.status, 200);
      const orderJson = await orderRes.json();
      assert.equal(orderJson.symbol, 'ZTA');
      assert.equal(orderJson.status, 'FILLED');

      // Check web UI serves cleanly
      const uiRes = await fetch(`${app.url}/`);
      assert.equal(uiRes.status, 200);
      const html = await uiRes.text();
      assert.ok(html.includes('0xNet'));

      // Run standalone OPEX simulator bot once on VRTX
      const { stdout } = await execFileAsync('node', [
        path.join(rootDir, 'simulator', 'bot.mjs'),
        '--once',
        '--target',
        app.url,
        '--symbol',
        'VRTX'
      ]);
      assert.ok(stdout.includes('Tick VRTX:'), `Unexpected bot stdout: ${stdout}`);
    } finally {
      await app.close();
    }
  });

  it('7. OPEX Docker config & cloned opex-core verification', () => {
    assert.ok(fs.existsSync(path.join(rootDir, 'opex-core', 'pom.xml')), 'opex-core/pom.xml must exist');
    const prefs = fs.readFileSync(path.join(rootDir, 'opex-config', 'preferences.yml'), 'utf8');
    const composeSim = fs.readFileSync(path.join(rootDir, 'opex-config', 'docker-compose.sim.yml'), 'utf8');

    assert.ok(prefs.includes('symbol: Δ'));
    for (const sym of ['OHM', 'ZTA', 'NRG', 'CMP', 'VRTX', 'ASTR', 'OMNI', 'QBIT']) {
      assert.ok(prefs.includes(`leftSide: ${sym}`), `preferences.yml missing market ${sym}`);
      assert.ok(composeSim.includes(sym), `docker-compose.sim.yml missing ${sym}`);
    }
    assert.ok(!composeSim.includes('_DLT'), 'docker-compose.sim.yml must not contain _DLT');
  });

  it('8. Natural 500-bar history, TradingView bundle, two-way live ticks, and klines limit=all', async () => {
    const app = await createServer({ dbPath: ':memory:', port: 0, startScheduler: false });
    try {
      const tvRes = await fetch(`${app.url}/vendor/lightweight-charts.standalone.production.js`);
      assert.equal(tvRes.status, 200);

      const dossierRes = await fetch(`${app.url}/api/sim/asset/VRTX`);
      assert.equal(dossierRes.status, 200);
      const dossier = await dossierRes.json();
      assert.ok(dossier.candles15m.length >= 500, `Expected >=500 15m candles, got ${dossier.candles15m.length}`);
      assert.ok(dossier.candles1m.length >= 500, `Expected >=500 1m candles, got ${dossier.candles1m.length}`);

      // Verify natural stochastic variation (both positive & negative closes, varied wicks)
      let upBars = 0;
      let downBars = 0;
      for (let i = 0; i < dossier.candles15m.length; i++) {
        const c = dossier.candles15m[i];
        if (i > 0) assert.ok(c.openTime > dossier.candles15m[i - 1].openTime);
        if (c.close > c.open) upBars += 1;
        else if (c.close < c.open) downBars += 1;
      }
      assert.ok(upBars > 50 && downBars > 50, `Expected natural mix of up/down bars, got up=${upBars}, down=${downBars}`);

      const klinesAllRes = await fetch(`${app.url}/api/v3/klines?symbol=VRTX&interval=15m&limit=all`);
      assert.equal(klinesAllRes.status, 200);
      const klinesAll = await klinesAllRes.json();
      assert.equal(klinesAll.length, dossier.candles15m.length);

      // Verify 25 consecutive staggered ticks produce two-way natural price movement (no straight-line lock)
      let tickUps = 0;
      let tickDowns = 0;
      for (let t = 0; t < 25; t++) {
        const tick = app.scheduler.triggerSymbolNow('VRTX');
        if (tick.priceAfter > tick.priceBefore) tickUps += 1;
        else if (tick.priceAfter < tick.priceBefore) tickDowns += 1;
      }
      assert.ok(tickUps > 0 && tickDowns > 0, `Expected two-way live ticks, got ups=${tickUps}, downs=${tickDowns}`);
    } finally {
      await app.close();
    }
  });

  it('9. CSV export endpoints return Google-Sheets-ready OHLCV + SMA data', async () => {
    const app = await createServer({ dbPath: ':memory:', port: 0, startScheduler: false });
    try {
      const csvRes = await fetch(`${app.url}/api/sim/asset/VRTX/csv?interval=15m`);
      assert.equal(csvRes.status, 200);
      assert.ok((csvRes.headers.get('content-type') || '').includes('text/csv'));
      assert.ok((csvRes.headers.get('content-disposition') || '').includes('VRTX_15m_prices.csv'));

      const lines = (await csvRes.text()).trim().split('\n');
      assert.equal(lines[0], 'Timestamp,Date_UTC,Symbol,Interval,Open,High,Low,Close,Volume,SMA20,SMA50,SMA100,SMA200');
      assert.ok(lines.length >= 501, `Expected >=501 CSV lines, got ${lines.length}`);

      const lastCols = lines[lines.length - 1].split(',');
      assert.equal(lastCols[2], 'VRTX');
      assert.ok(Number.isFinite(Number(lastCols[7])), 'Close must be numeric');
      assert.ok(lastCols[12] !== '' && Number.isFinite(Number(lastCols[12])), 'SMA200 must be populated on final row');

      const allRes = await fetch(`${app.url}/api/sim/export/all.csv?interval=15m`);
      assert.equal(allRes.status, 200);
      assert.ok((allRes.headers.get('content-type') || '').includes('text/csv'));
      const allLines = (await allRes.text()).trim().split('\n');
      const headerCols = allLines[0].split(',');
      assert.equal(headerCols.length, 26); // Timestamp, Date_UTC + 24 securities
      assert.ok(allLines.length >= 501);
    } finally {
      await app.close();
    }
  });

  it('10. Delta Central Bank webhook updates Treasury Bond offerings and supports buying & maturing bonds', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      const hookRes = await fetch(`${app.url}/api/sim/central-bank/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          policyRate: 6.00,
          rateDeltaBps: 175,
          yieldCurve: { '3M': 6.05, '1Y': 6.15, '2Y': 6.25, '5Y': 6.30, '10Y': 6.35, '30Y': 6.60 },
          propagateToMarkets: false
        })
      });
      assert.equal(hookRes.status, 200);

      const offerings = await (await fetch(`${app.url}/api/sim/bonds/offerings`)).json();
      assert.equal(offerings.policyRate, 6.00);
      assert.equal(offerings.offerings.find((o) => o.seriesCode === 'TB-3M').annualRatePct, 6.05);
      assert.equal(offerings.offerings.find((o) => o.seriesCode === 'TB-10Y').annualRatePct, 6.35);

      const buyRes = await (await fetch(`${app.url}/api/sim/bonds/buy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'bob' },
        body: JSON.stringify({ seriesCode: 'TB-1Y', principalDelta: 10000 })
      })).json();
      assert.equal(buyRes.ok, true);
      assert.equal(buyRes.bond.annualRatePct, 6.15);

      // Fast-forward 15 minutes to mature TB-1Y (10m maturity) and earn 1Y * 6.15% = 615.00 Δ interest
      const settleRes = await (await fetch(`${app.url}/api/sim/bonds/settle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'bob', advanceMs: 15 * 60_000 })
      })).json();
      assert.equal(settleRes.settledCount, 1);
      assert.equal(settleRes.settled[0].settlementDelta, 10615);

      const bobPort = await (await fetch(`${app.url}/api/sim/accounts/bob/portfolio`)).json();
      assert.equal(bobPort.cashDelta.available, 100615);
    } finally {
      await app.close();
    }
  });

  it('11. Central Bank Autopilot (Hawkish/Moderate/Dovish), inflation-driven borrow rates, and OHM/ZTA/NRG/CMP inflation corollary', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      const beforePolicy = await (await fetch(`${app.url}/api/sim/central-bank/state`)).json();
      const beforeOhm = app.exchange.getAssetDossier('OHM').market.currentPrice;
      const beforeZta = app.exchange.getAssetDossier('ZTA').market.currentPrice;
      const beforeNrg = app.exchange.getAssetDossier('NRG').market.currentPrice;
      const beforeCmp = app.exchange.getAssetDossier('CMP').market.currentPrice;

      // Enable DOVISH autopilot -> prioritizes growth at cost of higher inflation
      const setDovish = await (
        await fetch(`${app.url}/api/sim/central-bank/autopilot`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true, mode: 'DOVISH' })
        })
      ).json();
      assert.equal(setDovish.autopilot.enabled, true);
      assert.equal(setDovish.autopilot.mode, 'DOVISH');

      const dovishStep = await (
        await fetch(`${app.url}/api/sim/central-bank/autopilot/step`, { method: 'POST', body: '{}' })
      ).json();
      assert.ok(dovishStep.policy.policyRate < beforePolicy.policyRate, 'Dovish should cut policy rate');
      assert.ok(dovishStep.policy.inflationCpi > beforePolicy.inflationCpi, 'Dovish should increase inflation');
      assert.ok(
        dovishStep.policy.borrowRates.longBorrowRatePct > beforePolicy.borrowRates.longBorrowRatePct,
        'Higher inflation must increase margin borrow rate'
      );
      assert.ok(
        dovishStep.policy.borrowRates.shortBorrowRatePct > beforePolicy.borrowRates.shortBorrowRatePct,
        'Higher inflation must increase short borrow rate'
      );

      // Inflation must have positive corollary effect on OHM, ZTA, NRG, and CMP
      assert.ok(app.exchange.getAssetDossier('OHM').market.currentPrice > beforeOhm, 'OHM should rise with inflation');
      assert.ok(app.exchange.getAssetDossier('ZTA').market.currentPrice > beforeZta, 'ZTA should rise with inflation');
      assert.ok(app.exchange.getAssetDossier('NRG').market.currentPrice > beforeNrg, 'NRG should rise with inflation');
      assert.ok(app.exchange.getAssetDossier('CMP').market.currentPrice > beforeCmp, 'CMP should rise with inflation');

      // Switch to HAWKISH -> aggressively hikes rates and lowers inflation
      const hawkBeforeCpi = dovishStep.policy.inflationCpi;
      const hawkBeforeRate = dovishStep.policy.policyRate;
      const hawkStep = await (
        await fetch(`${app.url}/api/sim/central-bank/autopilot/step`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'HAWKISH' })
        })
      ).json();
      assert.ok(hawkStep.policy.policyRate >= hawkBeforeRate + 0.5, 'Hawkish should aggressively hike rate');
      assert.ok(hawkStep.policy.inflationCpi < hawkBeforeCpi, 'Hawkish should bring inflation down');

      // Switch to MODERATE -> measured QT & smaller rate adjustment
      const modBeforeCpi = hawkStep.policy.inflationCpi;
      const modStep = await (
        await fetch(`${app.url}/api/sim/central-bank/autopilot/step`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'MODERATE' })
        })
      ).json();
      assert.ok(modStep.policy.inflationCpi < modBeforeCpi, 'Moderate should gradually lower inflation');
      assert.ok(Math.abs(modStep.rateDeltaBps) <= 25, 'Moderate should use measured rate steps');
    } finally {
      await app.close();
    }
  });

  it('12. Margin trading (2x-5x), short selling (1x-5x), size-adjusted liquidation prices, and auto-liquidation', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      // 1x Long rejected (must be 2x-5x)
      const badLong = await fetch(`${app.url}/api/sim/margin/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
        body: JSON.stringify({ symbol: 'VRTX', side: 'LONG', leverage: 1, quantity: 10 })
      });
      assert.equal(badLong.status, 400);

      // Compare 2x vs 5x Long liquidation prices and size-tier adjustment
      const prev2xSmall = await (
        await fetch(`${app.url}/api/sim/margin/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: 'VRTX', side: 'LONG', leverage: 2, quantity: 10 })
        })
      ).json();
      const prev5xSmall = await (
        await fetch(`${app.url}/api/sim/margin/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: 'VRTX', side: 'LONG', leverage: 5, quantity: 10 })
        })
      ).json();
      const prev5xLarge = await (
        await fetch(`${app.url}/api/sim/margin/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: 'VRTX', side: 'LONG', leverage: 5, quantity: 200 })
        })
      ).json();
      assert.ok(prev5xSmall.liquidationPrice > prev2xSmall.liquidationPrice, '5x Long must have tighter liq price than 2x Long');
      assert.ok(prev5xLarge.liquidationPrice > prev5xSmall.liquidationPrice, 'Larger leveraged position must carry tighter maintenance margin / liq price');

      // Compare 1x Short vs 5x Short liquidation prices
      const prev1xShort = await (
        await fetch(`${app.url}/api/sim/margin/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: 'VRTX', side: 'SHORT', leverage: 1, quantity: 10 })
        })
      ).json();
      const prev5xShort = await (
        await fetch(`${app.url}/api/sim/margin/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: 'VRTX', side: 'SHORT', leverage: 5, quantity: 10 })
        })
      ).json();
      assert.ok(prev1xShort.liquidationPrice > prev1xShort.entryPrice, 'Short liq price must sit above entry');
      assert.ok(prev5xShort.liquidationPrice < prev1xShort.liquidationPrice, '5x Short must have tighter liq price than 1x Short');

      // Open 5x Long for alice & 5x Short for bob on VRTX
      const openLong = await (
        await fetch(`${app.url}/api/sim/margin/open`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
          body: JSON.stringify({ symbol: 'VRTX', side: 'LONG', leverage: 5, quantity: 20 })
        })
      ).json();
      assert.equal(openLong.ok, true);
      assert.equal(openLong.position.side, 'LONG');
      assert.equal(openLong.position.leverage, 5);

      const openShort = await (
        await fetch(`${app.url}/api/sim/margin/open`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'bob' },
          body: JSON.stringify({ symbol: 'VRTX', side: 'SHORT', leverage: 5, quantity: 20 })
        })
      ).json();
      assert.equal(openShort.ok, true);
      assert.equal(openShort.position.side, 'SHORT');
      assert.equal(openShort.position.leverage, 5);

      // Crash VRTX below alice's 5x Long liquidation price -> auto-liquidates alice, bob profits!
      const st = app.exchange.marketStates.get('VRTX');
      st.currentPrice = openLong.position.liquidationPrice - 1;
      app.exchange.store.upsertMarketState(st);
      const liqs = app.exchange.margin.checkLiquidations('VRTX');
      assert.equal(liqs.length, 1);
      assert.equal(liqs[0].position.positionId, openLong.position.positionId);
      assert.equal(liqs[0].position.status, 'LIQUIDATED');

      // Bob covers profitable 5x short and realizes positive P&L
      const closeShort = await (
        await fetch(`${app.url}/api/sim/margin/close`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'bob' },
          body: JSON.stringify({ positionId: openShort.position.positionId })
        })
      ).json();
      assert.equal(closeShort.ok, true);
      assert.equal(closeShort.position.status, 'CLOSED');
      assert.ok(closeShort.realizedPnlDelta > 0, 'Short seller must profit when price crashes');
    } finally {
      await app.close();
    }
  });

  it('13. 0XAI AI Exchange Index Fund, algorithmic monetary supply, user circulation, economy debt, and Bollinger Band UI toggles', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      const idxBefore = await (await fetch(`${app.url}/api/sim/index`)).json();
      assert.equal(idxBefore.symbol, '0XAI');
      assert.equal(idxBefore.constituentsCount, 20);
      assert.ok(idxBefore.indexValue > 500 && idxBefore.indexValue < 2000);

      // Buy Δ10,000 of 0XAI Index Fund as alice
      const buyIdx = await (
        await fetch(`${app.url}/api/sim/index/buy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
          body: JSON.stringify({ amountDelta: 10000 })
        })
      ).json();
      assert.equal(buyIdx.ok, true);
      assert.ok(buyIdx.shares > 0);
      assert.ok(buyIdx.portfolio.indexFundValueDelta >= 9990 && buyIdx.portfolio.indexFundValueDelta <= 10010);

      // Buy a Δ5,000 Treasury Bond & open a 3x Margin Long to generate sovereign + margin debt
      await fetch(`${app.url}/api/sim/bonds/buy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
        body: JSON.stringify({ seriesCode: 'TB-1Y', principalDelta: 5000 })
      });
      await fetch(`${app.url}/api/sim/margin/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'bob' },
        body: JSON.stringify({ symbol: 'VRTX', side: 'LONG', leverage: 3, quantity: 30 })
      });

      const cbState = await (await fetch(`${app.url}/api/sim/central-bank/state`)).json();
      const ms = cbState.monetarySupply;
      assert.ok(ms.userCirculatingDelta > 0);
      assert.ok(ms.marketMakerFloatDelta > 0);
      assert.ok(
        ms.estimatedTotalDeltaInCirculation > ms.userCirculatingDelta,
        'Estimated total Δ in circulation must include maker/taker liquidity float above user cash'
      );
      assert.ok(ms.activeSovereignDebtDelta >= 5000, 'Sovereign bond debt must be tracked');
      assert.ok(ms.activeMarginDebtDelta > 0, 'Margin borrowed debt must be tracked');
      assert.ok(
        ms.totalDebtTransactedDelta >= ms.activeSovereignDebtDelta + ms.activeMarginDebtDelta - 10,
        'Total economy debt transacted must include sovereign + margin debt'
      );
      assert.equal(cbState.aiIndex.indexValue, (await (await fetch(`${app.url}/api/sim/overview`)).json()).aiIndex.indexValue);

      // Redeem 0XAI Index Fund units
      const sellIdx = await (
        await fetch(`${app.url}/api/sim/index/sell`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
          body: JSON.stringify({ shares: buyIdx.shares })
        })
      ).json();
      assert.equal(sellIdx.ok, true);
      assert.equal(sellIdx.portfolio.indexFund.shares, 0);

      // Verify per-SMA Bollinger Band toggles exist in UI HTML
      const html = await (await fetch(`${app.url}/`)).text();
      for (const p of [20, 50, 100, 200]) {
        assert.ok(html.includes(`data-bb="${p}"`), `Missing Bollinger Band toggle for SMA${p}`);
      }
    } finally {
      await app.close();
    }
  });

  it('14. Market hours toggle (Mon-Fri 7:45 AM-2:45 PM EST vs 24/7), 7:00-7:45 AM cutoff, and 300-order FIFO 45m paced drain', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      const mh = app.exchange.marketHours;
      assert.equal(mh.getMode(), 'ALWAYS_OPEN_24_7');
      assert.equal(mh.getStatus().marketOpen, true);

      // Toggle via REST API to Mon–Fri market hours
      const toggleRes = await (
        await fetch(`${app.url}/api/sim/market-hours`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'MARKET_HOURS_MF' })
        })
      ).json();
      assert.equal(toggleRes.ok, true);
      assert.equal(toggleRes.mode, 'MARKET_HOURS_MF');

      // Validate Eastern Time window boundaries (EST = UTC-5 in January)
      const monOpen = Date.parse('2026-01-12T10:00:00-05:00');
      const monJustBeforeClose = Date.parse('2026-01-12T14:44:59-05:00');
      const monClose = Date.parse('2026-01-12T14:45:00-05:00');
      const satMidday = Date.parse('2026-01-10T11:00:00-05:00');
      const tuePreOpenStart = Date.parse('2026-01-13T07:00:00-05:00');
      const tuePreOpenMid = Date.parse('2026-01-13T07:20:00-05:00');
      const tueOpenBell = Date.parse('2026-01-13T07:45:00-05:00');

      assert.equal(getEasternClock(monOpen).weekday, 'Mon');
      assert.equal(mh.getStatus(monOpen).phase, 'OPEN');
      assert.equal(mh.getStatus(monOpen).marketOpen, true);
      assert.equal(mh.getStatus(monOpen).newsOpen, true);
      assert.equal(mh.getStatus(monJustBeforeClose).phase, 'OPEN');

      assert.equal(mh.getStatus(monClose).phase, 'CLOSED_ACCEPTING_BACKORDERS');
      assert.equal(mh.getStatus(monClose).marketOpen, false);
      assert.equal(mh.getStatus(monClose).newsOpen, false);
      assert.equal(mh.getStatus(monClose).acceptsBackOrders, true);

      assert.equal(mh.getStatus(satMidday).phase, 'CLOSED_ACCEPTING_BACKORDERS');
      assert.equal(mh.getStatus(satMidday).marketOpen, false);

      assert.equal(mh.getStatus(tuePreOpenStart).phase, 'PRE_OPEN_BATCH');
      assert.equal(mh.getStatus(tuePreOpenStart).preOpenCutoff, true);
      assert.equal(mh.getStatus(tuePreOpenStart).acceptsLiveOrders, false);
      assert.equal(mh.getStatus(tuePreOpenStart).acceptsBackOrders, false);
      assert.equal(mh.getStatus(tuePreOpenMid).phase, 'PRE_OPEN_BATCH');
      assert.equal(mh.getStatus(tueOpenBell).phase, 'OPEN');

      // Enqueue 300 after-hours back-orders across multiple accounts & symbols at 10:00 PM ET
      const afterHoursStart = Date.parse('2026-01-12T22:00:00-05:00');
      const accounts = ['alice', 'bob', 'charlie', 'diana', 'evan'];
      const symbols = ['VRTX', 'NRG', 'ZTA', 'OMNI', 'HELI', 'SYNT'];
      const enqueuedIds = [];

      for (let i = 0; i < 300; i++) {
        const sym = symbols[i % symbols.length];
        const acct = accounts[i % accounts.length];
        const asset = app.exchange.assets.get(sym);
        const st = app.exchange.marketStates.get(sym);
        const qty = asset.qtyPrecision < 1 ? roundToStep(Math.max(asset.qtyPrecision, 100 / st.currentPrice), asset.qtyPrecision) : 1;
        const queued = mh.enqueueBackOrder({
          accountId: acct,
          orderKind: 'SPOT',
          symbol: sym,
          payload: {
            side: 'BUY',
            type: 'LIMIT',
            price: Number((st.currentPrice * 0.99).toFixed(2)),
            quantity: qty,
            propagate: false
          },
          nowMs: afterHoursStart + i * 1000
        });
        assert.equal(queued.queued, true);
        enqueuedIds.push(queued.queueId);
      }
      assert.equal(enqueuedIds.length, 300);
      for (let i = 1; i < enqueuedIds.length; i++) {
        assert.ok(enqueuedIds[i] > enqueuedIds[i - 1], 'Queue IDs must be strictly increasing in receipt order');
      }

      // At 7:05 AM ET (Pre-Open Cutoff), NO new trades may be accepted until 7:45 AM ET
      const cutoffTs = Date.parse('2026-01-13T07:05:00-05:00');
      const gate = mh.checkOrderGate(cutoffTs);
      assert.equal(gate.action, 'REJECT_CUTOFF');
      assert.throws(
        () =>
          mh.enqueueBackOrder({
            accountId: 'alice',
            orderKind: 'SPOT',
            symbol: 'VRTX',
            payload: { side: 'BUY', type: 'MARKET', quantity: 1 },
            nowMs: cutoffTs
          }),
        (err) => err.statusCode === 423 && err.message.includes('7:00')
      );

      // Schedule all 300 back-orders across the 45-minute window starting at 7:00:00 AM ET
      const batch = mh.schedulePreOpenBatch(tuePreOpenStart);
      assert.equal(batch.scheduledCount, 300);
      assert.ok(batch.spacingMs >= 8000 && batch.spacingMs <= 9500, `Expected ~8.95s spacing across 45m, got ${batch.spacingMs}ms`);
      assert.ok(
        batch.assignments[299].scheduledForAt < tueOpenBell,
        'Final back-order must be scheduled before the 7:45 AM ET opening bell'
      );

      // Simulate stepped ticks across the 45-minute window and verify strict FIFO execution + paced batching
      const executedIds = [];
      let maxInSingleTick = 0;
      for (let t = tuePreOpenStart; t <= tueOpenBell; t += 10_000) {
        const res = mh.processDueBackOrders(t, { maxPerTick: 5 });
        assert.equal(res.failed.length, 0, `Unexpected failed back-order: ${res.failed[0]?.errorMessage}`);
        if (res.executed.length > maxInSingleTick) maxInSingleTick = res.executed.length;
        for (const item of res.executed) {
          executedIds.push(item.queueId);
        }
      }
      assert.ok(maxInSingleTick <= 5, 'Paced tick cap must prevent SQLite burst bottlenecks');
      assert.equal(executedIds.length, 300, 'All 300 back-orders must execute within the 45-minute window');
      assert.deepEqual(executedIds, enqueuedIds, 'Back-orders must execute in exact FIFO receipt order');

      // Switch back to 24/7 mode via API and verify HTML has operating-hours toggle
      const back24 = await (
        await fetch(`${app.url}/api/sim/market-hours`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'ALWAYS_OPEN_24_7' })
        })
      ).json();
      assert.equal(back24.mode, 'ALWAYS_OPEN_24_7');
      assert.equal(back24.marketOpen, true);

      const html = await (await fetch(`${app.url}/`)).text();
      assert.ok(html.includes('data-operating-mode="MARKET_HOURS_MF"'));
      assert.ok(html.includes('data-operating-mode="ALWAYS_OPEN_24_7"'));
      assert.ok(html.includes('id="market-session-pill"'));
    } finally {
      await app.close();
    }
  });

  it('15. Invite-code self-registration, student vs admin login/RBAC, 6-digit account numbers, and P2P transfers', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      // Self-registration without or with an invalid invite code must fail (HTTP 403)
      const regMissingRes = await fetch(`${app.url}/api/sim/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'stranger', displayName: 'Stranger', password: 'secret' })
      });
      assert.equal(regMissingRes.status, 403);

      const regBadRes = await fetch(`${app.url}/api/sim/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'stranger', displayName: 'Stranger', password: 'secret', inviteCode: 'BOGUS-999' })
      });
      assert.equal(regBadRes.status, 403);

      // Login as student alice (assigned password aix2026) and admin (admin2026)
      const aliceLogin = await (
        await fetch(`${app.url}/api/sim/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'alice', password: process.env.DEFAULT_STUDENT_PASSWORD || 'aix2026' })
        })
      ).json();
      assert.equal(aliceLogin.ok, true);
      assert.equal(aliceLogin.account.role, 'STUDENT');
      assert.match(aliceLogin.account.accountNumber, /^\d{6}$/);

      const adminLogin = await (
        await fetch(`${app.url}/api/sim/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: process.env.ADMIN_PASSWORD || 'admin2026' })
        })
      ).json();
      assert.equal(adminLogin.ok, true);
      assert.equal(adminLogin.account.role, 'ADMIN');

      // Student token must be blocked (403) from Admin / Central Bank controls / Backups / DeepSeek
      for (const [method, endpoint, body] of [
        ['GET', '/api/sim/admin/backups', null],
        ['GET', '/api/sim/admin/monetary-history', null],
        ['POST', '/api/sim/teacher/speed', { speedMultiplier: 10 }],
        ['POST', '/api/sim/central-bank/autopilot', { enabled: true }],
        ['POST', '/api/sim/admin/deepseek', { model: 'deepseek-flash' }]
      ]) {
        const res = await fetch(`${app.url}${endpoint}`, {
          method,
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': aliceLogin.token },
          ...(body ? { body: JSON.stringify(body) } : {})
        });
        assert.equal(res.status, 403, `Expected 403 for student on ${method} ${endpoint}`);
      }

      // Admin token can access admin endpoints and provision a new account
      const adminAccountsRes = await fetch(`${app.url}/api/sim/admin/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': adminLogin.token },
        body: JSON.stringify({ id: 'jordan', displayName: 'Jordan Lee', password: 'pw-jordan' })
      });
      assert.equal(adminAccountsRes.status, 201);
      const jordanData = await adminAccountsRes.json();
      assert.match(jordanData.account.accountNumber, /^\d{6}$/);

      // P2P transfer by username (alice -> bob Δ250) and by 6-digit account number (alice -> jordan Δ150)
      const p2pByUser = await (
        await fetch(`${app.url}/api/sim/transfers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': aliceLogin.token },
          body: JSON.stringify({ toIdentifier: 'bob', amountDelta: 250, memo: 'Compute split' })
        })
      ).json();
      assert.equal(p2pByUser.ok, true);
      assert.equal(p2pByUser.recipient.id, 'bob');

      const p2pByNum = await (
        await fetch(`${app.url}/api/sim/transfers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': aliceLogin.token },
          body: JSON.stringify({ toIdentifier: jordanData.account.accountNumber, amountDelta: 150, memo: 'Acct # send' })
        })
      ).json();
      assert.equal(p2pByNum.ok, true);
      assert.equal(p2pByNum.recipient.id, 'jordan');
      assert.equal(p2pByNum.senderPortfolio.cashDelta.available, 99600);

      const jordanPort = app.exchange.getPortfolio('jordan');
      assert.equal(jordanPort.cashDelta.available, 100150);

      // Admin invite code creation, student self-registration, single-use exhaustion & revocation
      assert.equal(
        (
          await fetch(`${app.url}/api/sim/admin/invites`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': aliceLogin.token },
            body: JSON.stringify({ label: 'Unauthorized' })
          })
        ).status,
        403
      );

      const inviteCreateRes = await fetch(`${app.url}/api/sim/admin/invites`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': adminLogin.token },
        body: JSON.stringify({ label: 'Spring Cohort', maxUses: 1 })
      });
      assert.equal(inviteCreateRes.status, 201);
      const createdInvite = (await inviteCreateRes.json()).invite;
      assert.ok(createdInvite.code.startsWith('AIX-'));
      assert.equal(createdInvite.active, true);

      // New user registers with the admin invite code
      const selfRegRes = await fetch(`${app.url}/api/sim/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'maya',
          displayName: 'Maya Chen',
          password: 'maya-password',
          inviteCode: createdInvite.code
        })
      });
      assert.equal(selfRegRes.status, 201);
      assert.ok((selfRegRes.headers.get('set-cookie') || '').includes('aix_session='));
      const selfRegJson = await selfRegRes.json();
      assert.equal(selfRegJson.ok, true);
      assert.equal(selfRegJson.registered, true);
      assert.equal(selfRegJson.account.id, 'maya');
      assert.equal(selfRegJson.account.role, 'STUDENT');
      assert.match(selfRegJson.account.accountNumber, /^\d{6}$/);

      // Reusing exhausted 1-use invite code must fail (HTTP 403)
      const reuseRes = await fetch(`${app.url}/api/sim/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'lucas', password: 'lucas-password', inviteCode: createdInvite.code })
      });
      assert.equal(reuseRes.status, 403);

      // Revoking a multi-use invite code blocks subsequent registrations
      const multiInv = await (
        await fetch(`${app.url}/api/sim/admin/invites`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': adminLogin.token },
          body: JSON.stringify({ code: 'CLASS2026', label: 'Section B', maxUses: 30 })
        })
      ).json();
      assert.equal(multiInv.invite.code, 'CLASS2026');

      const revokeInvRes = await fetch(`${app.url}/api/sim/admin/invites/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': adminLogin.token },
        body: JSON.stringify({ code: 'CLASS2026' })
      });
      assert.equal(revokeInvRes.status, 200);
      assert.equal((await revokeInvRes.json()).invite.active, false);

      const revokedRegRes = await fetch(`${app.url}/api/sim/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'lucas', password: 'lucas-password', inviteCode: 'CLASS2026' })
      });
      assert.equal(revokedRegRes.status, 403);

      // Admin user deletion: non-admin forbidden (403), protected admin/system forbidden (403), student deleted cleanly
      assert.equal(
        (
          await fetch(`${app.url}/api/sim/admin/accounts/maya`, {
            method: 'DELETE',
            headers: { 'X-Session-Token': aliceLogin.token }
          })
        ).status,
        403
      );
      assert.equal(
        (
          await fetch(`${app.url}/api/sim/admin/accounts/admin`, {
            method: 'DELETE',
            headers: { 'X-Session-Token': adminLogin.token }
          })
        ).status,
        403
      );

      // Place an open resting order as maya before deleting maya
      const mayaBid = roundToStep(app.exchange.marketStates.get('OHM').currentPrice * 0.98, 0.01);
      app.exchange.submitOrder({ accountId: 'maya', symbol: 'OHM', side: 'BUY', type: 'LIMIT', price: mayaBid, quantity: 1 });
      assert.equal(app.exchange.store.getOrdersByOwner('maya', 'OHM', 10).filter((o) => o.status === 'OPEN').length, 1);

      const delRes = await fetch(`${app.url}/api/sim/admin/accounts/maya`, {
        method: 'DELETE',
        headers: { 'X-Session-Token': adminLogin.token }
      });
      assert.equal(delRes.status, 200);
      const delJson = await delRes.json();
      assert.equal(delJson.ok, true);
      assert.equal(delJson.deletedAccount.id, 'maya');
      assert.equal(delJson.cancelledOrdersCount, 1);
      assert.equal(app.exchange.store.getAccount('maya'), undefined);
      assert.ok(!delJson.accounts.some((a) => a.id === 'maya'));

      // Deleted user's session token is invalidated and cannot access endpoints or log back in
      const mayaMeRes = await fetch(`${app.url}/api/sim/auth/me`, {
        headers: { 'X-Session-Token': selfRegJson.token }
      });
      assert.equal((await mayaMeRes.json()).authenticated, false);
      assert.equal(
        (
          await fetch(`${app.url}/api/sim/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'maya', password: 'maya-password' })
          })
        ).status,
        401
      );
    } finally {
      await app.close();
    }
  });

  it('16. Collateralized ETF suite (0XAI + 5 cluster ETFs) and hidden Sector Map weights', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      const etfData = await (await fetch(`${app.url}/api/sim/etfs`)).json();
      assert.equal(etfData.etfs.length, 6);
      const syms = etfData.etfs.map((e) => e.symbol);
      for (const s of ['0XAI', 'SIHW', 'GRDP', 'CLDM', 'APAI', 'AGTX']) {
        assert.ok(syms.includes(s), `Missing ETF ${s}`);
      }

      // Every ETF's NAV matches the live sum of its component costs
      const sihw = etfData.etfs.find((e) => e.symbol === 'SIHW');
      const recomputedNav = sihw.constituents.reduce((sum, c) => sum + c.unitsPerShare * c.currentPrice, 0);
      assert.ok(Math.abs(recomputedNav - sihw.nav) < 0.05, `Expected component-cost NAV match (${recomputedNav} vs ${sihw.nav})`);

      // Investing Δ1,000 in SIHW acquires vaulted component shares in ETF_VAULT
      const buyEtf = await (
        await fetch(`${app.url}/api/sim/etfs/buy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
          body: JSON.stringify({ etfSymbol: 'SIHW', amountDelta: 1000 })
        })
      ).json();
      assert.equal(buyEtf.ok, true);
      assert.ok(buyEtf.shares > 9 && buyEtf.shares < 11);
      assert.equal(buyEtf.collateralTransfers.length, 5);
      const vaultRows = app.exchange.store.getEtfCollateral('SIHW');
      assert.equal(vaultRows.length, 5);
      assert.ok(vaultRows.every((r) => r.quantity > 0), 'Every component must be vaulted as collateral');

      // Redeeming all SIHW shares unwinds vault collateral back to 0
      const sellEtf = await (
        await fetch(`${app.url}/api/sim/etfs/sell`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
          body: JSON.stringify({ etfSymbol: 'SIHW', shares: buyEtf.shares })
        })
      ).json();
      assert.equal(sellEtf.ok, true);
      assert.ok(sellEtf.proceedsDelta >= 995 && sellEtf.proceedsDelta <= 1005);
      const afterVault = app.exchange.store.getEtfCollateral('SIHW');
      assert.ok(afterVault.every((r) => r.quantity < 0.0001), 'Redemption must release vaulted collateral');

      // Sector map & asset dossiers must NOT expose numeric weights to users
      const graph = await (await fetch(`${app.url}/api/sim/interconnections`)).json();
      assert.ok(graph.edges.length > 10);
      assert.ok(graph.edges.every((e) => e.weight === undefined && (e.direction === 'positive' || e.direction === 'negative')));

      const dossier = await (await fetch(`${app.url}/api/sim/asset/VRTX`)).json();
      assert.ok(dossier.outgoingConnections.every((e) => e.weight === undefined));
    } finally {
      await app.close();
    }
  });

  it('17. Hourly DB backups, 48h auto-pruning, point-in-time rollback, and circulating Δ history', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aix-backup-test-'));
    const dbPath = path.join(tmpDir, 'exchange.db');
    const backupDir = path.join(tmpDir, 'backups');
    const app = await createServer({
      dbPath,
      backupDir,
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      // Create Backup #1 (clean initial state)
      const b1Res = await (await fetch(`${app.url}/api/sim/admin/backups`, { method: 'POST' })).json();
      assert.equal(b1Res.ok, true);
      const backup1Name = b1Res.backup.filename;

      // Mutate state: P2P transfer + spot trade
      await fetch(`${app.url}/api/sim/transfers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
        body: JSON.stringify({ toIdentifier: 'bob', amountDelta: 5000, memo: 'Pre-rollback transfer' })
      });
      assert.equal(app.exchange.getPortfolio('alice').cashDelta.available, 95000);

      // Plant a synthetic 50-hour-old backup and verify pruneOldBackups removes only files >48h old
      const oldDbName = 'aix-backup-2026-01-01T00-00-00-000Z-old1.db';
      const oldMetaName = 'aix-backup-2026-01-01T00-00-00-000Z-old1.json';
      fs.writeFileSync(path.join(backupDir, oldDbName), 'stale');
      fs.writeFileSync(
        path.join(backupDir, oldMetaName),
        JSON.stringify({ filename: oldDbName, createdAt: Date.now() - 50 * 3600 * 1000 })
      );
      const pruned = app.exchange.backups.pruneOldBackups(Date.now());
      assert.equal(pruned.deletedCount, 1);
      assert.equal(fs.existsSync(path.join(backupDir, oldDbName)), false);
      assert.equal(fs.existsSync(path.join(backupDir, backup1Name)), true);

      // Roll back to Backup #1 -> alice's cash returns to Δ100,000.00
      const restoreRes = await (
        await fetch(`${app.url}/api/sim/admin/backups/restore`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: backup1Name })
        })
      ).json();
      assert.equal(restoreRes.ok, true);
      assert.equal(app.exchange.getPortfolio('alice').cashDelta.available, 100000);

      // Verify monetary supply history snapshots are recorded
      const monHist = await (await fetch(`${app.url}/api/sim/admin/monetary-history`)).json();
      assert.ok(Array.isArray(monHist.history) && monHist.history.length >= 1);
      assert.ok(monHist.history[0].estimatedTotalDeltaInCirculation > 0);
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('18. Branding cleanup, landing page, Welcome tour UI, DeepSeek modal, and DeltaCB 0XAI coupling', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      const html = await (await fetch(`${app.url}/`)).text();
      assert.ok(html.includes('id="landing-screen"'));
      assert.ok(html.includes('id="btn-landing-signup"') && html.includes('id="landing-register-form"'));
      assert.ok(html.includes('id="reg-invite-code"') && html.includes('id="admin-invite-form"'));
      assert.ok(html.includes('id="btn-welcome-tour"'));
      assert.ok(html.includes('id="welcome-tour-overlay"'));
      assert.ok(html.includes('id="deepseek-modal"'));
      assert.ok(!html.includes('OxExchange'));
      assert.ok(!html.includes('0xExchange'));
      assert.ok(!html.includes('Central Bank of Delta'));
      assert.ok(!html.includes('DTB-'));

      // Verify DeltaCB economy simulation bakes live 0XAI (base 1000) into macro dynamics
      const cbSimPath = new URL('../central-bank/server/engine/simulation.mjs', import.meta.url).pathname;
      if (fs.existsSync(cbSimPath)) {
        const { evolveEconomy, getInitialEconomicState } = await import(`file://${cbSimPath}`);
        const base = getInitialEconomicState('normal', 'large_hegemon', 'normal', 'low');
        assert.equal(base.stock_market_index, 1000);

        const bullState = evolveEconomy({ ...base, stock_market_index: 1200, aix_index_change_pct: 5.0 }, { action_type: 'hold' });
        const bearState = evolveEconomy({ ...base, stock_market_index: 800, aix_index_change_pct: -5.0 }, { action_type: 'hold' });
        assert.ok(bullState.gdp_growth > bearState.gdp_growth, 'Stronger 0XAI composite must lift real GDP growth');
        assert.ok(bullState.flexible_cpi > bearState.flexible_cpi, 'Stronger 0XAI composite must add demand-pull CPI pressure');
        assert.ok(bearState.bank_lending_rate > bullState.bank_lending_rate, 'Drawdown in 0XAI must widen bank lending spreads');
      }
    } finally {
      await app.close();
    }
  });

  it('19. Stop-loss on limit orders and single-transaction TP/SL brackets across Spot, Margin, and Short', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      const ex = app.exchange;
      const bestAsk = ex.books.get('VRTX').bestAsk().price;
      const tpHigh = roundToStep(bestAsk * 1.20, 0.01);
      const slLow = roundToStep(bestAsk * 0.90, 0.01);

      // A. Crossing BUY + simultaneous Limit Sell (TP) + Stop-Loss in one OPEX API call
      const buyBracketRes = await (
        await fetch(`${app.url}/api/v3/order`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
          body: JSON.stringify({
            symbol: 'VRTX',
            side: 'BUY',
            type: 'LIMIT',
            price: bestAsk,
            quantity: 2,
            takeProfitPrice: tpHigh,
            stopLossPrice: slLow,
            propagate: false
          })
        })
      ).json();
      assert.equal(buyBracketRes.status, 'FILLED');
      assert.ok(buyBracketRes.bracket && buyBracketRes.bracket.status === 'ACTIVE');
      assert.ok(buyBracketRes.bracket.tpOrderId, 'Take-profit SELL LIMIT order must be auto-created');

      const aliceOpen1 = ex.getPortfolio('alice').openOrders;
      assert.ok(aliceOpen1.some((o) => o.orderId === buyBracketRes.bracket.tpOrderId && o.side === 'SELL' && o.stopLossPrice === slLow));

      // Drop VRTX below slLow via Market Maker trade -> auto-cancels TP limit sell and triggers SL market exit
      ex._ensureBookLiquidity('VRTX');
      ex.submitOrder({ accountId: 'MARKET_MAKER', symbol: 'VRTX', side: 'SELL', type: 'LIMIT', price: slLow, quantity: 0.1, enforceBand: false, propagate: false });
      ex.marketStates.get('VRTX').currentPrice = slLow;
      ex.checkStopLosses('VRTX');

      const updatedB1 = ex.store.getSpotBracket(buyBracketRes.bracket.bracketId);
      assert.equal(updatedB1.status, 'TRIGGERED_SL');
      assert.equal(ex.books.get('VRTX').ordersById.get(buyBracketRes.bracket.tpOrderId)?.status, 'CANCELLED');

      // B. Resting BUY LIMIT with TP + SL on OMNI activates on later fill and disarms SL when TP fills
      const oBook = ex.books.get('OMNI');
      const oBestBid = oBook.bestBid().price;
      const oBestAsk = oBook.bestAsk().price;
      // Place Bob's resting BUY strictly inside the spread above oBestBid and below oBestAsk
      const restBuyPrice = roundToStep((oBestBid + oBestAsk) / 2, 0.01);
      const restTpPrice = roundToStep(restBuyPrice * 1.15, 0.01);
      const restSlPrice = roundToStep(restBuyPrice * 0.85, 0.01);
      const pendingBuy = ex.submitOrder({
        accountId: 'bob',
        symbol: 'OMNI',
        side: 'BUY',
        type: 'LIMIT',
        price: restBuyPrice,
        quantity: 2,
        takeProfitPrice: restTpPrice,
        stopLossPrice: restSlPrice,
        propagate: false
      });
      assert.equal(pendingBuy.order.status, 'OPEN');
      assert.equal(pendingBuy.bracket.status, 'PENDING_ENTRY');

      // Counterparty sells into Bob's top resting BUY LIMIT -> activates Bob's TP SELL LIMIT + ACTIVE SL
      ex.submitOrder({
        accountId: 'MARKET_MAKER',
        symbol: 'OMNI',
        side: 'SELL',
        type: 'LIMIT',
        price: restBuyPrice,
        quantity: 2,
        enforceBand: false,
        propagate: false
      });
      assert.equal(ex.store.getSpotBracket(pendingBuy.bracket.bracketId).status, 'ACTIVATED');
      const bobBrackets = ex.store.getSpotBracketsByOwner('bob', false);
      assert.equal(bobBrackets.length, 1);
      assert.equal(bobBrackets[0].status, 'ACTIVE');
      assert.ok(bobBrackets[0].tpOrderId);

      // Counterparty buys through asks up to Bob's TP SELL LIMIT -> bracket becomes FILLED_TP and disarms SL
      const asksToTp = oBook.asks
        .filter((a) => a.price <= restTpPrice)
        .reduce((sum, a) => sum + a.remaining, 0);
      ex.submitOrder({
        accountId: 'MARKET_MAKER',
        symbol: 'OMNI',
        side: 'BUY',
        type: 'LIMIT',
        price: restTpPrice,
        quantity: roundToStep(asksToTp + 1, 0.01),
        enforceBand: false,
        propagate: false
      });
      assert.equal(ex.store.getSpotBracket(bobBrackets[0].bracketId).status, 'FILLED_TP');

      // C. Standalone Spot SELL LIMIT with attached Stop-Loss
      const curSmrn = ex.marketStates.get('SMRN').currentPrice;
      ex.submitOrder({
        accountId: 'charlie',
        symbol: 'SMRN',
        side: 'BUY',
        type: 'MARKET',
        quantity: 3,
        propagate: false
      });
      const smrnNow = ex.marketStates.get('SMRN').currentPrice;
      const smrnTp = roundToStep(smrnNow * 1.18, 0.01);
      const smrnSl = roundToStep(smrnNow * 0.88, 0.01);
      const sellLimitWithSl = ex.submitOrder({
        accountId: 'charlie',
        symbol: 'SMRN',
        side: 'SELL',
        type: 'LIMIT',
        price: smrnTp,
        quantity: 3,
        stopLossPrice: smrnSl,
        propagate: false
      });
      assert.equal(sellLimitWithSl.order.status, 'OPEN');
      assert.equal(sellLimitWithSl.bracket.status, 'ACTIVE');
      assert.equal(sellLimitWithSl.bracket.stopLossPrice, smrnSl);

      ex.marketStates.get('SMRN').currentPrice = smrnSl;
      ex.checkStopLosses('SMRN');
      assert.equal(ex.store.getSpotBracket(sellLimitWithSl.bracket.bracketId).status, 'TRIGGERED_SL');

      // D. Margin LONG (3x) opened with simultaneous TP + SL via REST API
      const astrBefore = ex.marketStates.get('ASTR').currentPrice;
      const longOpenRes = await (
        await fetch(`${app.url}/api/sim/margin/open`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'diana' },
          body: JSON.stringify({
            symbol: 'ASTR',
            side: 'LONG',
            leverage: 3,
            quantity: 5,
            takeProfitPrice: roundToStep(astrBefore * 1.15, 0.01),
            stopLossPrice: roundToStep(astrBefore * 0.90, 0.01)
          })
        })
      ).json();
      assert.equal(longOpenRes.ok, true);
      assert.equal(longOpenRes.position.stopLossPrice, roundToStep(astrBefore * 0.90, 0.01));

      // Trigger Margin LONG Take-Profit
      ex.marketStates.get('ASTR').currentPrice = roundToStep(astrBefore * 1.16, 0.01);
      ex.margin.checkLiquidations('ASTR');
      assert.equal(ex.store.getMarginPosition(longOpenRes.position.positionId).status, 'CLOSED_TP');

      // E. Short SELL (2x) opened with simultaneous TP (cover below) + SL (above)
      const cmpBefore = ex.marketStates.get('CMP').currentPrice;
      const shortOpenRes = await (
        await fetch(`${app.url}/api/sim/margin/open`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'evan' },
          body: JSON.stringify({
            symbol: 'CMP',
            side: 'SHORT',
            leverage: 2,
            quantity: 10,
            takeProfitPrice: roundToStep(cmpBefore * 0.85, 0.01),
            stopLossPrice: roundToStep(cmpBefore * 1.12, 0.01)
          })
        })
      ).json();
      assert.equal(shortOpenRes.ok, true);
      assert.equal(shortOpenRes.position.takeProfitPrice, roundToStep(cmpBefore * 0.85, 0.01));
      assert.equal(shortOpenRes.position.stopLossPrice, roundToStep(cmpBefore * 1.12, 0.01));

      // Trigger Short Stop-Loss
      ex.marketStates.get('CMP').currentPrice = roundToStep(cmpBefore * 1.13, 0.01);
      ex.margin.checkLiquidations('CMP');
      assert.equal(ex.store.getMarginPosition(shortOpenRes.position.positionId).status, 'CLOSED_SL');
    } finally {
      await app.close();
    }
  });

  it('20. Pending orders divergence %, cancel-all isolation, and Central Bank Autopilot <-> DeltaCB rate sync', async () => {
    // Spin up lightweight mock DeltaCB server starting at 4.50%
    let mockCbRate = 4.5;
    let mockCbUpdatedAt = Date.now() - 60_000;
    const mockCb = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/api/v1/policy/current') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ policyRate: mockCbRate, updatedAt: mockCbUpdatedAt }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/integrations/oxnet/policy-sync') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const parsed = JSON.parse(body || '{}');
        mockCbRate = Number(parsed.policyRate);
        mockCbUpdatedAt = Number(parsed.updatedAt || Date.now());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, policy: { policyRate: mockCbRate, updatedAt: mockCbUpdatedAt } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((resolve) => mockCb.listen(0, '127.0.0.1', resolve));
    const mockCbUrl = `http://127.0.0.1:${mockCb.address().port}`;

    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false,
      deltaCbUrl: mockCbUrl
    });
    try {
      const ex = app.exchange;
      const vrtxPrice = ex.marketStates.get('VRTX').currentPrice;
      const buyLimit = roundToStep(vrtxPrice * 0.80, 0.01);

      // Buy 2 VRTX first so Alice can place an out-of-band SELL LIMIT +25%, plus keep a BUY LIMIT -20%
      ex.submitOrder({ accountId: 'alice', symbol: 'VRTX', side: 'BUY', type: 'MARKET', quantity: 2, propagate: false });
      const vrtxNow = ex.marketStates.get('VRTX').currentPrice;
      const sellLimit = roundToStep(vrtxNow * 1.25, 0.01);
      ex.submitOrder({ accountId: 'alice', symbol: 'VRTX', side: 'BUY', type: 'LIMIT', price: buyLimit, quantity: 1, propagate: false });
      ex.submitOrder({ accountId: 'alice', symbol: 'VRTX', side: 'SELL', type: 'LIMIT', price: sellLimit, quantity: 1, propagate: false });
      // Bob's open order must NOT be cancelled when Alice hits Cancel All
      const bobOrder = ex.submitOrder({
        accountId: 'bob',
        symbol: 'OMNI',
        side: 'BUY',
        type: 'LIMIT',
        price: roundToStep(ex.marketStates.get('OMNI').currentPrice * 0.85, 0.01),
        quantity: 1,
        propagate: false
      });

      const alicePort = await (
        await fetch(`${app.url}/api/sim/accounts/alice/portfolio`, { headers: { 'X-Account-Id': 'alice' } })
      ).json();
      assert.equal(alicePort.openOrders.length, 2);
      const buyRow = alicePort.openOrders.find((o) => o.side === 'BUY');
      const sellRow = alicePort.openOrders.find((o) => o.side === 'SELL');
      assert.ok(buyRow.currentPrice > 0);
      assert.ok(buyRow.divergencePct < -15, `Expected negative divergence for -20% buy limit, got ${buyRow.divergencePct}`);
      assert.ok(Math.abs(sellRow.divergencePct - 25) < 1.5, `Expected ~+25% divergence, got ${sellRow.divergencePct}`);

      // Cancel All Orders for Alice
      const cancelAllRes = await (
        await fetch(`${app.url}/api/sim/orders/cancel-all`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Account-Id': 'alice' },
          body: JSON.stringify({})
        })
      ).json();
      assert.equal(cancelAllRes.ok, true);
      assert.equal(cancelAllRes.cancelledOrdersCount, 2);
      assert.equal(cancelAllRes.portfolio.openOrders.length, 0);
      assert.equal(ex.getPortfolio('bob').openOrders.length, 1);
      assert.equal(ex.getPortfolio('bob').openOrders[0].orderId, bobOrder.order.orderId);

      // Verify Central Bank Autopilot rate hike syncs to DeltaCB and refresh=1 does NOT revert to 4.5%
      ex.bonds.setAutopilotConfig({ enabled: true, mode: 'HAWKISH' });
      // Push rate up well above 4.5% (e.g., to 11.00% via Hawkish steps)
      for (let i = 0; i < 10; i++) {
        await (
          await fetch(`${app.url}/api/sim/central-bank/autopilot/step`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ propagateToMarkets: false })
          })
        ).json();
      }
      const afterHike = ex.bonds.getPolicyState().policyRate;
      assert.ok(afterHike >= 6.0, `Expected Hawkish autopilot hike well above 4.5%, got ${afterHike}%`);
      assert.equal(mockCbRate, afterHike, 'DeltaCB must receive autopilot rate immediately');

      // Even if remote DeltaCB briefly had a stale 4.5% older timestamp, refresh=1 MUST NOT revert to 4.5%
      mockCbRate = 4.5;
      mockCbUpdatedAt = Date.now() - 120_000;
      const refreshRes = await (await fetch(`${app.url}/api/sim/central-bank/state?refresh=1`)).json();
      assert.equal(refreshRes.policyRate, afterHike, 'refresh=1 must preserve newer local autopilot rate');
      assert.equal(mockCbRate, afterHike, 'refresh=1 must push newer local autopilot rate to DeltaCB');
    } finally {
      await app.close();
      await new Promise((resolve) => mockCb.close(resolve));
    }
  });

  it('21. Moderate autopilot stays in balanced corridor (2%-6.25%) & normalizes from 14%, plus interactive ETF/index candlestick charts', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      const ex = app.exchange;
      // 1. Simulate 100 Moderate autopilot steps from default 4.25% -> must stay within balanced [2.0%, 6.25%] corridor
      ex.bonds.setAutopilotConfig({ enabled: true, mode: 'MODERATE' });
      for (let i = 0; i < 100; i++) {
        const res = ex.bonds.runAutopilotStep({ propagateToMarkets: false });
        assert.ok(res.policy.policyRate <= 6.25, `Moderate must never hike into hawkish territory (step ${i}: ${res.policy.policyRate}%)`);
        assert.ok(res.policy.policyRate >= 2.0, `Moderate must stay >= 2.0% (step ${i}: ${res.policy.policyRate}%)`);
      }

      // 2. Seed an over-tightened 14% / 11.5% unemp state -> Moderate must actively cut & normalize back into <= 6.25%
      ex.bonds.applyCentralBankUpdate(
        { policyRate: 14.0, inflationCpi: 2.13, gdpGrowth: 7.5, unemploymentRate: 11.5, statement: 'Over-tightened stress' },
        { propagateToMarkets: false }
      );
      for (let i = 0; i < 60; i++) {
        ex.bonds.runAutopilotStep({ propagateToMarkets: false });
      }
      const normalized = ex.bonds.getPolicyState();
      assert.ok(normalized.policyRate <= 6.25 && normalized.policyRate >= 2.0, `Moderate failed to normalize from 14%: ${normalized.policyRate}%`);
      assert.ok(normalized.unemploymentRate < 8.0, `Expected unemployment normalization, got ${normalized.unemploymentRate}%`);

      // 3. Verify candlestick + volume chart data & CSV export for all 6 ETFs (0XAI composite + 5 cluster ETFs)
      const symbols = ['0XAI', 'SIHW', 'GRDP', 'CLDM', 'APAI', 'AGTX'];
      for (const sym of symbols) {
        const chartRes = await (await fetch(`${app.url}/api/sim/etfs/${sym}/chart`)).json();
        assert.equal(chartRes.etf.symbol, sym);
        assert.ok(Array.isArray(chartRes.candles15m) && chartRes.candles15m.length >= 500, `${sym} expected >= 500 15m candles`);
        assert.ok(Array.isArray(chartRes.candles1m) && chartRes.candles1m.length > 0, `${sym} expected 1m candles`);
        const lastBar = chartRes.candles15m[chartRes.candles15m.length - 1];
        assert.equal(lastBar.close, chartRes.etf.nav, `${sym} last candle close must equal live NAV`);
        assert.ok(lastBar.low <= lastBar.open && lastBar.low <= lastBar.close, `${sym} low invariant`);
        assert.ok(lastBar.high >= lastBar.open && lastBar.high >= lastBar.close, `${sym} high invariant`);
      }

      const csvRes = await fetch(`${app.url}/api/sim/etfs/0XAI/csv?interval=15m`);
      assert.equal(csvRes.status, 200);
      const csvText = await csvRes.text();
      assert.ok(csvText.startsWith('Timestamp,Date_UTC,Symbol,Interval,Open,High,Low,Close,Volume,SMA20'));
      assert.ok(csvText.includes(',0XAI,15m,'));
    } finally {
      await app.close();
    }
  });

  it('22. Single-port /news/ and /central-bank/ routing with Admin and Governor RBAC', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      // 1. News wire is served on the same port under /news/
      const newsHtmlRes = await fetch(`${app.url}/news/`);
      assert.equal(newsHtmlRes.status, 200);
      const newsHtml = await newsHtmlRes.text();
      assert.ok(newsHtml.includes('0xNews'), 'Expected 0xNews HTML at /news/');

      const newsStatusRes = await fetch(`${app.url}/news/api/status`);
      assert.equal(newsStatusRes.status, 200);
      const newsStatus = await newsStatusRes.json();
      assert.equal(newsStatus.exchangeConnected, true);

      // 2. Unauthenticated access to /central-bank/ is forbidden
      const unauthCbRes = await fetch(`${app.url}/central-bank/`);
      assert.equal(unauthCbRes.status, 403);

      // 3. Login as admin and verify /central-bank/ + cookie auth
      const adminLoginRes = await fetch(`${app.url}/api/sim/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: process.env.ADMIN_PASSWORD || 'admin2026' })
      });
      assert.equal(adminLoginRes.status, 200);
      const adminCookie = (adminLoginRes.headers.get('set-cookie') || '').split(';')[0];
      assert.ok(adminCookie.startsWith('aix_session='), 'Expected aix_session cookie on login');
      const adminLoginJson = await adminLoginRes.json();
      const adminToken = adminLoginJson.token;

      const adminCbRes = await fetch(`${app.url}/central-bank/`, {
        headers: { Cookie: adminCookie }
      });
      assert.equal(adminCbRes.status, 200);
      const adminCbHtml = await adminCbRes.text();
      assert.ok(adminCbHtml.includes('Central Bank'), 'Expected Central Bank HTML at /central-bank/');

      // 4. Login as student alice (not a governor) -> 403 on controls & /central-bank/, 200 on public metrics
      const aliceLoginRes = await fetch(`${app.url}/api/sim/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: process.env.STUDENT_PASSWORD || 'aix2026' })
      });
      assert.equal(aliceLoginRes.status, 200);
      const aliceCookie = (aliceLoginRes.headers.get('set-cookie') || '').split(';')[0];
      const aliceJson = await aliceLoginRes.json();
      const aliceToken = aliceJson.token;
      assert.equal(aliceJson.account.isGovernor, false);

      assert.equal((await fetch(`${app.url}/central-bank/`, { headers: { Cookie: aliceCookie } })).status, 403);
      assert.equal(
        (
          await fetch(`${app.url}/api/sim/central-bank/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-session-token': aliceToken },
            body: JSON.stringify({ action: 'rate-decision', deltaBps: 25 })
          })
        ).status,
        403
      );
      assert.equal(
        (
          await fetch(`${app.url}/api/sim/central-bank/autopilot/step`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-session-token': aliceToken },
            body: JSON.stringify({})
          })
        ).status,
        403
      );
      assert.equal(
        (await fetch(`${app.url}/api/sim/admin/monetary-history`, { headers: { 'x-session-token': aliceToken } })).status,
        403
      );

      // Public transparency endpoints remain accessible to non-governor students
      assert.equal(
        (await fetch(`${app.url}/api/sim/central-bank/state`, { headers: { 'x-session-token': aliceToken } })).status,
        200
      );
      assert.equal(
        (await fetch(`${app.url}/api/sim/bonds/offerings`, { headers: { 'x-session-token': aliceToken } })).status,
        200
      );

      // 5. Admin designates alice as a Central Bank Governor
      const grantRes = await fetch(`${app.url}/api/sim/admin/accounts/governor`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-session-token': adminToken },
        body: JSON.stringify({ accountId: 'alice', isGovernor: true })
      });
      assert.equal(grantRes.status, 200);
      const grantJson = await grantRes.json();
      assert.equal(grantJson.account.isGovernor, true);

      const aliceMe = await (
        await fetch(`${app.url}/api/sim/auth/me`, { headers: { 'x-session-token': aliceToken } })
      ).json();
      assert.equal(aliceMe.account.isGovernor, true);

      // Governor alice can now access /central-bank/, monetary history, and CB controls
      assert.equal((await fetch(`${app.url}/central-bank/`, { headers: { Cookie: aliceCookie } })).status, 200);
      assert.equal(
        (await fetch(`${app.url}/central-bank/api/v1/policy/current`, { headers: { Cookie: aliceCookie } })).status,
        200
      );
      assert.equal(
        (await fetch(`${app.url}/api/sim/admin/monetary-history`, { headers: { 'x-session-token': aliceToken } })).status,
        200
      );
      assert.equal(
        (
          await fetch(`${app.url}/api/sim/central-bank/autopilot/step`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-session-token': aliceToken },
            body: JSON.stringify({ propagateToMarkets: false })
          })
        ).status,
        200
      );

      // Governor alice still cannot access non-CB admin endpoints
      assert.equal(
        (await fetch(`${app.url}/api/sim/admin/backups`, { headers: { 'x-session-token': aliceToken } })).status,
        403
      );

      // 6. Admin revokes alice's Governor status
      const revokeRes = await fetch(`${app.url}/api/sim/admin/accounts/governor`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-session-token': adminToken },
        body: JSON.stringify({ accountId: 'alice', isGovernor: false })
      });
      assert.equal(revokeRes.status, 200);
      assert.equal((await fetch(`${app.url}/central-bank/`, { headers: { Cookie: aliceCookie } })).status, 403);
      assert.equal(
        (
          await fetch(`${app.url}/api/sim/central-bank/autopilot/step`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-session-token': aliceToken },
            body: JSON.stringify({})
          })
        ).status,
        403
      );
    } finally {
      await app.close();
    }
  });

  it('23. 0xNews enforces Admin-only editorial RBAC and removes internal metadata/day indicators from consumer UI & APIs', async () => {
    const app = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      // 1. Consumer HTML hides Editorial Desk tab and strips internal/day/DeepSeek jargon
      const newsHtml = await (await fetch(`${app.url}/news/`)).text();
      assert.ok(newsHtml.includes('id="nav-tab-newsroom"'), 'Expected Editorial Desk tab element');
      assert.ok(newsHtml.includes('class="nav-tab hidden" id="nav-tab-newsroom"'), 'Editorial Desk tab must be hidden by default');
      assert.ok(!newsHtml.includes('Internal newsroom controls'));
      assert.ok(!newsHtml.includes('sentiment metadata'));
      assert.ok(!newsHtml.includes('DeepSeek'));
      assert.ok(!newsHtml.includes('Day X of Y'));

      const newsAppJs = await (await fetch(`${app.url}/news/app.js`)).text();
      assert.ok(!newsAppJs.includes('Day ${a.currentDay} of ${a.duration}'));
      assert.ok(!newsAppJs.includes('Day ${s.arcDay} of ${s.arcDuration}'));
      assert.ok(!newsAppJs.includes('DeepSeek'));

      // 2. Unauthenticated & non-admin student checks
      const aliceLoginRes = await fetch(`${app.url}/api/sim/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: process.env.STUDENT_PASSWORD || 'aix2026' })
      });
      const aliceCookie = (aliceLoginRes.headers.get('set-cookie') || '').split(';')[0];

      const aliceMe = await (await fetch(`${app.url}/news/api/auth/me`, { headers: { Cookie: aliceCookie } })).json();
      assert.equal(aliceMe.isAdmin, false);

      const aliceStatus = await (await fetch(`${app.url}/news/api/status`, { headers: { Cookie: aliceCookie } })).json();
      assert.equal(aliceStatus.deepseek, undefined);
      assert.equal(aliceStatus.queueSummary, undefined);

      const aliceArcs = await (await fetch(`${app.url}/news/api/arcs`, { headers: { Cookie: aliceCookie } })).json();
      if (aliceArcs.length > 0) {
        assert.equal(aliceArcs[0].currentDay, undefined);
        assert.equal(aliceArcs[0].duration, undefined);
        assert.equal(aliceArcs[0].direction, undefined);
      }

      for (const [method, endpoint] of [
        ['POST', '/news/api/news/publish'],
        ['POST', '/news/api/news/daily-edition'],
        ['POST', '/news/api/news/earnings'],
        ['POST', '/news/api/news/schedule'],
        ['GET', '/news/api/queue'],
        ['POST', '/news/api/queue/publish-next'],
        ['GET', '/news/api/revisions'],
        ['GET', '/news/api/admin/deepseek']
      ]) {
        const res = await fetch(`${app.url}${endpoint}`, {
          method,
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          ...(method === 'POST' ? { body: '{}' } : {})
        });
        assert.equal(res.status, 403, `Expected 403 for student on ${method} ${endpoint}`);
      }

      // 3. Admin access succeeds
      const adminLoginRes = await fetch(`${app.url}/api/sim/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: process.env.ADMIN_PASSWORD || 'admin2026' })
      });
      const adminCookie = (adminLoginRes.headers.get('set-cookie') || '').split(';')[0];

      const adminMe = await (await fetch(`${app.url}/news/api/auth/me`, { headers: { Cookie: adminCookie } })).json();
      assert.equal(adminMe.isAdmin, true);

      const editionRes = await fetch(`${app.url}/news/api/news/daily-edition`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: '{}'
      });
      assert.equal(editionRes.status, 201);

      const publishRes = await fetch(`${app.url}/news/api/news/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ symbol: 'OHM', direction: 'UP', intensityWeight: 2 })
      });
      assert.equal(publishRes.status, 201);
    } finally {
      await app.close();
    }
  });

  it('24. Backups record live security prices, auto-save before database reset, and can be initialized from Admin UI', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aix-backup-reset-test-'));
    const dbPath = path.join(tmpDir, 'exchange.db');
    const backupDir = path.join(tmpDir, 'backups');
    const app = await createServer({
      dbPath,
      backupDir,
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    try {
      const adminLoginRes = await fetch(`${app.url}/api/sim/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: process.env.ADMIN_PASSWORD || 'admin2026' })
      });
      const adminToken = (await adminLoginRes.json()).token;

      // Verify Admin Dashboard exposes backup initialization controls
      const html = await (await fetch(`${app.url}/`)).text();
      assert.ok(html.includes('id="btn-admin-init-backup"'), 'Expected top-level Initialize Database Backup button in Admin UI');
      assert.ok(html.includes('id="btn-backup-now"'), 'Expected Initialize Backup Now button in backups panel');

      // Move OHM and NRG prices upward via real trades
      app.exchange.store.setBalance('alice', 'Δ', 1_000_000, 0);
      app.exchange.store.setBalance('bob', 'Δ', 1_000_000, 0);
      const initialOhm = app.exchange.marketStates.get('OHM').currentPrice;
      const ohmAsks = app.exchange.books.get('OHM').getDepth().asks;
      app.exchange.submitOrder({
        accountId: 'alice',
        symbol: 'OHM',
        side: 'BUY',
        type: 'LIMIT',
        price: Number(ohmAsks[1][0]),
        quantity: roundToStep(Number(ohmAsks[0][1]) + Number(ohmAsks[1][1]) * 0.5, 0.01),
        propagate: false
      });
      const nrgAsks = app.exchange.books.get('NRG').getDepth().asks;
      app.exchange.submitOrder({
        accountId: 'bob',
        symbol: 'NRG',
        side: 'BUY',
        type: 'LIMIT',
        price: Number(nrgAsks[1][0]),
        quantity: roundToStep(Number(nrgAsks[0][1]) + Number(nrgAsks[1][1]) * 0.5, 0.01),
        propagate: false
      });
      const movedOhm = app.exchange.marketStates.get('OHM').currentPrice;
      const movedNrg = app.exchange.marketStates.get('NRG').currentPrice;
      assert.ok(movedOhm > initialOhm, `Expected OHM price to rise above ${initialOhm}, got ${movedOhm}`);

      // Admin manually initializes a backup from the Admin API
      const manualBackupRes = await fetch(`${app.url}/api/sim/admin/backups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-session-token': adminToken },
        body: JSON.stringify({ reason: 'pre-class-checkpoint' })
      });
      assert.equal(manualBackupRes.status, 201);
      const manualJson = await manualBackupRes.json();
      assert.equal(manualJson.backup.reason, 'pre-class-checkpoint');
      assert.equal(manualJson.backup.securitiesCount, 24);
      assert.equal(manualJson.backup.securityPrices.OHM.currentPrice, movedOhm);
      assert.equal(manualJson.backup.securityPrices.NRG.currentPrice, movedNrg);

      // Trigger a full database reset -> prices return to initial AND pre-reset backup records moved prices
      const resetRes = await fetch(`${app.url}/api/sim/teacher/reset`, {
        method: 'POST',
        headers: { 'x-session-token': adminToken }
      });
      assert.equal(resetRes.status, 200);
      const resetJson = await resetRes.json();
      assert.equal(app.exchange.marketStates.get('OHM').currentPrice, initialOhm, 'Reset must restore catalog initial price');

      const preResetBackup = (resetJson.backups || []).find((b) => b.reason === 'pre-reset');
      assert.ok(preResetBackup, 'Reset must automatically create a pre-reset backup');
      assert.equal(preResetBackup.securityPrices.OHM.currentPrice, movedOhm, 'pre-reset backup must record OHM price before reset');
      assert.equal(preResetBackup.securityPrices.NRG.currentPrice, movedNrg, 'pre-reset backup must record NRG price before reset');

      // Roll back to pre-reset backup -> security prices are restored
      const restoreRes = await fetch(`${app.url}/api/sim/admin/backups/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-session-token': adminToken },
        body: JSON.stringify({ filename: preResetBackup.filename })
      });
      assert.equal(restoreRes.status, 200);
      assert.equal(app.exchange.marketStates.get('OHM').currentPrice, movedOhm, 'Restored DB must recover moved OHM price');
      assert.equal(app.exchange.marketStates.get('NRG').currentPrice, movedNrg, 'Restored DB must recover moved NRG price');
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
