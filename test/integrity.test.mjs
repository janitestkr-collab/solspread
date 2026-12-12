import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../cloudflare-demo/src/worker.mjs';
import { selectOptimalSliceSchedule } from '../src/engine/slicer.mjs';
import { runBacktestOnCandles } from '../src/engine/backtester.mjs';

const orders = (list, amount = 1000) => selectOptimalSliceSchedule(list.map(([slices, impact]) => ({
  slices, routable: impact !== null, buyImpactBps: impact
})), { totalSizeUsd: amount, maxImpactBps: 25, solTxFeeUsd: 0.001 });

test('a route that breaches the user limit never claims to clear it', () => {
  const plan = orders([[1, 88], [2, 90]]);
  assert.equal(plan.recommended.meetsImpactTarget, false);
  assert.equal(plan.headline.status, 'ABOVE_LIMIT');
  assert.doesNotMatch(plan.headline.summary, /already clears/i);
  assert.equal(orders([[1, 8], [2, 6]]).headline.status, 'SINGLE_SHOT_OPTIMAL');
});

test('a rounded TWAP schedule preserves cents and a missing route never means zero impact', () => {
  const plan = orders([[1, null], [4, 2]], 1000.01);
  assert.equal(plan.schedule.reduce((sum, row) => sum + Math.round(100 * row.sizeUsd), 0), 100001);
  assert.equal(plan.singleShot.totalExecutionCostUsd, null);
  assert.equal(plan.headline.status, 'CLIFF_AVOIDED');
  assert.equal(orders([[1, null], [5, null]]).recommended, null);
});

const prices = [10,10,10,10,10,10,10,10,10,10,10,10,9.2,9.5,10.1,10.2,10.2,10.1,10,10];
function candles(series = prices) {
  return series.map((close, i) => ({
    ts: i * 3600, iso: new Date(i * 3600_000).toISOString(),
    open: close, high: close, low: close, close, volumeUsd: 50000
  }));
}
const opts = { initialCapitalUsd: 10000, lookback: 10, entryZ: 1.2, exitZ: 0, feeBps: 25,
  dynamicSlippage: true, baseSlippageBps: 18, poolReserveUsd: 1e6, maxAnnualVolPct: 10000 };

test('the next open fill is invariant to volume that has not yet traded', () => {
  const original = runBacktestOnCandles(candles(), opts);
  const altered = candles();
  altered[13].volumeUsd = 1;
  for (let i = 14; i < altered.length; i++) altered[i].volumeUsd = 1e8;
  const rerun = runBacktestOnCandles(altered, opts);
  assert.ok(original.trades[0]);
  assert.equal(original.trades[0].entryPrice, rerun.trades[0].entryPrice);
  assert.equal(original.trades[0].entrySlippageBps, rerun.trades[0].entrySlippageBps);
});

test('forced liquidation is included in final drawdown and net equity', () => {
  const run = runBacktestOnCandles(candles(prices.slice(0, 14)), opts);
  const last = run.equityCurve.at(-1);
  assert.equal(last.equityUsd, run.metrics.finalEquityUsd);
  assert.equal(last.inPosition, false);
  assert.equal(last.drawdownPct, run.metrics.maxDrawdownPct);
  assert.equal(last.drawdownPct, Math.round((1 - last.equityUsd / 10000) * 10000) / 100);
});

test('the main page and HEAD enforce the same browser protections', async () => {
  const env = { ASSETS: { fetch: async () => new Response('<main></main>', {
    headers: { 'content-type': 'text/html' }
  }) } };
  for (const method of ['GET', 'HEAD']) {
    const res = await worker.fetch(new Request('https://local.test/', { method }), env, {});
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(res.headers.has('referrer-policy'));
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    if (method === 'HEAD') assert.equal(await res.text(), '');
  }
});

test('invalid order fields never silently become a preset order', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('Unexpected network'); });
  for (const bad of [{ amountUsd: '1e2' }, { amountUsd: 0 }, { amountUsd: 5.009 }, { amountUsd: [] },
    { amountUsd: true }, { slippageBps: -1 }, { slippageBps: 2501 }, { userPublicKey: 'not-a-wallet' }]) {
    const r = await worker.fetch(new Request('https://local.test/api/simulate-slice', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(bad)
    }), {}, {});
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  for (const path of ['/api/slicer?size=0', '/api/slicer?maxImpactBps=-1', '/api/slicer?intervalSec=0',
    '/api/backtest?feeBps=-1', '/api/backtest?capital=0', '/api/rwa-scanner?notional=Infinity', '/api/stress-curve?size=1e3']) {
    const r = await worker.fetch(new Request('https://local.test' + path), {}, {});
    assert.equal(r.status, 400, path);
  }
  assert.equal(calls, 0);
});

