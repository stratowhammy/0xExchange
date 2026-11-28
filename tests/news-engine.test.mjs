import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../server/index.mjs';
import { createNewsServer } from '../news-engine/server.mjs';

describe('0xNews Engine & 0xExchange API Integration', () => {
  it('1. Publishing a breaking story moves 0xExchange prices, triggers competitor inversion, and logs impact', async () => {
    const exchange = await createServer({ dbPath: ':memory:', port: 0, startScheduler: false });
    const news = await createNewsServer({
      dbPath: ':memory:',
      port: 0,
      exchangeUrl: exchange.url,
      startScheduler: false,
      seedInitial: true
    });

    try {
      const beforeVrtx = exchange.exchange.getAssetDossier('VRTX').market.currentPrice;
      const beforePhot = exchange.exchange.getAssetDossier('PHOT').market.currentPrice;

      const pubRes = await fetch(`${news.url}/api/news/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: 'VRTX',
          direction: 'UP',
          intensityWeight: 4,
          impactScope: 'COMPANY',
          competitorInversion: true,
          npcName: 'Dr. Harrison Wells'
        })
      });
      assert.equal(pubRes.status, 201);
      const pubJson = await pubRes.json();

      assert.equal(pubJson.story.targetSymbol, 'VRTX');
      assert.equal(pubJson.story.npcInvolved, 'Dr. Harrison Wells');
      assert.equal(pubJson.exchangeImpact.ok, true);
      assert.ok(pubJson.exchangeImpact.primaryImpact.priceAfter > beforeVrtx, 'VRTX should rise');
      assert.ok(pubJson.exchangeImpact.competitorInversions.length >= 1, 'Same-sector competitors should invert');

      const afterVrtx = exchange.exchange.getAssetDossier('VRTX').market.currentPrice;
      const afterPhot = exchange.exchange.getAssetDossier('PHOT').market.currentPrice;
      assert.ok(afterVrtx > beforeVrtx);
      assert.ok(afterPhot < beforePhot, 'PHOT should invert downward on VRTX competitor inversion');

      const eventsRes = await fetch(`${exchange.url}/api/sim/events?limit=10`);
      const events = await eventsRes.json();
      assert.ok(events.some((e) => e.eventType === 'NEWS' && e.symbol === 'VRTX'));
    } finally {
      await news.close();
      await exchange.close();
    }
  });

  it('2. Daily Edition publishes 8 stories and advances 5-day HEADLINE & 3-day MULTIDAY arcs', async () => {
    const exchange = await createServer({ dbPath: ':memory:', port: 0, startScheduler: false });
    const news = await createNewsServer({
      dbPath: ':memory:',
      port: 0,
      exchangeUrl: exchange.url,
      startScheduler: false,
      seedInitial: false
    });

    try {
      const ed1 = await (await fetch(`${news.url}/api/news/daily-edition`, { method: 'POST', body: '{}' })).json();
      assert.equal(ed1.count, 8);
      assert.equal(ed1.activeArcs.length, 3);
      assert.ok(ed1.activeArcs.some((a) => a.type === 'HEADLINE' && a.currentDay === 1));
      assert.equal(ed1.activeArcs.filter((a) => a.type === 'MULTIDAY' && a.currentDay === 1).length, 2);

      const ed2 = await (await fetch(`${news.url}/api/news/daily-edition`, { method: 'POST', body: '{}' })).json();
      assert.equal(ed2.count, 8);
      assert.ok(ed2.activeArcs.some((a) => a.type === 'HEADLINE' && a.currentDay === 2));
      assert.equal(ed2.activeArcs.filter((a) => a.type === 'MULTIDAY' && a.currentDay === 2).length, 2);
    } finally {
      await news.close();
      await exchange.close();
    }
  });

  it('3. Quarterly Earnings Report scores 72h sentiment and standalone newspaper UI serves 200', async () => {
    const exchange = await createServer({ dbPath: ':memory:', port: 0, startScheduler: false });
    const news = await createNewsServer({
      dbPath: ':memory:',
      port: 0,
      exchangeUrl: exchange.url,
      startScheduler: false,
      seedInitial: true
    });

    try {
      const earnRes = await fetch(`${news.url}/api/news/earnings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'OMNI' })
      });
      assert.equal(earnRes.status, 201);
      const earnJson = await earnRes.json();
      assert.equal(earnJson.report.isEarningsReport, true);
      assert.equal(earnJson.report.targetSymbol, 'OMNI');
      assert.equal(earnJson.exchangeImpact.ok, true);

      const uiRes = await fetch(`${news.url}/`);
      assert.equal(uiRes.status, 200);
      assert.ok((uiRes.headers.get('cache-control') || '').includes('no-store'));
      const html = await uiRes.text();
      assert.ok(html.includes('0xNews'));

      const jsRes = await fetch(`${news.url}/app.js`);
      assert.equal(jsRes.status, 200);
    } finally {
      await news.close();
      await exchange.close();
    }
  });
});
