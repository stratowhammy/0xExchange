import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

export class ExchangeBridge {
  constructor({
    exchangeUrl = process.env.EXCHANGE_URL || 'http://127.0.0.1:8080',
    newsBaseUrl = process.env.NEWS_PUBLIC_URL || 'http://127.0.0.1:8095',
    apiKey = process.env.NEWS_API_KEY || '0xnews-local-key'
  } = {}) {
    this.exchangeUrl = exchangeUrl.replace(/\/$/, '');
    this.newsBaseUrl = newsBaseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.fallbackCatalog = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'config', 'exchange-catalog.json'), 'utf8')
    );
  }

  async fetchSchedule() {
    try {
      const res = await fetch(`${this.exchangeUrl}/api/sim/schedule`, {
        signal: AbortSignal.timeout(2500)
      });
      if (res.ok) {
        const data = await res.json();
        return {
          connected: true,
          speedMultiplier: Number(data.speedMultiplier) || 1,
          paused: Boolean(data.paused),
          effectiveCycleMs: Number(data.effectiveCycleMs) || null,
          slotSpacingMs: Number(data.slotSpacingMs) || null,
          marketHours: data.marketHours || null
        };
      }
    } catch {
      // Exchange temporarily unreachable
    }
    return {
      connected: false,
      speedMultiplier: null,
      paused: null,
      effectiveCycleMs: null,
      slotSpacingMs: null,
      marketHours: null
    };
  }

  async fetchAssets() {
    try {
      const res = await fetch(`${this.exchangeUrl}/api/sim/overview`, {
        signal: AbortSignal.timeout(4000)
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.markets) && data.markets.length > 0) {
          return {
            connected: true,
            markets: data.markets,
            scheduleMeta: data.scheduleMeta || null,
            marketHours: data.marketHours || null
          };
        }
      }
    } catch {
      // Fall back to local catalog if exchange is temporarily unreachable
    }
    return {
      connected: false,
      markets: this.fallbackCatalog.assets.map((a) => ({
        ...a,
        currentPrice: a.initialPrice,
        changePct: 0
      })),
      scheduleMeta: null,
      marketHours: null
    };
  }

  /**
   * Fetches a live point-in-time market, supply/commodity, macro central-bank,
   * and recent-event snapshot from 0xExchange for JIT story condition evaluation.
   */
  async fetchMarketSnapshot() {
    const [assetsRes, cbRes, eventsRes] = await Promise.all([
      this.fetchAssets(),
      fetch(`${this.exchangeUrl}/api/sim/central-bank/state`, { signal: AbortSignal.timeout(2500) })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch(`${this.exchangeUrl}/api/sim/events?limit=12`, { signal: AbortSignal.timeout(2500) })
        .then((r) => (r.ok ? r.json() : []))
        .catch(() => [])
    ]);

    const marketsBySymbol = {};
    for (const m of assetsRes.markets) {
      marketsBySymbol[m.symbol] = m;
    }

    const macroPolicy = cbRes
      ? {
          policyRate: Number.isFinite(Number(cbRes.policyRate)) ? Number(cbRes.policyRate) : null,
          inflationCpi: Number.isFinite(Number(cbRes.inflationCpi)) ? Number(cbRes.inflationCpi) : null,
          gdpGrowth: Number.isFinite(Number(cbRes.gdpGrowth)) ? Number(cbRes.gdpGrowth) : null
        }
      : { policyRate: null, inflationCpi: null, gdpGrowth: null };

    return {
      connected: assetsRes.connected,
      snapshotAt: new Date().toISOString(),
      markets: assetsRes.markets,
      marketsBySymbol,
      macroPolicy,
      recentEvents: Array.isArray(eventsRes) ? eventsRes : []
    };
  }

  async dispatchStoryImpact(story) {
    try {
      const res = await fetch(`${this.exchangeUrl}/api/sim/news/impact`, {
        method: 'POST',
        signal: AbortSignal.timeout(5000),
        headers: {
          'Content-Type': 'application/json',
          'X-News-Api-Key': this.apiKey
        },
        body: JSON.stringify({
          storyId: story.id,
          headline: story.headline,
          summary: story.summary,
          targetSymbol: story.targetSymbol,
          targetSector: story.targetSector,
          impactScope: story.impactScope,
          direction: story.direction,
          intensityWeight: story.intensityWeight,
          competitorInversion: story.competitorInversion,
          outlet: story.outlet,
          reporter: story.reporter,
          npcInvolved: story.npcInvolved,
          tags: story.tags,
          articleUrl: `${this.newsBaseUrl}/?story=${story.id}`,
          timestamp: story.publishedAt
        })
      });
      const data = await res.json();
      if (!res.ok) {
        return { ok: false, error: data.error || `HTTP ${res.status}` };
      }
      return data;
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
}