test('a long 429 pauses the host, labels stale prices and never replays an old quote indefinitely', async (t) => {
  const { getOnchainTokenInfo } = await import('../src/clients/coingecko.mjs');
  let now = Date.now(), calls = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { now += ms; fn(); });
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return Response.json({ data: { id: 'first' } });
    return new Response(null, { status: 429, headers: { 'Retry-After': new Date(now + 120000).toUTCString() } });
  });
  await Promise.all([getOnchainTokenInfo('tokenA'), getOnchainTokenInfo('tokenA')]);
  assert.equal(calls, 1);
  now += 61000;
  const saved = await getOnchainTokenInfo('tokenA');
  assert.equal(saved.meta.staleFallback, true);
  assert.equal(saved.meta.staleAgeMs, 61000);
  await assert.rejects(getOnchainTokenInfo('tokenB'), err => err.httpStatus === 429 && err.retryAfterSec >= 119);
  assert.equal(calls, 2);
  now += 3600000;
  await assert.rejects(getOnchainTokenInfo('tokenA'), err => err.httpStatus === 429);
  assert.equal(calls, 3);
});

test('closed windows ignore still-forming bars and earlier history outside the comparison', async () => {
  const { closedCandleWindow } = await import('../src/engine/backtester.mjs');
  const midnight = Date.UTC(2026, 11, 10) / 1000;
  const candles = [-4, -3, -2, -1, 0, 1].map(k => ({ ts: midnight + k * 86400, close: 1 }));
  const w = closedCandleWindow({ candles }, 'day', 3, midnight + 3600);
  assert.deepEqual(w.candles.map(c => c.ts), [midnight - 259200, midnight - 172800, midnight - 86400]);
  assert.equal(w.candleCount, 3);
  const overlap = closedCandleWindow({ candles }, 'day', 90, midnight + 3600, w.candles);
  assert.deepEqual(overlap.candles, w.candles);
  const hourly = closedCandleWindow({ candles: [{ ts: midnight }, { ts: midnight + 3600 }] }, 'hour', 7, midnight + 3600);
  assert.equal(hourly.candleCount, 1);
});

test('price, flow and pool selection stay on the requested mint when it is the quote side', async () => {
  const { normalizePoolsForMint } = await import('../src/engine/spread-matrix.mjs');
  const { computeOrderFlowImbalance } = await import('../src/engine/microstructure.mjs');
  const row = (quote) => ({
    attributes: { address: quote, base_token_price_usd: '100', quote_token_price_usd: '7',
      transactions: { h24: { buys: 10, sells: 3 } } },
    relationships: { base_token: { data: { id: 'solana_other' } }, quote_token: { data: { id: 'solana_' + quote } } }
  });
  const p = normalizePoolsForMint({ data: [row('unrelated'), row('wanted')] }, 'wanted');
  assert.equal(p.length, 1);
  assert.deepEqual([p[0].spotPriceUsd, p[0].buys24h, p[0].sells24h], [7, 3, 10]);
  const flow = computeOrderFlowImbalance({ data: [
    { attributes: { kind: 'sell', price_to_in_usd: 7, price_from_in_usd: 100, volume_in_usd: 15 } },
    { attributes: { kind: 'other', volume_in_usd: 55 } }
  ] }, false);
  assert.deepEqual([flow.buyCount, flow.sellCount, flow.recentTrades[0].priceUsd], [1, 0, 7]);
});

test('the OHLCV cache does not mix base and quote candles', async t => {
  const { getOnchainPoolOhlcv, clearCoinGeckoCache } = await import('../src/clients/coingecko.mjs?sides');
  clearCoinGeckoCache();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { now += ms; fn(); });
  t.mock.method(globalThis, 'fetch', async url => Response.json({ data: { side: new URL(url).searchParams.get('token') || 'base' } }));
  const base = await getOnchainPoolOhlcv('poolA');
  const quote = await getOnchainPoolOhlcv('poolA', { token: 'quote' });
  assert.deepEqual([base.data.data.side, quote.data.data.side], ['base', 'quote']);
});

