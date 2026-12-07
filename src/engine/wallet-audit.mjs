import {
  CONFIG,
  getKnownTokenByMint,
  PRESET_WALLETS,
  resolveCoinGeckoTier,
  USDC_MINT,
  USDT_MINT,
  WSOL_MINT
} from '../config.mjs';
import {
  getOnchainTokensMulti,
  getSimpleTokenPriceByMint,
  getWalletTradesAndPnl
} from '../clients/coingecko.mjs';
import { runWithConcurrency } from '../clients/jupiter.mjs';
import {
  getParsedTransaction,
  getRecentWalletSignatures,
  isValidSolanaAddress
} from '../clients/solana-rpc.mjs';
import { roundNum } from './spread-matrix.mjs';

const STABLE_MINTS = new Set([USDC_MINT, USDT_MINT]);

// Known shared AMM pool authority PDAs (never the retail/desk initiator)
const KNOWN_AMM_AUTHORITIES = new Set([
  '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1', // Raydium Authority V4
  'GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL', // Raydium CPMM Authority
  'HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC', // Meteora Pools Authority
  'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'   // Meteora DLMM Program
]);

function shortMint(mint) {
  if (!mint || mint.length < 10) return mint || 'UNKNOWN';
  return `${mint.slice(0, 4)}..${mint.slice(-3)}`;
}

function resolveInitialSymbol(mint) {
  const known = getKnownTokenByMint(mint);
  if (known?.symbol) return known.symbol;
  if (mint === WSOL_MINT) return 'SOL';
  return shortMint(mint);
}

function parseUiBalance(tokenBalanceEntry) {
  const ui = tokenBalanceEntry?.uiTokenAmount;
  if (!ui) return 0;
  if (ui.uiAmountString != null && ui.uiAmountString !== '') {
    const n = Number(ui.uiAmountString);
    if (Number.isFinite(n)) return n;
  }
  if (ui.uiAmount != null && Number.isFinite(Number(ui.uiAmount))) {
    return Number(ui.uiAmount);
  }
  const raw = Number(ui.amount || 0);
  const dec = Number(ui.decimals || 0);
  return Number.isFinite(raw) ? raw / 10 ** dec : 0;
}

function extractAllParsedTransfers(tx) {
  const transfers = [];
  const collect = (list) => {
    for (const ix of list || []) {
      const parsed = ix?.parsed;
      if (!parsed) continue;
      if (parsed.type === 'transfer' || parsed.type === 'transferChecked') {
        transfers.push({
          type: parsed.type,
          authority: parsed.info?.authority || parsed.info?.multisigAuthority || null,
          source: parsed.info?.source || null,
          destination: parsed.info?.destination || null,
          mint: parsed.info?.mint || null
        });
      }
    }
  };
  collect(tx?.transaction?.message?.instructions);
  for (const inner of tx?.meta?.innerInstructions || []) {
    collect(inner?.instructions);
  }
  return transfers;
}

function pickPrimaryLegs(mintDeltaMap) {
  const outgoing = [];
  const incoming = [];
  for (const [mint, delta] of mintDeltaMap.entries()) {
    if (!Number.isFinite(delta) || Math.abs(delta) <= 1e-12) continue;
    if (delta < 0) outgoing.push({ mint, amount: Math.abs(delta) });
    else incoming.push({ mint, amount: delta });
  }
  if (outgoing.length === 0 || incoming.length === 0) return null;

  // Prefer stable/SOL/known legs cleanly when multiple legs exist; otherwise largest magnitude
  const scoreLeg = (leg) => {
    const knownBoost = STABLE_MINTS.has(leg.mint) || leg.mint === WSOL_MINT ? 1e6 : getKnownTokenByMint(leg.mint) ? 1e3 : 1;
    return knownBoost + Math.min(leg.amount, 1e9) * 1e-6;
  };
  outgoing.sort((a, b) => (outgoing.length === 1 ? 0 : scoreLeg(b) - scoreLeg(a)));
  incoming.sort((a, b) => (incoming.length === 1 ? 0 : scoreLeg(b) - scoreLeg(a)));

  const inLeg = outgoing[0];
  const outLeg = incoming[0];
  if (inLeg.mint === outLeg.mint) return null;
  return { inLeg, outLeg };
}

/**
 * Pure deterministic parser for a Solana `getTransaction(jsonParsed)` payload (unit-testable).
 * Supports both direct wallet-owned ATA swaps AND signer-authorized vault/router PDA swaps.
 */
