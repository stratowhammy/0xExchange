import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OpexClient } from './opex-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const catalog = JSON.parse(fs.readFileSync(path.join(rootDir, 'config', 'exchange-catalog.json'), 'utf8'));

function parseArgs(argv) {
  const opts = {
    target: process.env.OPEX_API_URL || 'http://127.0.0.1:8080',
    once: false,
    seed: process.env.SIM_SEED_ON_START === 'true',
    speed: Number(process.env.SIM_SPEED || 1),
    symbol: null,
    token: process.env.OPEX_BEARER_TOKEN || null
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) opts.target = argv[++i];
    else if (arg === '--once') opts.once = true;
    else if (arg === '--seed') opts.seed = true;
    else if (arg === '--speed' && argv[i + 1]) opts.speed = Number(argv[++i]);
    else if (arg === '--symbol' && argv[i + 1]) opts.symbol = argv[++i].toUpperCase();
    else if (arg === '--token' && argv[i + 1]) opts.token = argv[++i];
  }
  return opts;
}

function roundToStep(value, step) {
  const s = String(step);
  const decimals = s.includes('.') ? s.split('.')[1].length : 0;
  return Number((Math.round(value / step) * step).toFixed(decimals));
}

function clampWithinFivePercent(value, referencePrice, step) {
  const s = String(step || 1);
  const decimals = s.includes('.') ? s.split('.')[1].length : 0;
  if (!referencePrice || referencePrice <= 0) return roundToStep(value, step);
  const minP = Math.max(step, Number((Math.ceil((referencePrice * 0.95) / step - 1e-9) * step).toFixed(decimals)));
  const maxP = Math.max(minP, Number((Math.floor((referencePrice * 1.05) / step + 1e-9) * step).toFixed(decimals)));
  return Math.min(maxP, Math.max(minP, roundToStep(value, step)));
}

async function seedIfEmpty(client, asset) {
  const depth = await client.getDepth(asset.binanceAlias, 20);
  if (depth.bids.length > 0 && depth.asks.length > 0) return false;

  for (let i = 1; i <= 10; i++) {
    const offset = i * 0.005;
    const qty = roundToStep(asset.baseOrderQty * (0.8 + i * 0.14), asset.qtyPrecision);
    const bidPrice = clampWithinFivePercent(asset.initialPrice * (1 - offset), asset.initialPrice, asset.pricePrecision);
    const askPrice = clampWithinFivePercent(asset.initialPrice * (1 + offset), asset.initialPrice, asset.pricePrecision);

    await client.createOrder({
      symbol: asset.binanceAlias,
      side: 'BUY',
      type: 'LIMIT',
      quantity: qty,
      price: bidPrice,
      enforceBand: true,
      propagate: false
    });
    await client.createOrder({
      symbol: asset.binanceAlias,
      side: 'SELL',
      type: 'LIMIT',
      quantity: qty,
      price: askPrice,
      enforceBand: true,
      propagate: false
    });
  }
  return true;
}

/**
 * Processes a single security via OPEX REST APIs:
 *  1. Fetches order book (/api/v3/depth) & current price (/api/v3/ticker/price)
 *  2. Finds closest BUY or SELL order to current price
 *  3. Executes it via POST /api/v3/order
 *  4. Places a replacement order 5% from the new price on the same side
 */
