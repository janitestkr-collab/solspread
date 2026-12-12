import { CONFIG, findTokenBySymbolOrMint, resolveCoinGeckoTier, TOKEN_CATALOG } from '../config.mjs';
import {
  getCatalogMarkets,
  getOnchainPoolOhlcv,
  getOnchainTokenInfo,
  getOnchainTokenPools,
  getSimpleTokenPriceByMint
} from '../clients/coingecko.mjs';
import { runWithConcurrency, simulateRoundTripExecution } from '../clients/jupiter.mjs';
import { getSolanaSlot, getSplTokenSupply } from '../clients/solana-rpc.mjs';

export const DEFAULT_MATRIX_SIZES = [100, 1000, 10000, 50000];

export function roundNum(val, digits = 2) {
  if (val == null || !Number.isFinite(val)) return null;
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

export function normalizePoolsForMint(rawPayload, targetMint) {
  const data = Array.isArray(rawPayload?.data) ? rawPayload.data : [];
  const included = Array.isArray(rawPayload?.included) ? rawPayload.included : [];
  const dexNames = new Map();
  for (const item of included) {
    if (item?.type === 'dex' && item?.id) {
      dexNames.set(item.id, item?.attributes?.name || item.id);
    }
  }

  const targetId = `solana_${targetMint}`;
  const pools = [];
  for (const item of data) {
    const a = item?.attributes || {};
    const rel = item?.relationships || {};
    const baseId = rel?.base_token?.data?.id || '';
    const quoteId = rel?.quote_token?.data?.id || '';
    const dexId = rel?.dex?.data?.id || 'unknown';
    const isTargetBase = baseId === targetId;
    const isTargetQuote = quoteId === targetId;

    if (!isTargetBase && !isTargetQuote) continue;
    const spotPriceUsd = Number(isTargetBase ? a.base_token_price_usd : a.quote_token_price_usd);
    const reserveUsd = Number(a.reserve_in_usd || 0);
    const volume24hUsd = Number(a.volume_usd?.h24 || 0);
    const tx24h = a.transactions?.h24 || {};
    const buys24h = Number((isTargetBase ? tx24h.buys : tx24h.sells) || 0);
    const sells24h = Number((isTargetBase ? tx24h.sells : tx24h.buys) || 0);
    const priceChange24hPct = isTargetBase && a.price_change_percentage?.h24 != null ? Number(a.price_change_percentage.h24) : null;

    if (!Number.isFinite(spotPriceUsd) || spotPriceUsd <= 0) continue;

    pools.push({
      address: a.address || item.id?.replace(/^solana_/, ''),
      name: a.name || 'Unknown Pool',
      dexId,
      dexName: dexNames.get(dexId) || dexId,
      isTargetBase,
      spotPriceUsd,
      reserveUsd,
      volume24hUsd,
      buys24h,
      sells24h,
      priceChange24hPct,
      poolCreatedAt: a.pool_created_at || null
    });
  }

  pools.sort((x, y) => y.reserveUsd - x.reserveUsd);
  return pools;
}

export function computeHourlyVolatilityFromOhlcv(ohlcvRaw) {
  const list = ohlcvRaw?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list) || list.length < 3) {
    return { hourlyVolBps: null, annualizedVolPct: null, vwapUsd: null, candleCount: 0, candles: [] };
  }
  const candles = list
    .filter(row => Array.isArray(row) && Number.isSafeInteger(Number(row[0])) &&
      Number(row[0]) > 0 && Number(row[0]) < 8640000000000)
    .map(([ts, o, h, l, c, v]) => ({
      ts: Number(ts),
      iso: new Date(Number(ts) * 1000).toISOString(),
      open: Number(o),
      high: Number(h),
      low: Number(l),
      close: Number(c),
      volumeUsd: Number(v)
    }))
    .filter((c) => Number.isFinite(c.close) && c.close > 0)
    .sort((a, b) => a.ts - b.ts);

  // Deduplicate by timestamp
  const deduped = [];
  for (const c of candles) {
    if (!deduped.length || deduped[deduped.length - 1].ts !== c.ts) {
      deduped.push(c);
    }
  }

  const returns = [];
  let sumPxVol = 0;
  let sumVol = 0;
  for (let i = 0; i < deduped.length; i++) {
    const c = deduped[i];
    const typical = (c.high + c.low + c.close) / 3;
    if (Number.isFinite(c.volumeUsd) && c.volumeUsd > 0) {
      sumPxVol += typical * c.volumeUsd;
      sumVol += c.volumeUsd;
    }
    if (i > 0) {
      const prev = deduped[i - 1].close;
      if (prev > 0 && c.close > 0) {
        returns.push(Math.log(c.close / prev));
      }
    }
  }

  let hourlyVolBps = null;
  let annualizedVolPct = null;
  if (returns.length >= 2) {
    const mean = returns.reduce((acc, r) => acc + r, 0) / returns.length;
    const variance = returns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (returns.length - 1);
    const std = Math.sqrt(Math.max(0, variance));
    hourlyVolBps = std * 10000;
    annualizedVolPct = std * Math.sqrt(24 * 365) * 100;
  }

  const vwapUsd = sumVol > 0 ? sumPxVol / sumVol : null;
  return {
    hourlyVolBps,
    annualizedVolPct,
    vwapUsd,
    candleCount: deduped.length,
    candles: deduped
  };
}

