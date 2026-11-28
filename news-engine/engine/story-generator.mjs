import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const configDir = path.resolve(__dirname, '..', 'config');

export const NPCS = JSON.parse(fs.readFileSync(path.join(configDir, 'npcs.json'), 'utf8'));
const OUTLETS_DATA = JSON.parse(fs.readFileSync(path.join(configDir, 'outlets.json'), 'utf8'));
export const OUTLETS = OUTLETS_DATA.outlets;
export const REPORTERS = OUTLETS_DATA.reporters;

const LLM_URL = process.env.LLM_URL || 'http://127.0.0.1:1234/v1/chat/completions';
const LLM_MODEL = process.env.LLM_MODEL || 'qwen/qwen3-vl-4b';
const ENABLE_LLM = process.env.ENABLE_LLM === 'true';

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

export function selectNpc(preferredName = null) {
  if (preferredName) {
    const found = NPCS.find((n) => n.name.toLowerCase() === String(preferredName).toLowerCase());
    if (found) return found;
  }
  return pick(NPCS);
}

export function selectOutlet(preferredOutlet = null) {
  if (preferredOutlet) {
    const found = OUTLETS.find((o) => o.name.toLowerCase() === String(preferredOutlet).toLowerCase());
    if (found) return found;
  }
  return pick(OUTLETS);
}

export function selectReporter() {
  return pick(REPORTERS);
}

