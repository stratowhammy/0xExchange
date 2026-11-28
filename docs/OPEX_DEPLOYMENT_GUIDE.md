# OPEX Deployment & Configuration Guide

The **0xNet AI Securities Exchange** is built on top of the open-source **OPEX** (`opexdev/core`) cryptocurrency exchange architecture. This repository includes both:
1. **Zero-Dependency Local OPEX Runtime** (runs immediately on macOS/Linux/Windows with Node.js >= 22 + built-in `node:sqlite`), implementing OPEX's `SimpleOrderBook` price-time priority matching engine and OPEX REST endpoints (`/api/v3/*` and `/api/v1/*`).
2. **Full Dockerized OPEX Microservices Overlay** (`opex-core/` + `opex-config/`), ready to launch the 15-container Kotlin/Spring/Kafka/Postgres/Redis/Keycloak OPEX stack on any Docker host.

---

## Option A: Instant Classroom Mode (No Docker Required)

```bash
npm start
# Open http://localhost:8080
```

- Uses `server/engine/order-book.mjs` (a direct JavaScript port of `opex-core`'s `SimpleOrderBook.kt`).
- Persists accounts, balances, orders, trades, candles, and events to `data/exchange.db` via Node's native `node:sqlite`.
- Runs the staggered 15-minute closest-order execution & 5% replacement scheduler automatically (`StaggeredScheduler`).
- Exposes OPEX-compatible endpoints (`GET /api/v3/ticker/price`, `GET /api/v3/depth`, `GET /api/v3/trades`, `GET /api/v3/klines`, `POST /api/v3/order`, `DELETE /api/v3/order`, `GET /api/v3/currencyInfo/quotes`).

### Optional: Run the Standalone OPEX Market-Maker Bot

```bash
# Single cycle on VRTX against the running server:
node simulator/bot.mjs --once --target http://127.0.0.1:8080 --symbol VRTX

# Continuous staggered 15m loop at 10x speed:
node simulator/bot.mjs --target http://127.0.0.1:8080 --speed 10
```

---

## Option B: Full Dockerized OPEX Microservices Stack

If deploying on a Linux/macOS host with Docker Engine & Docker Compose installed:

1. **Regenerate OPEX Configuration** (if you edit `config/exchange-catalog.json`):
   ```bash
   npm run generate-opex
   ```
   This updates:
   - `opex-config/preferences.yml` (25 currencies: `Δ` + 24 securities; 24 bare ticker symbols markets with Binance aliases)
   - `opex-config/docker-compose.sim.yml` (splits the 24 markets across `matching-engine` and `matching-engine-duo`, configures `matching-gateway`, `wallet`, `accountant`, `api`, and attaches `opex-sim-bot`)
   - `opex-config/.env.sim` (sets `Δ` as calculation currency and disables classroom onboarding friction like CAPTCHA/whitelists)

2. **Start the OPEX Stack**:
   ```bash
   docker compose --env-file opex-config/.env.sim \
     -f opex-core/docker-compose.yml \
     -f opex-core/docker-compose.no-vault.yml \
     -f opex-config/docker-compose.sim.yml up -d --build
   ```

3. **Verify OPEX API Gateway**:
   ```bash
   curl http://localhost:8080/api/v3/currencyInfo/quotes
   curl http://localhost:8080/api/v3/depth?symbol=VRTX
   ```
