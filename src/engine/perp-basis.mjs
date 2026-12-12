import { CONFIG, TOKEN_CATALOG } from '../config.mjs';
import { getDerivativesMarkets } from '../clients/coingecko.mjs';
import { runWithConcurrency, simulateRoundTripExecution } from '../clients/jupiter.mjs';
import { roundNum } from './spread-matrix.mjs';

const EXCHANGE_FUNDING_INTERVAL_HOURS = {
  binance_futures: 8,
  bybit: 8,
  hyperliquid: 1
};

const EXCHANGE_DISPLAY_NAMES = {
  binance_futures: 'Binance Futures',
  bybit: 'Bybit Perps',
  hyperliquid: 'Hyperliquid'
};

/**
 * Pure deterministic cash-and-carry funding math (unit-testable).
 * CoinGecko `funding_rate` is a percentage per funding interval:
 *   e.g. Binance/Bybit 0.005 = 0.005% = 0.5 bps per 8h (3x/day = 5.475% APR)
 *   e.g. Hyperliquid  0.001 = 0.001% = 0.1 bps per 1h (24x/day = 8.76% APR)
 */
export function computePerpCarryMetrics({
  fundingRatePct,
  fundingIntervalHours = 8,
  indexBasisPct = 0,
  spotRoundTripBps = 0,
  perpFeeBps = 5,
  holdDays = 30
}) {
  const interval = Number(fundingIntervalHours) > 0 ? Number(fundingIntervalHours) : 8;
  const periodsPerDay = 24 / interval;
  const ratePct = Number.isFinite(Number(fundingRatePct)) ? Number(fundingRatePct) : 0;
  const basisPct = Number.isFinite(Number(indexBasisPct)) ? Number(indexBasisPct) : 0;
  const spotUnroutable = spotRoundTripBps === null;
  const spotFrictionBps = spotUnroutable ? null : Math.abs(Number(spotRoundTripBps) || 0);
  const safePerpFeeBps = Math.abs(Number(perpFeeBps) || 0);
  const days = Math.max(1, Number(holdDays) || 30);

  const dailyFundingBps = ratePct * 100 * periodsPerDay;
  const grossFundingAprPct = ratePct * periodsPerDay * 365;

  if (spotUnroutable) {
    return {
      fundingRatePct: roundNum(ratePct, 5),
      fundingIntervalHours: interval,
      periodsPerDay: roundNum(periodsPerDay, 2),
      indexBasisPct: roundNum(basisPct, 4),
      dailyFundingBps: roundNum(dailyFundingBps, 3),
      grossFundingAprPct: roundNum(grossFundingAprPct, 2),
      spotRoundTripBps: null,
      perpFeeBps: roundNum(safePerpFeeBps, 2),
      entryExitFrictionBps: null,
      holdDays: days,
      netCarryReturnHoldBps: null,
      netCarryAprPct: null,
      breakEvenDays: null,
      reverseNetCarryHoldBps: null,
      reverseNetCarryAprPct: null,
      reverseBreakEvenDays: null,
      direction: 'SPOT_UNROUTABLE',
      signal: 'SPOT_UNROUTABLE'
    };
  }

  const entryExitFrictionBps = spotFrictionBps + safePerpFeeBps * 2;

  // Standard delta-neutral carry: Long Solana Spot + Short Perpetual (earns positive funding)
  const netCarryReturnHoldBps = dailyFundingBps * days - entryExitFrictionBps;
  const netCarryAprPct = (netCarryReturnHoldBps / 100) * (365 / days);
  const breakEvenDays = dailyFundingBps > 0.05 ? entryExitFrictionBps / dailyFundingBps : null;

  // Reverse carry (when funding is negative): Short Spot (borrow) + Long Perpetual
  const isNegativeFunding = dailyFundingBps < -0.05;
  const reverseDailyFundingBps = isNegativeFunding ? Math.abs(dailyFundingBps) : null;
  const reverseNetCarryHoldBps = isNegativeFunding
    ? reverseDailyFundingBps * days - entryExitFrictionBps
    : null;
  const reverseNetCarryAprPct =
    reverseNetCarryHoldBps != null ? (reverseNetCarryHoldBps / 100) * (365 / days) : null;
  const reverseBreakEvenDays = isNegativeFunding
    ? entryExitFrictionBps / reverseDailyFundingBps
    : null;

  let direction = 'FLAT_CARRY';
  let signal = 'LOW_YIELD';
  if (dailyFundingBps > 0.05) {
    direction = 'SHORT_PERP_LONG_SPOT';
    if (netCarryAprPct >= 10) signal = 'HIGH_CARRY_APR';
    else if (netCarryAprPct > 0) signal = 'POSITIVE_CARRY';
    else signal = 'FRICTION_EXCEEDS_CARRY';
  } else if (isNegativeFunding) {
    direction = 'NEGATIVE_FUNDING';
    signal = reverseNetCarryAprPct != null && reverseNetCarryAprPct > 5 ? 'REVERSE_CARRY_WATCH' : 'NEGATIVE_FUNDING';
  }

  return {
    fundingRatePct: roundNum(ratePct, 5),
    fundingIntervalHours: interval,
    periodsPerDay: roundNum(periodsPerDay, 2),
    indexBasisPct: roundNum(basisPct, 4),
    dailyFundingBps: roundNum(dailyFundingBps, 3),
    grossFundingAprPct: roundNum(grossFundingAprPct, 2),
    spotRoundTripBps: roundNum(spotFrictionBps, 2),
    perpFeeBps: roundNum(safePerpFeeBps, 2),
    entryExitFrictionBps: roundNum(entryExitFrictionBps, 2),
    holdDays: days,
    netCarryReturnHoldBps: roundNum(netCarryReturnHoldBps, 2),
    netCarryAprPct: roundNum(netCarryAprPct, 2),
    breakEvenDays: breakEvenDays != null ? roundNum(breakEvenDays, 1) : null,
    reverseNetCarryHoldBps: reverseNetCarryHoldBps != null ? roundNum(reverseNetCarryHoldBps, 2) : null,
    reverseNetCarryAprPct: reverseNetCarryAprPct != null ? roundNum(reverseNetCarryAprPct, 2) : null,
    reverseBreakEvenDays: reverseBreakEvenDays != null ? roundNum(reverseBreakEvenDays, 1) : null,
    direction,
    signal
  };
}

