import {
  buildDeepSeekRevisionPayload,
  resolveStoryPlaceholders,
  validateRevisionResponse
} from './revision-schema.mjs';

export const ALLOWED_DEEPSEEK_MODELS = ['deepseek-v4-pro', 'deepseek-flash'];
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-v4-pro';

function normalizeModel(model) {
  if (!model) return DEFAULT_DEEPSEEK_MODEL;
  const m = String(model).trim().toLowerCase();
  if (m === 'v4pro' || m === 'deepseek-v4-pro') return 'deepseek-v4-pro';
  if (m === 'flash' || m === 'deepseek-flash') return 'deepseek-flash';
  throw new Error(`Unsupported DeepSeek model "${model}". Allowed: ${ALLOWED_DEEPSEEK_MODELS.join(', ')}`);
}

export class DeepSeekRewriter {
  constructor({
    store = null,
    model = process.env.DEEPSEEK_MODEL || null,
    apiKey = process.env.DEEPSEEK_API_KEY || null,
    apiUrl = process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/v1/chat/completions',
    timeoutMs = Number(process.env.DEEPSEEK_TIMEOUT_MS || 25000)
  } = {}) {
    this.store = store;
    this.apiUrl = apiUrl;
    this.timeoutMs = timeoutMs;
    this.runtimeApiKey = apiKey ? String(apiKey).trim() : null;
    this.apiKeySource = apiKey ? (process.env.DEEPSEEK_API_KEY === apiKey ? 'env' : 'runtime') : 'none';

    const savedModel = this.store?.getSetting?.('deepseek_model');
    this.model = normalizeModel(model || savedModel || DEFAULT_DEEPSEEK_MODEL);
    if (this.store?.setSetting && !savedModel) {
      this.store.setSetting('deepseek_model', this.model);
    }
  }

  getConfig() {
    return {
      model: this.model,
      defaultModel: DEFAULT_DEEPSEEK_MODEL,
      allowedModels: ALLOWED_DEEPSEEK_MODELS,
      hasApiKey: Boolean(this.runtimeApiKey),
      apiKeySource: this.runtimeApiKey ? this.apiKeySource : 'none',
      apiUrl: this.apiUrl
    };
  }

  setConfig({ model = null, apiKey = undefined, apiUrl = null } = {}) {
    if (model !== null && model !== undefined) {
      this.model = normalizeModel(model);
      if (this.store?.setSetting) {
        this.store.setSetting('deepseek_model', this.model);
      }
    }
    if (apiKey !== undefined) {
      const cleaned = apiKey ? String(apiKey).trim() : '';
      this.runtimeApiKey = cleaned || null;
      this.apiKeySource = cleaned ? 'admin-session' : 'none';
    }
    if (apiUrl) {
      this.apiUrl = String(apiUrl).trim();
    }
    return this.getConfig();
  }