export function parseSolanaSwapFromRpcTx(tx, walletAddress) {
  if (!tx || !tx.meta || tx.meta.err || !walletAddress) return null;

  const target = String(walletAddress).trim();
  const signature = tx.transaction?.signatures?.[0] || null;
  const blockTime = tx.blockTime != null ? Number(tx.blockTime) : null;
  const blockTimeUtc = blockTime ? new Date(blockTime * 1000).toISOString() : null;
  const feeLamports = Number(tx.meta.fee || 0);
  const feeSol = feeLamports / 1e9;

  const rawKeys = Array.isArray(tx.transaction?.message?.accountKeys)
    ? tx.transaction.message.accountKeys
    : [];
  const accountKeys = rawKeys.map((k) => (typeof k === 'string' ? k : k?.pubkey || ''));
  const signers = new Set(
    rawKeys
      .map((k, idx) => {
        if (typeof k === 'string') return idx === 0 ? k : null;
        return k?.signer ? k.pubkey : null;
      })
      .filter(Boolean)
  );
  const walletIdx = accountKeys.indexOf(target);

  // Aggregate SPL token balance changes by owner -> (mint -> netDelta)
  const preTokens = Array.isArray(tx.meta.preTokenBalances) ? tx.meta.preTokenBalances : [];
  const postTokens = Array.isArray(tx.meta.postTokenBalances) ? tx.meta.postTokenBalances : [];
  const byOwner = new Map();
  const ownerPreTotalCount = new Map();
  const accountToOwner = new Map();

  for (const b of preTokens) {
    if (!b?.owner || !b?.mint) continue;
    const pubkey = accountKeys[b.accountIndex];
    if (pubkey) accountToOwner.set(pubkey, b.owner);
    if (!byOwner.has(b.owner)) byOwner.set(b.owner, new Map());
    const m = byOwner.get(b.owner);
    const amt = parseUiBalance(b);
    m.set(b.mint, (m.get(b.mint) || 0) - amt);
    ownerPreTotalCount.set(b.owner, (ownerPreTotalCount.get(b.owner) || 0) + amt);
  }
  for (const b of postTokens) {
    if (!b?.owner || !b?.mint) continue;
    const pubkey = accountKeys[b.accountIndex];
    if (pubkey) accountToOwner.set(pubkey, b.owner);
    if (!byOwner.has(b.owner)) byOwner.set(b.owner, new Map());
    const m = byOwner.get(b.owner);
    const amt = parseUiBalance(b);
    m.set(b.mint, (m.get(b.mint) || 0) + amt);
  }

  // Native SOL delta for target wallet (adding back tx fee when wallet is fee-payer at index 0)
  const preBalances = Array.isArray(tx.meta.preBalances) ? tx.meta.preBalances : [];
  const postBalances = Array.isArray(tx.meta.postBalances) ? tx.meta.postBalances : [];
  let netSolDelta = 0;
  if (walletIdx >= 0 && preBalances[walletIdx] != null && postBalances[walletIdx] != null) {
    const rawLamports = Number(postBalances[walletIdx]) - Number(preBalances[walletIdx]);
    const adjustedLamports = walletIdx === 0 ? rawLamports + feeLamports : rawLamports;
    netSolDelta = adjustedLamports / 1e9;
  }

  // Path 1: Direct owner ATA + native SOL deltas
  const directMap = new Map(byOwner.get(target) || []);
  const nonZeroSplCount = [...directMap.values()].filter((v) => Math.abs(v) > 1e-12).length;
  // Require >= 0.003 SOL when 2+ SPL deltas already exist (filters out ATA rent ~0.00204 SOL / tiny priority tips)
  const solThreshold = nonZeroSplCount >= 2 ? 0.003 : 0.001;
  if (Math.abs(netSolDelta) >= solThreshold) {
    directMap.set(WSOL_MINT, (directMap.get(WSOL_MINT) || 0) + netSolDelta);
  }

  const directSwap = pickPrimaryLegs(directMap);
  if (directSwap) {
    return {
      signature,
      blockTime,
      blockTimeUtc,
      feeLamports,
      feeSol,
      inMint: directSwap.inLeg.mint,
      inSymbol: resolveInitialSymbol(directSwap.inLeg.mint),
      inAmount: directSwap.inLeg.amount,
      outMint: directSwap.outLeg.mint,
      outSymbol: resolveInitialSymbol(directSwap.outLeg.mint),
      outAmount: directSwap.outLeg.amount,
      attributionMode: 'DIRECT_OWNER',
      vaultAuthority: target
    };
  }

  // Path 2: Signer-authorized router / trading vault PDA (common for Solana desks & aggregator vaults)
  if (signers.has(target)) {
    const swapCapableOwners = [];
    for (const [owner, mintMap] of byOwner.entries()) {
      if (KNOWN_AMM_AUTHORITIES.has(owner)) continue;
      const legs = pickPrimaryLegs(mintMap);
      if (legs) swapCapableOwners.push({ owner, legs });
    }

    if (swapCapableOwners.length > 0) {
      const candidateSet = new Set(swapCapableOwners.map((c) => c.owner));
      const transfers = extractAllParsedTransfers(tx);
      let chosenOwner = null;

      // The first SPL token transfer authority/source owner in a Solana swap is the initiating trader vault
      for (const tr of transfers) {
        if (tr.authority && candidateSet.has(tr.authority)) {
          chosenOwner = tr.authority;
          break;
        }
        const srcOwner = tr.source ? accountToOwner.get(tr.source) : null;
        if (srcOwner && candidateSet.has(srcOwner)) {
          chosenOwner = srcOwner;
          break;
        }
      }

      if (!chosenOwner) {
        // Fallback: pick the candidate with smaller pre-trade balance (trader vault vs deep AMM pool)
        swapCapableOwners.sort(
          (a, b) => (ownerPreTotalCount.get(a.owner) || 0) - (ownerPreTotalCount.get(b.owner) || 0)
        );
        chosenOwner = swapCapableOwners[0].owner;
      }

      const picked = swapCapableOwners.find((c) => c.owner === chosenOwner);
      if (picked) {
        return {
          signature,
          blockTime,
          blockTimeUtc,
          feeLamports,
          feeSol,
          inMint: picked.legs.inLeg.mint,
          inSymbol: resolveInitialSymbol(picked.legs.inLeg.mint),
          inAmount: picked.legs.inLeg.amount,
          outMint: picked.legs.outLeg.mint,
          outSymbol: resolveInitialSymbol(picked.legs.outLeg.mint),
          outAmount: picked.legs.outLeg.amount,
          attributionMode: 'SIGNER_VAULT_PDA',
          vaultAuthority: picked.owner
        };
      }
    }
  }

  return null;
}

