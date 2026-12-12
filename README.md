# SolSpread

[![MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) · [Open SolSpread](https://solspread.quiet-ledger-27a12e8884b5.workers.dev) · [Watch the demo](https://youtu.be/KPdS3fl-wE8)

A price gap on a trading screen may disappear when you try to buy $1,000. SolSpread lets you take that exact order from a market comparison to an unsigned Solana simulation, then inspect how the strategy would have behaved on past data.

> The video calls its comparison “survivorship-free.” Its pool list was a sample. The current replay names the included pools, excludes incomplete days and includes final exit costs.

## Follow an order

1. In **Radar**, select an xStock row with an available route. Check the reference, executable quote and fees. Funding rates on the other side of the screen use a different time horizon.
2. In **Slicer**, try $1,000 with a 50 bps limit. Compare one trade with smaller orders. If no plan meets the limit, reduce the amount. Rounding preserves every cent.
3. In **Simulate**, check the exact amount, expected output and RPC result. A simulation can fail if the test wallet lacks funds. Changing an order invalidates the previous result.
4. In **Backtest**, choose JUP and 90 days. Open the pool sources to see which comparison assets returned enough data. Export the table to CSV.

## How CoinGecko API is used

[CoinGecko and GeckoTerminal](src/clients/coingecko.mjs) supply token prices, pool liquidity, derivatives and OHLCV candles. Jupiter supplies the swap quote. The public path needs no key. Optional server tiers can use `https://pro-api.coingecko.com/api/v3`. On throttling, the app distinguishes a recent cached result from an unavailable series. Try again after the indicated wait.

The [replay](src/engine/backtester.mjs) excludes open daily candles. Orders fill at the next bar's open and final equity includes closing costs. The 70/30 split separates early and later results. The comparison is an equal-weight mix of the selected asset and available comparison pools. A partial sample cannot measure the entire delisted market. The return gap is in percentage points.

## How Solana is used

The app matches pool mints, asks Jupiter for a route, and calls `simulateTransaction` on mainnet. Simulation broadcasts nothing. The separate wallet flow requires approval. The wallet audit reads public transaction history.

[Action routing](https://solspread.quiet-ledger-27a12e8884b5.workers.dev/actions.json) · [Inspect a $250 JUP Action](https://solspread.quiet-ledger-27a12e8884b5.workers.dev/api/actions/safe-swap?token=JUP&amount=250)

## Run locally

Use Node.js 24 (minimum 22). No package installation is required. Leave optional [.env.example](.env.example) values unset for the public data path. Online tests and market views use public services subject to quotas.

```sh
npm test
npm start
```

Open [the terminal](http://127.0.0.1:3848). The Node server and [edge version](cloudflare-demo/README.md) share the trading engines.

## Built from 1 December

This version connects the scanner to sizing, first-slice simulation, wallet audit and historical replay. [Architecture](docs/architecture.svg) · [Verification checklist](SUBMISSION-CHECKLIST.md)

## Screenshots

Local preview, 12 December 2026. Prices and availability change.

![Stock price comparison and perpetual funding rates](docs/screenshots/01-alpha-radar.png)

![Order limit and slice schedule](docs/screenshots/02-twap-slicer.png)

![Mainnet simulation detail](docs/screenshots/03-execute-audit.png)

![Historical replay across the available pools](docs/screenshots/04-survivorship-backtest.png)

[Data powered by CoinGecko](https://www.coingecko.com/en/api)