async function tryOptionalLLM(prompt) {
  if (!ENABLE_LLM) return null;
  try {
    const res = await fetch(LLM_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(4000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          { role: 'system', content: 'You are a high-school-friendly financial news writer outputting pure JSON only.' },
          { role: 'user', content: prompt }
        ],
        temperature: 0.7
      })
    });
    if (!res.ok) return null;
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content?.trim();
    if (!content) return null;
    const cleaned = content.replace(/^```json/i, '').replace(/^```/i, '').replace(/```$/i, '').trim();
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function buildArcHeadline(asset, direction, arc) {
  const day = arc.currentDay;
  if (direction === 'UP') {
    const templates = [
      `Day ${day}: ${asset.name} (${asset.symbol}) Surges on Fresh Breakthrough Momentum`,
      `Day ${day}: Big Buyers Pile Into ${asset.name} as ${asset.sector} Rally Expands`,
      `Day ${day}: ${asset.symbol} Extends Winning Streak Amid Rising Demand`,
      `Day ${day}: Analysts Lift Targets for ${asset.name} After Strong Follow-Through`,
      `Day ${day}: ${asset.name} Caps Multi-Day Climb With Historic Sector Lead`
    ];
    return templates[(day - 1) % templates.length];
  }
  const templates = [
    `Day ${day}: ${asset.name} (${asset.symbol}) Drops as New Pressures Hit ${asset.sector}`,
    `Day ${day}: Traders Pull Back From ${asset.name} While Supply Questions Grow`,
    `Day ${day}: ${asset.symbol} Slides Further as Investors Reassess Costs`,
    `Day ${day}: Concerns Deepen Around ${asset.name} Following Latest Industry Checks`,
    `Day ${day}: ${asset.name} Faces Tough Reset as Multi-Day Selloff Concludes`
  ];
  return templates[(day - 1) % templates.length];
}

function buildSingleHeadline(asset, direction, intensity) {
  if (direction === 'UP') {
    const templates = [
      `${asset.name} (${asset.symbol}) Jumps as New Demand Hits ${asset.sector}`,
      `Strong Momentum Lifts ${asset.name} Near Recent Highs`,
      `${asset.symbol} Gains Ground After Promising Industry Update`,
      `Investors Back ${asset.name} on Faster Growth Outlook`,
      `Breakout Alert: ${asset.name} (${asset.symbol}) Rallies on Major Catalyst`
    ];
    return intensity >= 4 ? templates[4] : templates[Math.floor(Math.random() * templates.length)];
  }
  const templates = [
    `${asset.name} (${asset.symbol}) Slips Amid Fresh Headwinds in ${asset.sector}`,
    `Cautious Traders Trim Positions in ${asset.name} Today`,
    `${asset.symbol} Pulls Back as Rising Costs Weigh on Outlook`,
    `Analysts Flag Near-Term Risks for ${asset.name} (${asset.symbol})`,
    `Market Alert: ${asset.name} (${asset.symbol}) Tumbles on Sharp Risk Warning`
  ];
  return intensity >= 4 ? templates[4] : templates[Math.floor(Math.random() * templates.length)];
}

export async function generateNewsStory({
  asset,
  direction,
  intensityWeight,
  impactScope,
  competitorInversion,
  npc,
  outlet,
  reporter,
  arc = null,
  customHeadline = null,
  customContext = null,
  exchangeUrl = 'http://127.0.0.1:8080'
}) {
  const npcFull = `${npc.name}, ${npc.title} at ${npc.institution}`;
  const link = `[${asset.name}](${exchangeUrl}/?symbol=${encodeURIComponent(asset.symbol)})`;
  const intensity = Math.max(1, Math.min(5, Math.round(Number(intensityWeight) || 3)));
  const dir = String(direction).toUpperCase() === 'DOWN' ? 'DOWN' : 'UP';
  const priceStr = Number(asset.currentPrice ?? asset.initialPrice).toFixed(2);

  if (ENABLE_LLM) {
    const llmPrompt = `Write a high-school-friendly financial news JSON story about ${asset.name} (${asset.symbol}) in ${asset.sector}. Direction: ${dir}, Intensity: ${intensity}/5. Quote ${npcFull}. Include ${link} once. Schema: {"Headline","Story","Summary","Expected_Economic_Outcome","Tags"}`;
    const ai = await tryOptionalLLM(llmPrompt);
    if (ai && ai.Headline && ai.Story) {
      return {
        headline: customHeadline || ai.Headline,
        context: customContext || ai.Story,
        summary: ai.Summary || `${asset.name} (${asset.symbol}) sees ${dir === 'UP' ? 'upward' : 'downward'} pressure.`,
        expectedOutcome: ai.Expected_Economic_Outcome || `Traders are watching ${asset.symbol} and related ${asset.sector} stocks closely.`,
        targetSymbol: asset.symbol,
        targetSector: asset.sector,
        targetSpecialty: asset.tagline,
        impactScope,
        direction: dir,
        intensityWeight: intensity,
        competitorInversion: Boolean(competitorInversion),
        npcInvolved: npc.name,
        outlet: outlet.name,
        reporter: reporter.name,
        tags: Array.isArray(ai.Tags) ? ai.Tags : [asset.symbol, asset.sector]
      };
    }
  }

  const headline = customHeadline
    || (arc ? buildArcHeadline(asset, dir, arc) : buildSingleHeadline(asset, dir, intensity));

  const driver = dir === 'UP' ? asset.keyCatalysts : asset.keyRisks;
  const moveVerb = dir === 'UP' ? 'climbed into the spotlight' : 'came under heavy scrutiny';
  const moodQuote = dir === 'UP'
    ? `"What we are seeing at ${asset.symbol} shows how quickly demand can snowball when a key piece of the AI puzzle clicks into place," said ${npcFull}.`
    : `"Investors and market watchers need to keep a close eye on the ripple effects here—when ${asset.symbol} hits a bump, costs and bottlenecks can spread fast," cautioned ${npcFull}.`;

  const arcIntro = arc
    ? `In Day ${arc.currentDay} of this developing ${arc.duration}-day story${arc.history?.length ? ` (following "${arc.history[arc.history.length - 1]}")` : ''}, `
    : 'In fresh market action today, ';

  const scopeSentence = impactScope === 'SECTOR'
    ? `Because this shift touches the broader ${asset.sector} sector, several neighboring companies are moving alongside ${asset.symbol}.`
    : `So far, traders are focusing their attention directly on ${asset.symbol}'s specific niche: ${asset.tagline.toLowerCase()}.`;

  const inversionSentence = competitorInversion
    ? `Meanwhile, rival firms in ${asset.sector} may actually see the opposite reaction as investors rotate money between competing winners and losers.`
    : `Connected suppliers and downstream buyers across the 0xExchange supply chain could also feel second-round effects in coming sessions.`;

  const story = customContext || [
    `${arcIntro}${link} (${asset.symbol}) ${moveVerb} near ${priceStr} Δ per unit as market desks reacted to new developments around ${driver.toLowerCase()}.`,
    `${moodQuote} Led by ${asset.ceo || 'its leadership team'}, ${asset.name} plays a central role in ${asset.sector}, where ${asset.revenueModel.toLowerCase()}`,
    `${scopeSentence} ${inversionSentence} Traders on 0xExchange are closely checking order-book demand and watching how Delta (Δ) flows shift ahead of the next market close.`
  ].join('\n\n');

  const expectedOutcome = dir === 'UP'
    ? `Buyers could push ${asset.symbol} higher near term${competitorInversion ? ', while direct rivals may face selling pressure' : ''}.`
    : `Sellers may weigh on ${asset.symbol} near term${competitorInversion ? ', while competing alternatives could attract fresh buyers' : ''}.`;

  const summary = `${asset.name} (${asset.symbol}) ${dir === 'UP' ? 'gains momentum' : 'faces pressure'} near ${priceStr} Δ amid active trading.`;

  const tags = [asset.symbol, asset.sector, npc.name];
  if (arc) tags.push(arc.type === 'HEADLINE' ? 'Cover Story' : 'Following Story');
  if (competitorInversion) tags.push('Rival Spillover');

  return {
    headline,
    context: story,
    summary,
    expectedOutcome,
    targetSymbol: asset.symbol,
    targetSector: asset.sector,
    targetSpecialty: asset.tagline,
    impactScope,
    direction: dir,
    intensityWeight: intensity,
    competitorInversion: Boolean(competitorInversion),
    npcInvolved: npc.name,
    outlet: outlet.name,
    reporter: reporter.name,
    tags
  };
}

