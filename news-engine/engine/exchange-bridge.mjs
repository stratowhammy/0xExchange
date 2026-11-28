import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

export class ExchangeBridge {
  constructor({
    exchangeUrl = process.env.EXCHANGE_URL || 'http://127.0.0.1:8080',
    newsBaseUrl = process.env.NEWS_PUBLIC_URL || 'http://127.0.0.1:8090',
    apiKey = process.env.NEWS_API_KEY || '0xnews-local-key'
  } = {}) {
    this.exchangeUrl = exchangeUrl.replace(/\/$/, '');
    this.newsBaseUrl = newsBaseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.fallbackCatalog = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'config', 'exchange-catalog.json'), 'utf8')
    );
  }

  async fetchAssets() {
    try {
      const res = await fetch(`${this.exchangeUrl}/api/sim/overview`, {
        signal: AbortSignal.timeout(4000)
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.markets) && data.markets.length > 0) {
          return { connected: true, markets: data.markets };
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
      }))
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
