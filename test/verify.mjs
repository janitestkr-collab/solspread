import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PRESET_WALLETS, PROJECT_ROOT } from '../src/config.mjs';
import { simulateSafeSwapSlice } from '../src/clients/jupiter.mjs';
import { analyzeSpreadMatrix, evaluateTicketArbitrage } from '../src/engine/spread-matrix.mjs';
import { runSlippageStressTest } from '../src/engine/stress-curve.mjs';
import {
  analyzeMicrostructure,
  computeOrderFlowImbalance,
  scanDislocationsLeaderboard
} from '../src/engine/microstructure.mjs';
import { runBacktestOnCandles, runLivePaperBacktest } from '../src/engine/backtester.mjs';
import { getUsEquityMarketSession, scanRwaOpportunities } from '../src/engine/rwa-scanner.mjs';
import { computePerpCarryMetrics, scanPerpBasisCarry } from '../src/engine/perp-basis.mjs';
import { auditWalletExecution, parseSolanaSwapFromRpcTx } from '../src/engine/wallet-audit.mjs';
import { computeTwapSlicePlan, selectOptimalSliceSchedule } from '../src/engine/slicer.mjs';
import {
  buildActionsJson,
  buildSafeSwapActionGet,
  buildSafeSwapActionPost
} from '../src/engine/actions.mjs';
import {
  backtestTradesToCsv,
  perpBasisToCsv,
  rwaScannerToCsv,
  spreadMatrixToCsv,
  stressCurveToCsv,
  twapSlicerToCsv,
  walletAuditToCsv
} from '../src/engine/reports.mjs';
import { startServer } from '../src/server.mjs';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

console.log('\n=== SolSpread v2 Verification Suite (Unit Math + Alpha Engines + Execution/Blink + 90d Survivorship + HTTP + CLI + P0 Audit) ===\n');

// 1. DETERMINISTIC UNIT MATH TESTS
await test('Unit: evaluateTicketArbitrage positive Buy-DEX-Sell-CEX net bps math', () => {
  const res = evaluateTicketArbitrage({
    sim: {
      notionalUsd: 1000,
      routable: true,
      sellRoutable: true,
      tokensReceived: 1000 / 0.99,
      effectiveBuyPriceUsd: 0.99,
      effectiveSellPriceUsd: 0.988,
      buyImpactBps: 12,
      sellImpactBps: 12,
      roundTripCostBps: -20.2,
      buyVenues: 'Orca',
      sellVenues: 'Raydium',
      contextSlot: 123
    },
    cgPriceUsd: 1.0,
    cexFeeBps: 10,
    solTxFeeUsd: 0.0025,
    hourlyVolBps: 45
  });
  assert.equal(res.bestDirection, 'BUY_DEX_SELL_CEX');
  assert.ok(Math.abs(res.bestNetArbBps - 90.88) < 0.2, `Expected ~90.88 bps, got ${res.bestNetArbBps}`);
  assert.ok(res.volAdjustedEdgeRatio > 2.0);
  assert.equal(res.riskStatus, 'EXECUTABLE');
});

await test('Unit: evaluateTicketArbitrage handles LIQUIDITY_EXHAUSTED cleanly', () => {
  const res = evaluateTicketArbitrage({
    sim: { notionalUsd: 50000, routable: false, reason: 'NO_ROUTES_FOUND' },
    cgPriceUsd: 0.01
  });
  assert.equal(res.routable, false);
  assert.equal(res.riskStatus, 'LIQUIDITY_EXHAUSTED');
  assert.equal(res.bestNetArbBps, null);
});

await test('Unit: computeOrderFlowImbalance computes exact OFI and regime', () => {
  const ofi = computeOrderFlowImbalance({
    data: [
      { attributes: { kind: 'buy', volume_in_usd: '750', price_to_in_usd: '1.0', block_timestamp: '2026-12-07T12:00:00Z' } },
      { attributes: { kind: 'sell', volume_in_usd: '250', price_from_in_usd: '1.0', block_timestamp: '2026-12-07T12:01:00Z' } }
    ]
  });
  assert.equal(ofi.buyVolumeUsd, 750);
  assert.equal(ofi.sellVolumeUsd, 250);
  assert.equal(ofi.ofi, 0.5);
  assert.equal(ofi.regime, 'STRONG_BUY_PRESSURE');
});

