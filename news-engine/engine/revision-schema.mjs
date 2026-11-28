import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NPCS, OUTLETS, REPORTERS } from './story-generator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const configDir = path.resolve(__dirname, '..', 'config');

export const DEEPSEEK_REVISION_SCHEMA = JSON.parse(
  fs.readFileSync(path.join(configDir, 'deepseek-revision-schema.json'), 'utf8')
);

const SUPPLY_BENCHMARKS = ['NRG', 'CMP', 'ASTR', 'OHM', 'ZTA', 'FLUX'];

function pctFromInitial(asset) {
  if (!asset || !asset.initialPrice) return 0;
  return Number((((asset.currentPrice - asset.initialPrice) / asset.initialPrice) * 100).toFixed(2));
}

export function resolveStoryPlaceholders(text, exchangeUrl) {
  const cleanUrl = String(exchangeUrl || 'http://127.0.0.1:8080').replace(/\/$/, '');
  return String(text || '').replace(/\{\{EXCHANGE_URL\}\}/g, cleanUrl);
}

/**
 * Evaluates all price, supply/commodity, macro policy, and upstream-dependency
 * conditions immediately before publishing a queued story.
 */
export function evaluateRevisionConditions(queuedStory, marketSnapshot) {
  const triggeredConditions = [];
  const bySymbol = marketSnapshot?.marketsBySymbol || {};
  const macro = marketSnapshot?.macroPolicy || {};
  const story = queuedStory.story || queuedStory;
  const conditions = Array.isArray(queuedStory.revisionConditions)
    ? queuedStory.revisionConditions
    : Array.isArray(story.revisionConditions)
      ? story.revisionConditions
      : [];

  for (const cond of conditions) {
    const sym = cond.symbol ? String(cond.symbol).toUpperCase() : story.targetSymbol;
    const asset = bySymbol[sym];

    if (cond.type === 'price_above' && asset) {
      if (asset.currentPrice > Number(cond.threshold)) {
        triggeredConditions.push({
          id: cond.id,
          type: cond.type,
          symbol: sym,
          severity: cond.severity || 'MEDIUM',
          reason: cond.reason,
          observedValue: Number(asset.currentPrice.toFixed(2)),
          expectedRule: `${sym} price > ${cond.threshold} Δ`,
          editorialDirective: cond.editorialDirective
        });
      }
    } else if (cond.type === 'price_below' && asset) {
      if (asset.currentPrice < Number(cond.threshold)) {
        triggeredConditions.push({
          id: cond.id,
          type: cond.type,
          symbol: sym,
          severity: cond.severity || 'MEDIUM',
          reason: cond.reason,
          observedValue: Number(asset.currentPrice.toFixed(2)),
          expectedRule: `${sym} price < ${cond.threshold} Δ`,
          editorialDirective: cond.editorialDirective
        });
      }
    } else if (cond.type === 'pct_from_initial_gt' && asset) {
      const pct = pctFromInitial(asset);
      if (pct > Number(cond.threshold)) {
        triggeredConditions.push({
          id: cond.id,
          type: cond.type,
          symbol: sym,
          severity: cond.severity || 'MEDIUM',
          reason: cond.reason,
          observedValue: `${pct >= 0 ? '+' : ''}${pct}%`,
          expectedRule: `${sym} move from baseline > +${cond.threshold}%`,
          editorialDirective: cond.editorialDirective
        });
      }
    } else if (cond.type === 'pct_from_initial_lt' && asset) {
      const pct = pctFromInitial(asset);
      if (pct < Number(cond.threshold)) {
        triggeredConditions.push({
          id: cond.id,
          type: cond.type,
          symbol: sym,
          severity: cond.severity || 'MEDIUM',
          reason: cond.reason,
          observedValue: `${pct >= 0 ? '+' : ''}${pct}%`,
          expectedRule: `${sym} move from baseline < ${cond.threshold}%`,
          editorialDirective: cond.editorialDirective
        });
      }
    } else if (cond.type === 'change_pct_gt' && asset) {
      const chg = Number(asset.changePct || 0);
      if (chg > Number(cond.threshold)) {
        triggeredConditions.push({
          id: cond.id,
          type: cond.type,
          symbol: sym,
          severity: cond.severity || 'MEDIUM',
          reason: cond.reason,
          observedValue: `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`,
          expectedRule: `${sym} 24h change > +${cond.threshold}%`,
          editorialDirective: cond.editorialDirective
        });
      }
    } else if (cond.type === 'change_pct_lt' && asset) {
      const chg = Number(asset.changePct || 0);
      if (chg < Number(cond.threshold)) {
        triggeredConditions.push({
          id: cond.id,
          type: cond.type,
          symbol: sym,
          severity: cond.severity || 'MEDIUM',
          reason: cond.reason,
          observedValue: `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`,
          expectedRule: `${sym} 24h change < ${cond.threshold}%`,
          editorialDirective: cond.editorialDirective
        });
      }
    } else if (cond.type === 'policy_rate_above' && Number.isFinite(macro.policyRate)) {
      if (macro.policyRate > Number(cond.threshold)) {
        triggeredConditions.push({
          id: cond.id,
          type: cond.type,
          symbol: null,
          severity: cond.severity || 'MEDIUM',
          reason: cond.reason,
          observedValue: `${macro.policyRate}%`,
          expectedRule: `Central Bank policy rate > ${cond.threshold}%`,
          editorialDirective: cond.editorialDirective
        });
      }
    } else if (cond.type === 'policy_rate_below' && Number.isFinite(macro.policyRate)) {
      if (macro.policyRate < Number(cond.threshold)) {
        triggeredConditions.push({
          id: cond.id,
          type: cond.type,
          symbol: null,
          severity: cond.severity || 'MEDIUM',
          reason: cond.reason,
          observedValue: `${macro.policyRate}%`,
          expectedRule: `Central Bank policy rate < ${cond.threshold}%`,
          editorialDirective: cond.editorialDirective
        });
      }
    }
  }

  // Universal safeguard: if the target asset moved >= 15% from baseline and no rule caught it
  const targetAsset = bySymbol[story.targetSymbol];
  if (targetAsset) {
    const targetPct = pctFromInitial(targetAsset);
    const alreadyCaughtTarget = triggeredConditions.some((c) => c.symbol === story.targetSymbol);
    if (!alreadyCaughtTarget && Math.abs(targetPct) >= 15) {
      triggeredConditions.push({
        id: `universal_price_shift_${story.targetSymbol.toLowerCase()}`,
        type: 'universal_price_shift',
        symbol: story.targetSymbol,
        severity: 'HIGH',
        reason: `${story.targetSymbol} has shifted ${targetPct >= 0 ? '+' : ''}${targetPct}% from its baseline price.`,
        observedValue: `${targetAsset.currentPrice.toFixed(2)} Δ (${targetPct >= 0 ? '+' : ''}${targetPct}%)`,
        expectedRule: `|${story.targetSymbol} baseline move| >= 15%`,
        editorialDirective: `Update price references and tone to reflect ${story.targetSymbol}'s live price of ${targetAsset.currentPrice.toFixed(2)} Δ.`
      });
    }
  }

  // Check flags placed by altered upstream stories or manual editor flagging
  const reasons = Array.isArray(queuedStory.revisionReasons) ? queuedStory.revisionReasons : [];
  for (const r of reasons) {
    if (r.type === 'UPSTREAM_STORY_ALTERED') {
      triggeredConditions.push({
        id: `upstream_${r.sourceStoryKey}`,
        type: 'upstream_story_altered',
        symbol: story.targetSymbol,
        severity: 'HIGH',
        reason: `Referenced earlier story ${r.sourceStoryKey} was revised prior to publication: ${r.changeSummary}`,
        observedValue: r.revisedHeadline || r.sourceStoryKey,
        expectedRule: `Upstream reference ${r.sourceStoryKey} unchanged`,
        editorialDirective:
          r.downstreamRevisionGuidance ||
          `Ensure continuity with revised story ${r.sourceStoryKey} (${r.changeSummary}).`
      });
    } else if (r.type === 'MANUAL_EDITOR_FLAG') {
      triggeredConditions.push({
        id: `manual_flag_${r.flaggedAt || 'editor'}`,
        type: 'manual_editor_flag',
        symbol: story.targetSymbol,
        severity: 'MEDIUM',
        reason: r.reason || 'Flagged by editorial desk for live pre-publish revision.',
        observedValue: 'Editorial Flag',
        expectedRule: 'Manual review requested',
        editorialDirective: r.reason || 'Refresh article copy to match current live market conditions.'
      });
    }
  }

  return {
    shouldRevise: triggeredConditions.length > 0 || Boolean(queuedStory.needsRevision),
    triggeredConditions
  };
}