function isLinearStableQuote(target) {
  const q = String(target || '').toUpperCase();
  return q === 'USDT' || q === 'USDC' || q === 'USD';
}

function tickerMatchesToken(ticker, token) {
  if (!ticker || ticker.contract_type !== 'perpetual') return false;
  if (!isLinearStableQuote(ticker.target)) return false;

  const coinId = String(ticker.coin_id || '').toLowerCase();
  if (token.cgId && coinId && coinId === String(token.cgId).toLowerCase()) {
    return true;
  }

  const base = String(ticker.base || '').toUpperCase();
  const sym = String(token.symbol || '').toUpperCase();
  const perpBase = String(token.perpBase || sym).toUpperCase();
  const candidates = new Set([sym, perpBase, `1000${sym}`, `K${sym}`]);
  return candidates.has(base);
}

function normalizeVenueTicker(exchangeId, exchangeName, ticker) {
  const interval = EXCHANGE_FUNDING_INTERVAL_HOURS[exchangeId] || 8;
  const fundingRatePct = Number(ticker.funding_rate);
  const oiUsd = Number(ticker.open_interest_usd || 0);
  const volume24hUsd = Number(ticker.converted_volume?.usd ?? ticker.h24_volume ?? 0);
  const convertedLast = Number(ticker.converted_last?.usd);
  const rawLast = Number(ticker.last);
  const perpPriceUsd = Number.isFinite(convertedLast) && convertedLast > 0 ? convertedLast : rawLast;
  const indexPriceUsd = Number.isFinite(Number(ticker.index)) && Number(ticker.index) > 0 ? Number(ticker.index) : null;

  let indexBasisPct = Number(ticker.index_basis_percentage);
  if (!Number.isFinite(indexBasisPct)) {
    indexBasisPct =
      indexPriceUsd && perpPriceUsd ? ((perpPriceUsd - indexPriceUsd) / indexPriceUsd) * 100 : 0;
  }

  const bidAskSpreadBps = Number.isFinite(Number(ticker.bid_ask_spread))
    ? Number(ticker.bid_ask_spread) * 10000
    : null;
  const grossFundingAprPct = Number.isFinite(fundingRatePct)
    ? fundingRatePct * (24 / interval) * 365
    : 0;

  return {
    exchangeId,
    exchangeName: EXCHANGE_DISPLAY_NAMES[exchangeId] || exchangeName || exchangeId,
    symbol: ticker.symbol || `${ticker.base}/${ticker.target}`,
    base: ticker.base || '',
    target: ticker.target || '',
    fundingRatePct: Number.isFinite(fundingRatePct) ? roundNum(fundingRatePct, 5) : 0,
    fundingIntervalHours: interval,
    grossFundingAprPct: roundNum(grossFundingAprPct, 2),
    openInterestUsd: roundNum(oiUsd, 0),
    volume24hUsd: roundNum(volume24hUsd, 0),
    perpPriceUsd: Number.isFinite(perpPriceUsd) ? perpPriceUsd : null,
    indexPriceUsd,
    indexBasisPct: roundNum(indexBasisPct, 4),
    bidAskSpreadBps: roundNum(bidAskSpreadBps, 2),
    tradeUrl: ticker.trade_url || null
  };
}

