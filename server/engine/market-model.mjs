import { roundToStep } from './precision.mjs';

export function createPrng(seedInput) {
  let seed = 0;
  const str = String(seedInput);
  for (let i = 0; i < str.length; i++) {
    seed = (Math.imul(31, seed) + str.charCodeAt(i)) >>> 0;
  }
  if (seed === 0) seed = 0x9e3779b9;

  return function nextRandom() {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randn(rng) {
  let u = 0;
  let v = 0;
  while (u <= 1e-9) u = rng();
  while (v <= 1e-9) v = rng();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

/**
 * Generates realistic regime-switching stochastic OHLCV candles with
 * volatility clustering, occasional shocks, authentic wicks, and
 * volume-volatility coupling, smoothly anchored to targetEndPrice.
 */
export function generateNaturalCandles({
  symbol,
  intervalKey,
  targetEndPrice,
  pricePrecision,
  qtyPrecision,
  baseOrderQty,
  count = 500,
  stepMs,
  baseOpenTime
}) {
  const rng = createPrng(`${symbol}:${intervalKey}:market-v2`);
  const baseVol = intervalKey === '1m' ? 0.0022 : 0.0042;

  const regimes = [
    { drift: 0.0, volMult: 0.55 },       // quiet consolidation
    { drift: 0.14 * baseVol, volMult: 0.9 },  // uptrend
    { drift: -0.14 * baseVol, volMult: 1.05 }, // pullback / selloff
    { drift: 0.02 * baseVol, volMult: 1.55 }  // volatile chop / breakout
  ];

  let regimeIdx = Math.floor(rng() * regimes.length);
  let regimeBarsLeft = 12 + Math.floor(rng() * 30);
  let sigma = baseVol * regimes[regimeIdx].volMult;
  let prevZ = 0;

  // Build unconstrained random walk in log-price space starting at 0
  const logCloses = new Array(count);
  const sigmas = new Array(count);
  let logP = 0;

  for (let i = 0; i < count; i++) {
    if (regimeBarsLeft <= 0) {
      regimeIdx = Math.floor(rng() * regimes.length);
      regimeBarsLeft = 14 + Math.floor(rng() * 32);
    }
    regimeBarsLeft -= 1;

    const reg = regimes[regimeIdx];
    sigma = 0.74 * sigma + 0.26 * baseVol * reg.volMult * (0.7 + 0.6 * Math.min(2.5, Math.abs(prevZ)));
    const z = randn(rng);
    prevZ = z;

    // ~2.5% chance of an extra 2.0-3.2 sigma news spike
    const jump = rng() < 0.025 ? (rng() < 0.5 ? -1 : 1) * (1.8 + rng() * 1.4) * sigma : 0;
    // Soft mean-reversion keeps excursions realistic without artificial periodicity
    const revert = -0.025 * logP;
    const ret = reg.drift + revert + sigma * z + jump;
    logP += ret;

    logCloses[i] = logP;
    sigmas[i] = sigma;
  }

  // Bridge smoothly so final close hits targetEndPrice exactly while preserving organic shape
  const finalLogDrift = logCloses[count - 1];
  const startOffsetLog = (rng() - 0.5) * 0.06; // natural +/-3% historical starting offset

  const candles = [];
  let prevClose = roundToStep(targetEndPrice * Math.exp(startOffsetLog), pricePrecision);

  for (let i = 0; i < count; i++) {
    const openTime = baseOpenTime - (count - 1 - i) * stepMs;
    const progress = (i + 1) / count;
    const bridgedLog = logCloses[i] - progress * finalLogDrift + (1 - progress) * startOffsetLog;

    const open = prevClose;
    const close =
      i === count - 1
        ? targetEndPrice
        : Math.max(pricePrecision, roundToStep(targetEndPrice * Math.exp(bridgedLog), pricePrecision));

    const barVol = sigmas[i];
    const upperWickPct = Math.abs(randn(rng)) * barVol * 0.55;
    const lowerWickPct = Math.abs(randn(rng)) * barVol * 0.55;

    const bodyTop = Math.max(open, close);
    const bodyBot = Math.min(open, close);
    const high = roundToStep(bodyTop * (1 + upperWickPct), pricePrecision);
    const low = Math.max(pricePrecision, roundToStep(bodyBot * (1 - lowerWickPct), pricePrecision));

    const absRet = open > 0 ? Math.abs(close - open) / open : 0;
    const volRatio = absRet / Math.max(1e-6, baseVol);
    const volume = Math.max(
      qtyPrecision,
      roundToStep(baseOrderQty * (0.55 + 0.7 * Math.min(3.5, volRatio) + rng() * 0.9), qtyPrecision)
    );

    candles.push({ openTime, open, high, low, close, volume });
    prevClose = close;
  }

  return candles;
}
