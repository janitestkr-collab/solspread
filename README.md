# SolSpread v2 — Solana RWA Arbitrage, Perp Basis Carry, TWAP Slicer, Wallet Slippage Audit & 90–180d Survivorship-Free Backtester

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Live Web Terminal (Free Hosted Demo):** [https://solspread.quiet-ledger-27a12e8884b5.workers.dev](https://solspread.quiet-ledger-27a12e8884b5.workers.dev)  
> **YouTube Demo (v2):** [https://youtu.be/lcFtnjFvcrQ](https://youtu.be/lcFtnjFvcrQ)  
> **Solana Actions / Blink v2.1.3:** [`/actions.json`](https://solspread.quiet-ledger-27a12e8884b5.workers.dev/actions.json) · [`/api/actions/safe-swap?token=JUP&amount=250`](https://solspread.quiet-ledger-27a12e8884b5.workers.dev/api/actions/safe-swap?token=JUP&amount=250)  
> **Track:** Superteam Earn `Long Tail: Trading & Financial Markets with Coingecko Data`  
> **Track Judging Lens:** *"Are the numbers right, and is the risk handled?"*  
> **Live Data Attribution:** [Data powered by CoinGecko](https://www.coingecko.com/en/api) + Solana Mainnet RPC & Jupiter Swap v1

![Architecture](docs/architecture.svg)

**SolSpread v2** is a non-custodial Solana quantitative execution, alpha discovery, and risk terminal built with **zero root npm dependencies** and deployed live on Cloudflare Workers. It turns CoinGecko's long-tail market data (tokenized equities/xStocks, perpetual funding rates, Solana DEX pools, and multi-month dead/depleted pool OHLCV) into a connected **4-stage trading workflow**:

1. **01 Alpha Radar** — Live **Tokenized Stocks & RWA Scanner** (core 5 liquid xStocks `SPYx`, `TSLAx`, `QQQx`, `NVDAx`, `GLDx` by default + `AAPLx`, `COINx` via `?full=1`, with NYSE/ET session clock) + **Perp Funding vs Solana Spot Basis Carry** (Binance Futures, Bybit, Hyperliquid funding minus live Jupiter round-trip slippage) + on-demand **Long-Tail Pool Radar**.
2. **02 Cliff & TWAP Slicer** — Live `$250 → $100k` Jupiter bidirectional slippage stress curve with explicit `LIQUIDITY_EXHAUSTED` cliff detection (e.g., `DRIFT` at `$5,000`) paired with an automated **TWAP Smart Order Slicer** that computes optimal N-tranche schedules, cumulative gas fees, and honest guardrail warnings.
3. **03 Execute & Wallet Audit** — Non-custodial **Solana Mainnet `simulateTransaction` dry-run (0 SOL spent)** on real unsigned Jupiter v1 `VersionedTransaction` payloads, real **Solana Actions / Blink v2.1.3** (`POST` returns live `{ type: "transaction", transaction }`, zero `type: "message"` stubs), optional client-side Phantom/Solflare signing, and a **Wallet Execution Quality ("Hidden Slippage") Auditor** scoring real mainnet swap fills against CoinGecko benchmarks.
4. **04 90–180d Survivorship-Free Backtest** — Multi-month (`90d` / `180d` / `30d` / `7d`) zero look-ahead backtester with **dynamic pool-reserve & volume-proportional slippage**, **70/30 Walk-Forward (In-Sample vs Out-of-Sample)** splits, and a **Compare Cohort vs Live-Only** toggle that incorporates real depleted Solana pools (`SBR`, `PORT`, `STEP`) to expose survivorship bias with full UTC & pool-address provenance.

---

## Live Screenshots (Captured 1440×900 from Live Cloudflare Workers Deployment)

### 01. Alpha Radar — Tokenized Stocks (xStocks) & Perp Basis Carry
Live CoinGecko xStocks reference vs Jupiter execution spreads (`SPYx`, `TSLAx`, `QQQx`, `NVDAx`, `GLDx`), US NYSE market session state, and cross-venue perp funding carry net of live Solana spot drag (exposing negative-carry & high-slippage friction traps).

![SolSpread v2 Alpha Radar](docs/screenshots/01-alpha-radar.png)

### 02. Liquidity Cliff & TWAP Smart Order Slicer (`DRIFT $5,000`)
Log-scaled `$250 → $100k` Jupiter bidirectional slippage curve exposing `DRIFT`'s `$5,000+` `LIQUIDITY_EXHAUSTED` cliff, paired with live TWAP slice optimization (`20 × $250`), honest guardrail signaling, and a 1-click execution handoff.

![SolSpread v2 Cliff and TWAP Slicer](docs/screenshots/02-twap-slicer.png)

### 03. Non-Custodial Mainnet Dry-Run, Solana Blink v2.1.3 & Wallet Slippage Audit
Real Solana Mainnet `simulateTransaction` verification (`passed: true`, exact Compute Units & slot, `0 SOL spent`), live Solana Blink `POST` `type: "transaction"` verification, and post-trade wallet execution audit quantifying hidden slippage (`$`) and estimated TWAP savings across real mainnet swaps.

![SolSpread v2 Mainnet Dry-Run, Blink and Wallet Audit](docs/screenshots/03-execute-audit.png)

### 04. 90–180d Survivorship-Bias-Free Backtester & 70/30 Walk-Forward Validation
Real 90-day CoinGecko Onchain daily OHLCV comparing a surviving primary pool (`JUP`) against an equal-weighted survivorship-free cohort incorporating real depleted Solana pools (`SBR` shown below; `PORT` and `STEP` auto-included in the full cohort as CoinGecko Analyst key / rate budget permits), with dynamic reserve-proportional slippage, underwater drawdown, and 70/30 In-Sample vs Out-of-Sample metrics.

![SolSpread v2 90d Survivorship-Free Backtest](docs/screenshots/04-survivorship-backtest.png)

---

## How Coingecko API is Used

CoinGecko API is the quantitative data engine across all four stages of SolSpread v2. The unified client ([`src/clients/coingecko.mjs`](src/clients/coingecko.mjs)) operates in **Hybrid Auto-Promotion Mode**:
- **Zero-Key Public Hybrid Mode (out-of-the-box):** 100% live data with zero setup using CoinGecko Public REST + CoinGecko Onchain public endpoints (with Cloudflare Hybrid Edge Bridge protection against shared-IP 429 limits).
- **CoinGecko Analyst / Pro Mode (1-step upgrade):** Automatically activates `https://pro-api.coingecko.com/api/v3` (`x-cg-pro-api-key`) and Analyst-exclusive endpoints as soon as `COINGECKO_API_KEY` is provided in `.env` or Cloudflare Workers Secrets.

| CoinGecko Endpoint (Analyst / Pro + Public Hybrid Fallback) | Role in SolSpread v2 |
| --- | --- |
| `/rwas/list`, `/rwas/issuers/xstocks-ecosystem`, `/rwas/{id}`, `/rwas/{id}/tickers` *(Public fallback: `/coins/markets?category=xstocks-ecosystem`)* | Powers **Engine A (RWA Scanner)** reference pricing, 24h volume, and market cap for Solana xStocks (`NVDAx`, `TSLAx`, `SPYx`, `QQQx`, `GLDx`, `AAPLx`, `COINx`) |
| `/derivatives`, `/derivatives/exchanges`, `/derivatives/exchanges/{id}?include_tickers=unexpired` | Powers **Engine B (Perp Basis Carry)** live funding rates, open interest, index basis, and cross-venue spreads across Binance Futures, Bybit, and Hyperliquid |
| `/onchain/pools/megafilter` (`checks=good_gt_score`) *(Public fallback: `trending_pools` + `pools` liquidity/volume filter)* | Powers **Engine D (Long-Tail Radar)** dynamic discovery of active Solana pools beyond blue-chip majors |
| `/onchain/networks/solana/wallets/{address}/trades`, `/onchain/wallets/{address}/pnl` *(Public fallback: Solana Mainnet RPC swap parser + `tokens/multi` benchmarks)* | Powers **Engine C (Wallet Execution Quality Auditor)** post-trade hidden slippage (`$`) and execution grade scoring |
| `/onchain/networks/solana/tokens/{mint}/top_traders`, `pools/{pool}/trades` | Powers live smart-money trader rankings and Order-Flow Imbalance (OFI) regimes |
| `/onchain/networks/solana/tokens/{mint}/pools`, `tokens/multi/{mints}` | Multi-DEX Solana pool fragmentation, top-3 reserve depth guardrails, and batched SPL token USD pricing |
| `/onchain/networks/solana/pools/{pool}/ohlcv/day` & `/ohlcv/hour` (90–180d paginated) | Real multi-month historical candles for both active primary pools and real depleted Solana pools (`SBR`, `PORT`, `STEP`) with full UTC provenance |

Every screen, API payload, Blink description, and CLI output prominently displays **`Data powered by CoinGecko`** linking to `https://www.coingecko.com/en/api`.

### Enabling CoinGecko Analyst / Pro API Key (Zero Code Changes)
- **Local Node.js:** Copy `.env.example` to `.env` and set `COINGECKO_API_KEY=<your-analyst-key>` (never commit `.env`).
- **Cloudflare Workers:** Run `wrangler secret put COINGECKO_API_KEY --config cloudflare-demo/wrangler.jsonc` — the Worker automatically promotes to server-side Pro/Analyst endpoints with edge caching and disables browser fallback.

---

## How Solana is Used

SolSpread v2 integrates deeply with Solana Mainnet in four non-custodial ways (zero custody, zero private keys, 0 SOL required for simulation):

1. **Solana Mainnet JSON-RPC (`getSlot`, `getTokenSupply`, `getAccountInfo`, `simulateTransaction`, `getSignaturesForAddress`, `getTransaction`):**
   - Dual-endpoint resilient RPC (`solana-rpc.publicnode.com` + `api.mainnet-beta.solana.com` failover) verifies live mainnet slots on every view and resolves SPL & Token-2022 (`xStocks`) decimals dynamically for arbitrary user-pasted mints.
   - Executes **0-SOL dry-run verification** via `simulateTransaction` (`sigVerify: false, replaceRecentBlockhash: true`) returning real compute units (`unitsConsumed`), fee lamports, slot, and program logs.
   - Reconstructs real historical SPL/SOL wallet swaps via `getSignaturesForAddress` + `getTransaction(jsonParsed, maxSupportedTransactionVersion: 0)` for zero-key Wallet Execution Quality auditing.
2. **Jupiter Swap v1 Bidirectional Quoting & Unsigned `VersionedTransaction` Builder (`lite-api.jup.ag/swap/v1/quote` & `/swap`):**
   - Simulates two-way `USDC ↔ SPL` execution across Solana AMMs/DLMMs (Raydium CLMM, Whirlpool, Meteora, BisonFi, Hadron, Scorch) to measure real price impact, round-trip drag, `LIQUIDITY_EXHAUSTED` cliffs, and TWAP slice schedules.
   - Constructs real unsigned base64 `VersionedTransaction` payloads ready for mainnet `simulateTransaction` or user-initiated Phantom/Solflare signing.
3. **Solana Actions / Blink v2.1.3 (`/actions.json`, `GET/POST /api/actions/safe-swap`):**
   - Full Actions v2.1.3 headers (`X-Action-Version: 2.1.3`, `X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, CORS).
   - `POST /api/actions/safe-swap` validates the caller's Solana `account` pubkey and returns a real signable `{ type: "transaction", transaction: "<base64>", message }` Jupiter swap transaction (never a dummy `type: "message"`).
4. **Optional Non-Custodial Wallet Connection:**
   - Traders can optionally connect Phantom or Solflare (`window.solana` / `window.solflare`) to review and sign simulated slices client-side, or audit their connected wallet immediately.

---

## Quick Start (Zero Root Dependencies)

### Requirements
- **Node.js 22+** (verified on Node.js `v24.18.0`)
- **Zero `npm install` needed** at repository root (`node_modules` = 0 bytes; native Node ESM + Web APIs)

### 1. Run Locally in 10 Seconds
```bash
npm start
# Opens at http://127.0.0.1:3848
```

### 2. Run the Full CLI
```bash
# Engine A: Tokenized Stocks / xStocks RWA Scanner
node src/cli.mjs rwa --notional 1000 --csv rwa.csv

# Engine B: Perp Funding vs Solana Spot Basis Carry
node src/cli.mjs basis --notional 1000 --hold-days 30

# TWAP Smart Order Slicer (DRIFT $5,000 Liquidity Cliff -> Optimal Split)
node src/cli.mjs slice DRIFT --size 5000 --max-impact 50 --interval 30

# Non-Custodial Mainnet Dry-Run Simulation (0 SOL spent)
node src/cli.mjs simulate JUP --amount 250 --slippage 50

# Engine C: Wallet Execution Quality ("Hidden Slippage") Audit
node src/cli.mjs audit Hasda78TSaT9bjiPxDBvP4GpohFpP3TDTaJEcCYK5kyN

# 90-Day or 180-Day Survivorship-Bias-Free Backtest
node src/cli.mjs backtest JUP --days 90 --cohort survivorship-free --strategy mean-reversion
node src/cli.mjs backtest JUP --days 180 --cohort survivorship-free --csv jup-180d.csv

# Core Spread Matrix, Stress Curve, Microstructure & Unified Radar
node src/cli.mjs analyze JUP
node src/cli.mjs stress DRIFT --size 5000
node src/cli.mjs leaderboard --notional 1000
```

### 3. Run the Full Verification Suite (`21/21 PASS`)
```bash
npm test
```
Runs deterministic math unit tests, live tests across all 4 Alpha Engines + TWAP Slicer + Mainnet `simulateTransaction` + Solana Blink `POST` (`type: "transaction"`) + 90-day Survivorship-Free Backtest, HTTP & CSV contract tests, CLI tests, and a P0 security/hygiene audit.

---

## REST & Solana Actions Endpoints

| Method & Endpoint | Description |
| --- | --- |
| `GET /api/health` | Service status (`v2.0.0`), CoinGecko tier, live Solana slot, token/RWA catalogs, preset wallets |
| `GET /api/rwa-scanner?notional=1000[&format=csv]` | Engine A: xStocks/RWA reference vs Jupiter execution spreads & NYSE session clock |
| `GET /api/perp-basis?notional=1000&holdDays=30[&format=csv]` | Engine B: Binance/Bybit/Hyperliquid perp funding minus live Solana spot round-trip drag |
| `GET /api/wallet-audit?address=<PUBKEY>[&format=csv]` | Engine C: Post-trade wallet hidden slippage (`$`), execution grade & TWAP savings estimate |
| `GET /api/slicer?token=DRIFT&size=5000&maxImpactBps=50[&format=csv]` | TWAP Smart Order Slicer comparing single-shot vs N-tranche splits & schedule |
| `POST /api/simulate-slice` | Non-custodial Jupiter Swap v1 unsigned tx builder + Solana Mainnet `simulateTransaction` dry-run |
| `GET /actions.json` | Solana Actions v2.1.3 discovery manifest |
| `GET /api/actions/safe-swap?token=JUP&amount=250` | Solana Blink v2.1.3 metadata card with live quote & safe slice buttons |
| `POST /api/actions/safe-swap?token=JUP&amount=100` | Solana Blink v2.1.3 transaction builder returning real `{ type: "transaction", transaction }` |
| `GET /api/backtest?token=JUP&days=90&cohort=survivorship-free[&format=csv]` | 7/30/90/180d Survivorship-Free backtester with dynamic reserve slippage & 70/30 Walk-Forward |
| `GET /api/spread-matrix`, `/api/stress-curve`, `/api/microstructure`, `/api/leaderboard` | Core multi-DEX fragmentation matrix, stress curve, OFI/top traders, and unified radar |

> **Zero-Key Hosted Worker Note:** On the free Cloudflare Workers deployment without `COINGECKO_API_KEY` set, CoinGecko/GeckoTerminal public endpoints may rate-limit Cloudflare's shared egress IPs (returning fast HTTP 503 on direct `curl` to `GET /api/perp-basis` or `/api/backtest`, or `signal: "NO_REFERENCE"` on direct `GET /api/rwa-scanner`). The live Web Terminal automatically uses the visitor-IP **Hybrid Edge Bridge** (`POST /api/edge/*`) for 100% live data out-of-the-box, and running `wrangler secret put COINGECKO_API_KEY` activates direct server-side Pro/Analyst calls across all REST routes.

---

## Cloudflare Workers Free Deployment (`cloudflare-demo/`)

The isolated [`cloudflare-demo/`](cloudflare-demo/README.md) wrapper deploys SolSpread v2 onto Cloudflare Workers free tier with **zero paid bindings** (no KV, D1, R2, or Durable Objects), edge caching, and a zero-key Hybrid Edge Bridge for shared-IP rate-limit resilience:

```bash
node cloudflare-demo/scripts/sync-assets.mjs
npx wrangler deploy --config cloudflare-demo/wrangler.jsonc
```

---

## Risk Disclaimer & Attribution

- **Disclaimer:** SolSpread v2 provides **AS-IS market microstructure analytics, non-custodial mainnet dry-run simulation, and deterministic paper backtesting only**. Nothing in this software constitutes financial, trading, or investment advice. Zero custody and zero private keys; any wallet transaction signing is strictly user-initiated.
- **Attribution:** [Data powered by CoinGecko](https://www.coingecko.com/en/api). Licensed under MIT (`LICENSE`).