test('edge public fallback obeys Retry-After across tokens and reports remaining cooldown', async t => {
  let now = Date.now(), hits = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => {
    hits++;
    return new Response(null, { status: 429, headers: { 'Retry-After': '75' } });
  });
  for (const [ticker, wait] of [['SOL', 75], ['JUP', 70], ['BONK', 65]]) {
    const r = await worker.fetch(new Request('https://local.test/api/backtest?token=' + ticker), {}, {});
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), String(wait));
    now += 5000;
  }
  assert.equal(hits, 1);
});

test('Jupiter quotes must match the order, include actual impact and respect host cooldowns', async t => {
  const { fetchRawJupiterQuote } = await import('../src/clients/jupiter.mjs?quote-integrity');
  const order = { inputMint: 'in', outputMint: 'out', amount: '101', slippageBps: 30, bypassCache: true };
  const quote = { ...order, inAmount: '101', outAmount: '37', priceImpactPct: '0.002' };
  let wire = quote, hits = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    hits++;
    return wire ? Response.json(wire) : new Response(null, { status: 429, headers: { 'Retry-After': '90' } });
  });
  assert.equal((await fetchRawJupiterQuote(order)).priceImpactBps, 20);
  for (const patch of [{ inAmount: '102' }, { outputMint: 'other' }, { slippageBps: 31 },
    { outAmount: '0' }, { outAmount: '0.1' }, { priceImpactPct: undefined }, { priceImpactPct: 'NaN' }]) {
    wire = { ...quote, ...patch };
    assert.equal((await fetchRawJupiterQuote(order)).routable, false);
  }
  wire = null;
  const limited = await fetchRawJupiterQuote(order);
  assert.equal(limited.reason, 'RATE_LIMITED');
  const before = hits;
  assert.equal((await fetchRawJupiterQuote({ ...order, amount: '121' })).routable, false);
  assert.equal(hits, before);
});

test('the three venue feeds are sufficient and a missing funding rate cannot masquerade as zero', async t => {
  const { getDerivativesMarkets } = await import('../src/clients/coingecko.mjs?venue-subset');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const name = new URL(url).pathname.split('/').pop();
    calls.push(name);
    if (name === 'bybit') return new Response(null, { status: 404 });
    const quote = { contract_type: 'perpetual', base: 'SOL', target: 'USDT', funding_rate: null };
    return Response.json({
      name, open_interest_btc: 15, trade_volume_24h_btc: 12, number_of_perpetual_pairs: 1,
      tickers: name === 'binance_futures' ? [quote, { ...quote, funding_rate: 0 }] : [quote],
    });
  });
  const result = await getDerivativesMarkets();
  assert.deepEqual(calls, ['binance_futures', 'bybit', 'hyperliquid']);
  assert.deepEqual(result.meta.exchangesLoaded, ['binance_futures']);
  assert.equal(result.tickersByExchange.binance_futures.tickers.length, 1);
  assert.equal(result.tickersByExchange.binance_futures.tickers[0].funding_rate, 0);
  assert.equal(result.tickersByExchange.binance_futures.volume24hBtc, 12);
});

test('an unavailable derivatives feed is a service failure, not a zero-pair result', async t => {
  const { getDerivativesMarkets } = await import('../src/clients/coingecko.mjs?no-venues');
  let hits = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    hits++;
    if (new URL(url).pathname.endsWith('/exchanges')) return Response.json([]);
    return new Response(null, { status: 429, headers: { 'Retry-After': '80' } });
  });
  await assert.rejects(getDerivativesMarkets(), err => err.httpStatus === 429 && err.retryAfterSec === 80);
  assert.equal(hits, 1);
});

test('the public Worker keeps the derivatives retry window and distinguishes an empty feed', async t => {
  const { default: edge } = await import('../cloudflare-demo/src/worker.mjs?venue-wait');
  let limited = false, hits = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    hits++;
    return limited ? new Response(null, { status: 429, headers: { 'Retry-After': '85' } }) : Response.json({ tickers: [] });
  });
  const run = () => edge.fetch(new Request('https://local.test/api/perp-basis'), {}, {});
  const empty = await run();
  assert.equal(empty.status, 503);
  assert.doesNotMatch((await empty.json()).error, /429|API_KEY/);
  limited = true;
  const throttled = await run();
  assert.equal(throttled.status, 503);
  assert.equal(throttled.headers.get('retry-after'), '85');
  assert.equal(hits, 4);
});