function computeExecutionGrade(avgSlippageBps, pricedSwapsCount) {
  if (!pricedSwapsCount || avgSlippageBps == null || !Number.isFinite(avgSlippageBps)) return 'N/A';
  if (avgSlippageBps <= 5) return 'A+';
  if (avgSlippageBps <= 15) return 'A';
  if (avgSlippageBps <= 35) return 'B';
  if (avgSlippageBps <= 75) return 'C';
  return 'D';
}

function estimateTwapSavingsUsd(notionalUsd, slippageBps) {
  if (!Number.isFinite(notionalUsd) || notionalUsd < 50) return 0;
  if (!Number.isFinite(slippageBps) || slippageBps <= 12) return 0;
  // Conservative estimate: slicing multi-tranche TWAP captures ~55% of excess slippage above a 10 bps base floor
  const reducibleBps = Math.max(0, (slippageBps - 10) * 0.55);
  return (notionalUsd * reducibleBps) / 10000;
}

/**
 * Engine C — Wallet Execution Quality / "Hidden Slippage" Post-Trade Auditor.
 * Uses CoinGecko Analyst Pro wallet endpoints when a Pro key is configured, and
 * automatically runs a 100% live Solana Mainnet RPC swap audit + CoinGecko benchmark
 * pricing engine in Public Hybrid mode.
 */
