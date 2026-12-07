import { CONFIG, findTokenBySymbolOrMint, USDC_DECIMALS, USDC_MINT } from '../config.mjs';
import { buildJupiterSwapTransaction, simulateRoundTripExecution } from '../clients/jupiter.mjs';
import {
  getSplTokenSupply,
  isValidSolanaAddress,
  simulateSerializedTransaction
} from '../clients/solana-rpc.mjs';

export const SOLANA_ACTIONS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Content-Encoding, Accept-Encoding',
  'Access-Control-Expose-Headers': 'X-Action-Version, X-Blockchain-Ids',
  'X-Action-Version': '2.1.3',
  'X-Blockchain-Ids': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
});

export function buildActionsJson() {
  return {
    rules: [
      { pathPattern: '/api/actions/**', apiPath: '/api/actions/**' },
      { pathPattern: '/actions/**', apiPath: '/api/actions/**' }
    ]
  };
}

function makeHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function roundNum(val, digits = 2) {
  if (val == null || !Number.isFinite(val)) return null;
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

async function resolveBlinkToken(token) {
  const resolved = findTokenBySymbolOrMint(token);
  if (!resolved) {
    throw makeHttpError(400, `Unknown token symbol or invalid SPL mint: "${token}"`);
  }
  let decimals = resolved.decimals;
  if (decimals == null) {
    const supply = await getSplTokenSupply(resolved.mint);
    if (supply.ok && typeof supply.decimals === 'number') {
      decimals = supply.decimals;
    }
  }
  if (decimals == null) {
    throw makeHttpError(400, `Could not resolve SPL decimals for mint ${resolved.mint}`);
  }
  if (resolved.mint === USDC_MINT) {
    throw makeHttpError(400, 'Target token must differ from input USDC mint.');
  }
  return { ...resolved, decimals };
}

/**
 * Solana Actions / Blink v2.1.3 GET metadata endpoint builder.
 * Evaluates live Jupiter impact at `amountUsd` (and smaller safe slices if impact exceeds `maxImpactBps`)
 * and returns strictly `type: 'transaction'` action buttons.
 */
export async function buildSafeSwapActionGet({
  origin = 'https://solspread.quiet-ledger-27a12e8884b5.workers.dev',
  token = 'JUP',
  amountUsd = 500,
  maxImpactBps = 50
} = {}) {
  const resolved = await resolveBlinkToken(token);
  const safeAmountUsd = Math.max(10, Math.min(250000, Math.round(Number(amountUsd) || 500)));
  const safeMaxImpact = Math.max(5, Math.min(2000, Number(maxImpactBps) || 50));

  const primarySim = await simulateRoundTripExecution({
    mint: resolved.mint,
    decimals: resolved.decimals,
    notionalUsd: safeAmountUsd
  });

  let safeSliceUsd = safeAmountUsd;
  let safeSliceSim = primarySim;

  const primaryTooHigh =
    !primarySim.routable ||
    (primarySim.buyImpactBps != null && Math.abs(primarySim.buyImpactBps) > safeMaxImpact);

  if (primaryTooHigh) {
    for (const candidateUsd of [250, 100]) {
      if (candidateUsd >= safeAmountUsd) continue;
      const altSim = await simulateRoundTripExecution({
        mint: resolved.mint,
        decimals: resolved.decimals,
        notionalUsd: candidateUsd
      });
      if (altSim.routable) {
        safeSliceUsd = candidateUsd;
        safeSliceSim = altSim;
        if (altSim.buyImpactBps != null && Math.abs(altSim.buyImpactBps) <= safeMaxImpact) {
          break;
        }
      }
    }
  }

  const cleanOrigin = String(origin || 'https://solspread.quiet-ledger-27a12e8884b5.workers.dev').replace(/\/+$/, '');
  const baseHref = `/api/actions/safe-swap?token=${encodeURIComponent(resolved.symbol)}`;

  let liveSummary;
  if (primarySim.routable) {
    const impactBps = roundNum(Math.abs(primarySim.buyImpactBps ?? 0), 2);
    const rtBps = roundNum(Math.abs(primarySim.roundTripCostBps ?? 0), 2);
    if (primaryTooHigh && safeSliceUsd !== safeAmountUsd && safeSliceSim?.routable) {
      const altImpact = roundNum(Math.abs(safeSliceSim.buyImpactBps ?? 0), 2);
      liveSummary = `$${safeAmountUsd.toLocaleString()} impact is ${impactBps} bps (> ${safeMaxImpact} bps guard); safer slice $${safeSliceUsd} routes at ${altImpact} bps via ${safeSliceSim.buyVenues}.`;
    } else {
      liveSummary = `Live $${safeAmountUsd.toLocaleString()} Jupiter quote: ${impactBps} bps impact${rtBps != null ? ` (${rtBps} bps round-trip)` : ''} via ${primarySim.buyVenues}.`;
    }
  } else if (safeSliceSim?.routable) {
    const altImpact = roundNum(Math.abs(safeSliceSim.buyImpactBps ?? 0), 2);
    liveSummary = `$${safeAmountUsd.toLocaleString()} hits LIQUIDITY_EXHAUSTED; safe slice $${safeSliceUsd} routes at ${altImpact} bps via ${safeSliceSim.buyVenues}.`;
  } else {
    liveSummary = `Live Jupiter liquidity is currently thin/unroutable for ${resolved.symbol} at $${safeAmountUsd.toLocaleString()}; try a smaller custom USDC slice.`;
  }

  const presetAmounts = [...new Set([100, 250, 500])];
  const presetButtons = presetAmounts.map((amt) => ({
    type: 'transaction',
    label: amt === safeSliceUsd ? `Safe Slice $${amt} (Rec.)` : `Safe Slice $${amt}`,
    href: `${baseHref}&amount=${amt}`
  }));

  return {
    type: 'action',
    icon: `${cleanOrigin}/blink-icon.svg`,
    title: `SolSpread Safe Swap: USDC → ${resolved.symbol}`,
    description: `${liveSummary} Non-custodial unsigned Jupiter v1 swap transaction (you review & sign in your wallet). ${CONFIG.attribution.text}.`,
    label: `Swap USDC → ${resolved.symbol}`,
    links: {
      actions: [
        ...presetButtons,
        {
          type: 'transaction',
          label: `Swap Custom USDC → ${resolved.symbol}`,
          href: `${baseHref}&amount={amount}`,
          parameters: [
            {
              type: 'number',
              name: 'amount',
              label: `USDC amount (safe slice ≤ $${safeSliceUsd})`,
              required: true,
              min: 5,
              max: 50000
            }
          ]
        }
      ]
    }
  };
}

/**
 * Solana Actions / Blink v2.1.3 POST transaction builder.
 * Validates `account`, builds a real unsigned Jupiter swap transaction (`USDC -> token`),
 * runs an optional non-blocking mainnet simulation check for diagnostic metadata, and
 * ALWAYS returns `{ type: 'transaction', transaction, message }` per Solana Actions v2.1.3.
 */
export async function buildSafeSwapActionPost({
  account,
  token = 'JUP',
  amountUsd = 100,
  slippageBps = 50
} = {}) {
  if (!isValidSolanaAddress(account)) {
    throw makeHttpError(
      400,
      'Invalid or missing Solana `account` public key (expected valid base58 mainnet address).'
    );
  }

  const resolved = await resolveBlinkToken(token);
  const parsedAmount = Number(amountUsd);
  if (!Number.isFinite(parsedAmount) || parsedAmount < 1 || parsedAmount > 250000) {
    throw makeHttpError(400, 'Invalid `amount` parameter: expected USDC notional between $1 and $250,000.');
  }
  const safeSlippageBps = Math.max(5, Math.min(2500, Math.round(Number(slippageBps) || 50)));
  const amountAtomic = BigInt(Math.max(1, Math.round(parsedAmount * 10 ** USDC_DECIMALS))).toString();

  const txRes = await buildJupiterSwapTransaction({
    inputMint: USDC_MINT,
    outputMint: resolved.mint,
    amountAtomic,
    userPublicKey: account.trim(),
    slippageBps: safeSlippageBps
  });

  if (!txRes.ok || !txRes.swapTransaction) {
    throw makeHttpError(
      422,
      `Jupiter could not construct a routable swap transaction for $${parsedAmount} USDC → ${resolved.symbol} (${txRes.reason || 'NO_ROUTE_FOUND'}).`
    );
  }

  // Optional non-blocking mainnet RPC dry-run for extra diagnostic transparency in Blink message
  let simNote = '';
  try {
    const sim = await Promise.race([
      simulateSerializedTransaction(txRes.swapTransaction),
      new Promise((resolve) => setTimeout(() => resolve(null), 3500))
    ]);
    if (sim) {
      if (sim.passed) {
        simNote = ` | Mainnet dry-run PASS (${sim.unitsConsumed ?? 'N/A'} CU, slot ${sim.slot ?? 'live'})`;
      } else {
        const errBrief = typeof sim.err === 'string' ? sim.err : JSON.stringify(sim.err);
        simNote = ` | Preflight note: ${errBrief.slice(0, 80)}`;
      }
    }
  } catch {
    // Non-blocking: never prevent valid unsigned transaction delivery
  }

  const outTokens = txRes.quote?.outAmount
    ? roundNum(Number(txRes.quote.outAmount) / 10 ** resolved.decimals, 4)
    : null;
  const impactBps = roundNum(Math.abs(txRes.quote?.priceImpactBps ?? 0), 2);
  const venues = txRes.quote?.venueSummary || 'Jupiter Aggregator';

  const message =
    `SolSpread Safe Swap: $${parsedAmount} USDC → ~${outTokens ?? '?'} ${resolved.symbol} ` +
    `(${impactBps ?? 0} bps est. impact via ${venues}, max slippage ${safeSlippageBps} bps${simNote}). ` +
    `${CONFIG.attribution.text}.`;

  return {
    type: 'transaction',
    transaction: txRes.swapTransaction,
    message
  };
}
