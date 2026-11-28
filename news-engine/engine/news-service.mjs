import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NewsStore } from '../db/news-store.mjs';
import { DeepSeekRewriter } from './deepseek-rewriter.mjs';
import { ExchangeBridge } from './exchange-bridge.mjs';
import {
  buildDeepSeekRevisionPayload,
  evaluateRevisionConditions,
  resolveStoryPlaceholders
} from './revision-schema.mjs';
import {
  generateEarningsArticle,
  generateNewsStory,
  selectNpc,
  selectOutlet,
  selectReporter
} from './story-generator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PREWRITTEN_CALENDAR = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '..', 'config', 'prewritten-stories.json'), 'utf8')
);

export class NewsService {
  constructor({
    dbPath,
    exchangeUrl = process.env.EXCHANGE_URL || 'http://127.0.0.1:8080',
    newsBaseUrl = process.env.NEWS_PUBLIC_URL || 'http://127.0.0.1:8095',
    autoIntervalMs = Number(process.env.NEWS_AUTO_INTERVAL_MS || 20 * 60 * 1000),
    paused = false,
    seedInitial = true,
    deepseekModel = process.env.DEEPSEEK_MODEL || null,
    deepseekApiKey = process.env.DEEPSEEK_API_KEY || null,
    deepseekApiUrl = process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/v1/chat/completions'
  } = {}) {
    this.store = new NewsStore(dbPath);
    this.bridge = new ExchangeBridge({ exchangeUrl, newsBaseUrl });
    this.rewriter = new DeepSeekRewriter({
      store: this.store,
      model: deepseekModel,
      apiKey: deepseekApiKey,
      apiUrl: deepseekApiUrl
    });
    this.autoIntervalMs = autoIntervalMs;
    this.paused = paused;
    this.syncWithSimSpeed = true;
    this.simSpeedMultiplier = 1;
    this.simPaused = false;
    this.marketHoursMode = 'ALWAYS_OPEN_24_7';
    this.marketPhase = 'OPEN_24_7';
    this.marketNewsOpen = true;
    this.lastSpeedSyncAt = null;
    this.subscribers = new Set();
    this.timer = null;
    this.speedSyncTimer = null;
    this._autoPublishing = false;
    this.lastAutoRunAt = null;
    this.nextAutoRunAt = Date.now() + this.effectiveAutoIntervalMs();

    // Seed the ordered 40-story prewritten release sequence
    if (this.store.countQueuedStories() === 0 && Array.isArray(PREWRITTEN_CALENDAR.stories)) {
      this.store.seedStoryQueue(PREWRITTEN_CALENDAR.stories);
    }

    if (seedInitial && this.store.countStories() === 0) {
      this._seedFrontPageSync();
    }
  }

