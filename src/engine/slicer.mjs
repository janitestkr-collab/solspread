import { CONFIG, findTokenBySymbolOrMint, resolveCoinGeckoTier } from '../config.mjs';
import { getCatalogMarkets, getSimpleTokenPriceByMint } from '../clients/coingecko.mjs';
import { runWithConcurrency, simulateRoundTripExecution } from '../clients/jupiter.mjs';
import { getSolanaSlot, getSplTokenSupply } from '../clients/solana-rpc.mjs';
import { roundNum } from './spread-matrix.mjs';

const CANDIDATE_SLICE_COUNTS = [2, 4, 5, 10, 20];
const MIN_SLICE_SIZE_USD = 50;

function formatOffsetLabel(offsetSec) {
  const sec = Math.max(0, Math.round(Number(offsetSec) || 0));
  if (sec < 60) return `T+${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `T+${mins}m${String(rem).padStart(2, '0')}s`;
}

/**
 * Pure deterministic TWAP Smart Order Slicer optimizer (unit-testable without network I/O).
 * Evaluates single-shot (N=1) vs TWAP splits, accounts for cumulative Solana tx fees + price impact,
 * detects LIQUIDITY_EXHAUSTED cliffs, and produces an execution schedule.
 */
export function selectOptimalSliceSchedule(
  candidates,
  {
    totalSizeUsd,
    maxImpactBps = 50,
    intervalSec = 30,
    solTxFeeUsd = CONFIG.defaultSolTxFeeUsd
  } = {}
) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error('At least one slice candidate is required for TWAP optimization');
  }

  const sizeUsd = Number(totalSizeUsd);
  if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) {
    throw new Error('totalSizeUsd must be a positive number');
  }
  const impactLimit = Number(maxImpactBps);
  const stepSec = Number(intervalSec);
  if (!(impactLimit > 0 && Number.isFinite(impactLimit)) || !Number.isSafeInteger(stepSec) || stepSec < 1) {
    throw new Error('Invalid impact limit or interval');
  }
  const txFeePerSlice = Number(solTxFeeUsd);
  if (!Number.isFinite(txFeePerSlice) || txFeePerSlice < 0) throw new Error('Invalid fee per slice');

  const sorted = [...candidates]
    .map((c) => {
      const slices = Number(c.slices);
      if (!Number.isSafeInteger(slices) || slices < 1 || slices > 1000) throw new Error('Invalid slice count');
      const sliceSizeUsd = c.sliceSizeUsd != null ? Number(c.sliceSizeUsd) : sizeUsd / slices;
      const routable = Boolean(c.routable);
      const buyImpactBps = routable && c.buyImpactBps != null && Number.isFinite(Number(c.buyImpactBps))
        ? Number(c.buyImpactBps)
        : null;
      const sellImpactBps = routable && c.sellImpactBps != null && Number.isFinite(Number(c.sellImpactBps))
        ? Number(c.sellImpactBps)
        : null;
      const roundTripCostBps = routable && c.roundTripCostBps != null && Number.isFinite(Number(c.roundTripCostBps))
        ? Number(c.roundTripCostBps)
        : null;

      const totalTxFeesUsd = slices * txFeePerSlice;
      const estimatedImpactCostUsd =
        routable && buyImpactBps != null ? sizeUsd * (Math.abs(buyImpactBps) / 10000) : null;
      const totalExecutionCostUsd =
        estimatedImpactCostUsd != null ? estimatedImpactCostUsd + totalTxFeesUsd : null;
      const estimatedRoundTripCostUsd =
        routable && roundTripCostBps != null
          ? sizeUsd * (Math.abs(roundTripCostBps) / 10000) + totalTxFeesUsd
          : null;
      const meetsImpactTarget = Boolean(routable && buyImpactBps != null && Math.abs(buyImpactBps) <= impactLimit);

      return {
        slices,
        sliceSizeUsd: roundNum(sliceSizeUsd, 2),
        routable,
        reason: routable ? null : c.reason || 'LIQUIDITY_EXHAUSTED',
        effectiveBuyPriceUsd: c.effectiveBuyPriceUsd ?? null,
        effectiveSellPriceUsd: c.effectiveSellPriceUsd ?? null,
        buyImpactBps: roundNum(buyImpactBps, 2),
        sellImpactBps: roundNum(sellImpactBps, 2),
        roundTripCostBps: roundNum(roundTripCostBps, 2),
        totalTxFeesUsd: roundNum(totalTxFeesUsd, 4),
        estimatedImpactCostUsd: roundNum(estimatedImpactCostUsd, 2),
        totalExecutionCostUsd: roundNum(totalExecutionCostUsd, 2),
        estimatedRoundTripCostUsd: roundNum(estimatedRoundTripCostUsd, 2),
        meetsImpactTarget,
        totalDurationSec: Math.max(0, (slices - 1) * stepSec),
        buyVenues: routable ? c.buyVenues || 'Jupiter Aggregator' : 'UNROUTABLE',
        sellVenues: routable ? c.sellVenues || 'Jupiter Aggregator' : 'UNROUTABLE',
        contextSlot: c.contextSlot ?? null,
        _rawExecutionCostUsd: totalExecutionCostUsd
      };
    })
    .sort((a, b) => a.slices - b.slices);

  const singleShot = sorted.find((c) => c.slices === 1);
  if (!singleShot) throw new Error('Missing single-shot baseline');
  const routablePlans = sorted.filter((c) => c.routable && c._rawExecutionCostUsd != null);
  const cliffAvoided = Boolean(singleShot && !singleShot.routable && routablePlans.length > 0);

  const worstRoutable =
    routablePlans.length > 0
      ? [...routablePlans].sort((a, b) => b._rawExecutionCostUsd - a._rawExecutionCostUsd)[0]
      : null;

  const enriched = sorted.map((c) => {
    let savingsVsSingleUsd = null;
    let savingsVsSingleBps = null;
    let savingsVsWorstRoutableUsd = null;
    let savingsVsWorstRoutableBps = null;
    let savingsStatus = 'LIQUIDITY_EXHAUSTED';

    if (c.routable && c._rawExecutionCostUsd != null) {
      if (singleShot?.routable && singleShot._rawExecutionCostUsd != null) {
        const diffUsd = singleShot._rawExecutionCostUsd - c._rawExecutionCostUsd;
        savingsVsSingleUsd = roundNum(diffUsd, 2);
        savingsVsSingleBps = roundNum((diffUsd / sizeUsd) * 10000, 2);
        savingsStatus = c.slices === 1 ? 'BASELINE' : diffUsd > 0 ? 'SAVES_COST' : 'NO_SAVINGS';
      } else if (cliffAvoided) {
        savingsStatus = 'CLIFF_AVOIDED';
        if (worstRoutable && worstRoutable._rawExecutionCostUsd != null) {
          const diffWorst = worstRoutable._rawExecutionCostUsd - c._rawExecutionCostUsd;
          savingsVsWorstRoutableUsd = roundNum(diffWorst, 2);
          savingsVsWorstRoutableBps = roundNum((diffWorst / sizeUsd) * 10000, 2);
        }
      } else {
        savingsStatus = 'NO_BASELINE';
      }
    }

    const { _rawExecutionCostUsd, ...clean } = c;
    return {
      ...clean,
      savingsVsSingleUsd,
      savingsVsSingleBps,
      savingsVsWorstRoutableUsd,
      savingsVsWorstRoutableBps,
      savingsStatus,
      cliffAvoided: Boolean(cliffAvoided && c.routable)
    };
  });

  const cleanSingleShot = enriched.find((c) => c.slices === singleShot.slices) || enriched[0];

  // Select recommended: smallest N meeting routable && |buyImpactBps| <= maxImpactBps;
  // otherwise routable plan with lowest totalExecutionCostUsd.
  let recommended = null;
  const cleanRoutable = enriched.filter((c) => c.routable && c.totalExecutionCostUsd != null);
  if (cleanRoutable.length > 0) {
    const meetingTarget = cleanRoutable.filter((c) => c.meetsImpactTarget);
    if (meetingTarget.length > 0) {
      recommended = meetingTarget[0];
    } else {
      recommended = [...cleanRoutable].sort((a, b) => {
        if (a.totalExecutionCostUsd !== b.totalExecutionCostUsd) {
          return a.totalExecutionCostUsd - b.totalExecutionCostUsd;
        }
        return a.slices - b.slices;
      })[0];
    }
  }

  const totalCents = Math.round(sizeUsd * 100);
  const schedule = recommended
    ? Array.from({ length: recommended.slices }, (_, idx) => {
        const offsetSec = idx * stepSec;
        return {
          sliceIndex: idx + 1,
          offsetSec,
          offsetLabel: formatOffsetLabel(offsetSec),
          // Distribute the remainder without rounding every row in the same direction.
          sizeUsd: (Math.floor(totalCents / recommended.slices) + Number(idx < totalCents % recommended.slices)) / 100,
          estImpactBps: recommended.buyImpactBps,
          venues: recommended.buyVenues
        };
      })
    : [];

  let status = 'UNROUTABLE';
  let summary = `No routable Jupiter liquidity found for $${Math.round(sizeUsd).toLocaleString()} even when sliced.`;
  if (recommended) {
    if (!recommended.meetsImpactTarget) {
      status = 'ABOVE_LIMIT';
      summary = `No route meets the ${impactLimit} bps limit. The lowest-cost route still has ${Math.abs(recommended.buyImpactBps)} bps impact. Try a smaller order.`;
    } else if (cliffAvoided) {
      status = 'CLIFF_AVOIDED';
      summary = `CLIFF_AVOIDED: Single-shot $${Math.round(sizeUsd).toLocaleString()} hit LIQUIDITY_EXHAUSTED; splitting into ${recommended.slices} × $${recommended.sliceSizeUsd.toLocaleString()} every ${stepSec}s restores execution at ${recommended.buyImpactBps} bps est. impact.`;
    } else if (recommended.slices === 1) {
      status = 'SINGLE_SHOT_OPTIMAL';
      summary = `Single-shot $${Math.round(sizeUsd).toLocaleString()} already clears the ${impactLimit} bps impact target (${recommended.buyImpactBps} bps impact, $${recommended.totalExecutionCostUsd} est. cost).`;
    } else {
      status = 'TWAP_RECOMMENDED';
      const saveStr =
        recommended.savingsVsSingleUsd > 0
          ? `saving ~$${recommended.savingsVsSingleUsd} (${recommended.savingsVsSingleBps} bps) vs single-shot`
          : `at ${recommended.buyImpactBps} bps est. impact`;
      summary = `Split $${Math.round(sizeUsd).toLocaleString()} into ${recommended.slices} × $${recommended.sliceSizeUsd.toLocaleString()} slices (${stepSec}s spacing, ${formatOffsetLabel(recommended.totalDurationSec)} window), ${saveStr}.`;
    }
  }

  return {
    singleShot: cleanSingleShot,
    recommended,
    cliffAvoided,
    headline: {
      status,
      cliffAvoided,
      recommendedSlices: recommended?.slices ?? null,
      recommendedSliceSizeUsd: recommended?.sliceSizeUsd ?? null,
      recommendedImpactBps: recommended?.buyImpactBps ?? null,
      recommendedCostUsd: recommended?.totalExecutionCostUsd ?? null,
      singleShotImpactBps: cleanSingleShot?.buyImpactBps ?? null,
      singleShotCostUsd: cleanSingleShot?.totalExecutionCostUsd ?? null,
      savingsVsSingleUsd: recommended?.savingsVsSingleUsd ?? null,
      savingsVsSingleBps: recommended?.savingsVsSingleBps ?? null,
      summary
    },
    candidates: enriched,
    schedule
  };
}

async function resolveSlicerTokenContext(tokenQuery) {
  const base = findTokenBySymbolOrMint(tokenQuery);
  if (!base) {
    throw new Error(`Unknown token symbol or invalid Solana SPL mint address: "${tokenQuery}"`);
  }

  let decimals = base.decimals;
  let onchainSupply = null;

  const [slotInfo, supplyInfo] = await Promise.all([
    getSolanaSlot(),
    decimals == null ? getSplTokenSupply(base.mint) : Promise.resolve({ ok: false })
  ]);

  if (supplyInfo.ok) {
    if (decimals == null) decimals = supplyInfo.decimals;
    onchainSupply = supplyInfo.uiAmount;
  }
  if (decimals == null) {
    throw new Error(`Could not resolve SPL decimals for mint ${base.mint}`);
  }

  let cgReference = null;
  let cgEndpoint = null;
  if (base.cgId) {
    try {
      const markets = await getCatalogMarkets();
      cgEndpoint = markets.meta?.endpoint || null;
      const row = Array.isArray(markets.data) ? markets.data.find((m) => m.id === base.cgId) : null;
      if (row) {
        cgReference = {
          priceUsd: Number(row.current_price),
          volume24hUsd: Number(row.total_volume || 0),
          marketCapUsd: Number(row.market_cap || 0),
          change24hPct: row.price_change_percentage_24h != null ? Number(row.price_change_percentage_24h) : null,
          lastUpdated: row.last_updated || markets.meta?.fetchedAt || null
        };
      }
    } catch {
      // Fall through to contract price lookup
    }
  }
  if (!cgReference) {
    try {
      const contractRes = await getSimpleTokenPriceByMint(base.mint);
      cgEndpoint = contractRes.meta?.endpoint || null;
      const entry = contractRes.data?.[base.mint] || contractRes.data?.[base.mint.toLowerCase()];
      if (entry && Number.isFinite(Number(entry.usd))) {
        cgReference = {
          priceUsd: Number(entry.usd),
          volume24hUsd: Number(entry.usd_24h_vol || 0),
          marketCapUsd: null,
          change24hPct: entry.usd_24h_change != null ? Number(entry.usd_24h_change) : null,
          lastUpdated: entry.last_updated_at
            ? new Date(entry.last_updated_at * 1000).toISOString()
            : contractRes.meta?.fetchedAt || null
        };
      }
    } catch {
      // Non-fatal: Jupiter live quotes do not require CoinGecko REST price
    }
  }

  return {
    token: {
      symbol: base.symbol,
      name: base.name,
      mint: base.mint,
      decimals,
      cgId: base.cgId || null,
      category: base.category || null,
      isCustom: Boolean(base.isCustom),
      onchainSupply
    },
    solana: {
      rpcSlot: slotInfo.ok ? slotInfo.slot : null,
      rpcConnected: Boolean(slotInfo.ok),
      rpcUrl: CONFIG.solanaRpcUrl
    },
    cgReference,
    sources: {
      coingeckoRest: cgEndpoint,
      tier: resolveCoinGeckoTier()
    }
  };
}

/**
 * Live Jupiter TWAP Smart Order Slicer:
 * Evaluates single-shot (N=1) and candidate TWAP splits (N in [2, 4, 5, 10, 20] with sliceSize >= $50)
 * using live bidirectional Jupiter quotes (zero GeckoTerminal pool call overhead).
 */
export async function computeTwapSlicePlan({
  token = 'DRIFT',
  totalSizeUsd = 5000,
  maxImpactBps = 50,
  intervalSec = 30,
  cexFeeBps = CONFIG.defaultCexFeeBps
} = {}) {
  const ctx = await resolveSlicerTokenContext(token);
  const clampedSize = Math.max(MIN_SLICE_SIZE_USD, Math.min(250000, roundNum(Number(totalSizeUsd) || 5000, 2)));
  const clampedImpact = Math.max(5, Math.min(2000, Number(maxImpactBps) || 50));
  const clampedInterval = Math.max(5, Math.min(3600, Math.round(Number(intervalSec) || 30)));
  const solTxFeeUsd = CONFIG.defaultSolTxFeeUsd;

  const sliceCounts = [
    1,
    ...CANDIDATE_SLICE_COUNTS.filter((n) => clampedSize / n >= MIN_SLICE_SIZE_USD)
  ];
  const uniqueSlices = [...new Set(sliceCounts)].sort((a, b) => a - b);

  const rawCandidates = await runWithConcurrency(uniqueSlices, 2, async (slices) => {
    const sliceSizeUsd = clampedSize / slices;
    const sim = await simulateRoundTripExecution({
      mint: ctx.token.mint,
      decimals: ctx.token.decimals,
      notionalUsd: sliceSizeUsd
    });
    return {
      slices,
      sliceSizeUsd,
      routable: sim.routable,
      reason: sim.reason || null,
      effectiveBuyPriceUsd: sim.effectiveBuyPriceUsd ?? null,
      effectiveSellPriceUsd: sim.effectiveSellPriceUsd ?? null,
      buyImpactBps: sim.buyImpactBps ?? null,
      sellImpactBps: sim.sellImpactBps ?? null,
      roundTripCostBps: sim.roundTripCostBps ?? null,
      buyVenues: sim.buyVenues || 'UNROUTABLE',
      sellVenues: sim.sellVenues || 'UNROUTABLE',
      contextSlot: sim.contextSlot ?? null
    };
  });

  const observedSlot =
    ctx.solana.rpcSlot || rawCandidates.find((c) => c.contextSlot != null)?.contextSlot || null;

  const optimized = selectOptimalSliceSchedule(rawCandidates, {
    totalSizeUsd: clampedSize,
    maxImpactBps: clampedImpact,
    intervalSec: clampedInterval,
    solTxFeeUsd
  });

  return {
    generatedAt: new Date().toISOString(),
    token: ctx.token,
    solana: {
      ...ctx.solana,
      rpcSlot: observedSlot,
      rpcConnected: Boolean(ctx.solana.rpcConnected || observedSlot)
    },
    cgReference: ctx.cgReference,
    parameters: {
      totalSizeUsd: clampedSize,
      maxImpactBps: clampedImpact,
      intervalSec: clampedInterval,
      cexFeeBps,
      solTxFeeUsd
    },
    ...optimized,
    sources: {
      ...ctx.sources,
      jupiterEndpoint: CONFIG.jupiterQuoteUrl
    },
    attribution: CONFIG.attribution
  };
}
