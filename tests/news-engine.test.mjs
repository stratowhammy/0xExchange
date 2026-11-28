import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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

  it('4. Prewritten 40-story sequence covers all 24 securities and uses zero LLM calls when conditions do not trigger', async () => {
    const mockCalls = [];
    const mockDeepSeek = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      mockCalls.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{}' } }] }));
    });
    await new Promise((r) => mockDeepSeek.listen(0, '127.0.0.1', r));
    const mockUrl = `http://127.0.0.1:${mockDeepSeek.address().port}/v1/chat/completions`;

    const exchange = await createServer({ dbPath: ':memory:', port: 0, startScheduler: false });
    const news = await createNewsServer({
      dbPath: ':memory:',
      port: 0,
      exchangeUrl: exchange.url,
      startScheduler: false,
      seedInitial: false,
      deepseekApiKey: 'test-deepseek-key',
      deepseekApiUrl: mockUrl
    });

    try {
      const qRes = await (await fetch(`${news.url}/api/queue`)).json();
      assert.equal(qRes.summary.total, 40);
      assert.equal(qRes.summary.queued, 40);
      const uniqueSymbols = new Set(qRes.stories.map((q) => q.story.targetSymbol));
      assert.equal(uniqueSymbols.size, 24, 'Prewritten calendar must cover all 24 exchange securities');

      // Default DeepSeek model must be deepseek-v4-pro
      const dsCfg = await (await fetch(`${news.url}/api/admin/deepseek`)).json();
      assert.equal(dsCfg.model, 'deepseek-v4-pro');
      assert.equal(dsCfg.hasApiKey, true);

      // Publish S01 under normal baseline conditions -> should NOT call DeepSeek
      const pub = await (
        await fetch(`${news.url}/api/queue/publish-next`, { method: 'POST', body: '{}' })
      ).json();
      assert.equal(pub.story.storyKey, 'S01');
      assert.equal(pub.wasRevised, false);
      assert.equal(mockCalls.length, 0, 'Zero DeepSeek compute should be spent when no condition triggers');
    } finally {
      await news.close();
      await exchange.close();
      await new Promise((r) => mockDeepSeek.close(r));
    }
  });

  it('5. Condition triggers JIT DeepSeek v4-pro rewrite, flags downstream stories without premature calls, and toggles to deepseek-flash', async () => {
    const mockCalls = [];
    const mockDeepSeek = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const promptPayload = JSON.parse(body.messages[1].content);
      mockCalls.push({ model: body.model, payload: promptPayload });

      const storyKey = promptPayload.story.storyKey;
      const sym = promptPayload.story.targetSymbol;
      const responseObj = {
        headline: `[Revised ${storyKey}] Live Market Update on ${sym}`,
        summary: `Revised summary for ${storyKey} reflecting live market conditions.`,
        context: `${promptPayload.editorialGuidelines.preserveCompanyMarkdownLink} saw updated live market action in ${storyKey}.\n\nTraders adjusted positions after live conditions shifted on 0xExchange.\n\nAnalysts will track follow-through across the next trading session.`,
        expectedOutcome: `Updated outlook for ${sym} following live revision.`,
        updatedTags: [...promptPayload.story.tags, 'RevisedLive'],
        updatedDirection: promptPayload.story.direction,
        updatedIntensityWeight: promptPayload.story.intensityWeight,
        changeSummary: `Adjusted ${storyKey} for live market conditions.`,
        alteredFacts: [`${storyKey} revised using ${body.model}`],
        downstreamImpactFlag: true,
        downstreamRevisionGuidance: `Reference revised ${storyKey} market conditions when publishing follow-ups.`
      };

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(responseObj) } }]
        })
      );
    });
    await new Promise((r) => mockDeepSeek.listen(0, '127.0.0.1', r));
    const mockUrl = `http://127.0.0.1:${mockDeepSeek.address().port}/v1/chat/completions`;

    const exchange = await createServer({ dbPath: ':memory:', port: 0, startScheduler: false });
    const news = await createNewsServer({
      dbPath: ':memory:',
      port: 0,
      exchangeUrl: exchange.url,
      startScheduler: false,
      seedInitial: false,
      deepseekApiKey: 'test-deepseek-key',
      deepseekApiUrl: mockUrl
    });

    try {
      // Push NRG price above 96 Δ to trigger S02's price_above condition
      const nrgState = exchange.exchange.marketStates.get('NRG');
      nrgState.currentPrice = 102.5;
      exchange.exchange.store.upsertMarketState(nrgState);

      // Preview schema before publishing S02
      const schemaPreview = await (await fetch(`${news.url}/api/queue/S02/schema`)).json();
      assert.equal(schemaPreview.shouldRevise, true);
      assert.ok(schemaPreview.triggeredConditions.some((c) => c.id === 'nrg_price_already_high'));
      assert.equal(schemaPreview.payload.schemaVersion, 'revision_request_v1');
      assert.equal(mockCalls.length, 0, 'Previewing schema must not call DeepSeek');

      // Publish S02 -> JIT revision fires using default deepseek-v4-pro
      const pubS02 = await (
        await fetch(`${news.url}/api/queue/S02/publish`, { method: 'POST', body: '{}' })
      ).json();
      assert.equal(pubS02.wasRevised, true);
      assert.equal(pubS02.story.wasRevised, true);
      assert.equal(pubS02.revision.modelUsed, 'deepseek-v4-pro');
      assert.equal(mockCalls.length, 1);
      assert.equal(mockCalls[0].model, 'deepseek-v4-pro');
      assert.equal(mockCalls[0].payload.schemaVersion, 'revision_request_v1');

      // Downstream stories referencing S02 (like S04, S05, S10) must be flagged WITHOUT premature DeepSeek calls
      assert.ok(pubS02.flaggedDownstream.includes('S04'));
      assert.ok(pubS02.flaggedDownstream.includes('S10'));
      assert.equal(mockCalls.length, 1, 'Flagging downstream stories must NOT trigger premature LLM calls');

      const qAfter = await (await fetch(`${news.url}/api/queue`)).json();
      const s04Row = qAfter.stories.find((q) => q.storyKey === 'S04');
      assert.equal(s04Row.needsRevision, true);
      assert.ok(s04Row.revisionReasons.some((r) => r.type === 'UPSTREAM_STORY_ALTERED' && r.sourceStoryKey === 'S02'));

      // Admin toggles model to deepseek-flash
      const toggleRes = await (
        await fetch(`${news.url}/api/admin/deepseek`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-flash' })
        })
      ).json();
      assert.equal(toggleRes.model, 'deepseek-flash');

      // Publish flagged downstream story S04 -> JIT revision runs now with deepseek-flash and includes upstreamChanges from S02
      const pubS04 = await (
        await fetch(`${news.url}/api/queue/S04/publish`, { method: 'POST', body: '{}' })
      ).json();
      assert.equal(pubS04.wasRevised, true);
      assert.equal(pubS04.revision.modelUsed, 'deepseek-flash');
      assert.equal(mockCalls.length, 2);
      assert.equal(mockCalls[1].model, 'deepseek-flash');
      assert.ok(
        mockCalls[1].payload.upstreamChanges.some((u) => u.sourceStoryKey === 'S02'),
        'Downstream JIT revision payload must include upstream change log from S02'
      );

      // Revisions audit log records both revisions
      const revLog = await (await fetch(`${news.url}/api/revisions`)).json();
      assert.equal(revLog.length, 2);
    } finally {
      await news.close();
      await exchange.close();
      await new Promise((r) => mockDeepSeek.close(r));
    }
  });

  it('6. News cycle synchronizes release pace with 0xExchange 60x simulator speed and pause state', async () => {
    const exchange = await createServer({ dbPath: ':memory:', port: 0, startScheduler: false });
    const news = await createNewsServer({
      dbPath: ':memory:',
      port: 0,
      exchangeUrl: exchange.url,
      startScheduler: false,
      seedInitial: false,
      autoIntervalMs: 20 * 60 * 1000 // 20 simulated minutes
    });

    try {
      const beforeStatus = await (await fetch(`${news.url}/api/status`)).json();
      assert.equal(beforeStatus.schedule.simSpeedMultiplier, 1);
      assert.equal(beforeStatus.schedule.effectiveIntervalMs, 1200000);

      // Admin cranks 0xExchange up to 60x speed
      const speedRes = await fetch(`${exchange.url}/api/sim/teacher/speed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ speedMultiplier: 60 })
      });
      assert.equal(speedRes.status, 200);

      // Query 0xNews status (which syncs speed from 0xExchange) -> 20 min / 60 = 20s
      const after60x = await (await fetch(`${news.url}/api/status`)).json();
      assert.equal(after60x.schedule.simSpeedMultiplier, 60);
      assert.equal(after60x.schedule.effectiveIntervalMs, 20000);
      assert.equal(after60x.schedule.effectivePaused, false);

      // Pause 0xExchange -> 0xNews pauses automatically
      await fetch(`${exchange.url}/api/sim/teacher/speed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: true })
      });
      const afterPause = await (await fetch(`${news.url}/api/status`)).json();
      assert.equal(afterPause.schedule.simPaused, true);
      assert.equal(afterPause.schedule.effectivePaused, true);

      // Front page HTML includes the Following Stories slot directly below the lead headline
      const html = await (await fetch(`${news.url}/`)).text();
      assert.ok(html.includes('id="lead-following-slot"'));
    } finally {
      await news.close();
      await exchange.close();
    }
  });

  it('7. 0xNews synchronizes operating hours with 0xExchange and halts wire outside Mon-Fri 7:45 AM-2:45 PM EST', async () => {
    const exchange = await createServer({
      dbPath: ':memory:',
      port: 0,
      startScheduler: false,
      enableCentralBankSync: false
    });
    const news = await createNewsServer({
      dbPath: ':memory:',
      port: 0,
      exchangeUrl: exchange.url,
      startScheduler: false,
      seedInitial: true
    });

    try {
      const initial = await (await fetch(`${news.url}/api/status`)).json();
      assert.equal(initial.schedule.marketHoursMode, 'ALWAYS_OPEN_24_7');
      assert.equal(initial.schedule.marketNewsOpen, true);
      assert.equal(initial.schedule.effectivePaused, false);

      // Toggle 0xExchange to Mon–Fri 7:45 AM–2:45 PM EST and verify 0xNews picks up the mode
      await fetch(`${exchange.url}/api/sim/market-hours`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'MARKET_HOURS_MF' })
      });
      const synced = await (await fetch(`${news.url}/api/status`)).json();
      assert.equal(synced.schedule.marketHoursMode, 'MARKET_HOURS_MF');

      // Simulate after-hours closure sync -> wire must halt automatically
      const halted = await (
        await fetch(`${news.url}/api/news/sync-speed`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            speedMultiplier: 1,
            paused: false,
            marketHoursMode: 'MARKET_HOURS_MF',
            marketPhase: 'CLOSED_ACCEPTING_BACKORDERS',
            marketOpen: false,
            newsOpen: false
          })
        })
      ).json();
      assert.equal(halted.marketNewsOpen, false);
      assert.equal(halted.effectivePaused, true);

      // Simulate 7:45 AM ET open -> wire resumes automatically
      const resumed = await (
        await fetch(`${news.url}/api/news/sync-speed`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            speedMultiplier: 1,
            paused: false,
            marketHoursMode: 'MARKET_HOURS_MF',
            marketPhase: 'OPEN',
            marketOpen: true,
            newsOpen: true
          })
        })
      ).json();
      assert.equal(resumed.marketNewsOpen, true);
      assert.equal(resumed.effectivePaused, false);
    } finally {
      await news.close();
      await exchange.close();
    }
  });
});
