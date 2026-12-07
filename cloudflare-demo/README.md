# SolSpread v2 — Cloudflare Workers Live Demo Wrapper

This isolated subfolder deploys a **100% free, zero-paid-binding hosted web demo** of SolSpread v2 on Cloudflare Workers (`workers.dev`) without adding any dependencies to the zero-dependency Node.js 22+ root package.

- Reuses the exact deterministic core engines (`../src/engine/*`, `../src/clients/*`, `../src/config.mjs`) and institutional UI (`../public/`).
- Uses **zero paid bindings** (no KV, no D1, no R2, no Durable Objects).
- Supports **Zero-Key Public Hybrid Mode** out of the box via a Hybrid Edge Bridge (`src/edge-bridge.js` → `POST /api/edge/*`) that avoids shared Cloudflare Worker IP rate-limits while running all financial math, live Jupiter routing, and Solana mainnet `simulateTransaction` verification server-side on the Worker.
- Automatically promotes to CoinGecko Analyst / Pro API endpoints if `COINGECKO_API_KEY` is configured as a Worker secret (`wrangler secret put COINGECKO_API_KEY`).

## Deploy Your Own Free Instance

```bash
node cloudflare-demo/scripts/sync-assets.mjs
npx wrangler deploy --config cloudflare-demo/wrangler.jsonc
```

> **Data Attribution**: Data powered by [CoinGecko](https://www.coingecko.com/en/api).
