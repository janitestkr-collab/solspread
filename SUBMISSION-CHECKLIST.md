# SolSpread submission reference

[Trading and Financial Markets track](https://superteam.fun/earn/listing/long-tail-trading-and-financial-markets-with-coingecko-data/) · [Open the app](https://solspread.quiet-ledger-27a12e8884b5.workers.dev) · [Local setup](README.md)

## Form fields

1. **Repository** · [SolSpread source](https://github.com/janitestkr-collab/solspread)
2. **Demonstration** · [Watch on YouTube](https://youtu.be/KPdS3fl-wE8)
3. **Project and pitch** · SolSpread follows a Solana order from a quoted price gap through position sizing, a mainnet dry run and historical replay.
4. **CoinGecko** · Prices, derivatives, liquidity and historical pool candles let a trader check whether a quote survives fees, depth and time. The comparison identifies which pools have enough history.
5. **Solana** · The app checks SPL mints, quotes a route with Jupiter, simulates an unsigned transaction and reads wallet fills through RPC. [Inspect Action metadata](https://solspread.quiet-ledger-27a12e8884b5.workers.dev/api/actions/safe-swap?token=JUP&amount=250).
6. **Team handles** · Use the team details in the existing submission. Personal contact information is kept outside this repository.
7. **API feedback** · More consistent batch sizes across token-price endpoints and an explicit pool fee tier would help explain the difference between reference prices and execution prices.

## Verification

- Start with the keyless setup and run `npm test`. The [event access form](https://tally.so/r/4arjxO) was an optional resource during the event.
- Verify the chosen token, dollar amount and limit across Radar, Slicer and Simulate. Review a failed simulation before changing the order. No transfer is needed.
- Try a 90-day JUP replay. Check which pools loaded and whether the comparison is partial. Percentage-point differences and percentage returns have different units.
- Use [the Worker notes](cloudflare-demo/README.md) to keep the hosted and Node views aligned after client changes.
