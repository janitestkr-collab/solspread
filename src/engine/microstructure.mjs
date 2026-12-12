import { CONFIG, resolveCoinGeckoTier, TOKEN_CATALOG } from '../config.mjs';
import {
  getCatalogMarkets,
  getOnchainMegafilterPools,
  getOnchainPoolOhlcv,
  getOnchainPoolTrades,
  tradeSide,
  getOnchainTokensMulti,
  getOnchainTokenTopTraders,
  getSimpleTokenPriceByMint
} from '../clients/coingecko.mjs';
import { runWithConcurrency, simulateRoundTripExecution } from '../clients/jupiter.mjs';
import { computeHourlyVolatilityFromOhlcv, resolveTokenContext, roundNum } from './spread-matrix.mjs';
import { scanRwaOpportunities } from './rwa-scanner.mjs';
import { scanPerpBasisCarry } from './perp-basis.mjs';

export function computeOrderFlowImbalance(tradesPayload, isTargetBase = true) {
  const rows = Array.isArray(tradesPayload?.data) ? tradesPayload.data : [];
  let buyVolumeUsd = 0;
  let sellVolumeUsd = 0;
  let buyCount = 0;
  let sellCount = 0;
  let largestTradeUsd = 0;
  const recentTrades = [];

  for (const item of rows) {
    const a = item?.attributes || {};
    const vol = Number(a.volume_in_usd || 0);
    if (!Number.isFinite(vol) || vol <= 0) continue;
    const kind = tradeSide(a.kind, isTargetBase);
    if (!kind) continue;
    if (kind === 'buy') {
      buyVolumeUsd += vol;
      buyCount += 1;
    } else {
      sellVolumeUsd += vol;
      sellCount += 1;
    }
    if (vol > largestTradeUsd) largestTradeUsd = vol;
    if (recentTrades.length < 12) {
      recentTrades.push({
        timestamp: a.block_timestamp || null,
        kind,
        volumeUsd: roundNum(vol, 2),
        priceUsd: kind === 'buy' ? Number(a.price_to_in_usd || 0) : Number(a.price_from_in_usd || 0),
        txHash: a.tx_hash || null
      });
    }
  }

  const totalVolumeUsd = buyVolumeUsd + sellVolumeUsd;
  const ofi = totalVolumeUsd > 0 ? (buyVolumeUsd - sellVolumeUsd) / totalVolumeUsd : 0;
  let regime = 'BALANCED';
  if (ofi >= 0.25) regime = 'STRONG_BUY_PRESSURE';
  else if (ofi >= 0.08) regime = 'MILD_BUY_PRESSURE';
  else if (ofi <= -0.25) regime = 'STRONG_SELL_PRESSURE';
  else if (ofi <= -0.08) regime = 'MILD_SELL_PRESSURE';

  return {
    sampleCount: buyCount + sellCount,
    buyCount,
    sellCount,
    buyVolumeUsd: roundNum(buyVolumeUsd, 2),
    sellVolumeUsd: roundNum(sellVolumeUsd, 2),
    totalVolumeUsd: roundNum(totalVolumeUsd, 2),
    largestTradeUsd: roundNum(largestTradeUsd, 2),
    ofi: roundNum(ofi, 4),
    ofiPct: roundNum(ofi * 100, 2),
    regime,
    recentTrades
  };
}