  close() {
    this.stopScheduler();
    this.store.close();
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
        // ignore broken SSE client
      }
    }
  }

  getDeepSeekConfig() {
    return this.rewriter.getConfig();
  }

  setDeepSeekConfig(opts = {}) {
    const cfg = this.rewriter.setConfig(opts);
    this._emit('config', cfg);
    return cfg;
  }

  getQueueSummary() {
    const all = this.store.getStoryQueue();
    const queued = all.filter((q) => q.status === 'QUEUED');
    const flagged = queued.filter((q) => q.needsRevision);
    const published = all.filter((q) => q.status !== 'QUEUED');
    const revised = all.filter((q) => q.status === 'REVISED_PUBLISHED');
    return {
      total: all.length,
      queued: queued.length,
      flaggedForRevision: flagged.length,
      published: published.length,
      revisedAndPublished: revised.length,
      nextStoryKey: queued[0]?.storyKey || null,
      nextHeadline: queued[0]?.story?.headline || null
    };
  }

  getQueue() {
    return this.store.getStoryQueue();
  }

  getRevisions(limit = 50) {
    return this.store.getRevisions(limit);
  }

  flagQueuedStory(storyKey, reason = 'Flagged by editorial desk for live pre-publish revision.') {
    const updated = this.store.flagStoryForRevision(storyKey, {
      type: 'MANUAL_EDITOR_FLAG',
      reason,
      flaggedAt: Date.now()
    });
    if (!updated) {
      throw new Error(`Queued story "${storyKey}" not found or already published.`);
    }
    this._emit('queue', { storyKey: updated.storyKey, needsRevision: true });
    return updated;
  }

  _collectUpstreamChanges(queuedItem) {
    const changes = [];
    const seen = new Set();

    for (const r of queuedItem.revisionReasons || []) {
      if (r.type === 'UPSTREAM_STORY_ALTERED' && !seen.has(r.sourceStoryKey)) {
        seen.add(r.sourceStoryKey);
        changes.push({
          sourceStoryKey: r.sourceStoryKey,
          originalHeadline: r.originalHeadline,
          revisedHeadline: r.revisedHeadline,
          changeSummary: r.changeSummary,
          alteredFacts: r.alteredFacts || [],
          downstreamRevisionGuidance: r.downstreamRevisionGuidance || '',
          revisedAt: r.revisedAt
        });
      }
    }

    const depRevs = this.store.getRevisionsForStoryKeys(queuedItem.dependsOn || []);
    for (const rev of depRevs) {
      if (!seen.has(rev.storyKey)) {
        seen.add(rev.storyKey);
        changes.push({
          sourceStoryKey: rev.storyKey,
          originalHeadline: rev.originalHeadline,
          revisedHeadline: rev.revisedHeadline,
          changeSummary: rev.changeSummary,
          alteredFacts: rev.alteredFacts || [],
          downstreamRevisionGuidance: rev.downstreamGuidance || '',
          revisedAt: rev.revisedAt
        });
      }
    }

    return changes;
  }

  /**
   * Previews the exact JIT condition check and DeepSeek `revision_request_v1` schema payload
   * for any queued story without executing a rewrite or publishing.
   */
  async previewRevisionSchema(storyKey) {
    const queuedItem = this.store.getQueuedStoryByKey(storyKey);
    if (!queuedItem) throw new Error(`Story key not found in release queue: ${storyKey}`);

    const snapshot = await this.bridge.fetchMarketSnapshot();
    const { shouldRevise, triggeredConditions } = evaluateRevisionConditions(queuedItem, snapshot);
    const upstreamChanges = this._collectUpstreamChanges(queuedItem);
    const { payload, messages } = buildDeepSeekRevisionPayload({
      queuedStory: queuedItem,
      marketSnapshot: snapshot,
      triggeredConditions,
      upstreamChanges,
      model: this.rewriter.model,
      exchangeUrl: this.bridge.exchangeUrl
    });

    return {
      storyKey: queuedItem.storyKey,
      status: queuedItem.status,
      shouldRevise,
      triggeredConditions,
      upstreamChanges,
      deepseekModel: this.rewriter.model,
      payload,
      messages
    };
  }

  /**
   * Evaluates live market/supply/macro/upstream conditions IMMEDIATELY before publishing
   * a prewritten story. Calls DeepSeek ONLY if revision is required (or forced).
   * Logs changes and flags downstream `dependsOn` stories for their own JIT revision later.
   */
  async publishQueuedStoryByKey(storyKey, { forceRevision = false, offsetMs = 0, emitEvent = true } = {}) {
    const queuedItem = this.store.getQueuedStoryByKey(storyKey);
    if (!queuedItem) throw new Error(`Story key not found in release queue: ${storyKey}`);
    if (queuedItem.status !== 'QUEUED') {
      throw new Error(`Story ${queuedItem.storyKey} has already been published (status: ${queuedItem.status}).`);
    }

    const snapshot = await this.bridge.fetchMarketSnapshot();
    const s = queuedItem.story;
    const targetAsset =
      snapshot.marketsBySymbol[s.targetSymbol] ||
      this.bridge.fallbackCatalog.assets.find((a) => a.symbol === s.targetSymbol) ||
      snapshot.markets[0];

    const { shouldRevise, triggeredConditions } = evaluateRevisionConditions(queuedItem, snapshot);
    const upstreamChanges = this._collectUpstreamChanges(queuedItem);

    let headline = s.headline;
    let summary = s.summary;
    let context = resolveStoryPlaceholders(s.context, this.bridge.exchangeUrl);
    let expectedOutcome = s.expectedOutcome;
    let tags = Array.isArray(s.tags) ? [...s.tags] : [s.targetSymbol];
    let direction = s.direction;
    let intensityWeight = s.intensityWeight;

    let wasRevised = false;
    let revisionSummary = null;
    let revisionModel = null;
    let revisionMeta = null;

    if (shouldRevise || forceRevision) {
      const reasonsForRewrite =
        triggeredConditions.length > 0
          ? triggeredConditions
          : [
              {
                id: 'forced_revision',
                type: 'manual_editor_flag',
                symbol: s.targetSymbol,
                severity: 'MEDIUM',
                reason: 'Editorial desk requested a live pre-publish revision.',
                observedValue: targetAsset ? `Δ${Number(targetAsset.currentPrice).toFixed(2)}` : 'Live',
                expectedRule: 'Manual pre-publish revision',
                editorialDirective: 'Refresh article details and tone to reflect live market conditions.'
              }
            ];

      const rewriteRes = await this.rewriter.rewriteStoryJustInTime({
        queuedStory: queuedItem,
        marketSnapshot: snapshot,
        triggeredConditions: reasonsForRewrite,
        upstreamChanges,
        exchangeUrl: this.bridge.exchangeUrl
      });

      const r = rewriteRes.revised;
      headline = r.headline;
      summary = r.summary;
      context = r.context;
      expectedOutcome = r.expectedOutcome;
      tags = r.updatedTags;
      direction = r.updatedDirection;
      intensityWeight = r.updatedIntensityWeight;
      wasRevised = true;
      revisionSummary = r.changeSummary;
      revisionModel = rewriteRes.modelUsed;
      revisionMeta = {
        ...rewriteRes,
        triggeredConditions: reasonsForRewrite,
        upstreamChanges
      };
    }

    const now = Date.now() + offsetMs;

    // Update or create Following Story arc if part of a HEADLINE or MULTIDAY sequence
    let arcId = null;
    let arcType = null;
    let arcDay = null;
    let arcDuration = null;
    if (s.slotType === 'HEADLINE' || s.slotType === 'MULTIDAY') {
      arcId = s.arcKey || `arc_${s.slotType}_${s.targetSymbol}`;
      arcType = s.slotType;
      arcDay = Number(s.arcDay || 1);
      arcDuration = Number(s.arcDuration || (s.slotType === 'HEADLINE' ? 5 : 3));

      const existingArc = this.store.getArcById(arcId);
      const history = existingArc ? [...existingArc.history, headline] : [headline];
      this.store.upsertArc({
        id: arcId,
        type: arcType,
        symbol: s.targetSymbol,
        sector: targetAsset?.sector || 'AI Markets',
        niche: targetAsset?.tagline || s.summary,
        direction,
        intensity: intensityWeight,
        duration: arcDuration,
        currentDay: arcDay,
        active: arcDay < arcDuration,
        history,
        updatedAt: now
      });
    }

    const saved = this.store.insertStory({
      storyKey: queuedItem.storyKey,
      headline,
      context,
      summary,
      expectedOutcome,
      targetSymbol: s.targetSymbol,
      targetSector: targetAsset?.sector || 'AI Markets',
      targetSpecialty: targetAsset?.tagline || s.summary,
      impactScope: s.impactScope || 'COMPANY',
      direction,
      intensityWeight,
      competitorInversion: Boolean(s.competitorInversion),
      npcInvolved: s.npcInvolved,
      outlet: s.outlet,
      reporter: s.reporter,
      tags,
      arcId,
      arcType,
      arcDay,
      arcDuration,
      isEarningsReport: false,
      wasRevised,
      revisionSummary,
      revisionModel,
      publishedAt: now
    });

    const impact = await this.bridge.dispatchStoryImpact(saved);
    const finalStory = impact.ok ? this.store.updateStoryImpact(saved.id, impact) : saved;

    this.store.markQueuedStoryPublished(queuedItem.storyKey, finalStory.id, now, wasRevised);

    let revisionRecord = null;
    let flaggedDownstream = [];
    if (wasRevised && revisionMeta) {
      const r = revisionMeta.revised;
      if (r.downstreamImpactFlag) {
        flaggedDownstream = this.store.flagDownstreamStories(
          queuedItem.storyKey,
          {
            originalHeadline: s.headline,
            revisedHeadline: headline,
            changeSummary: r.changeSummary,
            alteredFacts: r.alteredFacts,
            downstreamRevisionGuidance: r.downstreamRevisionGuidance,
            revisedAt: now
          },
          s.arcKey
        );
      }

      revisionRecord = this.store.insertRevision({
        storyKey: queuedItem.storyKey,
        publishedStoryId: finalStory.id,
        modelUsed: revisionMeta.modelUsed,
        usedFallback: revisionMeta.usedFallback,
        triggerReasons: revisionMeta.triggeredConditions,
        upstreamChanges: revisionMeta.upstreamChanges,
        originalHeadline: s.headline,
        revisedHeadline: headline,
        changeSummary: r.changeSummary,
        alteredFacts: r.alteredFacts,
        downstreamImpactFlag: r.downstreamImpactFlag,
        downstreamGuidance: r.downstreamRevisionGuidance,
        flaggedDownstream,
        promptPayload: revisionMeta.promptPayload,
        revisedAt: now
      });
    }

    if (emitEvent) {
      this._emit('story', finalStory);
    }

    return {
      story: finalStory,
      exchangeImpact: impact,
      wasRevised,
      revision: revisionRecord,
      flaggedDownstream
    };
  }

  async publishNextQueuedStory({ forceRevision = false } = {}) {
    const next = this.store.getNextQueuedStory();
    if (!next) {
      return this.publishBreakingStory();
    }
    return this.publishQueuedStoryByKey(next.storyKey, { forceRevision });
  }

  _seedFrontPageSync() {
    const assets = this.bridge.fallbackCatalog.assets;
    const now = Date.now();
    const picks = [
      { idx: 4, type: 'HEADLINE', duration: 5, dir: 'UP', intensity: 4, offsetMs: -3 * 3600_000 },   // VRTX
      { idx: 2, type: 'MULTIDAY', duration: 3, dir: 'UP', intensity: 3, offsetMs: -2 * 3600_000 },   // NRG
      { idx: 11, type: 'SINGLE', duration: 1, dir: 'DOWN', intensity: 2, offsetMs: -1 * 3600_000 },  // MGLM
      { idx: 15, type: 'SINGLE', duration: 1, dir: 'UP', intensity: 3, offsetMs: -30 * 60_000 }      // KOVA
    ];

    for (const p of picks) {
      const asset = assets[p.idx] || assets[0];
      const npc = selectNpc();
      const outlet = selectOutlet();
      const reporter = selectReporter();
      let arc = null;
      if (p.type !== 'SINGLE') {
        arc = {
          id: `arc_${now}_${p.type}_${asset.symbol}`,
          type: p.type,
          symbol: asset.symbol,
          sector: asset.sector,
          niche: asset.tagline,
          direction: p.dir,
          intensity: p.intensity,
          duration: p.duration,
          currentDay: 1,
          active: true,
          history: [],
          updatedAt: now + p.offsetMs
        };
      }

      const npcFull = `${npc.name}, ${npc.title} at ${npc.institution}`;
      const link = `[${asset.name}](${this.bridge.exchangeUrl}/?symbol=${asset.symbol})`;
      const headline = arc
        ? `${asset.name} (${asset.symbol}) Draws Heavy Market Focus Across ${asset.sector}`
        : `${asset.name} (${asset.symbol}) Sets Key Watchpoints for Today's Session`;

      const context = [
        `Market desks opened the session tracking ${link} (${asset.symbol}) near Δ${asset.initialPrice.toFixed(2)} as traders weighed ${p.dir === 'UP' ? asset.keyCatalysts.toLowerCase() : asset.keyRisks.toLowerCase()}.`,
        `Speaking on today's outlook, ${npcFull} noted that ${asset.name}'s position in ${asset.sector} makes it a bellwether for portfolios across 0xExchange.`
      ].join('\n\n');

      if (arc) {
        arc.history.push(headline);
        this.store.upsertArc(arc);
      }

      this.store.insertStory({
        headline,
        context,
        summary: `${asset.name} (${asset.symbol}) opens the trading session in focus.`,
        expectedOutcome: `Market watchers are monitoring ${asset.symbol} and connected ${asset.sector} peers.`,
        targetSymbol: asset.symbol,
        targetSector: asset.sector,
        targetSpecialty: asset.tagline,
        impactScope: p.type === 'HEADLINE' ? 'SECTOR' : 'COMPANY',
        direction: p.dir,
        intensityWeight: p.intensity,
        competitorInversion: p.idx === 15,
        npcInvolved: npc.name,
        outlet: outlet.name,
        reporter: reporter.name,
        tags: [asset.symbol, asset.sector, npc.name],
        arcId: arc?.id ?? null,
        arcType: arc?.type ?? null,
        arcDay: arc?.currentDay ?? null,
        arcDuration: arc?.duration ?? null,
        isEarningsReport: false,
        dispatched: false,
        exchangeImpact: null,
        publishedAt: now + p.offsetMs
      });
    }
  }

  effectiveAutoIntervalMs() {
    const mult = this.syncWithSimSpeed ? Math.max(0.1, Number(this.simSpeedMultiplier) || 1) : 1;
    return Math.max(3000, Math.round(this.autoIntervalMs / mult));
  }

  applyExchangeSpeed({
    speedMultiplier = null,
    paused = null,
    marketHoursMode = null,
    marketPhase = null,
    newsOpen = null,
    marketOpen = null
  } = {}) {
    let changed = false;
    const now = Date.now();
    const prevEffective = this.effectiveAutoIntervalMs();

    if (speedMultiplier !== null && speedMultiplier !== undefined) {
      const nextMult = Number(speedMultiplier);
      if (Number.isFinite(nextMult) && nextMult > 0 && nextMult <= 500 && nextMult !== this.simSpeedMultiplier) {
        this.simSpeedMultiplier = nextMult;
        changed = true;
      }
    }
    if (paused !== null && paused !== undefined) {
      const nextPaused = Boolean(paused);
      if (nextPaused !== this.simPaused) {
        this.simPaused = nextPaused;
        changed = true;
      }
    }
    if (marketHoursMode !== null && marketHoursMode !== undefined && marketHoursMode !== this.marketHoursMode) {
      this.marketHoursMode = String(marketHoursMode);
      changed = true;
    }
    if (marketPhase !== null && marketPhase !== undefined && marketPhase !== this.marketPhase) {
      this.marketPhase = String(marketPhase);
      changed = true;
    }
    const openFlag = newsOpen !== null && newsOpen !== undefined ? newsOpen : marketOpen;
    if (openFlag !== null && openFlag !== undefined) {
      const nextNewsOpen = Boolean(openFlag);
      if (nextNewsOpen !== this.marketNewsOpen) {
        this.marketNewsOpen = nextNewsOpen;
        changed = true;
      }
    }
    this.lastSpeedSyncAt = now;

    if (changed) {
      const nextEffective = this.effectiveAutoIntervalMs();
      // Rescale remaining wait proportionally so ramping 1x -> 60x immediately accelerates the next story
      const remaining = Math.max(0, this.nextAutoRunAt - now);
      const ratio = prevEffective > 0 ? Math.min(1, remaining / prevEffective) : 1;
      const scaledRemaining = Math.max(1000, Math.round(nextEffective * ratio));
      this.nextAutoRunAt = now + Math.min(nextEffective, scaledRemaining);
      this._emit('schedule', this.getScheduleState());
    }
    return this.getScheduleState();
  }

  async syncExchangeSpeed() {
    const sched = await this.bridge.fetchSchedule();
    if (sched.connected) {
      const mh = sched.marketHours;
      this.applyExchangeSpeed({
        speedMultiplier: sched.speedMultiplier,
        paused: sched.paused,
        marketHoursMode: mh ? mh.mode : null,
        marketPhase: mh ? mh.phase : null,
        newsOpen: mh ? mh.newsOpen : null,
        marketOpen: mh ? mh.marketOpen : null
      });
    }
    return this.getScheduleState();
  }

  startScheduler() {
    if (this.timer) return;
    this.syncExchangeSpeed().catch(() => {});
    this.nextAutoRunAt = Date.now() + this.effectiveAutoIntervalMs();

    this.timer = setInterval(() => {
      if (this.paused || (this.syncWithSimSpeed && (this.simPaused || !this.marketNewsOpen))) return;
      if (this._autoPublishing) return;
      if (Date.now() >= this.nextAutoRunAt) {
        this._autoPublishing = true;
        this.lastAutoRunAt = Date.now();
        this.nextAutoRunAt = Date.now() + this.effectiveAutoIntervalMs();
        this.publishNextQueuedStory()
          .catch((err) => {
            console.error('[0xNews] Auto-publish error:', err.message);
          })
          .finally(() => {
            this._autoPublishing = false;
          });
      }
    }, 500);
    if (typeof this.timer.unref === 'function') this.timer.unref();

    this.speedSyncTimer = setInterval(() => {
      this.syncExchangeSpeed().catch(() => {});
    }, 3000);
    if (typeof this.speedSyncTimer.unref === 'function') this.speedSyncTimer.unref();
  }

  stopScheduler() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.speedSyncTimer) {
      clearInterval(this.speedSyncTimer);
      this.speedSyncTimer = null;
    }
  }

  setSchedule({ intervalMs = null, paused = null, syncWithSimSpeed = null } = {}) {
    if (intervalMs !== null && intervalMs !== undefined) {
      const n = Number(intervalMs);
      if (!Number.isFinite(n) || n < 5000) throw new Error('intervalMs must be >= 5000');
      this.autoIntervalMs = n;
      this.nextAutoRunAt = Date.now() + this.effectiveAutoIntervalMs();
    }
    if (paused !== null && paused !== undefined) {
      this.paused = Boolean(paused);
    }
    if (syncWithSimSpeed !== null && syncWithSimSpeed !== undefined) {
      this.syncWithSimSpeed = Boolean(syncWithSimSpeed);
      this.nextAutoRunAt = Date.now() + this.effectiveAutoIntervalMs();
    }
    const sched = this.getScheduleState();
    this._emit('schedule', sched);
    return sched;
  }

  getScheduleState() {
    const effectiveIntervalMs = this.effectiveAutoIntervalMs();
    return {
      autoIntervalMs: this.autoIntervalMs,
      effectiveIntervalMs,
      paused: this.paused,
      syncWithSimSpeed: this.syncWithSimSpeed,
      simSpeedMultiplier: this.simSpeedMultiplier,
      simPaused: this.simPaused,
      marketHoursMode: this.marketHoursMode,
      marketPhase: this.marketPhase,
      marketNewsOpen: this.marketNewsOpen,
      effectivePaused: this.paused || (this.syncWithSimSpeed && (this.simPaused || !this.marketNewsOpen)),
      lastAutoRunAt: this.lastAutoRunAt,
      nextAutoRunAt: this.nextAutoRunAt,
      lastSpeedSyncAt: this.lastSpeedSyncAt
    };
  }

  async publishBreakingStory(opts = {}) {
    const { markets } = await this.bridge.fetchAssets();
    const target = opts.symbol
      ? markets.find((m) => m.symbol === String(opts.symbol).trim().toUpperCase())
      : markets[Math.floor(Math.random() * markets.length)];

    if (!target) throw new Error(`Unknown security symbol: ${opts.symbol}`);

    const direction = opts.direction ? String(opts.direction).toUpperCase() : (Math.random() > 0.5 ? 'UP' : 'DOWN');
    const intensityWeight = opts.intensityWeight ? Number(opts.intensityWeight) : Math.floor(Math.random() * 4) + 2;
    const impactScope = opts.impactScope ? String(opts.impactScope).toUpperCase() : (Math.random() > 0.5 ? 'SECTOR' : 'COMPANY');
    const competitorInversion =
      opts.competitorInversion !== undefined ? Boolean(opts.competitorInversion) : Math.random() > 0.65;

    const npc = selectNpc(opts.npcName);
    const outlet = selectOutlet(opts.outletName);
    const reporter = selectReporter();

    const draft = await generateNewsStory({
      asset: target,
      direction,
      intensityWeight,
      impactScope,
      competitorInversion,
      npc,
      outlet,
      reporter,
      customHeadline: opts.headline || null,
      customContext: opts.context || null,
      exchangeUrl: this.bridge.exchangeUrl
    });

    const saved = this.store.insertStory({
      ...draft,
      publishedAt: Date.now()
    });

    const impact = await this.bridge.dispatchStoryImpact(saved);
    const finalStory = impact.ok ? this.store.updateStoryImpact(saved.id, impact) : saved;
    this._emit('story', finalStory);
    return { story: finalStory, exchangeImpact: impact };
  }

  /**
   * Publishes an 8-story Daily Edition:
   * - Uses the next prewritten Edition (8 ordered stories with JIT revision checks) if queued stories remain.
   * - Falls back cleanly to procedural generation once all 40 prewritten stories have been released.
   */
  async publishDailyEdition() {
    const queuedEdition = this.store.getNextQueuedEdition();
    if (queuedEdition.length > 0) {
      const published = [];
      const revisions = [];
      for (let i = 0; i < queuedEdition.length; i++) {
        const res = await this.publishQueuedStoryByKey(queuedEdition[i].storyKey, {
          offsetMs: i * 10,
          emitEvent: false
        });
        published.push(res.story);
        if (res.revision) revisions.push(res.revision);
      }
      this._emit('edition', { count: published.length, stories: published, revisions });
      return {
        count: published.length,
        stories: published,
        revisions,
        source: 'prewritten-sequence',
        editionDay: queuedEdition[0].editionDay,
        activeArcs: this.store.getActiveArcs()
      };
    }

    // Fallback procedural 8-story edition after all 40 prewritten stories are released
    const { markets } = await this.bridge.fetchAssets();
    const activeArcs = this.store.getActiveArcs();
    const now = Date.now();
    const published = [];

    const createAndDispatch = async (asset, arc, dir, intensity, scope, inversion, offsetMs = 0) => {
      const npc = selectNpc();
      const outlet = selectOutlet();
      const reporter = selectReporter();
      const draft = await generateNewsStory({
        asset,
        direction: dir,
        intensityWeight: intensity,
        impactScope: scope,
        competitorInversion: inversion,
        npc,
        outlet,
        reporter,
        arc,
        exchangeUrl: this.bridge.exchangeUrl
      });

      const saved = this.store.insertStory({
        ...draft,
        arcId: arc?.id ?? null,
        arcType: arc?.type ?? null,
        arcDay: arc?.currentDay ?? null,
        arcDuration: arc?.duration ?? null,
        publishedAt: now + offsetMs
      });
      const impact = await this.bridge.dispatchStoryImpact(saved);
      const finalStory = impact.ok ? this.store.updateStoryImpact(saved.id, impact) : saved;
      published.push(finalStory);
      return finalStory;
    };

    let headlineArc = activeArcs.find((a) => a.type === 'HEADLINE');
    if (headlineArc) {
      headlineArc.currentDay += 1;
      if (headlineArc.currentDay > headlineArc.duration) {
        headlineArc.active = false;
        headlineArc.updatedAt = now;
        this.store.upsertArc(headlineArc);
        headlineArc = null;
      }
    }
    if (!headlineArc) {
      const target = markets[Math.floor(Math.random() * markets.length)];
      headlineArc = {
        id: `arc_${now}_H_${target.symbol}`,
        type: 'HEADLINE',
        symbol: target.symbol,
        sector: target.sector,
        niche: target.tagline,
        direction: Math.random() > 0.5 ? 'UP' : 'DOWN',
        intensity: 5,
        duration: 5,
        currentDay: 1,
        active: true,
        history: [],
        updatedAt: now
      };
    }
    const headlineAsset = markets.find((m) => m.symbol === headlineArc.symbol) || markets[0];
    const hStory = await createAndDispatch(
      headlineAsset,
      headlineArc,
      headlineArc.direction,
      headlineArc.intensity,
      'SECTOR',
      Math.random() > 0.6,
      0
    );
    headlineArc.history.push(hStory.headline);
    headlineArc.updatedAt = now;
    if (headlineArc.currentDay >= headlineArc.duration) headlineArc.active = false;
    this.store.upsertArc(headlineArc);

    const existingMultis = activeArcs.filter((a) => a.type === 'MULTIDAY');
    const keptMultis = [];
    for (const mArc of existingMultis) {
      mArc.currentDay += 1;
      if (mArc.currentDay <= mArc.duration) {
        const asset = markets.find((m) => m.symbol === mArc.symbol) || markets[0];
        const mStory = await createAndDispatch(
          asset,
          mArc,
          mArc.direction,
          mArc.intensity,
          'COMPANY',
          Math.random() > 0.7,
          published.length * 10
        );
        mArc.history.push(mStory.headline);
        mArc.updatedAt = now;
        if (mArc.currentDay >= mArc.duration) mArc.active = false;
        this.store.upsertArc(mArc);
        if (mArc.active) keptMultis.push(mArc);
      } else {
        mArc.active = false;
        mArc.updatedAt = now;
        this.store.upsertArc(mArc);
      }
    }

    let multiSpawnIdx = 0;
    while (keptMultis.length < 2) {
      const target = markets[Math.floor(Math.random() * markets.length)];
      const newArc = {
        id: `arc_${now}_M_${multiSpawnIdx++}_${target.symbol}`,
        type: 'MULTIDAY',
        symbol: target.symbol,
        sector: target.sector,
        niche: target.tagline,
        direction: Math.random() > 0.5 ? 'UP' : 'DOWN',
        intensity: Math.floor(Math.random() * 2) + 3,
        duration: 3,
        currentDay: 1,
        active: true,
        history: [],
        updatedAt: now
      };
      const mStory = await createAndDispatch(
        target,
        newArc,
        newArc.direction,
        newArc.intensity,
        'COMPANY',
        Math.random() > 0.7,
        published.length * 10
      );
      newArc.history.push(mStory.headline);
      this.store.upsertArc(newArc);
      keptMultis.push(newArc);
    }

    for (let i = 0; i < 5; i++) {
      const target = markets[Math.floor(Math.random() * markets.length)];
      await createAndDispatch(
        target,
        null,
        Math.random() > 0.5 ? 'UP' : 'DOWN',
        Math.floor(Math.random() * 3) + 1,
        Math.random() > 0.5 ? 'SECTOR' : 'COMPANY',
        Math.random() > 0.7,
        published.length * 10
      );
    }

    this._emit('edition', { count: published.length, stories: published });
    return {
      count: published.length,
      stories: published,
      source: 'procedural-fallback',
      activeArcs: this.store.getActiveArcs()
    };
  }

  async publishEarningsReport(symbol) {
    const { markets } = await this.bridge.fetchAssets();
    const target = symbol
      ? markets.find((m) => m.symbol === String(symbol).trim().toUpperCase())
      : markets[Math.floor(Math.random() * markets.length)];
    if (!target) throw new Error(`Unknown security symbol: ${symbol}`);

    const now = Date.now();
    const since72h = now - 72 * 3600_000;
    const recent = this.store.getRecentStoriesForSymbol(target.symbol, since72h);

    let sentimentScore = 0;
    for (const s of recent) {
      sentimentScore += (s.direction === 'UP' ? 1 : -1) * s.intensityWeight;
    }
    sentimentScore += (Math.random() - 0.5) * 2;

    const direction = sentimentScore >= 0 ? 'UP' : 'DOWN';
    const intensityWeight = Math.min(5, Math.max(2, Math.ceil(Math.abs(sentimentScore) / 2) || 2));

    const npc = selectNpc();
    const outlet = selectOutlet('The Zenith Observer');
    const reporter = selectReporter();

    const draft = generateEarningsArticle({
      asset: target,
      sentimentScore,
      direction,
      intensityWeight,
      outlet,
      reporter,
      npc,
      exchangeUrl: this.bridge.exchangeUrl
    });

    const saved = this.store.insertStory({ ...draft, publishedAt: now });
    const impact = await this.bridge.dispatchStoryImpact(saved);
    const finalReport = impact.ok ? this.store.updateStoryImpact(saved.id, impact) : saved;
    this._emit('story', finalReport);

    let noteworthyAlert = null;
    if (intensityWeight >= 4) {
      const alertHeadline =
        direction === 'UP'
          ? `Market Bulletin: ${target.name} (${target.symbol}) Surges Past Quarterly Forecasts`
          : `Earnings Alert: ${target.name} (${target.symbol}) Posts Steep Quarterly Miss`;
      const alertSaved = this.store.insertStory({
        headline: alertHeadline,
        context: `Read the full Quarterly Report for [${target.name}](${this.bridge.exchangeUrl}/?symbol=${target.symbol}). Traders on 0xExchange are reacting immediately to the earnings surprise.`,
        summary: `Major quarterly filing from ${target.symbol}.`,
        expectedOutcome: `Elevated trading volume expected around ${target.symbol}.`,
        targetSymbol: target.symbol,
        targetSector: target.sector,
        targetSpecialty: target.tagline,
        impactScope: 'COMPANY',
        direction,
        intensityWeight,
        competitorInversion: false,
        npcInvolved: npc.name,
        outlet: 'Market Master Terminal',
        reporter: 'Markets Desk',
        tags: [target.symbol, target.sector, 'Earnings Alert'],
        isEarningsReport: false,
        dispatched: Boolean(impact.ok),
        exchangeImpact: impact.ok ? impact : null,
        publishedAt: now + 5
      });
      noteworthyAlert = alertSaved;
      this._emit('story', alertSaved);
    }

    return {
      report: finalReport,
      noteworthyAlert,
      sentimentScore: Number(sentimentScore.toFixed(2)),
      exchangeImpact: impact
    };
  }

  getRelatedStories(story, limit = 5) {
    if (!story || !Array.isArray(story.tags) || story.tags.length === 0) return [];
    const all = this.store.queryStories({ limit: 150 });
    return all
      .filter((s) => s.id !== story.id)
      .map((s) => {
        const shared = s.tags.filter((t) => story.tags.includes(t));
        return { story: s, score: shared.length };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.story.publishedAt - a.story.publishedAt)
      .slice(0, limit)
      .map((x) => x.story);
  }
}