export async function tickAssetViaOpex(client, asset) {
  const ticker = await client.getPrice(asset.binanceAlias);
  const currentPrice = Number(ticker.price) || asset.initialPrice;
  const depth = await client.getDepth(asset.binanceAlias, 20);

  const bestBid = depth.bids.length > 0 ? { price: Number(depth.bids[0][0]), qty: Number(depth.bids[0][1]) } : null;
  const bestAsk = depth.asks.length > 0 ? { price: Number(depth.asks[0][0]), qty: Number(depth.asks[0][1]) } : null;

  if (!bestBid && !bestAsk) {
    await seedIfEmpty(client, asset);
    return { symbol: asset.symbol, action: 'seeded' };
  }

  let chosenSide;
  let chosenOrder;
  if (!bestBid) {
    chosenSide = 'SELL';
    chosenOrder = bestAsk;
  } else if (!bestAsk) {
    chosenSide = 'BUY';
    chosenOrder = bestBid;
  } else {
    const bidDist = Math.abs(currentPrice - bestBid.price);
    const askDist = Math.abs(bestAsk.price - currentPrice);
    if (bidDist <= askDist) {
      chosenSide = 'BUY';
      chosenOrder = bestBid;
    } else {
      chosenSide = 'SELL';
      chosenOrder = bestAsk;
    }
  }

  // Execute the closest resting order with a matching counterparty order
  const counterSide = chosenSide === 'BUY' ? 'SELL' : 'BUY';
  const execQty = Math.min(chosenOrder.qty, asset.baseOrderQty * 2);
  const execRes = await client.createOrder({
    symbol: asset.binanceAlias,
    side: counterSide,
    type: 'LIMIT',
    quantity: roundToStep(execQty, asset.qtyPrecision),
    price: chosenOrder.price,
    enforceBand: false,
    propagate: true
  });

  const newPrice = chosenOrder.price;
  const replacementPrice = clampWithinFivePercent(
    chosenSide === 'BUY' ? newPrice * 0.95 : newPrice * 1.05,
    newPrice,
    asset.pricePrecision
  );

  const replRes = await client.createOrder({
    symbol: asset.binanceAlias,
    side: chosenSide,
    type: 'LIMIT',
    quantity: asset.baseOrderQty,
    price: replacementPrice,
    enforceBand: true,
    propagate: false
  });

  return {
    symbol: asset.symbol,
    executedSide: chosenSide,
    executedPrice: chosenOrder.price,
    executedOrderId: execRes.orderId,
    replacementSide: chosenSide,
    replacementPrice,
    replacementOrderId: replRes.orderId
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const client = new OpexClient(opts.target, {
    accountId: 'MARKET_MAKER',
    bearerToken: opts.token
  });

  const targetAssets = opts.symbol
    ? catalog.assets.filter((a) => a.symbol === opts.symbol || a.pair === opts.symbol || a.binanceAlias === opts.symbol)
    : catalog.assets;

  if (targetAssets.length === 0) {
    throw new Error(`No matching asset found for --symbol ${opts.symbol}`);
  }

  if (opts.seed) {
    for (const asset of targetAssets) {
      const seeded = await seedIfEmpty(client, asset);
      if (seeded) console.log(`[OPEX Bot] Seeded initial +/-5% order book for ${asset.pair}`);
    }
  }

  if (opts.once) {
    const results = [];
    for (const asset of targetAssets) {
      const res = await tickAssetViaOpex(client, asset);
      results.push(res);
      console.log(`[OPEX Bot] Tick ${res.symbol}: executed ${res.executedSide} @ ${res.executedPrice} Δ -> replaced @ ${res.replacementPrice} Δ`);
    }
    return results;
  }

  const slotMs = Math.max(1000, Math.round((15 * 60 * 1000) / targetAssets.length / opts.speed));
  console.log(`[OPEX Bot] Running staggered 15m loop against ${opts.target} (${slotMs} ms per asset slot)`);
  let idx = 0;
  setInterval(async () => {
    const asset = targetAssets[idx % targetAssets.length];
    idx += 1;
    try {
      const res = await tickAssetViaOpex(client, asset);
      console.log(`[OPEX Bot] Tick ${res.symbol}: ${res.executedSide} @ ${res.executedPrice} -> replaced @ ${res.replacementPrice}`);
    } catch (err) {
      console.error(`[OPEX Bot] Error ticking ${asset.symbol}:`, err.message);
    }
  }, slotMs);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[OPEX Bot] Fatal error:', err.message);
    process.exit(1);
  });
}