export async function analyzeMicrostructure({ token = 'JUP', poolAddress = null } = {}) {
  const ctx = await resolveTokenContext(token);
  const chosenPool =
    (poolAddress ? ctx.pools.find((p) => p.address === poolAddress) : null) ||
    ctx.primaryPool;

  if (!chosenPool) {
    throw new Error(`No active Solana DEX pools found on CoinGecko Onchain for ${ctx.token.symbol}`);
  }

  const [ohlcvRes, tradesRes, topTradersRes] = await Promise.all([
    getOnchainPoolOhlcv(chosenPool.address, { token: chosenPool.isTargetBase ? 'base' : 'quote', timeframe: 'hour', aggregate: 1, limit: 24 }),
    getOnchainPoolTrades(chosenPool.address, 10),
    getOnchainTokenTopTraders(ctx.token.mint, chosenPool.address, chosenPool.isTargetBase).catch(() => ({
      traders: [],
      meta: null
    }))
  ]);

  const vol = computeHourlyVolatilityFromOhlcv(ohlcvRes.data);
  const flow = computeOrderFlowImbalance(tradesRes.data, chosenPool.isTargetBase);
  const spotUsd = chosenPool.spotPriceUsd;
  const vwapDivergenceBps =
    vol.vwapUsd && spotUsd ? ((spotUsd - vol.vwapUsd) / vol.vwapUsd) * 10000 : null;

  // Momentum from first to last candle in 24h window
  const firstClose = vol.candles[0]?.close ?? null;
  const lastClose = vol.candles[vol.candles.length - 1]?.close ?? null;
  const momentum24hPct = firstClose && lastClose ? ((lastClose - firstClose) / firstClose) * 100 : null;

  return {
    generatedAt: new Date().toISOString(),
    token: ctx.token,
    solana: ctx.solana,
    pool: chosenPool,
    cgReference: ctx.cgReference,
    metrics: {
      spotPriceUsd: spotUsd,
      vwap24hUsd: vol.vwapUsd,
      vwapDivergenceBps: roundNum(vwapDivergenceBps, 2),
      hourlyVolBps: roundNum(vol.hourlyVolBps, 2),
      annualizedVolPct: roundNum(vol.annualizedVolPct, 2),
      momentum24hPct: roundNum(momentum24hPct, 2),
      candleCount: vol.candleCount,
      firstCandleUtc: vol.candles[0]?.iso || null,
      lastCandleUtc: vol.candles[vol.candles.length - 1]?.iso || null
    },
    orderFlow: flow,
    topTraders: topTradersRes?.traders || [],
    topTradersMeta: topTradersRes?.meta || null,
    candles: vol.candles,
    sources: {
      ...ctx.sources,
      ohlcvEndpoint: ohlcvRes.meta?.endpoint || null,
      tradesEndpoint: tradesRes.meta?.endpoint || null,
      topTradersEndpoint: topTradersRes?.meta?.endpoint || null
    },
    attribution: CONFIG.attribution
  };
}

/**
 * Engine D — Dynamic Multi-Vertical Dislocation Radar.
 * Eliminates the old 11/11 NO_NET_EDGE liquid-token trap by unifying LIVE opportunities across:
 *   1) Engine A: Tokenized Stocks / RWA Off-Hours & Weekend Spreads (`scanRwaOpportunities`)
 *   2) Engine B: Perpetual Funding vs Solana Spot Basis Carry (`scanPerpBasisCarry`)
 *   3) Engine D: Dynamic Megafilter / Trending Long-Tail Solana Pools (`getOnchainMegafilterPools`)
 *   4) Enriched Liquid Catalog Benchmark Leaderboard (`TOKEN_CATALOG` + live Jupiter quotes)
 */