await test('Unit: getUsEquityMarketSession classifies regular, after-hours, and weekend sessions', () => {
  const regular = getUsEquityMarketSession(new Date('2026-12-07T15:30:00Z')); // Mon 10:30 ET
  assert.equal(regular.isTraditionalMarketOpen, true);
  const weekend = getUsEquityMarketSession(new Date('2026-12-06T16:00:00Z')); // Sun ET
  assert.equal(weekend.isTraditionalMarketOpen, false);
  assert.ok(/WEEKEND/i.test(weekend.code));
});

await test('Unit: computePerpCarryMetrics computes 8h, 1h, and friction-adjusted carry APR & break-even days', () => {
  const pos = computePerpCarryMetrics({
    fundingRatePct: 0.01,
    fundingIntervalHours: 8,
    indexBasisPct: 0.05,
    spotRoundTripBps: 20,
    perpFeeBps: 5,
    holdDays: 30
  });
  // 0.01% * 3 * 365 = 10.95% gross APR; daily = 3 bps; friction = 30 bps => break-even = 10d
  assert.ok(Math.abs(pos.grossFundingAprPct - 10.95) < 0.05, `Gross APR mismatch: ${pos.grossFundingAprPct}`);
  assert.ok(Math.abs(pos.breakEvenDays - 10) < 0.2, `Break-even days mismatch: ${pos.breakEvenDays}`);
  assert.ok(pos.netCarryAprPct > 5);

  const neg = computePerpCarryMetrics({
    fundingRatePct: -0.005,
    fundingIntervalHours: 8,
    spotRoundTripBps: 15,
    perpFeeBps: 5,
    holdDays: 30
  });
  assert.equal(neg.breakEvenDays, null);

  const unroutable = computePerpCarryMetrics({
    fundingRatePct: 0.01,
    fundingIntervalHours: 8,
    spotRoundTripBps: null,
    perpFeeBps: 5,
    holdDays: 30
  });
  assert.equal(unroutable.netCarryAprPct, null);
  assert.equal(unroutable.breakEvenDays, null);
  assert.equal(unroutable.signal, 'SPOT_UNROUTABLE');
});