export function evaluateTicketArbitrage({
  sim,
  cgPriceUsd,
  cexFeeBps = CONFIG.defaultCexFeeBps,
  solTxFeeUsd = CONFIG.defaultSolTxFeeUsd,
  hourlyVolBps = null
}) {
  const txFeeBps = sim.notionalUsd > 0 ? (solTxFeeUsd / sim.notionalUsd) * 10000 : 0;
  if (!sim.routable) {
    return {
      notionalUsd: sim.notionalUsd,
      routable: false,
      reason: sim.reason,
      effectiveBuyPriceUsd: null,
      effectiveSellPriceUsd: null,
      buyImpactBps: null,
      sellImpactBps: null,
      buyVsCgBps: null,
      sellVsCgBps: null,
      roundTripCostBps: null,
      netBuyDexSellCexBps: null,
      netBuyCexSellDexBps: null,
      bestNetArbBps: null,
      bestDirection: 'LIQUIDITY_EXHAUSTED',
      volAdjustedEdgeRatio: null,
      txFeeBps: roundNum(txFeeBps, 2),
      cexFeeBps,
      buyVenues: 'UNROUTABLE',
      sellVenues: 'UNROUTABLE',
      riskStatus: 'LIQUIDITY_EXHAUSTED',
      contextSlot: null
    };
  }

  const hasCg = Number.isFinite(cgPriceUsd) && cgPriceUsd > 0;
  const buyVsCgBps = hasCg && sim.effectiveBuyPriceUsd
    ? ((sim.effectiveBuyPriceUsd - cgPriceUsd) / cgPriceUsd) * 10000
    : null;
  const sellVsCgBps = hasCg && sim.effectiveSellPriceUsd
    ? ((sim.effectiveSellPriceUsd - cgPriceUsd) / cgPriceUsd) * 10000
    : null;

  // Direction A: Buy on Solana DEX at effectiveBuyPriceUsd, sell on CEX at cgPriceUsd * (1 - cexFee)
  const netBuyDexSellCexBps = hasCg && sim.effectiveBuyPriceUsd
    ? (((cgPriceUsd * (1 - cexFeeBps / 10000)) - sim.effectiveBuyPriceUsd) / sim.effectiveBuyPriceUsd) * 10000 - txFeeBps
    : null;

  // Direction B: Buy on CEX at cgPriceUsd * (1 + cexFee), sell on Solana DEX at effectiveSellPriceUsd
  const netBuyCexSellDexBps = hasCg && sim.effectiveSellPriceUsd
    ? ((sim.effectiveSellPriceUsd - (cgPriceUsd * (1 + cexFeeBps / 10000))) / (cgPriceUsd * (1 + cexFeeBps / 10000))) * 10000 - txFeeBps
    : null;

  let bestNetArbBps = null;
  let bestDirection = 'NO_CEX_REFERENCE';
  if (netBuyDexSellCexBps != null || netBuyCexSellDexBps != null) {
    const a = netBuyDexSellCexBps ?? -Infinity;
    const b = netBuyCexSellDexBps ?? -Infinity;
    if (a >= b) {
      bestNetArbBps = a;
      bestDirection = a > 0 ? 'BUY_DEX_SELL_CEX' : 'NO_NET_EDGE';
    } else {
      bestNetArbBps = b;
      bestDirection = b > 0 ? 'BUY_CEX_SELL_DEX' : 'NO_NET_EDGE';
    }
  }

  const volAdjustedEdgeRatio =
    bestNetArbBps != null && Number.isFinite(hourlyVolBps) && hourlyVolBps > 0
      ? bestNetArbBps / hourlyVolBps
      : null;

  const worstImpact = Math.max(Math.abs(sim.buyImpactBps || 0), Math.abs(sim.sellImpactBps || 0));
  let riskStatus = 'EXECUTABLE';
  if (!sim.sellRoutable) riskStatus = 'EXIT_UNROUTABLE';
  else if (worstImpact >= 200 || Math.abs(sim.roundTripCostBps || 0) >= 400) riskStatus = 'SEVERE_SLIPPAGE';
  else if (worstImpact >= 50 || Math.abs(sim.roundTripCostBps || 0) >= 120) riskStatus = 'ELEVATED_IMPACT';

  return {
    notionalUsd: sim.notionalUsd,
    routable: true,
    sellRoutable: sim.sellRoutable,
    tokensReceived: sim.tokensReceived,
    effectiveBuyPriceUsd: sim.effectiveBuyPriceUsd,
    effectiveSellPriceUsd: sim.effectiveSellPriceUsd,
    buyImpactBps: roundNum(sim.buyImpactBps, 2),
    sellImpactBps: roundNum(sim.sellImpactBps, 2),
    buyVsCgBps: roundNum(buyVsCgBps, 2),
    sellVsCgBps: roundNum(sellVsCgBps, 2),
    roundTripCostBps: roundNum(sim.roundTripCostBps, 2),
    netBuyDexSellCexBps: roundNum(netBuyDexSellCexBps, 2),
    netBuyCexSellDexBps: roundNum(netBuyCexSellDexBps, 2),
    bestNetArbBps: roundNum(bestNetArbBps, 2),
    bestDirection,
    volAdjustedEdgeRatio: roundNum(volAdjustedEdgeRatio, 3),
    txFeeBps: roundNum(txFeeBps, 2),
    cexFeeBps,
    buyVenues: sim.buyVenues,
    sellVenues: sim.sellVenues,
    riskStatus,
    contextSlot: sim.contextSlot
  };
}