export async function scanDislocationsLeaderboard({
  notionalUsd = 1000,
  cexFeeBps = CONFIG.defaultCexFeeBps
} = {}) {
  const safeNotional = Math.max(10, Number(notionalUsd) || 1000);
  const safeCexFeeBps = Math.max(0, Number(cexFeeBps) ?? CONFIG.defaultCexFeeBps);

  const [megafilterOutcome, marketsOutcome, rwaOutcome, perpOutcome] = await Promise.allSettled([
    getOnchainMegafilterPools({ minReserveUsd: 25000, minVolume24hUsd: 25000, page: 1 }),
    getCatalogMarkets(),
    scanRwaOpportunities({ notionalUsd: safeNotional, issuerFeeBps: safeCexFeeBps }),
    scanPerpBasisCarry({ notionalUsd: safeNotional })
  ]);

  const megafilterRes = megafilterOutcome.status === 'fulfilled' ? megafilterOutcome.value : null;
  const marketsRes = marketsOutcome.status === 'fulfilled' ? marketsOutcome.value : null;
  const rwaRes = rwaOutcome.status === 'fulfilled' ? rwaOutcome.value : null;
  const perpRes = perpOutcome.status === 'fulfilled' ? perpOutcome.value : null;

  const rawPools = megafilterRes?.pools?.length
    ? megafilterRes.pools
    : megafilterRes?.allPools || [];

  const trendingPools = rawPools.slice(0, 14).map((p) => {
    const flags = [];
    if (p.reserveUsd < 50000) flags.push('THIN_LIQUIDITY');
    if (Math.abs(p.change24hPct || 0) > 25) flags.push('EXTREME_VOL');
    if (p.volume24hUsd > p.reserveUsd * 5 && p.reserveUsd > 0) flags.push('HIGH_TURNOVER');
    if (Math.abs(p.txOfiPct || 0) >= 20) flags.push('IMBALANCED_FLOW');
    return {
      poolAddress: p.poolAddress,
      poolName: p.poolName,
      dexName: p.dexName,
      baseSymbol: p.baseSymbol,
      baseMint: p.baseMint,
      quoteSymbol: p.quoteSymbol || '',
      spotPriceUsd: p.spotPriceUsd,
      reserveUsd: roundNum(p.reserveUsd, 2),
      volume24hUsd: roundNum(p.volume24hUsd, 2),
      turnoverRatio: p.reserveUsd > 0 ? roundNum(p.volume24hUsd / p.reserveUsd, 2) : null,
      change1hPct: roundNum(p.change1hPct, 2),
      change24hPct: roundNum(p.change24hPct, 2),
      buys24h: p.buys24h,
      sells24h: p.sells24h,
      txOfiPct: roundNum(p.txOfiPct, 1),
      discoverySource: p.discoverySource || megafilterRes?.meta?.mode || 'megafilter',
      riskFlags: flags
    };
  });

  // Batch-check CoinGecko prices for discovered long-tail mints (Pro uses simple/token_price; Public uses Onchain tokens/multi to avoid 1-mint HTTP 400 cap)
  const uniqueTrendingMints = [...new Set(trendingPools.map((p) => p.baseMint).filter(Boolean))].slice(0, 12);
  let trendingCgPrices = {};
  if (uniqueTrendingMints.length > 0) {
    try {
      if (resolveCoinGeckoTier().hasKey || uniqueTrendingMints.length === 1) {
        const res = await getSimpleTokenPriceByMint(uniqueTrendingMints.join(','));
        trendingCgPrices = res.data || {};
      } else {
        const res = await getOnchainTokensMulti(uniqueTrendingMints);
        for (const item of res?.data?.data || []) {
          const a = item?.attributes || {};
          const addr = a.address || item?.id?.replace(/^solana_/, '');
          const px = Number(a.price_usd);
          if (addr && Number.isFinite(px) && px > 0) {
            trendingCgPrices[addr] = { usd: px };
          }
        }
      }
    } catch {
      trendingCgPrices = {};
    }
  }

  for (const tp of trendingPools) {
    const cg = trendingCgPrices[tp.baseMint] || trendingCgPrices[tp.baseMint.toLowerCase()];
    if (cg?.usd && tp.spotPriceUsd > 0) {
      tp.cgPriceUsd = Number(cg.usd);
      tp.spotVsCgBps = roundNum(((tp.spotPriceUsd - tp.cgPriceUsd) / tp.cgPriceUsd) * 10000, 2);
      if (Math.abs(tp.spotVsCgBps) >= 150) tp.riskFlags.push('CEX_DEX_DISLOCATION');
      else if (Math.abs(tp.spotVsCgBps) >= 40) tp.riskFlags.push('SPREAD_WATCH');
    } else {
      tp.cgPriceUsd = null;
      tp.spotVsCgBps = null;
    }
  }

  // Enriched Liquid Catalog Leaderboard via live Jupiter quotes
  const marketById = new Map((Array.isArray(marketsRes?.data) ? marketsRes.data : []).map((m) => [m.id, m]));
  const candidates = TOKEN_CATALOG.filter((t) => marketById.has(t.cgId));
  const txFeeBps = (CONFIG.defaultSolTxFeeUsd / safeNotional) * 10000;

  const leaderboard = await runWithConcurrency(candidates, 3, async (tok) => {
    const m = marketById.get(tok.cgId);
    const cgPriceUsd = Number(m.current_price);
    const sim = await simulateRoundTripExecution({
      mint: tok.mint,
      decimals: tok.decimals,
      notionalUsd: safeNotional
    });

    if (!sim.routable) {
      return {
        symbol: tok.symbol,
        name: tok.name,
        mint: tok.mint,
        category: tok.category,
        cgPriceUsd,
        change24hPct: roundNum(Number(m.price_change_percentage_24h || 0), 2),
        volume24hUsd: roundNum(Number(m.total_volume || 0), 0),
        routable: false,
        effectiveBuyPriceUsd: null,
        effectiveSellPriceUsd: null,
        rawDislocationBps: null,
        buyImpactBps: null,
        roundTripCostBps: null,
        bestNetArbBps: null,
        direction: 'UNROUTABLE',
        venues: 'UNROUTABLE',
        riskBadge: 'LIQUIDITY_EXHAUSTED'
      };
    }

    const buyVsCgBps = ((sim.effectiveBuyPriceUsd - cgPriceUsd) / cgPriceUsd) * 10000;
    const sellVsCgBps = sim.effectiveSellPriceUsd
      ? ((sim.effectiveSellPriceUsd - cgPriceUsd) / cgPriceUsd) * 10000
      : null;

    const netBuyDexSellCexBps =
      (((cgPriceUsd * (1 - safeCexFeeBps / 10000)) - sim.effectiveBuyPriceUsd) / sim.effectiveBuyPriceUsd) * 10000 -
      txFeeBps;
    const netBuyCexSellDexBps = sim.effectiveSellPriceUsd
      ? ((sim.effectiveSellPriceUsd - (cgPriceUsd * (1 + safeCexFeeBps / 10000))) /
          (cgPriceUsd * (1 + safeCexFeeBps / 10000))) *
          10000 -
        txFeeBps
      : -Infinity;

    const bestNetArbBps = Math.max(netBuyDexSellCexBps, netBuyCexSellDexBps);
    const direction =
      bestNetArbBps <= 0
        ? 'NO_NET_EDGE'
        : netBuyDexSellCexBps >= netBuyCexSellDexBps
          ? 'BUY_DEX_SELL_CEX'
          : 'BUY_CEX_SELL_DEX';

    const rawDislocationBps = Math.max(Math.abs(buyVsCgBps), Math.abs(sellVsCgBps ?? 0));
    const riskBadge =
      Math.abs(sim.buyImpactBps || 0) >= 200
        ? 'SEVERE_SLIPPAGE'
        : Math.abs(sim.buyImpactBps || 0) >= 50
          ? 'ELEVATED_IMPACT'
          : bestNetArbBps > 0
            ? 'NET_POSITIVE'
            : 'TIGHT_EFFICIENT';

    return {
      symbol: tok.symbol,
      name: tok.name,
      mint: tok.mint,
      category: tok.category,
      cgPriceUsd,
      change24hPct: roundNum(Number(m.price_change_percentage_24h || 0), 2),
      volume24hUsd: roundNum(Number(m.total_volume || 0), 0),
      routable: true,
      effectiveBuyPriceUsd: sim.effectiveBuyPriceUsd,
      effectiveSellPriceUsd: sim.effectiveSellPriceUsd,
      rawDislocationBps: roundNum(rawDislocationBps, 2),
      buyVsCgBps: roundNum(buyVsCgBps, 2),
      sellVsCgBps: roundNum(sellVsCgBps, 2),
      buyImpactBps: roundNum(sim.buyImpactBps, 2),
      roundTripCostBps: roundNum(sim.roundTripCostBps, 2),
      bestNetArbBps: roundNum(bestNetArbBps, 2),
      direction,
      venues: sim.buyVenues,
      riskBadge
    };
  });

  leaderboard.sort((a, b) => (b.bestNetArbBps ?? -99999) - (a.bestNetArbBps ?? -99999));

  // Build Unified Multi-Vertical Opportunities Radar
  const opportunities = [];

  // Vertical 1: Tokenized Stocks / RWA Off-Hours & Parity Spreads
  for (const r of rwaRes?.items || []) {
    if (!r.routable) continue;
    const isActionable = (r.netArbBps != null && r.netArbBps > 0) || r.signal === 'OFF_HOURS_SPREAD';
    if (!isActionable && Math.abs(r.headlinePremiumBps || 0) < 10) continue;
    const score =
      r.netArbBps != null && r.netArbBps > 0
        ? 1000 + r.netArbBps * 2
        : 200 + Math.abs(r.headlinePremiumBps || 0);
    opportunities.push({
      id: `rwa:${r.symbol}`,
      vertical: 'RWA_SPREAD',
      verticalLabel: 'Tokenized Equity RWA',
      symbol: r.symbol,
      name: r.name,
      mint: r.mint,
      headlineMetricLabel: r.netArbBps != null && r.netArbBps > 0 ? 'Net Arb Edge' : 'DEX vs Ref Basis',
      headlineMetricValue:
        r.netArbBps != null && r.netArbBps > 0
          ? `+${r.netArbBps} bps ($${r.executableEdgeUsd})`
          : `${r.headlinePremiumBps > 0 ? '+' : ''}${r.headlinePremiumBps} bps`,
      edgeBps: r.netArbBps,
      netAprPct: null,
      actionable: r.netArbBps != null && r.netArbBps > 0,
      signal: r.signal,
      direction: r.bestDirection,
      notionalUsd: safeNotional,
      venues: r.venues,
      liquidityUsd: r.marketCapUsd,
      volume24hUsd: r.volume24hUsd,
      detailNote: `${r.underlyingTicker} ref $${r.referencePriceUsd} vs Solana DEX mid $${r.dexMidPriceUsd} (${rwaRes.session?.code})`,
      _score: score
    });
  }

  // Vertical 2: Perpetual Funding vs Solana Spot Basis Carry
  for (const p of perpRes?.pairs || []) {
    const bestVenue = p.bestCarryVenue || null;
    const effectiveNetApr = Math.max(
      p.carry?.netCarryAprPct ?? -9999,
      bestVenue?.netCarryAprPct ?? -9999
    );
    const hasPositiveCarry = effectiveNetApr > 0;
    const hasReverseCarry = (p.carry?.reverseNetCarryAprPct ?? 0) >= 8;
    const hasVenueArb = (p.crossVenueFundingSpreadAprPct ?? 0) >= 10;
    if (!hasPositiveCarry && !hasReverseCarry && !hasVenueArb) continue;

    const activeVenueName =
      bestVenue && (bestVenue.netCarryAprPct ?? -9999) > (p.carry?.netCarryAprPct ?? -9999)
        ? bestVenue.exchangeName
        : p.primaryVenue?.exchangeName;
    const activeBreakEven =
      bestVenue && (bestVenue.netCarryAprPct ?? -9999) > (p.carry?.netCarryAprPct ?? -9999)
        ? bestVenue.breakEvenDays
        : p.carry?.breakEvenDays;

    const score = hasPositiveCarry
      ? 800 + effectiveNetApr * 10
      : 350 + Math.max(p.carry?.reverseNetCarryAprPct || 0, p.crossVenueFundingSpreadAprPct || 0) * 5;

    opportunities.push({
      id: `perp:${p.symbol}`,
      vertical: 'PERP_CARRY',
      verticalLabel: 'Perp Funding Carry',
      symbol: p.symbol,
      name: p.name,
      mint: p.mint,
      headlineMetricLabel: hasPositiveCarry ? 'Net Carry APR' : 'Reverse / Cross-Venue APR',
      headlineMetricValue: hasPositiveCarry
        ? `+${roundNum(effectiveNetApr, 2)}% APR`
        : hasReverseCarry
          ? `${roundNum(p.carry.reverseNetCarryAprPct, 2)}% Rev APR`
          : `${p.crossVenueFundingSpreadAprPct}% Venue Spread`,
      edgeBps: p.carry?.dailyFundingBps ?? null,
      netAprPct: hasPositiveCarry ? roundNum(effectiveNetApr, 2) : roundNum(p.carry?.reverseNetCarryAprPct, 2),
      actionable: hasPositiveCarry,
      signal: hasPositiveCarry ? 'POSITIVE_CARRY' : p.carry?.signal || 'CROSS_VENUE_FUNDING',
      direction: hasPositiveCarry ? 'SHORT_PERP_LONG_SPOT' : p.carry?.direction || 'NEGATIVE_FUNDING',
      notionalUsd: safeNotional,
      venues: `${activeVenueName} + ${p.spotExecution?.venues || 'Jupiter Spot'}`,
      liquidityUsd: p.totalOpenInterestUsd,
      volume24hUsd: p.totalVolume24hUsd,
      detailNote: hasPositiveCarry
        ? `Break-even ${activeBreakEven ?? '—'}d after ${p.carry?.spotRoundTripBps ?? 0} bps Solana spot friction (OI $${Math.round((p.totalOpenInterestUsd || 0) / 1e6)}M)`
        : `Cross-venue funding spread ${p.crossVenueFundingSpreadAprPct}% APR across ${p.venueCount} perp exchanges`,
      _score: score
    });
  }

  // Vertical 3: Dynamic Long-Tail Pool Dislocations (Megafilter / Trending Pools)
  for (const tp of trendingPools) {
    const absSpread = Math.abs(tp.spotVsCgBps || 0);
    const hasDislocation = tp.spotVsCgBps != null && absSpread >= 35;
    const hasHighTurnoverFlow = (tp.turnoverRatio || 0) >= 3 && Math.abs(tp.txOfiPct || 0) >= 15;
    if (!hasDislocation && !hasHighTurnoverFlow) continue;

    const score = hasDislocation
      ? 600 + Math.min(absSpread, 500)
      : 150 + Math.min((tp.turnoverRatio || 0) * 10, 120);

    opportunities.push({
      id: `pool:${tp.poolAddress}`,
      vertical: 'LONG_TAIL_DISLOCATION',
      verticalLabel: 'Long-Tail Pool Radar',
      symbol: tp.baseSymbol,
      name: tp.poolName,
      mint: tp.baseMint,
      poolAddress: tp.poolAddress,
      headlineMetricLabel: hasDislocation ? 'DEX vs CEX Spread' : '24h Turnover / OFI',
      headlineMetricValue: hasDislocation
        ? `${tp.spotVsCgBps > 0 ? '+' : ''}${tp.spotVsCgBps} bps`
        : `${tp.turnoverRatio}x vol/TVL (${tp.txOfiPct > 0 ? '+' : ''}${tp.txOfiPct}% OFI)`,
      edgeBps: tp.spotVsCgBps,
      netAprPct: null,
      actionable: hasDislocation && absSpread >= 60 && tp.reserveUsd >= 50000,
      signal: hasDislocation
        ? tp.spotVsCgBps > 0
          ? 'DEX_PREMIUM_DISLOCATION'
          : 'DEX_DISCOUNT_DISLOCATION'
        : 'HIGH_TURNOVER_IMBALANCE',
      direction:
        tp.spotVsCgBps != null
          ? tp.spotVsCgBps > 0
            ? 'SELL_DEX_PREMIUM'
            : 'BUY_DEX_DISCOUNT'
          : tp.txOfiPct >= 0
            ? 'BUY_FLOW_MOMENTUM'
            : 'SELL_FLOW_PRESSURE',
      notionalUsd: safeNotional,
      venues: tp.dexName,
      liquidityUsd: tp.reserveUsd,
      volume24hUsd: tp.volume24hUsd,
      detailNote: hasDislocation
        ? `${tp.dexName} spot $${roundNum(tp.spotPriceUsd, 6)} vs CoinGecko $${roundNum(tp.cgPriceUsd, 6)} (TVL $${Math.round(tp.reserveUsd).toLocaleString()})`
        : `${tp.dexName} 24h vol $${Math.round(tp.volume24hUsd).toLocaleString()} on $${Math.round(tp.reserveUsd).toLocaleString()} TVL`,
      _score: score
    });
  }

  // Vertical 4: Any net-positive CEX/DEX Arb from curated catalog
  for (const row of leaderboard) {
    if (row.routable && row.bestNetArbBps != null && row.bestNetArbBps > 0) {
      opportunities.push({
        id: `arb:${row.symbol}`,
        vertical: 'CEX_DEX_ARB',
        verticalLabel: 'Liquid CEX-DEX Arb',
        symbol: row.symbol,
        name: row.name,
        mint: row.mint,
        headlineMetricLabel: 'Net Executable Arb',
        headlineMetricValue: `+${row.bestNetArbBps} bps`,
        edgeBps: row.bestNetArbBps,
        netAprPct: null,
        actionable: true,
        signal: 'NET_POSITIVE',
        direction: row.direction,
        notionalUsd: safeNotional,
        venues: row.venues,
        liquidityUsd: null,
        volume24hUsd: row.volume24hUsd,
        detailNote: `CoinGecko $${row.cgPriceUsd} vs live Jupiter quote (${row.venues})`,
        _score: 950 + row.bestNetArbBps * 2
      });
    }
  }

  opportunities.sort((a, b) => b._score - a._score);
  const cleanOpportunities = opportunities.map(({ _score, ...rest }) => rest);

  const actionableList = cleanOpportunities.filter((o) => o.actionable);
  const rwaActionableCount = actionableList.filter((o) => o.vertical === 'RWA_SPREAD').length;
  const perpCarryActionableCount = actionableList.filter((o) => o.vertical === 'PERP_CARRY').length;
  const longTailDislocationCount = cleanOpportunities.filter((o) => o.vertical === 'LONG_TAIL_DISLOCATION').length;

  return {
    generatedAt: new Date().toISOString(),
    notionalUsd: safeNotional,
    cexFeeBps: safeCexFeeBps,
    radarSummary: {
      totalOpportunities: cleanOpportunities.length,
      actionableCount: actionableList.length,
      rwaActionableCount,
      perpCarryActionableCount,
      longTailDislocationCount,
      rwaSession: rwaRes?.session || null,
      topOpportunity: cleanOpportunities[0] || null
    },
    opportunities: cleanOpportunities,
    rwaSummary: rwaRes?.summary || null,
    perpSummary: perpRes?.summary || null,
    megafilterMeta: megafilterRes?.meta || null,
    leaderboard,
    trendingPools,
    sources: {
      coingeckoMarkets: marketsRes?.meta?.endpoint || null,
      coingeckoMegafilter: megafilterRes?.meta?.endpoint || null,
      coingeckoTrendingPools: megafilterRes?.meta?.trendingEndpoint || megafilterRes?.meta?.endpoint || null,
      coingeckoRwa: rwaRes?.sources?.coingeckoRwa || null,
      coingeckoDerivatives: perpRes?.sources?.coingeckoDerivativesList || null,
      jupiterEndpoint: CONFIG.jupiterQuoteUrl
    },
    attribution: CONFIG.attribution
  };
}