await test('Unit: parseSolanaSwapFromRpcTx reconstructs SPL swap deltas accurately', () => {
  const wallet = 'Hasda78TSaT9bjiPxDBvP4GpohFpP3TDTaJEcCYK5kyN';
  const mockTx = {
    blockTime: 1796653000,
    transaction: {
      signatures: ['5MockSig1111111111111111111111111111111111111111111111111111111'],
      message: {
        accountKeys: [{ pubkey: wallet, signer: true }]
      }
    },
    meta: {
      err: null,
      fee: 5000,
      preBalances: [2000000000],
      postBalances: [1999995000],
      preTokenBalances: [
        { owner: wallet, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { uiAmount: 500 } },
        { owner: wallet, mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', uiTokenAmount: { uiAmount: 0 } }
      ],
      postTokenBalances: [
        { owner: wallet, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { uiAmount: 400 } },
        { owner: wallet, mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', uiTokenAmount: { uiAmount: 480 } }
      ]
    }
  };
  const swap = parseSolanaSwapFromRpcTx(mockTx, wallet);
  assert.ok(swap, 'Expected parsed swap object');
  assert.equal(swap.inSymbol, 'USDC');
  assert.equal(swap.outSymbol, 'JUP');
  assert.ok(Math.abs(swap.inAmount - 100) < 1e-6);
  assert.ok(Math.abs(swap.outAmount - 480) < 1e-6);
});

await test('Unit: selectOptimalSliceSchedule avoids LIQUIDITY_EXHAUSTED cliff and builds TWAP schedule', () => {
  const opt = selectOptimalSliceSchedule(
    [
      { slices: 1, routable: false, reason: 'NO_ROUTES_FOUND' },
      { slices: 5, routable: true, buyImpactBps: 180, roundTripCostBps: -380, buyVenues: 'Orca' },
      { slices: 10, routable: true, buyImpactBps: 42, roundTripCostBps: -95, buyVenues: 'Orca' },
      { slices: 20, routable: true, buyImpactBps: 18, roundTripCostBps: -45, buyVenues: 'Orca' }
    ],
    { totalSizeUsd: 5000, maxImpactBps: 50, intervalSec: 30 }
  );
  assert.equal(opt.cliffAvoided, true);
  assert.equal(opt.recommended.slices, 10);
  assert.equal(opt.recommended.savingsStatus, 'CLIFF_AVOIDED');
  assert.equal(opt.schedule.length, 10);
  assert.equal(opt.schedule[1].offsetLabel, 'T+30s');
});

await test('Unit: runBacktestOnCandles enforces next-bar open fill, flat & dynamic slippage, and Walk-Forward 70/30', () => {
  const prices = [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 9.2, 9.5, 10.1, 10.2, 10.2, 10.1, 10.0, 10.0];
  const candles = prices.map((p, idx) => ({
    ts: 1796500000 + idx * 3600,
    iso: new Date((1796500000 + idx * 3600) * 1000).toISOString(),
    open: p,
    high: p * 1.01,
    low: p * 0.99,
    close: p,
    volumeUsd: 50000
  }));
  const btStatic = runBacktestOnCandles(candles, {
    strategy: 'mean-reversion',
    initialCapitalUsd: 10000,
    lookback: 10,
    entryZ: 1.2,
    exitZ: 0.0,
    feeBps: 25,
    slippageBps: 15,
    dynamicSlippage: false
  });
  assert.ok(btStatic.trades.length >= 1, 'Expected at least 1 deterministic trade');
  assert.ok(Math.abs(btStatic.trades[0].entryPrice - 9.5 * 1.004) < 1e-4, `Zero look-ahead open fill mismatch: ${btStatic.trades[0].entryPrice}`);
  assert.equal(btStatic.trades[0].frictionRoundTripBps, 80);
  assert.ok(btStatic.walkForward?.inSample && btStatic.walkForward?.outOfSample, 'Walk-Forward 70/30 missing');

  const btDyn = runBacktestOnCandles(candles, {
    strategy: 'mean-reversion',
    initialCapitalUsd: 10000,
    lookback: 10,
    entryZ: 1.2,
    exitZ: 0.0,
    feeBps: 25,
    slippageBps: 15,
    dynamicSlippage: true,
    poolReserveUsd: 15000
  });
  assert.ok(btDyn.metrics.avgDynamicSlippageBps > 15, 'Dynamic slippage on thin reserve must exceed base 15 bps');
});

// 2. LIVE ALPHA ENGINES, EXECUTION, BLINK & 90D BACKTEST INTEGRATION TESTS
await test('Live Engine A: scanRwaOpportunities scans xStocks with CoinGecko ref + Jupiter quotes + US session', async () => {
  const rwa = await scanRwaOpportunities({ notionalUsd: 1000 });
  assert.ok(rwa.items.length >= 5, `Expected >=5 xStocks, got ${rwa.items.length}`);
  assert.ok(rwa.items.filter((i) => i.routable).length >= 4, 'Expected >=4 routable xStocks');
  assert.ok(rwa.session?.code && rwa.session?.label, 'US equity session clock missing');
  assert.equal(rwa.attribution.text, 'Data powered by CoinGecko');
  const csv = rwaScannerToCsv(rwa);
  assert.ok(csv.includes('NVDAx'));
});

await test('Live Engine B: scanPerpBasisCarry computes funding APR & Jupiter spot friction across Solana perps', async () => {
  const basis = await scanPerpBasisCarry({ notionalUsd: 1000, holdDays: 30 });
  assert.ok(basis.pairs.length >= 6, `Expected >=6 matched Solana perps, got ${basis.pairs.length}`);
  assert.ok(basis.summary.totalOpenInterestUsd > 100000000, `Expected >$100M real Solana perp OI, got ${basis.summary.totalOpenInterestUsd}`);
  const csv = perpBasisToCsv(basis);
  assert.ok(csv.includes('SOL'));
});

await test('Live Engine C: auditWalletExecution audits real mainnet swaps & hidden slippage for preset wallet', async () => {
  const audit = await auditWalletExecution({ address: PRESET_WALLETS[2].address, limit: 12 });
  assert.equal(audit.address, PRESET_WALLETS[2].address);
  assert.ok(audit.summary.swapsAnalyzed >= 1, `Expected >=1 parsed mainnet swap, got ${audit.summary.swapsAnalyzed}`);
  assert.ok(audit.summary.executionGrade, 'Execution grade missing');
  const csv = walletAuditToCsv(audit);
  assert.ok(csv.includes('signature'));
});

await test('Live Engine D: scanDislocationsLeaderboard produces multi-vertical actionable radar (not 11/11 NO_NET_EDGE)', async () => {
  const radar = await scanDislocationsLeaderboard({ notionalUsd: 1000 });
  assert.ok(Array.isArray(radar.opportunities) && radar.opportunities.length >= 8, 'Unified opportunities radar missing');
  assert.ok(radar.radarSummary.actionableCount >= 1, `Expected >=1 actionable live opportunity, got ${radar.radarSummary?.actionableCount}`);
  assert.ok(radar.trendingPools.length >= 5);
});

await test('Live TWAP Slicer: computeTwapSlicePlan(DRIFT, $5000) resolves liquidity cliff into routable TWAP slices', async () => {
  const plan = await computeTwapSlicePlan({ token: 'DRIFT', totalSizeUsd: 5000, maxImpactBps: 50, intervalSec: 30 });
  assert.equal(plan.token.symbol, 'DRIFT');
  assert.ok(plan.recommended && plan.recommended.routable, 'Recommended TWAP plan must be routable');
  assert.ok(plan.schedule.length === plan.recommended.slices);
  assert.ok(plan.solana.rpcSlot > 100000000, 'Live Solana slot must be populated');
  const csv = twapSlicerToCsv(plan);
  assert.ok(csv.includes('DRIFT'));
});

await test('Live Execution: simulateSafeSwapSlice(JUP, $250) builds real Jupiter tx & passes Mainnet simulateTransaction (KRW 0)', async () => {
  const sim = await simulateSafeSwapSlice({ token: 'JUP', amountUsd: 250, slippageBps: 50 });
  assert.equal(sim.ok, true);
  assert.ok(typeof sim.swapTransaction === 'string' && sim.swapTransaction.length > 200, 'Missing base64 swapTransaction');
  assert.equal(sim.simulation.passed, true, `Mainnet simulation failed: ${JSON.stringify(sim.simulation.err)}`);
  assert.ok(sim.simulation.unitsConsumed > 0, 'Expected real Compute Units consumed');
  assert.ok(sim.simulation.slot > 100000000, 'Expected real Solana mainnet slot');
});

await test('Live Solana Blink v2.1.3: GET metadata & POST returns real type:"transaction" (zero type:"message")', async () => {
  const actionsJson = buildActionsJson();
  assert.ok(Array.isArray(actionsJson.rules) && actionsJson.rules.length >= 1);

  const blinkGet = await buildSafeSwapActionGet({ token: 'JUP', amountUsd: 500 });
  assert.equal(blinkGet.type, 'action');
  assert.ok(blinkGet.description.includes('Data powered by CoinGecko'));
  assert.ok(blinkGet.links.actions.every((a) => a.type === 'transaction'));

  const blinkPost = await buildSafeSwapActionPost({
    account: PRESET_WALLETS[2].address,
    token: 'JUP',
    amountUsd: 100
  });
  assert.equal(blinkPost.type, 'transaction', 'Blink POST MUST return type: "transaction"');
  assert.ok(typeof blinkPost.transaction === 'string' && blinkPost.transaction.length > 200);
});

await test('Live 90-Day Survivorship-Free Backtest: real 90d CoinGecko OHLCV + Depleted Cohort + Walk-Forward 70/30', async () => {
  const bt = await runLivePaperBacktest({
    token: 'JUP',
    strategy: 'mean-reversion',
    days: 90,
    cohort: 'survivorship-free'
  });
  assert.equal(bt.provenance.timeframe, '1d');
  assert.ok(bt.provenance.candleCount >= 75, `Expected >=75 daily candles, got ${bt.provenance.candleCount}`);
  assert.ok(bt.solana.rpcSlot > 100000000, 'Solana slot must never be N/A');
  assert.ok(bt.cohortComparison.depletedPoolCount >= 2, `Expected >=2 real depleted pools, got ${bt.cohortComparison.depletedPoolCount}`);
  assert.ok(bt.cohortComparison.pools.every((p) => p.poolAddress && p.firstCandleUtc && p.lastCandleUtc));
  assert.ok(Number.isFinite(bt.cohortComparison.survivorshipBiasGapPct));
  assert.ok(bt.walkForward?.inSample && bt.walkForward?.outOfSample);
  assert.ok(bt.metrics.avgDynamicSlippageBps > 0);
  const csv = backtestTradesToCsv(bt);
  assert.ok(csv.startsWith('symbol,poolAddress,strategy'));
});

await test('Live Core Matrix & Stress Curve: JUP Matrix + DRIFT Stress Curve still pass cleanly', async () => {
  const matrix = await analyzeSpreadMatrix({ token: 'JUP' });
  assert.equal(matrix.token.symbol, 'JUP');
  assert.ok(matrix.dexPools.length >= 3);
  assert.ok(spreadMatrixToCsv(matrix).includes('JUP'));

  const stress = await runSlippageStressTest({ token: 'DRIFT', customSizeUsd: 5000, maxImpactBps: 50 });
  assert.ok(stress.curve.some((p) => p.notionalUsd === 5000));
  assert.ok(stressCurveToCsv(stress).includes('5000'));

  const flow = await analyzeMicrostructure({ token: 'JUP' });
  assert.ok(flow.metrics.vwap24hUsd > 0);
});

// 3. HTTP SERVER END-TO-END TESTS
const server = await startServer({ host: '127.0.0.1', port: 0 });
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

try {
  await test('HTTP: GET /, static assets, /blink-icon.svg, and /actions.json serve cleanly', async () => {
    const html = await fetch(`${baseUrl}/`).then((r) => {
      assert.equal(r.status, 200);
      return r.text();
    });
    assert.ok(html.includes('Data powered by CoinGecko'));
    assert.ok(/SOLSPREAD/i.test(html));
    assert.equal((await fetch(`${baseUrl}/styles.css`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/app.js`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/blink-icon.svg`)).status, 200);

    const actionsRes = await fetch(`${baseUrl}/actions.json`);
    assert.equal(actionsRes.status, 200);
    assert.equal(actionsRes.headers.get('x-action-version'), '2.1.3');
  });

  await test('HTTP: v2 endpoints (/api/health, /api/simulate-slice, /api/actions/safe-swap POST, CSV, 405, 404)', async () => {
    const h = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    assert.equal(h.status, 'ok');
    assert.equal(h.version, '2.0.0');
    assert.equal(h.nonCustodial, true);
    assert.ok(h.solana.slot > 100000000);

    const simRes = await fetch(`${baseUrl}/api/simulate-slice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'JUP', amountUsd: 250 })
    });
    assert.equal(simRes.status, 200);
    const simJson = await simRes.json();
    assert.equal(simJson.simulation.passed, true);

    const blinkPostRes = await fetch(`${baseUrl}/api/actions/safe-swap?token=JUP&amount=100`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: PRESET_WALLETS[2].address })
    });
    assert.equal(blinkPostRes.status, 200);
    assert.equal(blinkPostRes.headers.get('x-action-version'), '2.1.3');
    const blinkJson = await blinkPostRes.json();
    assert.equal(blinkJson.type, 'transaction');
    assert.ok(blinkJson.transaction.length > 200);

    const badBlink = await fetch(`${baseUrl}/api/actions/safe-swap?token=JUP&amount=100`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: 'not-a-valid-pubkey' })
    });
    assert.equal(badBlink.status, 400);

    const csvRes = await fetch(`${baseUrl}/api/rwa-scanner?format=csv`);
    assert.equal(csvRes.status, 200);
    assert.ok((csvRes.headers.get('content-type') || '').includes('text/csv'));

    assert.equal((await fetch(`${baseUrl}/api/health`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${baseUrl}/..%2Fpackage.json`)).status, 404);
  });
} finally {
  await new Promise((resolve) => server.close(resolve));
}