  _deterministicFallbackRewrite(payload, fallbackReason) {
    const { story, liveMarketContext, triggeredConditions, upstreamChanges } = payload;
    const target = liveMarketContext.targetAsset;
    const livePriceStr = target ? `${target.currentPrice.toFixed(2)} Δ` : null;
    const pctStr = target ? `${target.pctFromInitial >= 0 ? '+' : ''}${target.pctFromInitial}%` : null;

    const alteredFacts = [];
    const conditionNotes = [];

    for (const c of triggeredConditions) {
      alteredFacts.push(`${c.reason} (observed: ${c.observedValue})`);
      if (c.editorialDirective) conditionNotes.push(c.editorialDirective);
    }

    for (const up of upstreamChanges) {
      alteredFacts.push(`Continuity update from ${up.sourceStoryKey}: ${up.changeSummary}`);
    }

    const updateSentenceParts = [];
    if (livePriceStr && pctStr) {
      updateSentenceParts.push(
        `As this edition goes to press, ${story.targetName} (${story.targetSymbol}) is trading near ${livePriceStr} (${pctStr} from its opening benchmark).`
      );
    }
    if (upstreamChanges.length > 0) {
      const refs = upstreamChanges.map((u) => `${u.sourceStoryKey} ("${u.revisedHeadline}")`).join(' and ');
      updateSentenceParts.push(
        `Desk editors updated this dispatch to reflect earlier developments in ${refs}.`
      );
    }
    if (conditionNotes.length > 0) {
      updateSentenceParts.push(conditionNotes[0]);
    }

    const revisedContext =
      updateSentenceParts.length > 0
        ? `${story.context}\n\n${updateSentenceParts.join(' ')}`
        : story.context;

    const headlineSuffix =
      triggeredConditions.some((c) => c.type === 'upstream_story_altered')
        ? ' — Updated Edition'
        : target && Math.abs(target.pctFromInitial) >= 8
          ? ` as Shares Trade Near ${livePriceStr}`
          : '';

    const revisedHeadline = headlineSuffix && !story.headline.includes(headlineSuffix)
      ? `${story.headline}${headlineSuffix}`
      : story.headline;

    const changeSummary =
      triggeredConditions.length > 0
        ? `Revised prior to press for ${triggeredConditions.map((c) => c.type.replace(/_/g, ' ')).join(', ')}.`
        : 'Revised prior to press to match current market conditions.';

    const revisedSummary = livePriceStr
      ? `${story.summary} Live desk quote: ${livePriceStr}.`
      : story.summary;

    const updatedTags = Array.from(new Set([...(story.tags || []), 'Updated Edition']));

    return {
      revised: validateRevisionResponse(
        {
          headline: revisedHeadline,
          summary: revisedSummary,
          context: revisedContext,
          expectedOutcome: story.expectedOutcome,
          updatedTags,
          updatedDirection: story.direction,
          updatedIntensityWeight: story.intensityWeight,
          changeSummary,
          alteredFacts: alteredFacts.length > 0 ? alteredFacts : [changeSummary],
          downstreamImpactFlag: true,
          downstreamRevisionGuidance: `Account for live update in ${story.storyKey}: ${changeSummary}${livePriceStr ? ` (${story.targetSymbol} at ${livePriceStr})` : ''}`
        },
        story,
        payload.editorialGuidelines?.preserveCompanyMarkdownLink
      ),
      modelUsed: `${this.model} (local-fallback)`,
      usedFallback: true,
      fallbackReason
    };
  }

  async rewriteStoryJustInTime({
    queuedStory,
    marketSnapshot,
    triggeredConditions = [],
    upstreamChanges = [],
    exchangeUrl = 'http://127.0.0.1:8080'
  }) {
    const { payload, messages } = buildDeepSeekRevisionPayload({
      queuedStory,
      marketSnapshot,
      triggeredConditions,
      upstreamChanges,
      model: this.model,
      exchangeUrl
    });

    if (!this.runtimeApiKey) {
      const fb = this._deterministicFallbackRewrite(payload, 'DEEPSEEK_API_KEY not configured');
      return { ...fb, promptPayload: payload };
    }

    try {
      const res = await fetch(this.apiUrl, {
        method: 'POST',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.runtimeApiKey}`
        },
        body: JSON.stringify({
          model: this.model,
          messages,
          temperature: 0.4,
          response_format: { type: 'json_object' }
        })
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`DeepSeek API HTTP ${res.status}: ${errText.slice(0, 160)}`);
      }

      const data = await res.json();
      const rawContent = data?.choices?.[0]?.message?.content?.trim();
      if (!rawContent) {
        throw new Error('DeepSeek returned an empty response');
      }
      const cleaned = rawContent
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      const parsed = JSON.parse(cleaned);
      const revised = validateRevisionResponse(
        parsed,
        {
          ...payload.story,
          context: resolveStoryPlaceholders(payload.story.context, exchangeUrl)
        },
        payload.editorialGuidelines?.preserveCompanyMarkdownLink
      );

      return {
        revised,
        modelUsed: this.model,
        usedFallback: false,
        fallbackReason: null,
        promptPayload: payload
      };
    } catch (err) {
      const fb = this._deterministicFallbackRewrite(payload, err.message);
      return { ...fb, promptPayload: payload };
    }
  }
}
