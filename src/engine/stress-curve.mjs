import { CONFIG } from '../config.mjs';
import { runWithConcurrency, simulateRoundTripExecution } from '../clients/jupiter.mjs';
import { evaluateTicketArbitrage, resolveTokenContext, roundNum } from './spread-matrix.mjs';

export const DEFAULT_STRESS_LADDER = [250, 1000, 2500, 5000, 10000, 25000, 50000, 100000];

function interpolateMaxSize(points, valueKey, maxThreshold) {
  const valid = points.filter((p) => p.routable && p[valueKey] != null);
  if (!valid.length) return 0;
  let lastPassing = null;
  for (const p of valid) {
    const val = Math.abs(p[valueKey]);
    if (val <= maxThreshold) {
      lastPassing = p;
    } else {
      if (!lastPassing) return 0;
      const v0 = Math.abs(lastPassing[valueKey]);
      const v1 = val;
      if (v1 <= v0) return lastPassing.notionalUsd;
      const ratio = (maxThreshold - v0) / (v1 - v0);
      return Math.round(lastPassing.notionalUsd + ratio * (p.notionalUsd - lastPassing.notionalUsd));
    }
  }
  return lastPassing ? lastPassing.notionalUsd : 0;
}

function interpolateBreakEvenArbSize(points) {
  const valid = points.filter((p) => p.routable && p.bestNetArbBps != null);
  if (!valid.length) return 0;
  let lastPositive = null;
  for (const p of valid) {
    if (p.bestNetArbBps > 0) {
      lastPositive = p;
    } else {
      if (!lastPositive) return 0;
      const v0 = lastPositive.bestNetArbBps;
      const v1 = p.bestNetArbBps;
      if (v0 === v1) return lastPositive.notionalUsd;
      const ratio = v0 / (v0 - v1);
      return Math.round(lastPositive.notionalUsd + ratio * (p.notionalUsd - lastPositive.notionalUsd));
    }
  }
  return lastPositive ? lastPositive.notionalUsd : 0;
}

export async function runSlippageStressTest({
  token = 'JUP',
  customSizeUsd = 5000,
  maxImpactBps = 50,
  cexFeeBps = CONFIG.defaultCexFeeBps,
  solTxFeeUsd = CONFIG.defaultSolTxFeeUsd
} = {}) {
  const ctx = await resolveTokenContext(token);
  const clampedCustom = Math.max(100, Math.min(250000, Math.round(Number(customSizeUsd) || 5000)));
  const clampedImpact = Math.max(5, Math.min(2000, Number(maxImpactBps) || 50));

  const ladderSet = new Set([...DEFAULT_STRESS_LADDER, clampedCustom]);
  const sizes = [...ladderSet].sort((a, b) => a - b);

  const sims = await runWithConcurrency(sizes, 2, (notionalUsd) =>
    simulateRoundTripExecution({
      mint: ctx.token.mint,
      decimals: ctx.token.decimals,
      notionalUsd
    })
  );

  const cgPriceUsd = ctx.cgReference?.priceUsd ?? null;
  const curve = sims.map((sim) =>
    evaluateTicketArbitrage({
      sim,
      cgPriceUsd,
      cexFeeBps,
      solTxFeeUsd
    })
  );

  const selectedPoint = curve.find((p) => p.notionalUsd === clampedCustom) || curve[0];
  const top3ReserveUsd = ctx.pools.slice(0, 3).reduce((sum, p) => sum + p.reserveUsd, 0);
  const depthGuardrailUsd = Math.round(top3ReserveUsd * 0.02);
  const maxImpactBoundedUsd = interpolateMaxSize(curve, 'buyImpactBps', clampedImpact);
  const maxBreakEvenArbUsd = interpolateBreakEvenArbSize(curve);

  // Conservative Max Viable Size = min(impact-bounded, depth guardrail) when depth data exists
  const recommendedMaxSizeUsd =
    depthGuardrailUsd > 0 && maxImpactBoundedUsd > 0
      ? Math.min(maxImpactBoundedUsd, depthGuardrailUsd)
      : maxImpactBoundedUsd;

  const firstUnroutable = curve.find((p) => !p.routable) || null;
  const maxRoutableUsd = [...curve].reverse().find((p) => p.routable)?.notionalUsd || 0;

  return {
    generatedAt: new Date().toISOString(),
    token: ctx.token,
    solana: ctx.solana,
    cgReference: ctx.cgReference,
    parameters: {
      customSizeUsd: clampedCustom,
      maxImpactBps: clampedImpact,
      cexFeeBps,
      solTxFeeUsd
    },
    bounds: {
      maxImpactBoundedUsd,
      maxBreakEvenArbUsd,
      depthGuardrailUsd,
      recommendedMaxSizeUsd,
      top3ReserveUsd: roundNum(top3ReserveUsd, 2),
      maxRoutableUsd,
      liquidityCliffUsd: firstUnroutable ? firstUnroutable.notionalUsd : null
    },
    selectedPoint,
    curve,
    sources: {
      ...ctx.sources,
      jupiterEndpoint: CONFIG.jupiterQuoteUrl
    },
    attribution: CONFIG.attribution
  };
}
