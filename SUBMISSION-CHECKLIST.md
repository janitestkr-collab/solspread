# SolSpread v2 — Superteam Earn Submission Checklist & Ready-to-Paste Form Answers

## Official Track Snapshot
- **Track:** `Long Tail: Trading & Financial Markets with Coingecko Data`
- **URL:** `https://superteam.fun/earn/listing/long-tail-trading-and-financial-markets-with-coingecko-data/`
- **Live Web Terminal URL:** `https://solspread.quiet-ledger-27a12e8884b5.workers.dev`
- **Live Solana Blink URL:** `https://solspread.quiet-ledger-27a12e8884b5.workers.dev/api/actions/safe-swap?token=JUP&amount=250`
- **Deadline:** `2026-12-15 23:59:59 UTC`
- **Prizes:** 1st `$3,000 USDC` + 1-yr Lite ($5,988) · 2nd `$2,000 USDC` + 1-yr Lite · 3rd `$1,250 USDC` + 1-yr Lite · 4th/5th 1-yr Analyst ($1,548)
- **Track Judging Lens:** *"Are the numbers right, and is the risk handled?"*

---

## Superteam Earn Submission Form — 7 Ready-to-Paste Answers

### 1. Public GitHub repository *(required, link)*
`[FILL AT PUBLISH: https://github.com/<your-handle>/solspread]`
*(Live hosted demo URL to include in README & description: `https://solspread.quiet-ledger-27a12e8884b5.workers.dev`)*

### 2. Demo video, up to 3 minutes (YouTube, Loom or X), viewable by anyone with the link *(required, link)*
`[FILL AT PUBLISH: https://youtu.be/<video-id> or https://www.loom.com/share/<id>]`
*(Master file ready in `docs/demo-solspread.mp4` — `1920×1080`, `30fps` H.264+AAC `48kHz`, `155.6s` / `2m 35.6s`, `25.14 MB`, `-13.7 LUFS`, `qa_video.py 10/10 PASS` + `15/15` frame visual QA PASS)*

### 3. Project name and one-line pitch *(required, text)*
**SolSpread v2** — A live, non-custodial Solana trading terminal (`https://solspread.quiet-ledger-27a12e8884b5.workers.dev`) powered by CoinGecko API, Solana Mainnet RPC, and Jupiter that pairs real-time RWA/xStocks arbitrage & perp funding carry discovery with automated TWAP liquidity-cliff slicing, 0-SOL mainnet transaction simulation & Solana Blinks, wallet hidden-slippage audits, and a 90–180d survivorship-bias-free backtester.

### 4. What role does Coingecko API play in your project? *(required, text)*
CoinGecko API is the market-data backbone driving every quantitative engine in SolSpread v2, built with automatic Analyst/Pro promotion (`pro-api.coingecko.com/api/v3` via `COINGECKO_API_KEY`) and seamless 100%-live Public Hybrid fallback:
1. **Tokenized Equities & RWA Arbitrage (`/rwas/list`, `/rwas/issuers/xstocks-ecosystem`, `/rwas/{id}`, `/rwas/{id}/tickers` with `/coins/markets?category=xstocks-ecosystem` fallback):** Supplies live reference pricing, volume, and market cap for Solana xStocks (top 5 liquid `SPYx`, `TSLAx`, `QQQx`, `NVDAx`, `GLDx` by default, plus `AAPLx`, `COINx` via `?full=1`) compared against live Jupiter execution quotes across NYSE regular, after-hours, and weekend sessions.
2. **Perp Funding vs Solana Spot Basis Carry (`/derivatives`, `/derivatives/exchanges`, `/derivatives/exchanges/{id}?include_tickers=unexpired`):** Pulls live perpetual funding rates, open interest, and index basis across Binance Futures, Bybit, and Hyperliquid, then deducts real Solana Jupiter spot round-trip slippage to surface true delta-neutral Net Carry APR and break-even holding days (and expose high-slippage friction traps like DRIFT).
3. **Long-Tail Pool Discovery & Smart Money (`/onchain/pools/megafilter` with `checks=good_gt_score`, `tokens/{mint}/pools`, `tokens/{mint}/top_traders`, `pools/{pool}/trades`):** Surfaces active long-tail Solana pools, multi-DEX price fragmentation, 2% pool-depth guardrails, and live Buy/Sell Order-Flow Imbalance.
4. **Wallet Execution Quality Audit (`/onchain/networks/solana/wallets/{address}/trades`, `/onchain/wallets/{address}/pnl`, `tokens/multi/{mints}`):** Benchmarks real historical Solana wallet swaps against CoinGecko USD pricing to quantify total hidden slippage (`$`), execution grade, and potential TWAP savings.
5. **90–180d Survivorship-Bias-Free Backtester (`/onchain/networks/solana/pools/{pool}/ohlcv/day` & `/ohlcv/hour`):** Supplies real multi-month OHLCV candles across both active primary pools (`JUP`, `SOL`, `DRIFT`, `BONK`, `NVDAx`) and real depleted/illiquid Solana pools (`SBR`, `PORT`, `STEP`) with exact pool addresses and UTC timestamps to measure the exact survivorship bias gap.