export async function auditWalletExecution({
  address = PRESET_WALLETS[0].address,
  limit = 14
} = {}) {
  const cleanAddress = String(address || '').trim();
  if (!isValidSolanaAddress(cleanAddress)) {
    throw new Error(`Invalid Solana wallet address: "${address}"`);
  }
  const safeLimit = Math.max(1, Math.min(12, Number(limit) || 12));

  // 1) Check CoinGecko Analyst Pro wallet endpoints first
  const cgWallet = await getWalletTradesAndPnl(cleanAddress);
  if (cgWallet.supported && cgWallet.trades) {
    const rawTrades = Array.isArray(cgWallet.trades?.data) ? cgWallet.trades.data : [];
    const slicedTrades = rawTrades.slice(0, safeLimit);

    if (slicedTrades.length > 0) {
      const proMints = new Set([WSOL_MINT]);
      for (const item of slicedTrades) {
        const a = item?.attributes || {};
        if (a.from_token_address && !STABLE_MINTS.has(a.from_token_address)) proMints.add(a.from_token_address);
        if (a.to_token_address && !STABLE_MINTS.has(a.to_token_address)) proMints.add(a.to_token_address);
      }
      const proMintList = [...proMints];
      const [proCgRes, proOnchainRes] = await Promise.all([
        proMintList.length > 0
          ? getSimpleTokenPriceByMint(proMintList.join(',')).catch(() => ({ data: {}, meta: null }))
          : Promise.resolve({ data: {}, meta: null }),
        proMintList.length > 0
          ? getOnchainTokensMulti(proMintList).catch(() => ({ data: { data: [] }, meta: null }))
          : Promise.resolve({ data: { data: [] }, meta: null })
      ]);

      const proSimple = proCgRes?.data || {};
      const proOnchainMap = new Map();
      for (const item of proOnchainRes?.data?.data || []) {
        const a = item?.attributes || {};
        const addr = a.address || item?.id?.replace(/^solana_/, '');
        if (addr) {
          proOnchainMap.set(addr, {
            symbol: a.symbol || null,
            priceUsd: Number.isFinite(Number(a.price_usd)) && Number(a.price_usd) > 0 ? Number(a.price_usd) : null
          });
        }
      }

      const getProBench = (mint) => {
        if (!mint) return { priceUsd: null, source: null };
        if (STABLE_MINTS.has(mint)) return { priceUsd: 1.0, source: 'USD_STABLE_PEG' };
        const cgEntry = proSimple[mint] || proSimple[mint.toLowerCase()];
        if (cgEntry && Number.isFinite(Number(cgEntry.usd)) && Number(cgEntry.usd) > 0) {
          return { priceUsd: Number(cgEntry.usd), source: 'COINGECKO_PRO_AGGREGATE' };
        }
        const gtEntry = proOnchainMap.get(mint);
        if (gtEntry?.priceUsd) return { priceUsd: gtEntry.priceUsd, source: 'COINGECKO_PRO_ONCHAIN' };
        return { priceUsd: null, source: null };
      };

      const nowSec = Math.floor(Date.now() / 1000);
      const swaps = slicedTrades.map((item) => {
        const a = item?.attributes || {};
        const side = a.kind === 'sell' ? 'SELL' : 'BUY';
        const inMint = a.from_token_address || null;
        const outMint = a.to_token_address || null;
        const inSymbol = a.from_token_symbol || getKnownTokenByMint(inMint)?.symbol || proOnchainMap.get(inMint)?.symbol || shortMint(inMint);
        const outSymbol = a.to_token_symbol || getKnownTokenByMint(outMint)?.symbol || proOnchainMap.get(outMint)?.symbol || shortMint(outMint);
        const notionalUsd = Number(a.volume_in_usd || 0) || null;
        const txHash = a.tx_hash || null;
        const blockTime = a.block_timestamp ? Math.floor(Date.parse(a.block_timestamp) / 1000) : null;
        const baseMint = side === 'SELL' ? inMint : outMint;
        const baseSymbol = side === 'SELL' ? inSymbol : outSymbol;
        const quoteSymbol = side === 'SELL' ? outSymbol : inSymbol;
        const rawEff = side === 'SELL' ? Number(a.price_from_in_usd || 0) : Number(a.price_to_in_usd || 0);
        const effectivePriceUsd = Number.isFinite(rawEff) && rawEff > 0 ? rawEff : null;
        const bench = getProBench(baseMint);

        let rawSlippageBps = null;
        if (effectivePriceUsd != null && bench.priceUsd != null && bench.priceUsd > 0) {
          rawSlippageBps =
            side === 'BUY'
              ? ((effectivePriceUsd - bench.priceUsd) / bench.priceUsd) * 10000
              : ((bench.priceUsd - effectivePriceUsd) / bench.priceUsd) * 10000;
        }
        const ageSeconds = blockTime ? Math.max(0, nowSec - blockTime) : null;
        const isHistoricalDrift =
          ageSeconds != null && ageSeconds > 7200 && rawSlippageBps != null && Math.abs(rawSlippageBps) > 300;
        const benchmarkFreshness =
          ageSeconds == null
            ? 'UNKNOWN_AGE'
            : ageSeconds <= 1800
              ? 'LIVE_CONTEMPORANEOUS'
              : ageSeconds <= 7200
                ? 'RECENT_2H'
                : isHistoricalDrift
                  ? 'HISTORICAL_PRICE_DRIFT'
                  : 'RECENT_24H';
        const slippageBps = isHistoricalDrift ? null : rawSlippageBps;
        const hiddenSlippageUsd =
          slippageBps != null && slippageBps > 0 && notionalUsd != null
            ? (notionalUsd * slippageBps) / 10000
            : 0;
        const twapSavings = estimateTwapSavingsUsd(notionalUsd, slippageBps);

        return {
          signature: txHash,
          blockTime,
          blockTimeUtc: a.block_timestamp || null,
          ageSeconds,
          attributionMode: 'COINGECKO_ANALYST_PRO',
          side,
          pair: `${baseSymbol}/${quoteSymbol}`,
          inMint,
          inSymbol,
          inAmount: roundNum(Number(a.from_token_amount || 0), 6),
          outMint,
          outSymbol,
          outAmount: roundNum(Number(a.to_token_amount || 0), 6),
          notionalUsd: roundNum(notionalUsd, 2),
          effectivePriceUsd: roundNum(effectivePriceUsd, 6),
          benchmarkPriceUsd: roundNum(bench.priceUsd, 6),
          benchmarkSource: bench.source,
          benchmarkFreshness,
          slippageBps: roundNum(slippageBps, 2),
          rawVsCurrentBps: roundNum(rawSlippageBps, 2),
          hiddenSlippageUsd: roundNum(hiddenSlippageUsd, 4),
          txFeeUsd: CONFIG.defaultSolTxFeeUsd,
          estimatedTwapSavingsUsd: roundNum(twapSavings, 4),
          solscanUrl: txHash ? `https://solscan.io/tx/${txHash}` : null
        };
      });

      const pricedSwaps = swaps.filter((s) => s.slippageBps != null && Number.isFinite(s.slippageBps));
      const totalVolumeUsd = swaps.reduce((acc, s) => acc + (s.notionalUsd || 0), 0);
      const totalHiddenSlippageUsd = swaps.reduce((acc, s) => acc + (s.hiddenSlippageUsd || 0), 0);
      const estimatedTwapSavingsUsd = swaps.reduce((acc, s) => acc + (s.estimatedTwapSavingsUsd || 0), 0);
      let avgSlippageBps = null;
      if (pricedSwaps.length > 0) {
        const pricedVol = pricedSwaps.reduce((acc, s) => acc + (s.notionalUsd || 0), 0);
        avgSlippageBps =
          pricedVol > 0
            ? pricedSwaps.reduce((acc, s) => acc + s.slippageBps * (s.notionalUsd || 0), 0) / pricedVol
            : pricedSwaps.reduce((acc, s) => acc + s.slippageBps, 0) / pricedSwaps.length;
      }
      const worstSlippageBps =
        pricedSwaps.length > 0 ? Math.max(...pricedSwaps.map((s) => s.slippageBps)) : null;

      return {
        generatedAt: new Date().toISOString(),
        address: cleanAddress,
        mode: 'coingecko_analyst_pro',
        presets: PRESET_WALLETS,
        summary: {
          signaturesScanned: rawTrades.length,
          successfulSignatures: rawTrades.length,
          swapsAnalyzed: swaps.length,
          pricedSwapsCount: pricedSwaps.length,
          totalVolumeUsd: roundNum(totalVolumeUsd, 2),
          totalHiddenSlippageUsd: roundNum(totalHiddenSlippageUsd, 4),
          totalTxFeesUsd: roundNum(swaps.length * CONFIG.defaultSolTxFeeUsd, 4),
          avgSlippageBps: roundNum(avgSlippageBps, 2),
          worstSlippageBps: roundNum(worstSlippageBps, 2),
          estimatedTwapSavingsUsd: roundNum(estimatedTwapSavingsUsd, 4),
          executionGrade: computeExecutionGrade(avgSlippageBps, pricedSwaps.length)
        },
        pnl: cgWallet.pnl,
        swaps,
        sources: {
          coingeckoWalletTrades: cgWallet.meta?.tradesEndpoint || null,
          coingeckoWalletPnl: cgWallet.meta?.pnlEndpoint || null,
          coingeckoPrices: proCgRes?.meta?.endpoint || null,
          coingeckoOnchainTokens: proOnchainRes?.meta?.endpoint || null,
          analystEndpoints: cgWallet.analystEndpoints,
          tier: 'pro'
        },
        attribution: CONFIG.attribution
      };
    }
  }

  // 2) Live Solana Mainnet RPC Swap Audit (Public Hybrid mode)
  const sigFetchLimit = Math.min(30, Math.max(safeLimit * 2, 24));
  const sigRes = await getRecentWalletSignatures(cleanAddress, sigFetchLimit);
  const allSigs = Array.isArray(sigRes.signatures) ? sigRes.signatures : [];
  const okSigs = allSigs.filter((s) => !s?.err && s?.signature);
  const targetSigs = okSigs.slice(0, safeLimit);

  const txList = await runWithConcurrency(targetSigs, 3, async (sigInfo) => {
    try {
      return await getParsedTransaction(sigInfo.signature);
    } catch {
      return null;
    }
  });

  const parsedSwaps = [];
  for (const tx of txList) {
    const swap = parseSolanaSwapFromRpcTx(tx, cleanAddress);
    if (swap) parsedSwaps.push(swap);
  }

  // Collect all unique mints across parsed swaps (+ WSOL for exact SOL tx fee pricing)
  const uniqueMints = new Set([WSOL_MINT]);
  for (const s of parsedSwaps) {
    if (s.inMint && !STABLE_MINTS.has(s.inMint)) uniqueMints.add(s.inMint);
    if (s.outMint && !STABLE_MINTS.has(s.outMint)) uniqueMints.add(s.outMint);
  }
  const mintList = [...uniqueMints];

  // Fetch live CoinGecko aggregate (Pro/single-mint only — Public API caps multi-contract at 1 mint with HTTP 400)
  // alongside CoinGecko Onchain multi-token prices/symbols (supports up to 30 Solana mints per call).
  const canBatchSimplePrice = resolveCoinGeckoTier().hasKey || mintList.length <= 1;
  const [cgPricesRes, onchainMultiRes] = await Promise.all([
    mintList.length > 0 && canBatchSimplePrice
      ? getSimpleTokenPriceByMint(mintList.join(',')).catch(() => ({ data: {}, meta: null }))
      : Promise.resolve({ data: {}, meta: null }),
    mintList.length > 0
      ? getOnchainTokensMulti(mintList).catch(() => ({ data: { data: [] }, meta: null }))
      : Promise.resolve({ data: { data: [] }, meta: null })
  ]);

  const cgSimple = cgPricesRes?.data || {};
  const onchainMetaByMint = new Map();
  for (const item of onchainMultiRes?.data?.data || []) {
    const a = item?.attributes || {};
    const addr = a.address || item?.id?.replace(/^solana_/, '');
    if (addr) {
      onchainMetaByMint.set(addr, {
        symbol: a.symbol || null,
        name: a.name || null,
        priceUsd: Number.isFinite(Number(a.price_usd)) && Number(a.price_usd) > 0 ? Number(a.price_usd) : null
      });
    }
  }

  function getBenchmarkInfo(mint) {
    if (STABLE_MINTS.has(mint)) {
      return { priceUsd: 1.0, source: 'USD_STABLE_PEG' };
    }
    const cgEntry = cgSimple[mint] || cgSimple[mint.toLowerCase()];
    if (cgEntry && Number.isFinite(Number(cgEntry.usd)) && Number(cgEntry.usd) > 0) {
      return { priceUsd: Number(cgEntry.usd), source: 'COINGECKO_AGGREGATE' };
    }
    const gtEntry = onchainMetaByMint.get(mint);
    if (gtEntry?.priceUsd) {
      return { priceUsd: gtEntry.priceUsd, source: 'COINGECKO_ONCHAIN_SPOT' };
    }
    return { priceUsd: null, source: null };
  }

  function enrichSymbol(mint, fallbackSymbol) {
    const known = getKnownTokenByMint(mint);
    if (known?.symbol) return known.symbol;
    const gt = onchainMetaByMint.get(mint);
    if (gt?.symbol) return gt.symbol;
    return fallbackSymbol || shortMint(mint);
  }

  const solPriceUsd = getBenchmarkInfo(WSOL_MINT).priceUsd || 0;
  const nowSec = Math.floor(Date.now() / 1000);

  const swaps = parsedSwaps.map((s) => {
    const inSymbol = enrichSymbol(s.inMint, s.inSymbol);
    const outSymbol = enrichSymbol(s.outMint, s.outSymbol);
    const inBench = getBenchmarkInfo(s.inMint);
    const outBench = getBenchmarkInfo(s.outMint);

    let side = 'SWAP';
    let baseSymbol = outSymbol;
    let quoteSymbol = inSymbol;
    let notionalUsd = null;
    let effectivePriceUsd = null;
    let benchmarkPriceUsd = null;
    let benchmarkSource = null;

    if (STABLE_MINTS.has(s.inMint)) {
      side = 'BUY';
      baseSymbol = outSymbol;
      quoteSymbol = inSymbol;
      notionalUsd = s.inAmount;
      effectivePriceUsd = s.outAmount > 0 ? s.inAmount / s.outAmount : null;
      benchmarkPriceUsd = outBench.priceUsd;
      benchmarkSource = outBench.source;
    } else if (STABLE_MINTS.has(s.outMint)) {
      side = 'SELL';
      baseSymbol = inSymbol;
      quoteSymbol = outSymbol;
      notionalUsd = s.outAmount;
      effectivePriceUsd = s.inAmount > 0 ? s.outAmount / s.inAmount : null;
      benchmarkPriceUsd = inBench.priceUsd;
      benchmarkSource = inBench.source;
    } else if (s.inMint === WSOL_MINT && inBench.priceUsd) {
      side = 'BUY';
      baseSymbol = outSymbol;
      quoteSymbol = inSymbol;
      notionalUsd = s.inAmount * inBench.priceUsd;
      effectivePriceUsd = s.outAmount > 0 ? notionalUsd / s.outAmount : null;
      benchmarkPriceUsd = outBench.priceUsd;
      benchmarkSource = outBench.source;
    } else if (s.outMint === WSOL_MINT && outBench.priceUsd) {
      side = 'SELL';
      baseSymbol = inSymbol;
      quoteSymbol = outSymbol;
      notionalUsd = s.outAmount * outBench.priceUsd;
      effectivePriceUsd = s.inAmount > 0 ? notionalUsd / s.inAmount : null;
      benchmarkPriceUsd = inBench.priceUsd;
      benchmarkSource = inBench.source;
    } else {
      const inUsd = inBench.priceUsd ? s.inAmount * inBench.priceUsd : null;
      const outUsd = outBench.priceUsd ? s.outAmount * outBench.priceUsd : null;
      notionalUsd = inUsd || outUsd || null;
      side = 'SELL';
      baseSymbol = inSymbol;
      quoteSymbol = outSymbol;
      effectivePriceUsd = outUsd && s.inAmount > 0 ? outUsd / s.inAmount : null;
      benchmarkPriceUsd = inBench.priceUsd;
      benchmarkSource = inBench.source;
    }

    let rawSlippageBps = null;
    if (effectivePriceUsd != null && benchmarkPriceUsd != null && benchmarkPriceUsd > 0) {
      // Positive bps = adverse slippage (paid more on BUY or received less on SELL); negative = price improvement
      rawSlippageBps =
        side === 'BUY'
          ? ((effectivePriceUsd - benchmarkPriceUsd) / benchmarkPriceUsd) * 10000
          : ((benchmarkPriceUsd - effectivePriceUsd) / benchmarkPriceUsd) * 10000;
    }

    const ageSeconds = s.blockTime ? Math.max(0, nowSec - s.blockTime) : null;
    const isHistoricalDrift =
      ageSeconds != null && ageSeconds > 7200 && rawSlippageBps != null && Math.abs(rawSlippageBps) > 300;
    const benchmarkFreshness =
      ageSeconds == null
        ? 'UNKNOWN_AGE'
        : ageSeconds <= 1800
          ? 'LIVE_CONTEMPORANEOUS'
          : ageSeconds <= 7200
            ? 'RECENT_2H'
            : isHistoricalDrift
              ? 'HISTORICAL_PRICE_DRIFT'
              : 'RECENT_24H';

    const slippageBps = isHistoricalDrift ? null : rawSlippageBps;
    const hiddenSlippageUsd =
      slippageBps != null && slippageBps > 0 && notionalUsd != null
        ? (notionalUsd * slippageBps) / 10000
        : 0;
    const txFeeUsd = solPriceUsd > 0 ? s.feeSol * solPriceUsd : CONFIG.defaultSolTxFeeUsd;
    const twapSavings = estimateTwapSavingsUsd(notionalUsd, slippageBps);

    return {
      signature: s.signature,
      blockTime: s.blockTime,
      blockTimeUtc: s.blockTimeUtc,
      ageSeconds,
      attributionMode: s.attributionMode,
      vaultAuthority: s.vaultAuthority,
      side,
      pair: `${baseSymbol}/${quoteSymbol}`,
      inMint: s.inMint,
      inSymbol,
      inAmount: roundNum(s.inAmount, 6),
      outMint: s.outMint,
      outSymbol,
      outAmount: roundNum(s.outAmount, 6),
      notionalUsd: roundNum(notionalUsd, 2),
      effectivePriceUsd: roundNum(effectivePriceUsd, 6),
      benchmarkPriceUsd: roundNum(benchmarkPriceUsd, 6),
      benchmarkSource,
      benchmarkFreshness,
      slippageBps: roundNum(slippageBps, 2),
      rawVsCurrentBps: roundNum(rawSlippageBps, 2),
      hiddenSlippageUsd: roundNum(hiddenSlippageUsd, 4),
      feeLamports: s.feeLamports,
      feeSol: roundNum(s.feeSol, 6),
      txFeeUsd: roundNum(txFeeUsd, 5),
      estimatedTwapSavingsUsd: roundNum(twapSavings, 4),
      solscanUrl: s.signature ? `https://solscan.io/tx/${s.signature}` : null
    };
  });

  const pricedSwaps = swaps.filter((s) => s.slippageBps != null && Number.isFinite(s.slippageBps));
  const totalVolumeUsd = swaps.reduce((acc, s) => acc + (s.notionalUsd || 0), 0);
  const totalHiddenSlippageUsd = swaps.reduce((acc, s) => acc + (s.hiddenSlippageUsd || 0), 0);
  const totalTxFeesUsd = swaps.reduce((acc, s) => acc + (s.txFeeUsd || 0), 0);
  const estimatedTwapSavingsUsd = swaps.reduce((acc, s) => acc + (s.estimatedTwapSavingsUsd || 0), 0);

  // Volume-weighted average slippage when volume is available; fallback to simple average
  let avgSlippageBps = null;
  if (pricedSwaps.length > 0) {
    const pricedVol = pricedSwaps.reduce((acc, s) => acc + (s.notionalUsd || 0), 0);
    if (pricedVol > 0) {
      avgSlippageBps =
        pricedSwaps.reduce((acc, s) => acc + s.slippageBps * (s.notionalUsd || 0), 0) / pricedVol;
    } else {
      avgSlippageBps = pricedSwaps.reduce((acc, s) => acc + s.slippageBps, 0) / pricedSwaps.length;
    }
  }
  const worstSlippageBps =
    pricedSwaps.length > 0 ? Math.max(...pricedSwaps.map((s) => s.slippageBps)) : null;

  return {
    generatedAt: new Date().toISOString(),
    address: cleanAddress,
    mode: 'solana_rpc_hybrid',
    presets: PRESET_WALLETS,
    summary: {
      signaturesScanned: allSigs.length,
      successfulSignatures: okSigs.length,
      swapsAnalyzed: swaps.length,
      pricedSwapsCount: pricedSwaps.length,
      totalVolumeUsd: roundNum(totalVolumeUsd, 2),
      totalHiddenSlippageUsd: roundNum(totalHiddenSlippageUsd, 4),
      totalTxFeesUsd: roundNum(totalTxFeesUsd, 5),
      avgSlippageBps: roundNum(avgSlippageBps, 2),
      worstSlippageBps: roundNum(worstSlippageBps, 2),
      estimatedTwapSavingsUsd: roundNum(estimatedTwapSavingsUsd, 4),
      executionGrade: computeExecutionGrade(avgSlippageBps, pricedSwaps.length)
    },
    pnl: {
      available: false,
      mode: cgWallet.mode,
      note: 'Historical realized wallet PnL auto-unlocks with a CoinGecko Analyst/Pro API key (/onchain/wallets/{address}/pnl); execution slippage audit runs 100% live via Solana Mainnet RPC + CoinGecko benchmarks.'
    },
    swaps,
    sources: {
      solanaRpc: sigRes.rpcUrl || CONFIG.solanaRpcUrl,
      coingeckoPrices: cgPricesRes?.meta?.endpoint || null,
      coingeckoOnchainTokens: onchainMultiRes?.meta?.endpoint || null,
      analystEndpoints: cgWallet.analystEndpoints,
      tier: cgWallet.tier
    },
    attribution: CONFIG.attribution
  };
}