// 4. CLI TEST
await test('CLI: node src/cli.mjs rwa --json & slice human output exit 0 cleanly', () => {
  const out = execFileSync(process.execPath, ['src/cli.mjs', 'rwa', '--json'], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    timeout: 45000
  });
  const parsed = JSON.parse(out);
  assert.ok(parsed.items.length >= 5);
  assert.equal(parsed.attribution.text, 'Data powered by CoinGecko');

  const sliceOut = execFileSync(process.execPath, ['src/cli.mjs', 'slice', 'DRIFT', '--size', '5000'], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    timeout: 45000
  });
  assert.equal(sliceOut.includes('[object Object]'), false, 'CLI slice output must not contain [object Object]');
  assert.equal(sliceOut.includes('undefined'), false, 'CLI slice output must not contain undefined');
  assert.ok(sliceOut.includes('Data powered by CoinGecko'));
});

// 5. P0 SECURITY, ZERO-DEP & ISOLATION AUDIT
await test('P0 Audit: zero root node_modules, zero leaked keys/emails/paths, zero custodial keys, zero unrelated account IDs', () => {
  assert.equal(fs.existsSync(path.join(PROJECT_ROOT, 'node_modules')), false, 'root node_modules must not exist');

  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined, 'root package.json must remain zero-dependency');

  const actionsSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'engine', 'actions.mjs'), 'utf8');
  assert.equal(/type:\s*['"]message['"]/.test(actionsSrc), false, 'actions.mjs must NEVER return type: "message"');

  const wranglerSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'cloudflare-demo', 'wrangler.jsonc'), 'utf8');
  assert.equal(/"account_id"\s*:/.test(wranglerSrc), false, 'wrangler.jsonc must not embed a Cloudflare account_id');

  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.wrangler' || entry.name === 'screenshots' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(mjs|js|html|css|json|jsonc|md|example)$/.test(entry.name)) files.push(full);
    }
  }
  walk(PROJECT_ROOT);

  // Use SHA-256 digest so unrelated account IDs are never embedded in plain text inside this public test file
  const FORBIDDEN_HEX32_SHA256 = new Set([
    '18d678aab54c7d3d85c07d76c3cceabf1976260d6ef26df1a944831ff6181d7c'
  ]);
  const forbiddenPatterns = [
    new RegExp('CG-[A-Za-z0-9]{16,}'),
    new RegExp('[a-z]:' + '[\\\\/]Users[\\\\/]', 'i'),
    new RegExp('Keypair\\.' + 'fromSecretKey'),
    new RegExp('[a-zA-Z0-9._%+-]+@(gmail|naver|daum|outlook|hotmail)\\.com', 'i')
  ];

  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    const rel = path.relative(PROJECT_ROOT, f);
    for (const rx of forbiddenPatterns) {
      assert.equal(rx.test(text), false, `Forbidden pattern ${rx} matched in ${rel}`);
    }
    for (const m of text.matchAll(/\b[a-f0-9]{32}\b/gi)) {
      const digest = crypto.createHash('sha256').update(m[0].toLowerCase()).digest('hex');
      assert.equal(FORBIDDEN_HEX32_SHA256.has(digest), false, `Forbidden unrelated account ID matched in ${rel}`);
    }
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed.\n`);
if (failed > 0) process.exit(1);
