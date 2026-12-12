#!/usr/bin/env node
import fs from 'node:fs';
import { CONFIG, PRESET_WALLETS, resolveCoinGeckoTier } from './config.mjs';
import { simulateSafeSwapSlice } from './clients/jupiter.mjs';
import { analyzeSpreadMatrix } from './engine/spread-matrix.mjs';
import { runSlippageStressTest } from './engine/stress-curve.mjs';
import { analyzeMicrostructure, scanDislocationsLeaderboard } from './engine/microstructure.mjs';
import { runLivePaperBacktest } from './engine/backtester.mjs';
import { scanRwaOpportunities } from './engine/rwa-scanner.mjs';
import { scanPerpBasisCarry } from './engine/perp-basis.mjs';
import { auditWalletExecution } from './engine/wallet-audit.mjs';
import { computeTwapSlicePlan } from './engine/slicer.mjs';
import {
  backtestTradesToCsv,
  perpBasisToCsv,
  rwaScannerToCsv,
  spreadMatrixToCsv,
  stressCurveToCsv,
  twapSlicerToCsv,
  walletAuditToCsv
} from './engine/reports.mjs';
import { startServer } from './server.mjs';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function fmtUsd(v) {
  if (v == null || !Number.isFinite(v)) return 'N/A';
  if (Math.abs(v) < 0.01) return '$' + v.toFixed(7);
  if (Math.abs(v) < 1) return '$' + v.toFixed(5);
  return '$' + v.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

function fmtBps(v) {
  if (v == null || !Number.isFinite(v)) return 'N/A';
  return `${v >= 0 ? '+' : ''}${v.toFixed(1)} bps`;
}

function printHelp() {
  console.log(`
SolSpread v${CONFIG.version} CLI — Solana RWA Arbitrage, Perp Basis, TWAP Slicer, Wallet Audit & 90-180d Backtester
Data powered by CoinGecko (https://www.coingecko.com/en/api) + Solana Mainnet RPC & Jupiter Swap v1

Usage:
  node src/cli.mjs rwa [--notional 1000] [--json] [--csv out.csv]
  node src/cli.mjs basis [--notional 1000] [--hold-days 30] [--json] [--csv out.csv]
  node src/cli.mjs slice <SYMBOL|MINT> [--size 5000] [--max-impact 50] [--interval 30] [--json] [--csv out.csv]
  node src/cli.mjs simulate <SYMBOL|MINT> [--amount 500] [--slippage 50] [--wallet <PUBKEY>] [--json]
  node src/cli.mjs audit [WALLET_ADDRESS] [--limit 14] [--json] [--csv out.csv]
  node src/cli.mjs analyze <SYMBOL|MINT> [--cex-fee 10] [--json] [--csv out.csv]
  node src/cli.mjs stress <SYMBOL|MINT> [--size 5000] [--max-impact 50] [--json] [--csv out.csv]
  node src/cli.mjs flow <SYMBOL|MINT> [--json]
  node src/cli.mjs leaderboard [--notional 1000] [--json]
  node src/cli.mjs backtest <SYMBOL|MINT> [--days 90|180|30|7] [--cohort survivorship-free|live-only] [--strategy mean-reversion|vol-breakout] [--capital 10000] [--json] [--csv out.csv]
  node src/cli.mjs serve [--port 3848]

Disclaimer: ${CONFIG.attribution.disclaimer}
`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0] || 'help';
  const target = positional[1] || 'JUP';

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'serve') {
    const port = Number(flags.port || CONFIG.port);
    const server = await startServer({ port });
    const addr = server.address();
    console.log(`SolSpread v${CONFIG.version} running at http://${addr.address}:${addr.port}`);
    console.log(`Tier: ${resolveCoinGeckoTier().label} | ${CONFIG.attribution.text}`);
    return;
  }

  if (cmd === 'rwa') {
    const report = await scanRwaOpportunities({
      notionalUsd: flags.notional ? Number(flags.notional) : 1000,
      issuerFeeBps: flags['cex-fee'] ? Number(flags['cex-fee']) : CONFIG.defaultCexFeeBps
    });
    if (flags.csv) fs.writeFileSync(flags.csv, rwaScannerToCsv(report), 'utf8');
    if (flags.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`\n=== SolSpread RWA / xStocks Scanner (${report.session.label}) ===`);
    for (const r of report.items) {
      console.log(
        `  ${r.symbol.padEnd(6)} | Ref ${fmtUsd(r.referencePriceUsd).padEnd(10)} | DEX ${fmtUsd(r.dexMidPriceUsd).padEnd(10)} | Prem ${fmtBps(r.headlinePremiumBps).padEnd(10)} | NetArb ${fmtBps(r.netArbBps).padEnd(10)} | ${r.signal}`
      );
    }
    console.log(`\n${CONFIG.attribution.text}`);
    return;
  }

  if (cmd === 'basis') {
    const report = await scanPerpBasisCarry({
      notionalUsd: flags.notional ? Number(flags.notional) : 1000,
      holdDays: flags['hold-days'] ? Number(flags['hold-days']) : 30
    });
    if (flags.csv) fs.writeFileSync(flags.csv, perpBasisToCsv(report), 'utf8');
    if (flags.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`\n=== SolSpread Perp Funding vs Solana Spot Basis (${report.parameters.holdDays}d horizon) ===`);
    for (const p of report.pairs) {
      const best = p.bestCarryVenue || p.carry;
      console.log(
        `  ${p.symbol.padEnd(7)} | ${p.primaryVenue.exchangeName.padEnd(15)} | Gross ${(best.grossFundingAprPct ?? 0).toFixed(2)}% | Net ${(best.netCarryAprPct ?? 0).toFixed(2)}% | SpotRT ${fmtBps(p.spotExecution.spotRoundTripFrictionBps).padEnd(10)} | BE ${best.breakEvenDays ?? 'N/A'}d`
      );
    }
    console.log(`\n${CONFIG.attribution.text}`);
    return;
  }

  if (cmd === 'slice') {
    const sliceToken = positional[1] || 'DRIFT';
    const report = await computeTwapSlicePlan({
      token: sliceToken,
      totalSizeUsd: flags.size ? Number(flags.size) : 5000,
      maxImpactBps: flags['max-impact'] ? Number(flags['max-impact']) : 50,
      intervalSec: flags.interval ? Number(flags.interval) : 30
    });
    if (flags.csv) fs.writeFileSync(flags.csv, twapSlicerToCsv(report), 'utf8');
    if (flags.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`\n=== SolSpread TWAP Smart Slicer: ${report.token.symbol} ($${report.parameters.totalSizeUsd.toLocaleString()}) ===`);
    console.log(`Headline: ${typeof report.headline === 'string' ? report.headline : report.headline?.summary || report.headline?.status || 'N/A'}`);
    for (const c of report.candidates) {
      console.log(
        `  ${String(c.slices).padStart(2)}x $${String(c.sliceSizeUsd).padEnd(7)} | ${c.routable ? `Impact ${fmtBps(c.buyImpactBps).padEnd(10)} | Cost $${String(c.totalExecutionCostUsd).padEnd(7)} | ${c.savingsStatus}` : 'LIQUIDITY_EXHAUSTED'}`
      );
    }
    console.log(`\n${CONFIG.attribution.text}`);
    return;
  }

  if (cmd === 'simulate') {
    const report = await simulateSafeSwapSlice({
      token: target,
      amountUsd: flags.amount ? Number(flags.amount) : 500,
      slippageBps: flags.slippage ? Number(flags.slippage) : 50,
      userPublicKey: flags.wallet || null
    });
    if (flags.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`\n=== SolSpread Non-Custodial Mainnet Simulation (KRW 0 Dry-Run): ${report.token.symbol} ===`);
    console.log(`Verdict: ${report.safetyVerdict} | RPC Passed: ${report.simulation?.passed} | CU: ${report.simulation?.unitsConsumed ?? 'N/A'} | Slot: ${report.simulation?.slot ?? 'N/A'}`);
    console.log(`Quote: $${report.amountUsd} USDC -> ${report.outTokens ?? 'N/A'} ${report.token.symbol} (${report.quote?.priceImpactBps ?? 0} bps impact via ${report.quote?.venueSummary ?? 'Jupiter Aggregator'})`);
    console.log(`Unsigned Tx: ${report.transactionBytes} bytes (base64 VersionedTransaction ready for non-custodial wallet review)`);
    console.log(`\n${CONFIG.attribution.text}`);
    return;
  }

  if (cmd === 'audit') {
    const address = positional[1] || PRESET_WALLETS[0].address;
    const report = await auditWalletExecution({
      address,
      limit: flags.limit ? Number(flags.limit) : 14
    });
    if (flags.csv) fs.writeFileSync(flags.csv, walletAuditToCsv(report), 'utf8');
    if (flags.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`\n=== SolSpread Wallet Execution Quality Audit: ${report.address} ===`);
    console.log(`Mode: ${report.mode} | Swaps: ${report.summary.swapsAnalyzed} | Vol: $${report.summary.totalVolumeUsd} | Hidden Slippage: $${report.summary.totalHiddenSlippageUsd} | Grade: ${report.summary.executionGrade}`);
    console.log(`\n${CONFIG.attribution.text}`);
    return;
  }

  if (cmd === 'analyze') {
    const report = await analyzeSpreadMatrix({
      token: target,
      cexFeeBps: flags['cex-fee'] ? Number(flags['cex-fee']) : CONFIG.defaultCexFeeBps
    });
    if (flags.csv) fs.writeFileSync(flags.csv, spreadMatrixToCsv(report), 'utf8');
    if (flags.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`\n=== SolSpread Matrix: ${report.token.symbol} (${report.token.name}) ===`);
    console.log(`Mint: ${report.token.mint} | Solana Slot: ${report.solana.rpcSlot ?? 'N/A'} | Tier: ${report.sources.tier.label}`);
    for (const r of report.executionMatrix) {
      console.log(
        r.routable
          ? `  $${String(r.notionalUsd).padEnd(7)} | Buy ${fmtUsd(r.effectiveBuyPriceUsd).padEnd(11)} | Impact ${fmtBps(r.buyImpactBps).padEnd(10)} | RT ${fmtBps(r.roundTripCostBps).padEnd(10)} | NetArb ${fmtBps(r.bestNetArbBps).padEnd(10)} | ${r.riskStatus}`
          : `  $${String(r.notionalUsd).padEnd(7)} | LIQUIDITY EXHAUSTED (${r.reason})`
      );
    }
    console.log(`\n${CONFIG.attribution.text}`);
    return;
  }

  if (cmd === 'stress') {
    const report = await runSlippageStressTest({
      token: target,
      customSizeUsd: flags.size ? Number(flags.size) : 5000,
      maxImpactBps: flags['max-impact'] ? Number(flags['max-impact']) : 50
    });
    if (flags.csv) fs.writeFileSync(flags.csv, stressCurveToCsv(report), 'utf8');
    if (flags.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`\n=== SolSpread Stress Curve: ${report.token.symbol} ===`);
    console.log(`Recommended Max Size: $${report.bounds.recommendedMaxSizeUsd.toLocaleString()} | Liquidity Cliff: ${report.bounds.liquidityCliffUsd ? '$' + report.bounds.liquidityCliffUsd.toLocaleString() : 'None <= $100k'}`);
    console.log(`\n${CONFIG.attribution.text}`);
    return;
  }

  if (cmd === 'flow') {
    const report = await analyzeMicrostructure({ token: target });
    if (flags.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`\n=== SolSpread Microstructure & Order Flow: ${report.token.symbol} ===`);
    console.log(`Spot: ${fmtUsd(report.metrics.spotPriceUsd)} | 24h VWAP: ${fmtUsd(report.metrics.vwap24hUsd)} | OFI: ${report.orderFlow.ofiPct}% (${report.orderFlow.regime})`);
    console.log(`\n${CONFIG.attribution.text}`);
    return;
  }

  if (cmd === 'leaderboard') {
    const report = await scanDislocationsLeaderboard({
      notionalUsd: flags.notional ? Number(flags.notional) : 1000
    });
    if (flags.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`\n=== SolSpread Unified Opportunity Radar ($${report.notionalUsd}) ===`);
    for (const o of (report.opportunities || []).slice(0, 12)) {
      const metric = o.headlineMetric || `${o.headlineMetricLabel || 'Edge'} ${o.headlineMetricValue ?? 'N/A'}`;
      console.log(`  [${o.vertical}] ${o.symbol.padEnd(8)} | ${metric} | ${o.signal || 'SIGNAL'}`);
    }
    console.log(`\n${CONFIG.attribution.text}`);
    return;
  }

  if (cmd === 'backtest') {
    const report = await runLivePaperBacktest({
      token: target,
      strategy: flags.strategy || 'mean-reversion',
      days: flags.days ? Number(flags.days) : null,
      hours: flags.hours ? Number(flags.hours) : null,
      cohort: flags.cohort || 'survivorship-free',
      initialCapitalUsd: flags.capital ? Number(flags.capital) : 10000,
      feeBps: flags.fee ? Number(flags.fee) : 25,
      slippageBps: flags.slippage ? Number(flags.slippage) : null
    });
    if (flags.csv) fs.writeFileSync(flags.csv, backtestTradesToCsv(report), 'utf8');
    if (flags.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`\n=== SolSpread Survivorship-Free Backtest: ${report.token.symbol} (${report.provenance.timeframe}, ${report.provenance.candleCount} bars) ===`);
    console.log(`Live-Only: ${report.metrics.totalReturnPct}% | Survivorship-Free Cohort: ${report.cohortComparison?.survivorshipFree?.metrics?.totalReturnPct ?? 'N/A'}% | Bias Gap: ${report.cohortComparison?.survivorshipBiasGapPct ?? 0}%`);
    console.log(`Walk-Forward 70/30: IS ${report.walkForward?.inSample?.totalReturnPct ?? 'N/A'}% vs OOS ${report.walkForward?.outOfSample?.totalReturnPct ?? 'N/A'}%`);
    console.log(`\n${CONFIG.attribution.text}`);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`SolSpread Error: ${err.message}`);
  process.exitCode = 1;
});
