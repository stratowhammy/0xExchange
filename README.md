# 0xNet — OPEX AI Securities Exchange Simulator

A functioning AI-sector securities exchange simulator built for finance classrooms using the open-source **OPEX** (`opexdev/core`) cryptocurrency exchange architecture.

## Key Features

- **Constant Fiat Settlement (`Δ` — Delta):** `1.00 Δ` remains invariant; every digital currency, commodity future, and AI equity is priced and settled in Delta (`100,000.00 Δ` starting student balance).
- **Digital Currencies & Commodity Futures:**
  - `OHM` (**Ohm**): Hard-capped digital gold secured by verifiable compute proofs.
  - `ZTA` (**Zeta**): Programmable smart-contract ledger powering autonomous agent commerce.
  - `NRG` (**Grid Energy Futures**): 1 MWh baseload industrial electricity futures.
  - `CMP` (**Compute Futures**): 100 FP8 frontier tensor-cluster hours futures.
- **20 Fictional AI Companies:** Spanning Silicon & Hardware (`VRTX`, `ASTR`, `PHOT`, `CRYO`), Energy & Grid Infrastructure (`SMRN`, `GRDX`, `FLUX`), Cloud & Datacenters (`MGLM`, `HELI`, `MESH`), Foundation Models & Data (`OMNI`, `KOVA`, `CORP`), Applied AI & Robotics (`BIOL`, `KINT`, `SYNT`, `LEXI`), and AI Security & Agent Economy (`AEGS`, `AGNT`, `QBIT`) — each with detailed backstories, catalysts, and risks.
- **Transparent ±5% Order Book & Real-Time Matching:** Every security exposes a transparent book of explicit price/quantity buy and sell orders within ±5% of the current price. Crossing orders execute immediately in price-time priority (`SimpleOrderBook`).
- **Staggered 15-Minute Market Activity Loop:** Across the 24 securities (spaced 37.5s apart over a 15-minute cycle), each slot processes the resting buy or sell order closest to the current price and replaces it with a new order 5% away from the new price.
- **Interconnection Contagion Engine:** A 2-hop damped weighted graph links all 24 securities so commodity spikes, foundry fires, and model breakthroughs ripple through real order book trades.
- **Interactive Classroom Terminal & Teacher Panel:** Candlestick charts, live order book, student portfolios & leaderboard, interactive SVG interconnection map, and 8 one-click market shock scenarios.

## Quickstart

```bash
npm start
# Open http://127.0.0.1:8080
```

Run the automated test suite:

```bash
npm test
```

## Project Layout

- `config/` — `exchange-catalog.json`, `interconnections.json`, `scenarios.json`
- `opex-core/` — Cloned `opexdev/core` Kotlin/Docker microservices repository
- `opex-config/` — Generated OPEX `preferences.yml`, `docker-compose.sim.yml`, `.env.sim`, `Dockerfile.simulator`
- `server/` — Node.js OPEX-compatible matching engine (`order-book.mjs`, `exchange.mjs`, `scheduler.mjs`), SQLite store (`store.mjs`), and REST/SSE API (`opex-routes.mjs`, `sim-routes.mjs`)
- `simulator/` — Standalone OPEX REST bot (`opex-client.mjs`, `bot.mjs`)
- `web/` — Classroom Trading Terminal, Dossiers, Interconnection Map, Leaderboard & Teacher Control Panel
- `docs/` — [Company Dossiers](file:///Users/sean/Documents/0xNet/docs/COMPANY_DOSSIERS.md), [Interconnection Map](file:///Users/sean/Documents/0xNet/docs/INTERCONNECTION_MAP.md), and [OPEX Deployment Guide](file:///Users/sean/Documents/0xNet/docs/OPEX_DEPLOYMENT_GUIDE.md)
- `tests/` — End-to-end verification tests