export async function resolveTokenContext(tokenQuery) {
  const base = findTokenBySymbolOrMint(tokenQuery);
  if (!base) {
    throw new Error(`Unknown token symbol or invalid Solana SPL mint address: "${tokenQuery}"`);
  }

  let decimals = base.decimals;
  let symbol = base.symbol;
  let name = base.name;
  let onchainSupply = null;
  let rpcSlot = null;

  const [slotInfo, supplyInfo, poolsRes] = await Promise.all([
    getSolanaSlot(),
    getSplTokenSupply(base.mint),
    getOnchainTokenPools(base.mint, 1)
  ]);

  rpcSlot = slotInfo.ok ? slotInfo.slot : null;
  if (supplyInfo.ok) {
    if (decimals == null) decimals = supplyInfo.decimals;
    onchainSupply = supplyInfo.uiAmount;
  }

  if (base.isCustom) {
    try {
      const info = await getOnchainTokenInfo(base.mint);
      const attr = info?.data?.data?.attributes;
      if (attr) {
        if (attr.symbol) symbol = attr.symbol.toUpperCase();
        if (attr.name) name = attr.name;
        if (decimals == null && typeof attr.decimals === 'number') decimals = attr.decimals;
      }
    } catch {
      // Proceed with RPC decimals & mint label
    }
  }

  if (decimals == null) {
    throw new Error(`Could not resolve SPL decimals for mint ${base.mint}`);
  }

  // CoinGecko CEX / aggregate reference price
  let cgReference = null;
  let cgMeta = null;
  if (base.cgId) {
    try {
      const markets = await getCatalogMarkets();
      cgMeta = markets.meta;
      const row = Array.isArray(markets.data) ? markets.data.find((m) => m.id === base.cgId) : null;
      if (row) {
        cgReference = {
          priceUsd: Number(row.current_price),
          volume24hUsd: Number(row.total_volume || 0),
          marketCapUsd: Number(row.market_cap || 0),
          high24hUsd: row.high_24h != null ? Number(row.high_24h) : null,
          low24hUsd: row.low_24h != null ? Number(row.low_24h) : null,
          change1hPct: row.price_change_percentage_1h_in_currency != null ? Number(row.price_change_percentage_1h_in_currency) : null,
          change24hPct: row.price_change_percentage_24h != null ? Number(row.price_change_percentage_24h) : null,
          change7dPct: row.price_change_percentage_7d_in_currency != null ? Number(row.price_change_percentage_7d_in_currency) : null,
          lastUpdated: row.last_updated || markets.meta.fetchedAt
        };
      }
    } catch {
      // Fallback to contract lookup below
    }
  }

  if (!cgReference) {
    try {
      const contractRes = await getSimpleTokenPriceByMint(base.mint);
      cgMeta = contractRes.meta;
      const entry = contractRes.data?.[base.mint] || contractRes.data?.[base.mint.toLowerCase()];
      if (entry && Number.isFinite(Number(entry.usd))) {
        cgReference = {
          priceUsd: Number(entry.usd),
          volume24hUsd: Number(entry.usd_24h_vol || 0),
          marketCapUsd: null,
          high24hUsd: null,
          low24hUsd: null,
          change1hPct: null,
          change24hPct: entry.usd_24h_change != null ? Number(entry.usd_24h_change) : null,
          change7dPct: null,
          lastUpdated: entry.last_updated_at
            ? new Date(entry.last_updated_at * 1000).toISOString()
            : contractRes.meta.fetchedAt
        };
      }
    } catch {
      // Some brand-new long-tail mints are on CoinGecko Onchain before CoinGecko CEX listing
    }
  }

  const pools = normalizePoolsForMint(poolsRes.data, base.mint);
  const basePools = pools.filter((p) => p.isTargetBase);
  const scorePool = (p) => Math.sqrt(Math.max(1, p.reserveUsd) * Math.max(1, p.volume24hUsd));
  const primaryPool =
    (basePools.length ? [...basePools].sort((a, b) => scorePool(b) - scorePool(a))[0] : null) ||
    pools[0] ||
    null;

  return {
    token: {
      symbol,
      name,
      mint: base.mint,
      decimals,
      cgId: base.cgId,
      category: base.category,
      isCustom: Boolean(base.isCustom),
      onchainSupply
    },
    solana: {
      rpcSlot,
      rpcConnected: slotInfo.ok,
      rpcUrl: CONFIG.solanaRpcUrl
    },
    cgReference,
    pools,
    primaryPool,
    sources: {
      coingeckoRest: cgMeta?.endpoint || null,
      coingeckoOnchain: poolsRes.meta?.endpoint || null,
      tier: resolveCoinGeckoTier()
    }
  };
}

