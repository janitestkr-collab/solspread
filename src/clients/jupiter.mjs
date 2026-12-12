import {
  CONFIG,
  findTokenBySymbolOrMint,
  PRESET_WALLETS,
  USDC_DECIMALS,
  USDC_MINT
} from '../config.mjs';
import {
  getSplTokenSupply,
  isValidSolanaAddress,
  rememberObservedSlot,
  simulateSerializedTransaction
} from './solana-rpc.mjs';

const quoteCache = new Map();
const retryAt = new Map();
function cooling(url) {
  return (retryAt.get(new URL(url).host) || 0) > Date.now();
}

function pauseHost(url, response) {
  const host = new URL(url).host;
  const retry = response.headers.get('Retry-After');
  const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
  const wait = Number.isFinite(ms) && ms > 0 ? ms : 1500;
  retryAt.set(host, Math.max(retryAt.get(host) || 0, Date.now() + wait));
  return wait;
}
let lastFundedPresetWallet = null;

function getCachedQuote(key) {
  const hit = quoteCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    quoteCache.delete(key);
    return null;
  }
  return hit.value;
}

function setCachedQuote(key, value, ttlMs = 20000) {
  if (!quoteCache.has(key) && quoteCache.size >= 512) quoteCache.delete(quoteCache.keys().next().value);
  quoteCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function roundNum(val, digits = 2) {
  if (val == null || !Number.isFinite(val)) return null;
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

function base64ByteLength(b64) {
  if (typeof b64 !== 'string' || !b64.length) return 0;
  const cleaned = b64.replace(/\s+/g, '');
  try {
    if (typeof atob === 'function') {
      return atob(cleaned).length;
    }
  } catch {
    // Fallback to exact base64 length formula
  }
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

export async function fetchRawJupiterQuote({
  inputMint,
  outputMint,
  amount,
  slippageBps = 50,
  onlyDirectRoutes = false,
  bypassCache = false
}) {
  const key = `${inputMint}:${outputMint}:${amount}:${slippageBps}:${onlyDirectRoutes ? 'direct' : 'all'}`;
  if (!bypassCache) {
    const cached = getCachedQuote(key);
    if (cached) {
      if (cached.contextSlot != null) rememberObservedSlot(cached.contextSlot);
      return { ...cached, cached: true };
    }
  }

  const qs =
    `inputMint=${encodeURIComponent(inputMint)}&outputMint=${encodeURIComponent(outputMint)}` +
    `&amount=${encodeURIComponent(String(amount))}&slippageBps=${slippageBps}` +
    (onlyDirectRoutes ? '&onlyDirectRoutes=true' : '');
  const urls = [CONFIG.jupiterQuoteUrl, CONFIG.jupiterFallbackUrl].filter(Boolean);

  let lastReason = 'NO_ROUTE_FOUND';
  for (const base of urls) {
    const url = `${base}?${qs}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (cooling(url)) {
        lastReason = 'RATE_LIMITED';
        break;
      }
      try {
        const res = await fetch(url, {
          headers: { accept: 'application/json', 'user-agent': 'SolSpread/2.0' },
          signal: AbortSignal.timeout(10000)
        });
        if (res.status === 429) {
          lastReason = 'RATE_LIMITED';
          const wait = pauseHost(url, res);
          if (attempt || wait > 2000) break;
          await sleep(wait);
          continue;
        }
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || !json.outAmount || json.error || json.errorCode) {
          lastReason = json?.errorCode || json?.error || `HTTP_${res.status}`;
          // Liquidity exhausted / no route is a real market outcome, not a transport error
          if (res.status === 400 || String(lastReason).includes('ROUTE') || String(lastReason).includes('LIQUIDITY')) {
            const unroutable = {
              routable: false,
              reason: lastReason,
              fetchedAt: new Date().toISOString(),
              endpoint: url
            };
            if (!bypassCache) setCachedQuote(key, unroutable, 20000);
            return unroutable;
          }
          continue;
        }
        const impact = json.priceImpactPct;
        const validImpact = (typeof impact === 'string' || typeof impact === 'number') &&
          String(impact).trim() && Number.isFinite(Number(impact) * 10000);
        if (json.inputMint !== inputMint || json.outputMint !== outputMint ||
            String(json.inAmount) !== String(amount) || !/^[1-9]\d*$/.test(String(json.outAmount)) ||
            Number(json.slippageBps) !== Number(slippageBps) || !validImpact) {
          lastReason = 'QUOTE_MISMATCH';
          break;
        }
        const routes = Array.isArray(json.routePlan)
          ? json.routePlan.map((hop) => ({
              label: hop?.swapInfo?.label || 'Unknown AMM',
              ammKey: hop?.swapInfo?.ammKey || null,
              percent: hop?.percent ?? 100
            }))
          : [];
        const contextSlot = json.contextSlot != null ? Number(json.contextSlot) : null;
        if (contextSlot != null) {
          rememberObservedSlot(contextSlot);
        }
        const result = {
          routable: true,
          inAmount: json.inAmount,
          outAmount: json.outAmount,
          // Jupiter v1 priceImpactPct is a decimal fraction (e.g. 0.0060 = 0.60% = 60 bps)
          priceImpactFraction: Number(impact),
          priceImpactBps: Number(impact) * 10000,
          swapUsdValue: json.swapUsdValue ? Number(json.swapUsdValue) : null,
          contextSlot,
          routes,
          venueSummary: [...new Set(routes.map((r) => r.label))].join(' → ') || 'Jupiter Aggregator',
          rawQuote: json,
          fetchedAt: new Date().toISOString(),
          endpoint: url
        };
        if (!bypassCache) setCachedQuote(key, result, 20000);
        return result;
      } catch (err) {
        lastReason = err.message || 'NETWORK_ERROR';
        if (attempt === 0) await sleep(300);
      }
    }
  }
  return {
    routable: false,
    reason: lastReason,
    fetchedAt: new Date().toISOString()
  };
}

/**
 * Builds an unsigned Solana VersionedTransaction via Jupiter Swap v1 API.
 * Strictly non-custodial: zero private keys, never signs or submits transactions.
 */
export async function buildJupiterSwapTransaction({
  inputMint = USDC_MINT,
  outputMint,
  amountAtomic,
  userPublicKey,
  slippageBps = 50,
  onlyDirectRoutes = false
}) {
  if (!outputMint || !isValidSolanaAddress(outputMint)) {
    return { ok: false, reason: 'INVALID_OUTPUT_MINT', quote: null };
  }
  if (!inputMint || !isValidSolanaAddress(inputMint)) {
    return { ok: false, reason: 'INVALID_INPUT_MINT', quote: null };
  }
  if (!isValidSolanaAddress(userPublicKey)) {
    return { ok: false, reason: 'INVALID_USER_PUBLIC_KEY', quote: null };
  }
  const atomicStr = String(amountAtomic ?? '').trim();
  if (!/^\d+$/.test(atomicStr) || BigInt(atomicStr) <= 0n) {
    return { ok: false, reason: 'INVALID_AMOUNT_ATOMIC', quote: null };
  }

  const quote = await fetchRawJupiterQuote({
    inputMint,
    outputMint,
    amount: atomicStr,
    slippageBps,
    onlyDirectRoutes,
    bypassCache: true
  });

  if (!quote.routable || !quote.rawQuote) {
    return {
      ok: false,
      reason: quote.reason || 'NO_ROUTE_FOUND',
      quote
    };
  }

  const swapUrls = [CONFIG.jupiterSwapUrl, CONFIG.jupiterSwapFallbackUrl].filter(Boolean);
  let lastReason = 'JUPITER_SWAP_BUILD_FAILED';

  for (const url of swapUrls) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (cooling(url)) {
        lastReason = 'RATE_LIMITED';
        break;
      }
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            'user-agent': 'SolSpread/2.0'
          },
          body: JSON.stringify({
            quoteResponse: quote.rawQuote,
            userPublicKey: userPublicKey.trim(),
            wrapAndUnwrapSol: true,
            dynamicComputeUnitLimit: true,
            skipUserAccountsRpcCalls: true
          }),
          signal: AbortSignal.timeout(12000)
        });
        if (res.status === 429) {
          lastReason = 'RATE_LIMITED';
          const wait = pauseHost(url, res);
          if (attempt || wait > 2000) break;
          await sleep(wait);
          continue;
        }
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || !json.swapTransaction) {
          lastReason = json?.errorCode || json?.error || `HTTP_${res.status}`;
          if (res.status === 400) {
            return { ok: false, reason: lastReason, quote, endpoint: url };
          }
          continue;
        }
        return {
          ok: true,
          swapTransaction: json.swapTransaction,
          lastValidBlockHeight: json.lastValidBlockHeight ?? null,
          prioritizationFeeLamports: json.prioritizationFeeLamports ?? null,
          quote,
          endpoint: url,
          fetchedAt: new Date().toISOString()
        };
      } catch (err) {
        lastReason = err.message || 'NETWORK_ERROR';
        if (attempt === 0) await sleep(300);
      }
    }
  }

  return {
    ok: false,
    reason: lastReason,
    quote
  };
}

/**
 * Non-custodial KRW 0 mainnet swap dry-run:
 * 1. Fetches live Jupiter Swap v1 unsigned serialized transaction for USDC -> Target SPL
 * 2. Runs real Solana mainnet RPC `simulateTransaction` (`sigVerify: false`, `replaceRecentBlockhash: true`)
 * 3. Returns compute units, priority/base fee, program logs, byte size, and explicit safety verdict.
 */
import { orderNumber } from '../order-input.mjs';

export async function simulateSafeSwapSlice({
  token = 'JUP',
  inputMint = USDC_MINT,
  amountUsd = 500,
  slippageBps = 50,
  userPublicKey = null
} = {}) {
  const safeAmountUsd = orderNumber(amountUsd, 'amount', 1, 250000, 2);
  const safeSlippageBps = orderNumber(slippageBps, 'slippage', 5, 2500);
  if (userPublicKey != null && !isValidSolanaAddress(userPublicKey)) {
    throw Object.assign(new Error('Invalid Solana wallet address'), { statusCode: 400 });
  }
  const resolved = findTokenBySymbolOrMint(token);
  if (!resolved) {
    throw new Error(`Unknown token symbol or invalid Solana SPL mint address: "${token}"`);
  }

  let decimals = resolved.decimals;
  if (decimals == null) {
    const supply = await getSplTokenSupply(resolved.mint);
    if (supply.ok && typeof supply.decimals === 'number') {
      decimals = supply.decimals;
    }
  }
  if (decimals == null) {
    throw new Error(`Could not resolve SPL decimals for mint ${resolved.mint}`);
  }


  if (resolved.mint === inputMint) {
    return {
      ok: false,
      reason: 'IDENTICAL_INPUT_OUTPUT_MINT',
      token: { ...resolved, decimals },
      inputMint,
      amountUsd: safeAmountUsd,
      slippageBps: safeSlippageBps,
      userPublicKey: isValidSolanaAddress(userPublicKey) ? userPublicKey.trim() : PRESET_WALLETS[0]?.address || null,
      quote: null,
      swapTransaction: null,
      transactionBytes: 0,
      effectivePriceUsd: null,
      outTokens: null,
      simulation: null,
      safetyVerdict: 'SIMULATION_WARNING',
      safetyDetail: 'Input mint and output mint must be different.',
      attribution: CONFIG.attribution
    };
  }

  const amountAtomic = BigInt(Math.max(1, Math.round(safeAmountUsd * 10 ** USDC_DECIMALS))).toString();

  const userSupplied = isValidSolanaAddress(userPublicKey);
  const walletCandidates = userSupplied
    ? [userPublicKey.trim()]
    : [
        ...new Set(
          [lastFundedPresetWallet, ...PRESET_WALLETS.map((w) => w.address)].filter((addr) =>
            isValidSolanaAddress(addr)
          )
        )
      ];

  let selectedAttempt = null;
  for (const candidateWallet of walletCandidates) {
    const txResult = await buildJupiterSwapTransaction({
      inputMint,
      outputMint: resolved.mint,
      amountAtomic,
      userPublicKey: candidateWallet,
      slippageBps: safeSlippageBps
    });

    if (!txResult.ok || !txResult.swapTransaction) {
      if (!selectedAttempt) {
        selectedAttempt = {
          wallet: candidateWallet,
          txResult,
          simulation: null
        };
      }
      // Route/liquidity failure is independent of wallet balance; stop retrying
      break;
    }

    let simulation;
    try {
      simulation = await simulateSerializedTransaction(txResult.swapTransaction);
    } catch (err) {
      simulation = {
        ok: false,
        passed: false,
        err: err?.message || 'RPC_SIMULATION_ERROR',
        slot: txResult.quote?.contextSlot ?? null,
        unitsConsumed: null,
        feeLamports: null,
        logsCount: 0,
        logsPreview: [],
        rpcUrl: CONFIG.solanaRpcUrl,
        fetchedAt: new Date().toISOString()
      };
    }

    if (!selectedAttempt) {
      selectedAttempt = { wallet: candidateWallet, txResult, simulation };
    }

    if (simulation.passed) {
      selectedAttempt = { wallet: candidateWallet, txResult, simulation };
      if (!userSupplied) {
        lastFundedPresetWallet = candidateWallet;
      }
      break;
    }
  }

  // If multi-hop route hit a transient/pre-execution RPC simulation error (e.g. 0-log AMM state mismatch),
  // automatically retry once with a direct single-hop Jupiter AMM route on the primary candidate wallet.
  if (selectedAttempt && !selectedAttempt.simulation?.passed && selectedAttempt.txResult?.ok) {
    const retryWallet = selectedAttempt.wallet || walletCandidates[0];
    if (retryWallet) {
      const directTx = await buildJupiterSwapTransaction({
        inputMint,
        outputMint: resolved.mint,
        amountAtomic,
        userPublicKey: retryWallet,
        slippageBps: safeSlippageBps,
        onlyDirectRoutes: true
      });
      if (directTx.ok && directTx.swapTransaction) {
        try {
          const directSim = await simulateSerializedTransaction(directTx.swapTransaction);
          if (directSim.passed) {
            selectedAttempt = { wallet: retryWallet, txResult: directTx, simulation: directSim };
            if (!userSupplied) lastFundedPresetWallet = retryWallet;
          }
        } catch {
          // Keep original attempt details
        }
      }
    }
  }

  const activeWallet = selectedAttempt?.wallet || walletCandidates[0] || null;
  const txResult = selectedAttempt?.txResult || { ok: false, reason: 'NO_WALLET_CANDIDATE', quote: null };
  const simulation = selectedAttempt?.simulation || null;

  if (!txResult.ok || !txResult.swapTransaction) {
    return {
      ok: false,
      reason: txResult.reason || 'NO_ROUTE_FOUND',
      token: {
        symbol: resolved.symbol,
        name: resolved.name,
        mint: resolved.mint,
        decimals,
        category: resolved.category || null
      },
      inputMint,
      amountUsd: safeAmountUsd,
      slippageBps: safeSlippageBps,
      userPublicKey: activeWallet,
      walletSource: userSupplied ? 'USER_SUPPLIED' : 'PRESET_MAINNET_WALLET',
      quote: txResult.quote || null,
      swapTransaction: null,
      transactionBytes: 0,
      effectivePriceUsd: null,
      outTokens: null,
      simulation: null,
      safetyVerdict: 'SIMULATION_WARNING',
      safetyDetail: `Unable to construct routable swap transaction (${txResult.reason || 'NO_ROUTE_FOUND'}).`,
      attribution: CONFIG.attribution
    };
  }

  const rawQuote = txResult.quote;
  const buyImpactBps = Number.isFinite(rawQuote?.priceImpactBps) ? roundNum(rawQuote.priceImpactBps, 2) : null;
  const outTokens = rawQuote?.outAmount ? Number(rawQuote.outAmount) / 10 ** decimals : null;
  const effectivePriceUsd = outTokens && outTokens > 0 ? safeAmountUsd / outTokens : null;
  const transactionBytes = base64ByteLength(txResult.swapTransaction);

  let safetyVerdict = 'SIMULATION_WARNING';
  let safetyDetail = 'Mainnet RPC simulation reported an execution error.';
  if (simulation?.passed) {
    if (buyImpactBps == null) {
      safetyDetail = 'Impact unavailable. Request a fresh quote.';
    } else if (Math.abs(buyImpactBps) <= 150) {
      safetyVerdict = 'SIMULATION_PASSED';
      safetyDetail = `Mainnet RPC simulateTransaction passed (${simulation.unitsConsumed ?? 'N/A'} CU, ${buyImpactBps} bps impact, ${transactionBytes} bytes).`;
    } else {
      safetyVerdict = 'SIMULATION_ELEVATED_IMPACT';
      safetyDetail = `Mainnet RPC simulateTransaction passed (${simulation.unitsConsumed ?? 'N/A'} CU), but price impact (${buyImpactBps} bps) exceeds 150 bps guardrail — consider TWAP slicing.`;
    }
  } else if (simulation?.err) {
    const code = simulation.err?.InstructionError?.[1]?.Custom;
    safetyDetail = code === 6024
      ? 'This wallet cannot cover the swap and fees. Try a smaller amount.'
      : 'The mainnet simulation did not pass. Check the transaction details before retrying.';
  }

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    token: {
      symbol: resolved.symbol,
      name: resolved.name,
      mint: resolved.mint,
      decimals,
      category: resolved.category || null
    },
    inputMint,
    amountUsd: safeAmountUsd,
    slippageBps: safeSlippageBps,
    userPublicKey: activeWallet,
    walletSource: userSupplied ? 'USER_SUPPLIED' : 'PRESET_MAINNET_WALLET',
    quote: {
      inAmount: rawQuote.inAmount,
      outAmount: rawQuote.outAmount,
      priceImpactBps: buyImpactBps,
      swapUsdValue: rawQuote.swapUsdValue,
      contextSlot: rawQuote.contextSlot,
      venueSummary: rawQuote.venueSummary,
      routes: rawQuote.routes,
      fetchedAt: rawQuote.fetchedAt,
      endpoint: rawQuote.endpoint
    },
    outTokens: roundNum(outTokens, 6),
    effectivePriceUsd,
    swapTransaction: txResult.swapTransaction,
    transactionBytes,
    lastValidBlockHeight: txResult.lastValidBlockHeight,
    prioritizationFeeLamports: txResult.prioritizationFeeLamports,
    simulation,
    safetyVerdict,
    safetyDetail,
    attribution: CONFIG.attribution
  };
}

/**
 * Bidirectional live execution simulation for a USD notional ticket size:
 * 1. Buy leg:  USDC (notionalUsd) -> Target SPL Token
 * 2. Sell leg: Target SPL Token (buy.outAmount) -> USDC
 * Returns exact effective buy price, effective sell price, round-trip spread (bps), and venues.
 */
export async function simulateRoundTripExecution({
  mint,
  decimals,
  notionalUsd,
  slippageBps = 50
}) {
  if (!mint || decimals == null || !Number.isFinite(notionalUsd) || notionalUsd <= 0) {
    throw new Error('Invalid parameters for Jupiter round-trip simulation');
  }

  const rawUsdcIn = BigInt(Math.max(1, Math.round(notionalUsd * 10 ** USDC_DECIMALS)));
  const buy = await fetchRawJupiterQuote({
    inputMint: USDC_MINT,
    outputMint: mint,
    amount: rawUsdcIn.toString(),
    slippageBps
  });

  if (!buy.routable) {
    return {
      notionalUsd,
      routable: false,
      reason: buy.reason,
      buy: null,
      sell: null,
      roundTripCostBps: null,
      contextSlot: null
    };
  }

  const tokensReceived = Number(buy.outAmount) / 10 ** decimals;
  const effectiveBuyPriceUsd = tokensReceived > 0 ? notionalUsd / tokensReceived : null;

  const sell = await fetchRawJupiterQuote({
    inputMint: mint,
    outputMint: USDC_MINT,
    amount: buy.outAmount,
    slippageBps
  });

  let effectiveSellPriceUsd = null;
  let usdReturned = null;
  let roundTripCostBps = null;

  if (sell.routable && tokensReceived > 0) {
    usdReturned = Number(sell.outAmount) / 10 ** USDC_DECIMALS;
    effectiveSellPriceUsd = usdReturned / tokensReceived;
    roundTripCostBps = ((usdReturned - notionalUsd) / notionalUsd) * 10000;
  }

  const contextSlot = sell.contextSlot ?? buy.contextSlot ?? null;
  if (contextSlot != null) {
    rememberObservedSlot(contextSlot);
  }

  return {
    notionalUsd,
    routable: true,
    tokensReceived,
    effectiveBuyPriceUsd,
    effectiveSellPriceUsd,
    usdReturned,
    buyImpactBps: Number.isFinite(buy.priceImpactBps) ? buy.priceImpactBps : null,
    sellImpactBps: sell.routable && Number.isFinite(sell.priceImpactBps) ? sell.priceImpactBps : null,
    roundTripCostBps,
    buyVenues: buy.venueSummary,
    sellVenues: sell.routable ? sell.venueSummary : 'UNROUTABLE_EXIT',
    sellRoutable: sell.routable,
    sellReason: sell.routable ? null : sell.reason,
    contextSlot,
    fetchedAt: buy.fetchedAt
  };
}

export async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}