/**
 * Builds the versioned `revision_request_v1` payload and prompt messages
 * formatted specifically for DeepSeek (`deepseek-v4-pro` or `deepseek-flash`).
 */
export function buildDeepSeekRevisionPayload({
  queuedStory,
  marketSnapshot,
  triggeredConditions = [],
  upstreamChanges = [],
  model = 'deepseek-v4-pro',
  exchangeUrl = 'http://127.0.0.1:8080'
}) {
  const story = queuedStory.story || queuedStory;
  const bySymbol = marketSnapshot?.marketsBySymbol || {};
  const targetAsset = bySymbol[story.targetSymbol] || null;
  const outletObj = OUTLETS.find((o) => o.name === story.outlet) || { name: story.outlet, stance: 'Financial Wire' };
  const reporterObj = REPORTERS.find((r) => r.name === story.reporter) || { name: story.reporter, style: 'Factual reporting' };
  const npcObj = NPCS.find((n) => n.name === story.npcInvolved) || {
    name: story.npcInvolved || 'Market Desk',
    title: 'Analyst',
    institution: '0xNews'
  };

  const supplyAndCommodities = {};
  for (const sym of SUPPLY_BENCHMARKS) {
    const a = bySymbol[sym];
    if (a) {
      supplyAndCommodities[sym] = {
        name: a.name,
        currentPrice: Number(a.currentPrice),
        initialPrice: Number(a.initialPrice),
        pctFromInitial: pctFromInitial(a),
        changePct: Number(a.changePct || 0)
      };
    }
  }

  const companyName = targetAsset?.name || story.targetSymbol;
  const cleanUrl = String(exchangeUrl).replace(/\/$/, '');
  const requiredCompanyLink = `[${companyName}](${cleanUrl}/?symbol=${encodeURIComponent(story.targetSymbol)})`;

  const resolvedContext = resolveStoryPlaceholders(story.context, cleanUrl);

  const payload = {
    schemaVersion: 'revision_request_v1',
    model,
    story: {
      storyKey: queuedStory.storyKey || story.storyKey,
      sequenceOrder: queuedStory.sequenceOrder ?? story.sequenceOrder,
      editionDay: queuedStory.editionDay ?? story.editionDay,
      slotType: story.slotType || 'SINGLE',
      arcKey: story.arcKey || null,
      arcDay: story.arcDay || null,
      arcDuration: story.arcDuration || null,
      targetSymbol: story.targetSymbol,
      targetName: companyName,
      targetSector: targetAsset?.sector || story.targetSector || 'AI Markets',
      direction: story.direction,
      intensityWeight: story.intensityWeight,
      impactScope: story.impactScope,
      competitorInversion: Boolean(story.competitorInversion),
      outlet: outletObj.name,
      outletStance: outletObj.stance,
      reporter: reporterObj.name,
      reporterStyle: reporterObj.style,
      featuredSource: {
        name: npcObj.name,
        title: npcObj.title,
        institution: npcObj.institution
      },
      tags: Array.isArray(story.tags) ? story.tags : [story.targetSymbol],
      dependsOn: Array.isArray(queuedStory.dependsOn) ? queuedStory.dependsOn : (story.dependsOn || []),
      headline: story.headline,
      summary: story.summary,
      context: resolvedContext,
      expectedOutcome: story.expectedOutcome
    },
    liveMarketContext: {
      snapshotAt: marketSnapshot?.snapshotAt || new Date().toISOString(),
      targetAsset: targetAsset
        ? {
            symbol: targetAsset.symbol,
            name: targetAsset.name,
            currentPrice: Number(targetAsset.currentPrice),
            initialPrice: Number(targetAsset.initialPrice),
            pctFromInitial: pctFromInitial(targetAsset),
            changePct: Number(targetAsset.changePct || 0),
            bestBid: targetAsset.bestBid ?? null,
            bestAsk: targetAsset.bestAsk ?? null,
            momentumBias: targetAsset.momentumBias ?? null
          }
        : null,
      supplyAndCommodities,
      macroPolicy: marketSnapshot?.macroPolicy || { policyRate: null, inflationCpi: null, gdpGrowth: null },
      recentEvents: (marketSnapshot?.recentEvents || []).slice(0, 6).map((e) => ({
        eventType: e.eventType,
        symbol: e.symbol || null,
        headline: e.headline
      }))
    },
    triggeredConditions,
    upstreamChanges,
    editorialGuidelines: {
      audience: 'High-school and consumer financial press — clear, authentic newspaper tone without developer jargon',
      currencySymbol: 'Δ',
      preserveCompanyMarkdownLink: requiredCompanyLink,
      requiredTags: [story.targetSymbol, targetAsset?.sector || story.targetSector || 'AI Markets'],
      forbiddenDeveloperTerms: ['NPC', 'multi-day arc', 'competitor inversion', 'sentiment score', 'order-book tick', 'payload', 'JSON'],
      paragraphCount: 3
    }
  };

  const systemPrompt = [
    'You are the Senior Copy Editor at The AI Markets Chronicle (0xNews).',
    'You revise prewritten financial newspaper articles immediately before publication so they accurately reflect live 0xExchange market prices, commodity/supply conditions, macro policy rates, and any revisions made to earlier referenced stories.',
    'Write crisp, engaging, consumer-friendly financial journalism suitable for high-school readers.',
    'NEVER use developer or game jargon (no "NPC", "arc", "inversion", "tick", "sentiment score").',
    'Always preserve the exact Markdown company link provided in editorialGuidelines.preserveCompanyMarkdownLink at least once in `context`.',
    'Output ONLY a single valid JSON object matching the exact `revision_response_v1` schema keys:',
    '{"headline": string, "summary": string, "context": string, "expectedOutcome": string, "updatedTags": string[], "updatedDirection": "UP"|"DOWN", "updatedIntensityWeight": 1..5, "changeSummary": string, "alteredFacts": string[], "downstreamImpactFlag": boolean, "downstreamRevisionGuidance": string}'
  ].join(' ');

  const userPrompt = JSON.stringify(payload, null, 2);

  return {
    payload,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };
}

