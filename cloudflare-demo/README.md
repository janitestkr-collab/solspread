# SolSpread Worker

The [Node app](../README.md) and this Worker use the same [calculation code](../src/engine/) and [market clients](../src/clients/). The Worker handles HTTP requests in [src/worker.mjs](src/worker.mjs). The browser adapter in [src/edge-bridge.js](src/edge-bridge.js) keeps the edge response format compatible with the main interface.

## Check a client change

From the project root, with Node.js 22 or newer, run the following commands.

```sh
node cloudflare-demo/scripts/sync-assets.mjs
npm test
npm start
```

The first command reads [the client](../public/), adds the edge bridge before the app module, and regenerates [the static bundle](src/static-assets.mjs). Make source changes in the client or bridge. The generated bundle gets replaced on the next sync.

The local Node server serves the original client. To check Worker-specific behavior, exercise the Worker fetch handler as well. Verify the requested amount and slippage on the first slice, then compare the primary asset and comparison set in the replay. The Worker and Node paths can receive different market snapshots.

All walkthroughs can run without a paid endpoint. Public data providers throttle requests independently. A missing pool or a delayed quote should remain visible as a limitation.

[Data powered by CoinGecko](https://www.coingecko.com/en/api)