/**
 * Engine B — Perpetual Funding vs Solana Spot Basis Carry Monitor.
 * Crosses live CoinGecko perpetual funding rates & OI across Binance Futures, Bybit,
 * and Hyperliquid with REAL Jupiter Solana spot round-trip slippage at `notionalUsd`.
 */
export async function scanPerpBasisCarry({
  notionalUsd = 1000,
  perpFeeBps = 5,
  holdDays = 30
} = {}) {
  const safeNotional = Math.max(10, Number(notionalUsd) || 1000);
  const safePerpFeeBps = Math.max(0, Number(perpFeeBps) ?? 5);
  const safeHoldDays = Math.max(1, Number(holdDays) || 30);

  const derivRes = await getDerivativesMarkets();
  const tickersByExchange = derivRes.tickersByExchange || {};
  const exchangeIds = Object.keys(tickersByExchange);

  // Match every TOKEN_CATALOG asset across Binance Futures, Bybit, Hyperliquid
  const matchedCandidates = [];
  const matchedPerExchange = Object.fromEntries(exchangeIds.map((id) => [id, 0]));

  for (const tok of TOKEN_CATALOG) {
    const venueQuotes = [];
    for (const exId of exchangeIds) {
      const exObj = tickersByExchange[exId];
      const matches = (exObj?.tickers || []).filter((t) => tickerMatchesToken(t, tok));
      if (matches.length === 0) continue;
      // Pick the highest-OI linear perpetual contract on this venue (e.g. SOLUSDT over SOLUSDC)
      matches.sort((a, b) => Number(b.open_interest_usd || 0) - Number(a.open_interest_usd || 0));
      const bestOnVenue = normalizeVenueTicker(exId, exObj?.name, matches[0]);
      venueQuotes.push(bestOnVenue);
      matchedPerExchange[exId] = (matchedPerExchange[exId] || 0) + 1;
    }
    if (venueQuotes.length === 0) continue;

    venueQuotes.sort((a, b) => (b.openInterestUsd || 0) - (a.openInterestUsd || 0));
    matchedCandidates.push({ token: tok, venueQuotes });
  }

  // Run live Jupiter round-trip execution quotes on Solana mainnet (concurrency 3)
  const pairs = await runWithConcurrency(matchedCandidates, 3, async ({ token, venueQuotes }) => {
    const primaryVenue = venueQuotes[0];
    const sim = await simulateRoundTripExecution({
      mint: token.mint,
      decimals: token.decimals,
      notionalUsd: safeNotional
    });

    const spotRoundTripBps = sim.routable && sim.roundTripCostBps != null ? Math.abs(sim.roundTripCostBps) : null;
    const primaryCarry = computePerpCarryMetrics({
      fundingRatePct: primaryVenue.fundingRatePct,
      fundingIntervalHours: primaryVenue.fundingIntervalHours,
      indexBasisPct: primaryVenue.indexBasisPct,
      spotRoundTripBps,
      perpFeeBps: safePerpFeeBps,
      holdDays: safeHoldDays
    });

    // Also evaluate each venue's net carry APR and find cross-venue funding spread
    const venuesWithCarry = venueQuotes.map((v) => ({
      ...v,
      carry: computePerpCarryMetrics({
        fundingRatePct: v.fundingRatePct,
        fundingIntervalHours: v.fundingIntervalHours,
        indexBasisPct: v.indexBasisPct,
        spotRoundTripBps,
        perpFeeBps: safePerpFeeBps,
        holdDays: safeHoldDays
      })
    }));

    const aprs = venuesWithCarry.map((v) => v.grossFundingAprPct).filter((v) => Number.isFinite(v));
    const maxVenueApr = aprs.length ? Math.max(...aprs) : primaryVenue.grossFundingAprPct;
    const minVenueApr = aprs.length ? Math.min(...aprs) : primaryVenue.grossFundingAprPct;
    const crossVenueFundingSpreadAprPct = roundNum(maxVenueApr - minVenueApr, 2);

    const bestPositiveVenue =
      [...venuesWithCarry]
        .filter((v) => (v.openInterestUsd || 0) >= 50000)
        .sort((a, b) => (b.carry.netCarryAprPct ?? -9999) - (a.carry.netCarryAprPct ?? -9999))[0] ||
      venuesWithCarry[0];

    const totalOpenInterestUsd = venueQuotes.reduce((acc, v) => acc + (v.openInterestUsd || 0), 0);
    const totalVolume24hUsd = venueQuotes.reduce((acc, v) => acc + (v.volume24hUsd || 0), 0);

    return {
      symbol: token.symbol,
      name: token.name,
      mint: token.mint,
      category: token.category,
      primaryVenue: {
        exchangeId: primaryVenue.exchangeId,
        exchangeName: primaryVenue.exchangeName,
        contractSymbol: primaryVenue.symbol,
        fundingRatePct: primaryVenue.fundingRatePct,
        fundingIntervalHours: primaryVenue.fundingIntervalHours,
        openInterestUsd: primaryVenue.openInterestUsd,
        volume24hUsd: primaryVenue.volume24hUsd,
        perpPriceUsd: primaryVenue.perpPriceUsd,
        indexPriceUsd: primaryVenue.indexPriceUsd,
        indexBasisPct: primaryVenue.indexBasisPct,
        bidAskSpreadBps: primaryVenue.bidAskSpreadBps,
        tradeUrl: primaryVenue.tradeUrl
      },
      bestCarryVenue: bestPositiveVenue
        ? {
            exchangeId: bestPositiveVenue.exchangeId,
            exchangeName: bestPositiveVenue.exchangeName,
            contractSymbol: bestPositiveVenue.symbol,
            grossFundingAprPct: bestPositiveVenue.grossFundingAprPct,
            netCarryAprPct: bestPositiveVenue.carry.netCarryAprPct,
            breakEvenDays: bestPositiveVenue.carry.breakEvenDays,
            direction: bestPositiveVenue.carry.direction,
            signal: bestPositiveVenue.carry.signal,
            openInterestUsd: bestPositiveVenue.openInterestUsd
          }
        : null,
      spotExecution: {
        routable: sim.routable,
        notionalUsd: safeNotional,
        effectiveBuyPriceUsd: sim.routable ? sim.effectiveBuyPriceUsd : null,
        effectiveSellPriceUsd: sim.routable ? sim.effectiveSellPriceUsd : null,
        buyImpactBps: sim.routable ? roundNum(sim.buyImpactBps, 2) : null,
        roundTripCostBps: sim.routable ? roundNum(sim.roundTripCostBps, 2) : null,
        spotRoundTripFrictionBps: roundNum(spotRoundTripBps, 2),
        venues: sim.routable ? sim.buyVenues : 'UNROUTABLE',
        contextSlot: sim.contextSlot
      },
      carry: primaryCarry,
      crossVenueFundingSpreadAprPct,
      venueCount: venuesWithCarry.length,
      totalOpenInterestUsd: roundNum(totalOpenInterestUsd, 0),
      totalVolume24hUsd: roundNum(totalVolume24hUsd, 0),
      venues: venuesWithCarry
    };
  });

  // Sort by highest actionable best-venue / primary net carry APR, then by absolute gross funding APR
  pairs.sort((a, b) => {
    const aNet = Math.max(a.carry.netCarryAprPct ?? -9999, a.bestCarryVenue?.netCarryAprPct ?? -9999);
    const bNet = Math.max(b.carry.netCarryAprPct ?? -9999, b.bestCarryVenue?.netCarryAprPct ?? -9999);
    const aPos = aNet > 0 ? 1 : 0;
    const bPos = bNet > 0 ? 1 : 0;
    if (bPos !== aPos) return bPos - aPos;
    if (aPos && bPos && bNet !== aNet) return bNet - aNet;
    return Math.abs(b.carry.grossFundingAprPct ?? 0) - Math.abs(a.carry.grossFundingAprPct ?? 0);
  });

  const exchangesSummary = exchangeIds.map((exId) => {
    const exObj = tickersByExchange[exId] || {};
    const listRow = (derivRes.exchanges || []).find((e) => e.id === exId) || {};
    return {
      id: exId,
      name: EXCHANGE_DISPLAY_NAMES[exId] || exObj.name || listRow.name || exId,
      fundingIntervalHours: EXCHANGE_FUNDING_INTERVAL_HOURS[exId] || 8,
      openInterestBtc: roundNum(Number(listRow.open_interest_btc ?? exObj.openInterestBtc ?? 0), 2),
      volume24hBtc: roundNum(Number(listRow.trade_volume_24h_btc ?? exObj.volume24hBtc ?? 0), 2),
      perpetualPairs: Number(listRow.number_of_perpetual_pairs ?? exObj.perpetualPairs ?? exObj.tickers?.length ?? 0),
      matchedPairsCount: matchedPerExchange[exId] || 0
    };
  });

  const positiveCarryPairs = pairs.filter(
    (p) => (p.carry.netCarryAprPct ?? -1) > 0 || (p.bestCarryVenue?.netCarryAprPct ?? -1) > 0
  );
  const negativeFundingPairs = pairs.filter((p) => p.carry.direction === 'NEGATIVE_FUNDING');
  const totalOi = pairs.reduce((acc, p) => acc + (p.totalOpenInterestUsd || 0), 0);
  const avgGrossApr =
    pairs.length > 0
      ? pairs.reduce((acc, p) => acc + (p.carry.grossFundingAprPct || 0), 0) / pairs.length
      : null;
  const maxSpread =
    pairs.length > 0 ? Math.max(...pairs.map((p) => p.crossVenueFundingSpreadAprPct || 0)) : 0;
  const bestPair = pairs[0] || null;

  return {
    generatedAt: new Date().toISOString(),
    parameters: {
      notionalUsd: safeNotional,
      perpFeeBps: safePerpFeeBps,
      holdDays: safeHoldDays
    },
    summary: {
      pairsMatched: pairs.length,
      positiveCarryCount: positiveCarryPairs.length,
      negativeFundingCount: negativeFundingPairs.length,
      avgGrossFundingAprPct: roundNum(avgGrossApr, 2),
      totalOpenInterestUsd: roundNum(totalOi, 0),
      maxCrossVenueFundingSpreadAprPct: roundNum(maxSpread, 2),
      bestCarryPair: bestPair
        ? {
            symbol: bestPair.symbol,
            primaryExchange: bestPair.primaryVenue.exchangeName,
            bestExchange: bestPair.bestCarryVenue?.exchangeName || bestPair.primaryVenue.exchangeName,
            grossFundingAprPct:
              bestPair.bestCarryVenue?.grossFundingAprPct ?? bestPair.carry.grossFundingAprPct,
            netCarryAprPct:
              bestPair.bestCarryVenue?.netCarryAprPct ?? bestPair.carry.netCarryAprPct,
            breakEvenDays:
              bestPair.bestCarryVenue?.breakEvenDays ?? bestPair.carry.breakEvenDays,
            spotRoundTripBps: bestPair.carry.spotRoundTripBps,
            direction: bestPair.bestCarryVenue?.direction ?? bestPair.carry.direction,
            signal: bestPair.bestCarryVenue?.signal ?? bestPair.carry.signal
          }
        : null
    },
    pairs,
    exchangesSummary,
    sources: {
      coingeckoDerivativesList: derivRes.meta?.endpoint || null,
      coingeckoExchanges: derivRes.meta?.exchangeEndpoints || {},
      exchangesLoaded: derivRes.meta?.exchangesLoaded || [],
      staleExchanges: derivRes.meta?.staleExchanges || [],
      tier: derivRes.meta?.tier || null,
      jupiterEndpoint: CONFIG.jupiterQuoteUrl
    },
    attribution: CONFIG.attribution
  };
}