### 5. How does your project use Solana? *(required, text)*
SolSpread v2 integrates directly with Solana Mainnet in four non-custodial workflows (zero custody, zero private keys, 0 SOL required for verification):
1. **Live Jupiter Swap v1 Bidirectional Routing & TWAP Slicing (`USDC ↔ SPL`):** Quotes entry and exit legs across Solana AMMs/DLMMs (Raydium CLMM, Whirlpool, Meteora, BisonFi, Hadron, Scorch) from `$250` to `$100,000` to map real price impact, detect exact `LIQUIDITY_EXHAUSTED` cliffs (e.g., DRIFT `$5,000`), and optimize N-tranche TWAP schedules including cumulative Solana tx fees.
2. **Solana Mainnet `simulateTransaction` Dry-Run (0 SOL Spent):** Constructs real unsigned Jupiter Swap v1 `VersionedTransaction` payloads (`POST /swap/v1/swap`) and verifies them directly against Solana Mainnet RPC (`simulateTransaction` with `sigVerify: false, replaceRecentBlockhash: true`), returning real compute units (`unitsConsumed`), fee lamports, slot, and program logs.
3. **Real Signable Solana Actions / Blink v2.1.3 (`/actions.json`, `GET/POST /api/actions/safe-swap`):** Serves spec-compliant Blink cards (`X-Action-Version: 2.1.3`, `X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`) whose `POST` endpoint builds and returns real unsigned Jupiter swap transactions (`{ type: "transaction", transaction: "<base64>" }`) — never dummy `type: "message"` responses.
4. **Solana Mainnet RPC Wallet Swap Reconstruction & Optional Phantom/Solflare Signing:** Uses dual-failover Solana RPC (`getSlot`, `getTokenSupply`, `getAccountInfo` for SPL & Token-2022 xStocks, `getSignaturesForAddress`, `getTransaction`) to reconstruct real mainnet swap fills for any pasted wallet address, and allows optional user-initiated Phantom/Solflare signing on verified safe slices.

### 6. Team members' X handles *(required, text)*
`[FILL AT SUBMIT: @<your-x-handle>]`

### 7. Any feedback on building with Coingecko API? *(optional, text)*
Unifying CEX/aggregate prices, perpetual derivatives funding rates, tokenized equities (`xstocks-ecosystem`), and Solana onchain multi-month pool OHLCV (including depleted pools) under CoinGecko's ecosystem enabled an institutional-grade microstructure workflow without brittle scrapers. Two small DX wishes: (1) allowing batched multi-mint lookups (e.g., up to 10–20 addresses) on `/simple/token_price/solana` on the Public/Demo tier to match `/onchain/networks/solana/tokens/multi`, and (2) exposing pool fee tier (`pool_fee_bps`) directly inside `tokens/{mint}/pools` attributes for exact DEX fee attribution alongside slippage.

---

## Pre-Submission Verification Checklist
- [x] **Live Public URL deployed & verified (HTTP 200, 0 console errors, 0 HTTP >=400 errors):** `https://solspread.quiet-ledger-27a12e8884b5.workers.dev`
- [x] **Zero root `node_modules` / zero root dependencies** (`cloudflare-demo/` isolated, zero paid bindings)
- [x] **Cost strictly ₩0 / $0** (cardless free Cloudflare Workers account, zero paid APIs, 0 SOL mainnet dry-runs)
- [x] **CoinGecko Analyst/Pro auto-promotion ready** (`COINGECKO_API_KEY` via `.env` or `wrangler secret put COINGECKO_API_KEY`)
- [x] **Real Solana Blink v2.1.3** (`POST /api/actions/safe-swap` returns real `{ type: "transaction", transaction }`)
- [x] **4 live 1440×900 screenshots captured & independently audited (`9.3/10 PASS`)** (`docs/screenshots/01..04`)
- [x] **Official `Data powered by CoinGecko` attribution** in UI header, footer, Blink card, CLI, API, and README
- [x] **P0 Security & Privacy Audit PASS** (zero leaked keys, emails, local paths, custodial signing, or unrelated account IDs)
- [ ] Apply free CoinGecko Analyst API key (`https://tally.so/r/4arjxO` before `2026-12-12 23:59 UTC`) & run `wrangler secret put COINGECKO_API_KEY`
- [ ] Push to public GitHub repository & replace repo URL placeholder above
- [x] **Broadcast demo video rendered & audited (`docs/demo-solspread.mp4`, `155.6s`, `25.14 MB`, `1080p 30fps`, `-13.7 LUFS`, `10/10 QA PASS` + `15/15` frames visually verified)** — upload to YouTube/Loom & attach link before `2026-12-15 23:59 UTC`