export async function analyzeSpreadMatrix({
  token = 'JUP',
  sizes = DEFAULT_MATRIX_SIZES,
  cexFeeBps = CONFIG.defaultCexFeeBps,
  solTxFeeUsd = CONFIG.defaultSolTxFeeUsd
} = {}) {
  const ctx = await resolveTokenContext(token);

  // Fetch 24h hourly OHLCV for primary pool to quantify volatility risk
  let volStats = { hourlyVolBps: null, annualizedVolPct: null, vwapUsd: null, candleCount: 0, candles: [] };
  let ohlcvEndpoint = null;
  if (ctx.primaryPool?.address) {
    try {
      const ohlcvRes = await getOnchainPoolOhlcv(ctx.primaryPool.address, {
        token: ctx.primaryPool.isTargetBase ? 'base' : 'quote',
        timeframe: 'hour',
        aggregate: 1,
        limit: 24
      });
      ohlcvEndpoint = ohlcvRes.meta?.endpoint || null;
      volStats = computeHourlyVolatilityFromOhlcv(ohlcvRes.data);
    } catch {
      // Leave volStats null cleanly
    }
  }

  const cgPriceUsd = ctx.cgReference?.priceUsd ?? null;
  const dexPoolsWithSpread = ctx.pools.slice(0, 10).map((p) => {
    const vsCgBps = cgPriceUsd ? ((p.spotPriceUsd - cgPriceUsd) / cgPriceUsd) * 10000 : null;
    return {
      ...p,
      vsCgBps: roundNum(vsCgBps, 2),
      buySellRatio: p.sells24h > 0 ? roundNum(p.buys24h / p.sells24h, 2) : p.buys24h > 0 ? 99 : null
    };
  });

  // Cross-DEX fragmentation across active pools (reserve >= $1k and 24h volume >= $500; fallback to top liquid pools)
  const activeLiquidPools = dexPoolsWithSpread.filter((p) => p.reserveUsd >= 1000 && p.volume24hUsd >= 500);
  const liquidPools = dexPoolsWithSpread.filter((p) => p.reserveUsd >= 10000);
  const fragSample =
    activeLiquidPools.length >= 2
      ? activeLiquidPools.slice(0, 6)
      : liquidPools.length >= 2
        ? liquidPools.slice(0, 6)
        : dexPoolsWithSpread.slice(0, 4);
  let crossDexFragmentationBps = null;
  let minPool = null;
  let maxPool = null;
  if (fragSample.length >= 2) {
    const sortedByPx = [...fragSample].sort((a, b) => a.spotPriceUsd - b.spotPriceUsd);
    minPool = sortedByPx[0];
    maxPool = sortedByPx[sortedByPx.length - 1];
    const medianPx = sortedByPx[Math.floor(sortedByPx.length / 2)].spotPriceUsd;
    crossDexFragmentationBps = roundNum(((maxPool.spotPriceUsd - minPool.spotPriceUsd) / medianPx) * 10000, 2);
  }

  const totalTopReserveUsd = ctx.pools.slice(0, 10).reduce((s, p) => s + p.reserveUsd, 0);
  const totalTopVolume24hUsd = ctx.pools.slice(0, 10).reduce((s, p) => s + p.volume24hUsd, 0);

  // Live Jupiter execution matrix across ticket sizes
  const simulations = await runWithConcurrency(sizes, 2, (notionalUsd) =>
    simulateRoundTripExecution({
      mint: ctx.token.mint,
      decimals: ctx.token.decimals,
      notionalUsd
    })
  );

  const executionMatrix = simulations.map((sim) =>
    evaluateTicketArbitrage({
      sim,
      cgPriceUsd,
      cexFeeBps,
      solTxFeeUsd,
      hourlyVolBps: volStats.hourlyVolBps
    })
  );

  // Risk summary flags
  const riskFlags = [];
  if (!cgPriceUsd) riskFlags.push({ severity: 'WARN', code: 'NO_CEX_PRICE', message: 'Token not listed on CoinGecko aggregate CEX feed; DEX-only microstructure shown.' });
  if (totalTopReserveUsd < 100000) riskFlags.push({ severity: 'HIGH', code: 'THIN_DEX_DEPTH', message: `Combined top-10 Solana DEX reserves are only $${Math.round(totalTopReserveUsd).toLocaleString()}.` });
  if (crossDexFragmentationBps != null && crossDexFragmentationBps > 50) {
    riskFlags.push({ severity: 'WARN', code: 'POOL_FRAGMENTATION', message: `Cross-DEX spot prices diverge by ${crossDexFragmentationBps} bps across active Solana pools.` });
  }
  const exhausted = executionMatrix.filter((r) => !r.routable);
  if (exhausted.length > 0) {
    riskFlags.push({ severity: 'HIGH', code: 'LIQUIDITY_CLIFF', message: `Jupiter found no route at $${exhausted[0].notionalUsd.toLocaleString()}+ notional (liquidity exhausted).` });
  }
  const severe = executionMatrix.find((r) => r.riskStatus === 'SEVERE_SLIPPAGE');
  if (severe) {
    riskFlags.push({ severity: 'HIGH', code: 'SEVERE_SLIPPAGE', message: `Slippage exceeds 200 bps starting at $${severe.notionalUsd.toLocaleString()} notional.` });
  }
  if (volStats.annualizedVolPct != null && volStats.annualizedVolPct > 120) {
    riskFlags.push({ severity: 'WARN', code: 'HIGH_REALIZED_VOL', message: `24h annualized volatility is ${roundNum(volStats.annualizedVolPct, 1)}% — inventory risk can overwhelm thin spreads.` });
  }

  const bestRow = executionMatrix
    .filter((r) => r.routable && r.bestNetArbBps != null)
    .sort((a, b) => b.bestNetArbBps - a.bestNetArbBps)[0] || null;

  return {
    generatedAt: new Date().toISOString(),
    token: ctx.token,
    solana: ctx.solana,
    feeAssumptions: {
      cexFeeBps,
      solTxFeeUsd,
      slippageGuardBps: 50
    },
    cgReference: ctx.cgReference,
    primaryPool: ctx.primaryPool,
    volatility24h: {
      hourlyVolBps: roundNum(volStats.hourlyVolBps, 2),
      annualizedVolPct: roundNum(volStats.annualizedVolPct, 2),
      vwapUsd: volStats.vwapUsd,
      spotVsVwapBps:
        ctx.primaryPool?.spotPriceUsd && volStats.vwapUsd
          ? roundNum(((ctx.primaryPool.spotPriceUsd - volStats.vwapUsd) / volStats.vwapUsd) * 10000, 2)
          : null,
      candleCount: volStats.candleCount
    },
    dexSummary: {
      poolCount: ctx.pools.length,
      totalTopReserveUsd: roundNum(totalTopReserveUsd, 2),
      totalTopVolume24hUsd: roundNum(totalTopVolume24hUsd, 2),
      crossDexFragmentationBps,
      cheapestPool: minPool ? { dexName: minPool.dexName, name: minPool.name, spotPriceUsd: minPool.spotPriceUsd } : null,
      richestPool: maxPool ? { dexName: maxPool.dexName, name: maxPool.name, spotPriceUsd: maxPool.spotPriceUsd } : null,
      depthGuardrail2PctUsd: roundNum(totalTopReserveUsd * 0.02, 2)
    },
    dexPools: dexPoolsWithSpread,
    executionMatrix,
    headline: {
      bestExecutableRow: bestRow,
      hasPositiveNetArb: Boolean(bestRow && bestRow.bestNetArbBps > 0),
      riskLevel: riskFlags.some((f) => f.severity === 'HIGH')
        ? 'HIGH'
        : riskFlags.some((f) => f.severity === 'WARN')
          ? 'ELEVATED'
          : 'CONTROLLED'
    },
    riskFlags,
    sources: {
      ...ctx.sources,
      ohlcvEndpoint,
      jupiterEndpoint: CONFIG.jupiterQuoteUrl
    },
    attribution: CONFIG.attribution
  };
}

export function getCatalogSummary() {
  return TOKEN_CATALOG.map((t) => ({ ...t }));
}