export function validateRevisionResponse(raw, originalStory, requiredCompanyLink = null) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('DeepSeek revision response must be a JSON object');
  }
  const headline = typeof raw.headline === 'string' && raw.headline.trim().length >= 8
    ? raw.headline.trim()
    : originalStory.headline;
  const summary = typeof raw.summary === 'string' && raw.summary.trim().length >= 10
    ? raw.summary.trim()
    : originalStory.summary;
  let context = typeof raw.context === 'string' && raw.context.trim().length >= 40
    ? raw.context.trim()
    : originalStory.context;

  if (requiredCompanyLink && !context.includes('](')) {
    context = `${requiredCompanyLink}: ${context}`;
  }

  const expectedOutcome = typeof raw.expectedOutcome === 'string' && raw.expectedOutcome.trim().length >= 10
    ? raw.expectedOutcome.trim()
    : originalStory.expectedOutcome;

  const updatedDirection =
    String(raw.updatedDirection || originalStory.direction).toUpperCase() === 'DOWN' ? 'DOWN' : 'UP';
  const updatedIntensityWeight = Math.max(
    1,
    Math.min(5, Math.round(Number(raw.updatedIntensityWeight ?? originalStory.intensityWeight) || 3))
  );

  const baseTags = Array.isArray(originalStory.tags) ? originalStory.tags : [originalStory.targetSymbol];
  const updatedTags = Array.isArray(raw.updatedTags) && raw.updatedTags.length > 0
    ? Array.from(new Set(raw.updatedTags.map((t) => String(t).trim()).filter(Boolean)))
    : baseTags;

  const changeSummary = typeof raw.changeSummary === 'string' && raw.changeSummary.trim()
    ? raw.changeSummary.trim()
    : 'Updated prior to publication to reflect current market conditions.';

  const alteredFacts = Array.isArray(raw.alteredFacts)
    ? raw.alteredFacts.map((f) => String(f).trim()).filter(Boolean)
    : [changeSummary];

  const downstreamImpactFlag = raw.downstreamImpactFlag !== undefined ? Boolean(raw.downstreamImpactFlag) : true;
  const downstreamRevisionGuidance =
    typeof raw.downstreamRevisionGuidance === 'string' && raw.downstreamRevisionGuidance.trim()
      ? raw.downstreamRevisionGuidance.trim()
      : `Align references to ${originalStory.storyKey || originalStory.targetSymbol} with: ${changeSummary}`;

  return {
    headline,
    summary,
    context,
    expectedOutcome,
    updatedTags,
    updatedDirection,
    updatedIntensityWeight,
    changeSummary,
    alteredFacts,
    downstreamImpactFlag,
    downstreamRevisionGuidance
  };
}