export function generateEarningsArticle({
  asset,
  sentimentScore,
  direction,
  intensityWeight,
  outlet,
  reporter,
  npc,
  exchangeUrl = 'http://127.0.0.1:8080'
}) {
  const beatOrMiss = direction === 'UP' ? 'beat expectations' : 'missed expectations';
  const link = `[${asset.name}](${exchangeUrl}/?symbol=${encodeURIComponent(asset.symbol)})`;
  const npcFull = `${npc.name}, ${npc.title} at ${npc.institution}`;
  const priceNow = Number(asset.currentPrice ?? asset.initialPrice);
  const projectedMillions = Math.max(12, Math.round((priceNow * asset.baseOrderQty * (direction === 'UP' ? 1.18 : 0.86)) / 100) / 10);

  const headline = direction === 'UP'
    ? `Quarterly Report: ${asset.name} (${asset.symbol}) Beats Earnings Expectations`
    : `Quarterly Report: ${asset.name} (${asset.symbol}) Misses Quarterly Forecasts`;

  const context = [
    `${link} (${asset.symbol}) officially released its quarterly financial report today, and the headline takeaway was clear: the ${asset.sector} company ${beatOrMiss} following ${sentimentScore >= 0 ? 'predominantly upbeat' : 'cautious'} recent coverage.`,
    `Executives led by ${asset.ceo || 'the management team'} pointed to ${direction === 'UP' ? asset.keyCatalysts.toLowerCase() : asset.keyRisks.toLowerCase()} as the main driver behind the quarter's numbers. According to ${npcFull}, "Quarterly reports turn weeks of news headlines into real Delta (Δ) profits and losses, which is why long-term investors pay close attention to them."`,
    `Looking ahead, analysts will watch whether ${asset.name}'s core business—where ${asset.revenueModel.toLowerCase()}—can sustain momentum against shifting electricity and compute costs across 0xExchange.`,
    `**Projected Future Earnings:** ${projectedMillions.toFixed(1)} Million Δ`
  ].join('\n\n');

  return {
    headline,
    context,
    summary: `${asset.symbol} ${beatOrMiss} for the quarter. Next-quarter earnings outlook: ${projectedMillions.toFixed(1)}M Δ.`,
    expectedOutcome: `Earnings drift may guide ${asset.symbol} ${direction === 'UP' ? 'higher' : 'lower'} over upcoming trading sessions.`,
    targetSymbol: asset.symbol,
    targetSector: asset.sector,
    targetSpecialty: asset.tagline,
    impactScope: 'SECTOR',
    direction,
    intensityWeight,
    competitorInversion: false,
    npcInvolved: npc.name,
    outlet: outlet.name,
    reporter: reporter.name,
    tags: [asset.symbol, asset.sector, 'Earnings Report'],
    isEarningsReport: true
  };
}
