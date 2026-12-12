import {
  CONFIG,
  PRESET_WALLETS,
  RWA_CATALOG,
  TOKEN_CATALOG,
  USDC_MINT,
  USDT_MINT,
  WSOL_MINT,
  findTokenBySymbolOrMint,
  getKnownTokenByMint,
  resolveCoinGeckoTier,
  setRuntimeEnv
} from '../../src/config.mjs';
import {
  getParsedTransaction,
  getRecentWalletSignatures,
  getSolanaSlot,
  getSplTokenSupply,
  isValidSolanaAddress
} from '../../src/clients/solana-rpc.mjs';
import {
  runWithConcurrency,
  simulateRoundTripExecution,
  simulateSafeSwapSlice
} from '../../src/clients/jupiter.mjs';
import {
  SOLANA_ACTIONS_HEADERS,
  buildActionsJson,
  buildSafeSwapActionGet,
  buildSafeSwapActionPost
} from '../../src/engine/actions.mjs';
import { getUsEquityMarketSession, scanRwaOpportunities } from '../../src/engine/rwa-scanner.mjs';
import { validFundingTick } from '../../src/clients/coingecko.mjs';
import { computePerpCarryMetrics, scanPerpBasisCarry } from '../../src/engine/perp-basis.mjs';
import { computeTwapSlicePlan, selectOptimalSliceSchedule } from '../../src/engine/slicer.mjs';
import { DEFAULT_STRESS_LADDER, runSlippageStressTest } from '../../src/engine/stress-curve.mjs';
import {
  analyzeSpreadMatrix,
  computeHourlyVolatilityFromOhlcv,
  evaluateTicketArbitrage,
  getCatalogSummary,
  normalizePoolsForMint,
  roundNum
} from '../../src/engine/spread-matrix.mjs';
import { auditWalletExecution, parseSolanaSwapFromRpcTx } from '../../src/engine/wallet-audit.mjs';
import {
  DEPLETED_SOLANA_POOLS,
  closedCandleWindow,
  resolveWindowConfig,
  runBacktestOnCandles,
  runLivePaperBacktest
} from '../../src/engine/backtester.mjs';
import { analyzeMicrostructure, scanDislocationsLeaderboard } from '../../src/engine/microstructure.mjs';
import {
  backtestTradesToCsv,
  perpBasisToCsv,
  rwaScannerToCsv,
  spreadMatrixToCsv,
  stressCurveToCsv,
  twapSlicerToCsv,
  walletAuditToCsv
} from '../../src/engine/reports.mjs';
import { SECURITY_HEADERS } from '../../src/security-headers.mjs';
import { STATIC_ASSETS } from './static-assets.mjs';

const STABLE_MINTS = new Set([USDC_MINT, USDT_MINT]);
const CANDIDATE_SLICE_COUNTS = [2, 4, 5, 10, 20];
const MIN_SLICE_SIZE_USD = 50;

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

import { parseOptionalNumber, orderNumber, validateOrderInputs } from '../../src/order-input.mjs';

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      ...extraHeaders
    }
  });
}

function csvResponse(filename, csvBody) {
  const safeName = String(filename || 'export.csv').replace(/[^A-Za-z0-9._-]/g, '_');
  return new Response(csvBody, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${safeName}"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin'
    }
  });
}

async function readJsonBody(request, maxBytes = 1024 * 1024) {
  const raw = await request.text();
  if (!raw.trim()) return {};
  if (raw.length > maxBytes) {
    throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('JSON request body must be an object'), { statusCode: 400 });
    }
    return parsed;
  } catch (err) {
    if (err.statusCode) throw err;
    throw Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 });
  }
}

const marketCooldowns = new Map();
async function fastFetchJson(url, timeoutMs = 5500) {
  const host = new URL(url).host;
  const wait = (marketCooldowns.get(host) || 0) - Date.now();
  if (wait > 0) {
    throw Object.assign(new Error('Data source cooling down'), { httpStatus: 429, retryAfterSec: Math.ceil(wait / 1000) });
  }
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'SolSpread/2.0' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} from ${host}`);
    err.httpStatus = res.status;
    if (res.status === 429) {
      const retry = res.headers.get('Retry-After');
      const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      const pause = Number.isFinite(ms) && ms > 0 ? ms : 30000;
      marketCooldowns.set(host, Math.max(marketCooldowns.get(host) || 0, Date.now() + pause));
      err.retryAfterSec = Math.ceil((marketCooldowns.get(host) - Date.now()) / 1000);
    }
    throw err;
  }
  return res.json();
}

// =========================================================================
// EDGE COMPUTE ENGINE A: RWA / xSTOCKS (exact rwa-scanner.mjs math)
// =========================================================================
async function computeEdgeRwaReport({
  notionalUsd = 1000,
  issuerFeeBps = CONFIG.defaultCexFeeBps,
  full = false,
  rwaMarketItems = [],
  gtTokensPayload = null,
  sourceEndpoint = null
} = {}) {
  const safeNotional = Math.max(10, Number(notionalUsd) || 1000);
  const safeIssuerFeeBps = Math.max(0, Number(issuerFeeBps) ?? CONFIG.defaultCexFeeBps);
  const targetAssets = full ? RWA_CATALOG : RWA_CATALOG.slice(0, 5);
  const session = getUsEquityMarketSession(new Date());

  const byId = new Map();
  const bySymbol = new Map();
  for (const row of Array.isArray(rwaMarketItems) ? rwaMarketItems : []) {
    if (row?.id) byId.set(String(row.id).toLowerCase(), row);
    if (row?.rwaId) byId.set(String(row.rwaId).toLowerCase(), row);
    if (row?.symbol) bySymbol.set(String(row.symbol).toLowerCase(), row);
  }

  const gtByMint = new Map();
  for (const item of Array.isArray(gtTokensPayload?.data) ? gtTokensPayload.data : []) {
    const a = item?.attributes || {};
    const addr = a.address || item?.id?.replace(/^solana_/, '');
    if (addr) {
      gtByMint.set(addr, {
        priceUsd: Number.isFinite(Number(a.price_usd)) && Number(a.price_usd) > 0 ? Number(a.price_usd) : null,
        volume24hUsd: Number(a.volume_usd?.h24 || 0),
        marketCapUsd: Number(a.market_cap_usd || a.fdv_usd || 0)
      });
    }
  }

  const txFeeBps = (CONFIG.defaultSolTxFeeUsd / safeNotional) * 10000;

  const items = await runWithConcurrency(targetAssets, 3, async (asset) => {
    const cgRow =
      byId.get(String(asset.cgId || '').toLowerCase()) ||
      byId.get(String(asset.rwaId || '').toLowerCase()) ||
      bySymbol.get(String(asset.symbol || '').toLowerCase()) ||
      null;
    const gtRow = gtByMint.get(asset.mint) || null;

    const referencePriceUsd =
      cgRow && Number.isFinite(Number(cgRow.current_price)) && Number(cgRow.current_price) > 0
        ? Number(cgRow.current_price)
        : gtRow?.priceUsd ?? null;

    const sim = await simulateRoundTripExecution({
      mint: asset.mint,
      decimals: asset.decimals ?? 8,
      notionalUsd: safeNotional
    });

    const volume24hUsd = cgRow ? Number(cgRow.total_volume || 0) : gtRow?.volume24hUsd || 0;
    const marketCapUsd = cgRow ? Number(cgRow.market_cap || 0) : gtRow?.marketCapUsd || 0;
    const change24hPct = cgRow?.price_change_percentage_24h != null ? Number(cgRow.price_change_percentage_24h) : null;
    const change1hPct = cgRow?.price_change_percentage_1h_in_currency != null ? Number(cgRow.price_change_percentage_1h_in_currency) : null;
    const change7dPct = cgRow?.price_change_percentage_7d_in_currency != null ? Number(cgRow.price_change_percentage_7d_in_currency) : null;

    if (!sim.routable) {
      return {
        symbol: asset.symbol,
        name: asset.name,
        underlyingTicker: asset.underlyingTicker,
        issuer: asset.issuer,
        rwaId: asset.rwaId,
        mint: asset.mint,
        category: asset.category,
        routable: false,
        reason: sim.reason || 'UNROUTABLE',
        referencePriceUsd: roundNum(referencePriceUsd, 4),
        dexBuyPriceUsd: null,
        dexSellPriceUsd: null,
        dexMidPriceUsd: null,
        headlinePremiumBps: null,
        buyVsRefBps: null,
        sellVsRefBps: null,
        buyImpactBps: null,
        roundTripCostBps: null,
        netBuyDiscountBps: null,
        netSellPremiumBps: null,
        netArbBps: null,
        bestDirection: 'UNROUTABLE',
        executableEdgeUsd: 0,
        signal: 'UNROUTABLE',
        venues: 'UNROUTABLE',
        sellVenues: 'UNROUTABLE',
        volume24hUsd: roundNum(volume24hUsd, 0),
        marketCapUsd: roundNum(marketCapUsd, 0),
        change1hPct: roundNum(change1hPct, 2),
        change24hPct: roundNum(change24hPct, 2),
        change7dPct: roundNum(change7dPct, 2),
        contextSlot: null
      };
    }

    const dexBuyPriceUsd = sim.effectiveBuyPriceUsd;
    const dexSellPriceUsd = sim.effectiveSellPriceUsd;
    const dexMidPriceUsd =
      dexBuyPriceUsd && dexSellPriceUsd ? (dexBuyPriceUsd + dexSellPriceUsd) / 2 : dexBuyPriceUsd || dexSellPriceUsd || null;

    const hasRef = Number.isFinite(referencePriceUsd) && referencePriceUsd > 0;
    const headlinePremiumBps =
      hasRef && dexMidPriceUsd ? ((dexMidPriceUsd - referencePriceUsd) / referencePriceUsd) * 10000 : null;
    const buyVsRefBps =
      hasRef && dexBuyPriceUsd ? ((dexBuyPriceUsd - referencePriceUsd) / referencePriceUsd) * 10000 : null;
    const sellVsRefBps =
      hasRef && dexSellPriceUsd ? ((dexSellPriceUsd - referencePriceUsd) / referencePriceUsd) * 10000 : null;

    const netBuyDiscountBps =
      hasRef && dexBuyPriceUsd
        ? (((referencePriceUsd * (1 - safeIssuerFeeBps / 10000)) - dexBuyPriceUsd) / dexBuyPriceUsd) * 10000 - txFeeBps
        : null;
    const netSellPremiumBps =
      hasRef && dexSellPriceUsd
        ? ((dexSellPriceUsd - (referencePriceUsd * (1 + safeIssuerFeeBps / 10000))) /
            (referencePriceUsd * (1 + safeIssuerFeeBps / 10000))) *
            10000 -
          txFeeBps
        : null;

    let netArbBps = null;
    let bestDirection = 'NO_REFERENCE';
    if (netBuyDiscountBps != null || netSellPremiumBps != null) {
      const a = netBuyDiscountBps ?? -Infinity;
      const b = netSellPremiumBps ?? -Infinity;
      if (a >= b) {
        netArbBps = a;
        bestDirection = a > 0 ? 'BUY_SOLANA_DISCOUNT' : 'TIGHT_PARITY';
      } else {
        netArbBps = b;
        bestDirection = b > 0 ? 'SELL_SOLANA_PREMIUM' : 'TIGHT_PARITY';
      }
    }

    const executableEdgeUsd = netArbBps != null && netArbBps > 0 ? (safeNotional * netArbBps) / 10000 : 0;

    let signal = hasRef ? 'TIGHT_PARITY' : 'NO_REFERENCE';
    if (netArbBps != null && netArbBps > 0) {
      signal = bestDirection === 'BUY_SOLANA_DISCOUNT' ? 'EXECUTABLE_DISCOUNT' : 'EXECUTABLE_PREMIUM';
    } else if (
      headlinePremiumBps != null &&
      ((!session.isTraditionalMarketOpen && Math.abs(headlinePremiumBps) >= 12) || Math.abs(headlinePremiumBps) >= 25)
    ) {
      signal = 'OFF_HOURS_SPREAD';
    }

    return {
      symbol: asset.symbol,
      name: asset.name,
      underlyingTicker: asset.underlyingTicker,
      issuer: asset.issuer,
      rwaId: asset.rwaId,
      mint: asset.mint,
      category: asset.category,
      routable: true,
      referencePriceUsd: roundNum(referencePriceUsd, 4),
      dexBuyPriceUsd: roundNum(dexBuyPriceUsd, 4),
      dexSellPriceUsd: roundNum(dexSellPriceUsd, 4),
      dexMidPriceUsd: roundNum(dexMidPriceUsd, 4),
      headlinePremiumBps: roundNum(headlinePremiumBps, 2),
      buyVsRefBps: roundNum(buyVsRefBps, 2),
      sellVsRefBps: roundNum(sellVsRefBps, 2),
      buyImpactBps: roundNum(sim.buyImpactBps, 2),
      roundTripCostBps: roundNum(sim.roundTripCostBps, 2),
      netBuyDiscountBps: roundNum(netBuyDiscountBps, 2),
      netSellPremiumBps: roundNum(netSellPremiumBps, 2),
      netArbBps: roundNum(netArbBps, 2),
      bestDirection,
      executableEdgeUsd: roundNum(executableEdgeUsd, 2),
      signal,
      venues: sim.buyVenues,
      sellVenues: sim.sellVenues,
      volume24hUsd: roundNum(volume24hUsd, 0),
      marketCapUsd: roundNum(marketCapUsd, 0),
      change1hPct: roundNum(change1hPct, 2),
      change24hPct: roundNum(change24hPct, 2),
      change7dPct: roundNum(change7dPct, 2),
      contextSlot: sim.contextSlot
    };
  });

  items.sort((a, b) => {
    const aNet = a.netArbBps ?? -99999;
    const bNet = b.netArbBps ?? -99999;
    if (bNet !== aNet) return bNet - aNet;
    return Math.abs(b.headlinePremiumBps ?? 0) - Math.abs(a.headlinePremiumBps ?? 0);
  });

  const routableItems = items.filter((i) => i.routable);
  const executableItems = routableItems.filter((i) => i.netArbBps != null && i.netArbBps > 0);
  const offHoursItems = routableItems.filter((i) => i.signal === 'OFF_HOURS_SPREAD');
  const absPrems = routableItems
    .map((i) => i.headlinePremiumBps)
    .filter((v) => v != null && Number.isFinite(v))
    .map((v) => Math.abs(v));
  const avgAbsPremiumBps = absPrems.length > 0 ? absPrems.reduce((acc, v) => acc + v, 0) / absPrems.length : null;
  const totalExecutableEdgeUsd = executableItems.reduce((acc, i) => acc + (i.executableEdgeUsd || 0), 0);
  const top = items[0] || null;

  return {
    generatedAt: new Date().toISOString(),
    notionalUsd: safeNotional,
    issuerFeeBps: safeIssuerFeeBps,
    session,
    summary: {
      assetsScanned: items.length,
      routableCount: routableItems.length,
      executableCount: executableItems.length,
      offHoursAlertCount: offHoursItems.length,
      avgAbsPremiumBps: roundNum(avgAbsPremiumBps, 2),
      totalExecutableEdgeUsd: roundNum(totalExecutableEdgeUsd, 2),
      bestOpportunity: top
        ? {
            symbol: top.symbol,
            underlyingTicker: top.underlyingTicker,
            netArbBps: top.netArbBps,
            headlinePremiumBps: top.headlinePremiumBps,
            signal: top.signal,
            bestDirection: top.bestDirection,
            executableEdgeUsd: top.executableEdgeUsd
          }
        : null
    },
    items,
    sources: {
      coingeckoRwa: sourceEndpoint || 'https://api.coingecko.com/api/v3/coins/markets?category=xstocks-ecosystem',
      coingeckoMode: 'edge_hybrid_public',
      analystEndpoints: ['/rwas/list', '/rwas/issuers/xstocks-ecosystem', '/rwas/{id}', '/rwas/{id}/tickers'],
      tier: 'public',
      jupiterEndpoint: CONFIG.jupiterQuoteUrl
    },
    attribution: CONFIG.attribution
  };
}

// =========================================================================
// EDGE COMPUTE ENGINE B: PERP BASIS CARRY (exact computePerpCarryMetrics)
// =========================================================================
async function computeEdgePerpReport({
  notionalUsd = 1000,
  perpFeeBps = 5,
  holdDays = 30,
  exchanges = [],
  tickersByExchange = {},
  exchangeEndpoints = {}
} = {}) {
  const safeNotional = Math.max(10, Number(notionalUsd) || 1000);
  const safePerpFeeBps = Math.max(0, Number(perpFeeBps) ?? 5);
  const safeHoldDays = Math.max(1, Number(holdDays) || 30);
  const exchangeIds = Object.keys(tickersByExchange);

  const isLinear = (t) => ['USDT', 'USDC', 'USD'].includes(String(t || '').toUpperCase());
  const matchesTok = (ticker, tok) => {
    if (!validFundingTick(ticker)) return false;
    if (!isLinear(ticker.target)) return false;
    const cid = String(ticker.coin_id || '').toLowerCase();
    if (tok.cgId && cid && cid === String(tok.cgId).toLowerCase()) return true;
    const base = String(ticker.base || '').toUpperCase();
    const sym = String(tok.symbol || '').toUpperCase();
    const pb = String(tok.perpBase || sym).toUpperCase();
    return new Set([sym, pb, `1000${sym}`, `K${sym}`]).has(base);
  };

  const matchedCandidates = [];
  const matchedPerExchange = Object.fromEntries(exchangeIds.map((id) => [id, 0]));

  for (const tok of TOKEN_CATALOG) {
    const venueQuotes = [];
    for (const exId of exchangeIds) {
      const exObj = tickersByExchange[exId];
      const matches = (exObj?.tickers || []).filter((t) => matchesTok(t, tok));
      if (!matches.length) continue;
      matches.sort((a, b) => Number(b.open_interest_usd || 0) - Number(a.open_interest_usd || 0));
      const t = matches[0];
      const interval = EXCHANGE_FUNDING_INTERVAL_HOURS[exId] || 8;
      const rate = Number(t.funding_rate);
      const oi = Number(t.open_interest_usd || 0);
      const vol = Number(t.converted_volume?.usd ?? t.h24_volume ?? 0);
      const last = Number.isFinite(Number(t.converted_last?.usd)) && Number(t.converted_last?.usd) > 0 ? Number(t.converted_last?.usd) : Number(t.last);
      const idxPx = Number.isFinite(Number(t.index)) && Number(t.index) > 0 ? Number(t.index) : null;
      let idxBasis = Number(t.index_basis_percentage);
      if (!Number.isFinite(idxBasis)) idxBasis = idxPx && last ? ((last - idxPx) / idxPx) * 100 : 0;
      const spreadBps = Number.isFinite(Number(t.bid_ask_spread)) ? Number(t.bid_ask_spread) * 10000 : null;
      const grossApr = Number.isFinite(rate) ? rate * (24 / interval) * 365 : 0;

      venueQuotes.push({
        exchangeId: exId,
        exchangeName: EXCHANGE_DISPLAY_NAMES[exId] || exObj?.name || exId,
        symbol: t.symbol || `${t.base}/${t.target}`,
        base: t.base || '',
        target: t.target || '',
        fundingRatePct: Number.isFinite(rate) ? roundNum(rate, 5) : 0,
        fundingIntervalHours: interval,
        grossFundingAprPct: roundNum(grossApr, 2),
        openInterestUsd: roundNum(oi, 0),
        volume24hUsd: roundNum(vol, 0),
        perpPriceUsd: Number.isFinite(last) ? last : null,
        indexPriceUsd: idxPx,
        indexBasisPct: roundNum(idxBasis, 4),
        bidAskSpreadBps: roundNum(spreadBps, 2),
        tradeUrl: t.trade_url || null
      });
      matchedPerExchange[exId] = (matchedPerExchange[exId] || 0) + 1;
    }
    if (!venueQuotes.length) continue;
    venueQuotes.sort((a, b) => (b.openInterestUsd || 0) - (a.openInterestUsd || 0));
    matchedCandidates.push({ token: tok, venueQuotes });
  }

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

    const aprs = venuesWithCarry.map((v) => v.grossFundingAprPct).filter(Number.isFinite);
    const crossVenueFundingSpreadAprPct = aprs.length ? roundNum(Math.max(...aprs) - Math.min(...aprs), 2) : 0;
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

  pairs.sort((a, b) => {
    const aNet = Math.max(a.carry.netCarryAprPct ?? -9999, a.bestCarryVenue?.netCarryAprPct ?? -9999);
    const bNet = Math.max(b.carry.netCarryAprPct ?? -9999, b.bestCarryVenue?.netCarryAprPct ?? -9999);
    const aPos = aNet > 0 ? 1 : 0;
    const bPos = bNet > 0 ? 1 : 0;
    if (bPos !== aPos) return bPos - aPos;
    if (aPos && bPos && bNet !== aNet) return bNet - aNet;
    return Math.abs(b.carry.grossFundingAprPct ?? 0) - Math.abs(a.carry.grossFundingAprPct ?? 0);
  });

  const bestPair = pairs[0] || null;
  const positiveCarryPairs = pairs.filter((p) => (p.carry.netCarryAprPct ?? -1) > 0 || (p.bestCarryVenue?.netCarryAprPct ?? -1) > 0);
  const negativeFundingPairs = pairs.filter((p) => p.carry.direction === 'NEGATIVE_FUNDING');

  return {
    generatedAt: new Date().toISOString(),
    parameters: { notionalUsd: safeNotional, perpFeeBps: safePerpFeeBps, holdDays: safeHoldDays },
    summary: {
      pairsMatched: pairs.length,
      positiveCarryCount: positiveCarryPairs.length,
      negativeFundingCount: negativeFundingPairs.length,
      avgGrossFundingAprPct: pairs.length ? roundNum(pairs.reduce((acc, p) => acc + (p.carry.grossFundingAprPct || 0), 0) / pairs.length, 2) : null,
      totalOpenInterestUsd: roundNum(pairs.reduce((acc, p) => acc + (p.totalOpenInterestUsd || 0), 0), 0),
      maxCrossVenueFundingSpreadAprPct: pairs.length ? roundNum(Math.max(...pairs.map((p) => p.crossVenueFundingSpreadAprPct || 0)), 2) : 0,
      bestCarryPair: bestPair
        ? {
            symbol: bestPair.symbol,
            primaryExchange: bestPair.primaryVenue.exchangeName,
            bestExchange: bestPair.bestCarryVenue?.exchangeName || bestPair.primaryVenue.exchangeName,
            grossFundingAprPct: bestPair.bestCarryVenue?.grossFundingAprPct ?? bestPair.carry.grossFundingAprPct,
            netCarryAprPct: bestPair.bestCarryVenue?.netCarryAprPct ?? bestPair.carry.netCarryAprPct,
            breakEvenDays: bestPair.bestCarryVenue?.breakEvenDays ?? bestPair.carry.breakEvenDays,
            spotRoundTripBps: bestPair.carry.spotRoundTripBps,
            direction: bestPair.bestCarryVenue?.direction ?? bestPair.carry.direction,
            signal: bestPair.bestCarryVenue?.signal ?? bestPair.carry.signal
          }
        : null
    },
    pairs,
    exchangesSummary: exchangeIds.map((exId) => ({
      id: exId,
      name: EXCHANGE_DISPLAY_NAMES[exId] || tickersByExchange[exId]?.name || exId,
      fundingIntervalHours: EXCHANGE_FUNDING_INTERVAL_HOURS[exId] || 8,
      matchedPairsCount: matchedPerExchange[exId] || 0
    })),
    sources: {
      coingeckoDerivativesList: 'https://api.coingecko.com/api/v3/derivatives/exchanges?per_page=15&page=1',
      coingeckoExchanges: exchangeEndpoints,
      exchangesLoaded: exchangeIds.filter((id) => (tickersByExchange[id]?.tickers?.length || 0) > 0),
      tier: 'public',
      jupiterEndpoint: CONFIG.jupiterQuoteUrl
    },
    attribution: CONFIG.attribution
  };
}

// =========================================================================
// FAST WORKER SLICER (never stalls 37s on shared-IP CoinGecko 429!)
// =========================================================================
async function runWorkerSlicer({
  token = 'DRIFT',
  totalSizeUsd = 5000,
  maxImpactBps = 50,
  intervalSec = 30,
  cexFeeBps = CONFIG.defaultCexFeeBps,
  cgReference = null,
  cgEndpoint = null
} = {}) {
  const base = findTokenBySymbolOrMint(token);
  if (!base) {
    throw Object.assign(new Error(`Unknown token symbol or invalid Solana SPL mint address: "${token}"`), { statusCode: 400 });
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
    throw Object.assign(new Error(`Could not resolve SPL decimals for mint ${base.mint}`), { statusCode: 400 });
  }

  const clampedSize = Math.max(MIN_SLICE_SIZE_USD, Math.min(250000, roundNum(Number(totalSizeUsd) || 5000, 2)));
  const clampedImpact = Math.max(5, Math.min(2000, Number(maxImpactBps) || 50));
  const clampedInterval = Math.max(5, Math.min(3600, Math.round(Number(intervalSec) || 30)));
  const solTxFeeUsd = CONFIG.defaultSolTxFeeUsd;

  const uniqueSlices = [
    ...new Set([1, ...CANDIDATE_SLICE_COUNTS.filter((n) => clampedSize / n >= MIN_SLICE_SIZE_USD)])
  ].sort((a, b) => a - b);

  const rawCandidates = await runWithConcurrency(uniqueSlices, 3, async (slices) => {
    const sliceSizeUsd = clampedSize / slices;
    const sim = await simulateRoundTripExecution({
      mint: base.mint,
      decimals,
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

  const observedSlot = (slotInfo.ok ? slotInfo.slot : null) || rawCandidates.find((c) => c.contextSlot != null)?.contextSlot || null;
  const optimized = selectOptimalSliceSchedule(rawCandidates, {
    totalSizeUsd: clampedSize,
    maxImpactBps: clampedImpact,
    intervalSec: clampedInterval,
    solTxFeeUsd
  });

  return {
    generatedAt: new Date().toISOString(),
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
      rpcSlot: observedSlot,
      rpcConnected: Boolean(slotInfo.ok || observedSlot),
      rpcUrl: CONFIG.solanaRpcUrl
    },
    cgReference,
    parameters: {
      totalSizeUsd: clampedSize,
      maxImpactBps: clampedImpact,
      intervalSec: clampedInterval,
      cexFeeBps,
      solTxFeeUsd
    },
    ...optimized,
    sources: {
      coingeckoRest: cgEndpoint,
      tier: resolveCoinGeckoTier(),
      jupiterEndpoint: CONFIG.jupiterQuoteUrl
    },
    attribution: CONFIG.attribution
  };
}

// =========================================================================
// EDGE COMPUTE STRESS CURVE
// =========================================================================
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
      if (val <= v0) return lastPassing.notionalUsd;
      const ratio = (maxThreshold - v0) / (val - v0);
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
      return Math.round(lastPositive.notionalUsd + (v0 / (v0 - v1)) * (p.notionalUsd - lastPositive.notionalUsd));
    }
  }
  return lastPositive ? lastPositive.notionalUsd : 0;
}

async function computeEdgeStressCurve({
  token = 'DRIFT',
  customSizeUsd = 5000,
  maxImpactBps = 50,
  cexFeeBps = CONFIG.defaultCexFeeBps,
  poolsPayload = null,
  cgReference = null,
  sources = {}
} = {}) {
  const base = findTokenBySymbolOrMint(token);
  if (!base) {
    throw Object.assign(new Error(`Unknown token symbol or invalid Solana SPL mint address: "${token}"`), { statusCode: 400 });
  }
  let decimals = base.decimals;
  const [slotInfo, supplyInfo] = await Promise.all([
    getSolanaSlot(),
    decimals == null ? getSplTokenSupply(base.mint) : Promise.resolve({ ok: false })
  ]);
  if (supplyInfo.ok && decimals == null) decimals = supplyInfo.decimals;
  if (decimals == null) throw Object.assign(new Error(`Could not resolve SPL decimals for ${base.mint}`), { statusCode: 400 });

  const clampedCustom = Math.max(100, Math.min(250000, Math.round(Number(customSizeUsd) || 5000)));
  const clampedImpact = Math.max(5, Math.min(2000, Number(maxImpactBps) || 50));
  const sizes = [...new Set([...DEFAULT_STRESS_LADDER, clampedCustom])].sort((a, b) => a - b);

  const sims = await runWithConcurrency(sizes, 3, (notionalUsd) =>
    simulateRoundTripExecution({ mint: base.mint, decimals, notionalUsd })
  );

  const pools = poolsPayload ? normalizePoolsForMint(poolsPayload, base.mint) : [];
  const cgPriceUsd = cgReference?.priceUsd ?? pools[0]?.spotPriceUsd ?? null;
  const curve = sims.map((sim) =>
    evaluateTicketArbitrage({ sim, cgPriceUsd, cexFeeBps, solTxFeeUsd: CONFIG.defaultSolTxFeeUsd })
  );

  const selectedPoint = curve.find((p) => p.notionalUsd === clampedCustom) || curve[0];
  const top3ReserveUsd = pools.slice(0, 3).reduce((sum, p) => sum + p.reserveUsd, 0);
  const depthGuardrailUsd = Math.round(top3ReserveUsd * 0.02);
  const maxImpactBoundedUsd = interpolateMaxSize(curve, 'buyImpactBps', clampedImpact);
  const maxBreakEvenArbUsd = interpolateBreakEvenArbSize(curve);
  const recommendedMaxSizeUsd =
    depthGuardrailUsd > 0 && maxImpactBoundedUsd > 0
      ? Math.min(maxImpactBoundedUsd, depthGuardrailUsd)
      : maxImpactBoundedUsd;
  const firstUnroutable = curve.find((p) => !p.routable) || null;
  const maxRoutableUsd = [...curve].reverse().find((p) => p.routable)?.notionalUsd || 0;
  const observedSlot = (slotInfo.ok ? slotInfo.slot : null) || curve.find((p) => p.contextSlot)?.contextSlot || null;

  return {
    generatedAt: new Date().toISOString(),
    token: {
      symbol: base.symbol,
      name: base.name,
      mint: base.mint,
      decimals,
      cgId: base.cgId || null,
      category: base.category || null
    },
    solana: {
      rpcSlot: observedSlot,
      rpcConnected: Boolean(slotInfo.ok || observedSlot),
      rpcUrl: CONFIG.solanaRpcUrl
    },
    cgReference: cgReference || (cgPriceUsd ? { priceUsd: cgPriceUsd } : null),
    parameters: {
      customSizeUsd: clampedCustom,
      maxImpactBps: clampedImpact,
      cexFeeBps,
      solTxFeeUsd: CONFIG.defaultSolTxFeeUsd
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
      ...sources,
      tier: resolveCoinGeckoTier(),
      jupiterEndpoint: CONFIG.jupiterQuoteUrl
    },
    attribution: CONFIG.attribution
  };
}

// =========================================================================
// EDGE COMPUTE WALLET AUDIT (2-phase: parse RPC on Worker, price via Browser)
// =========================================================================
function shortMint(mint) {
  if (!mint || mint.length < 10) return mint || 'UNKNOWN';
  return `${mint.slice(0, 4)}..${mint.slice(-3)}`;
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
  return (notionalUsd * Math.max(0, (slippageBps - 10) * 0.55)) / 10000;
}

async function parseWalletOnWorker({ address, limit = 12 }) {
  const cleanAddress = String(address || '').trim();
  if (!isValidSolanaAddress(cleanAddress)) {
    throw Object.assign(new Error(`Invalid Solana wallet address: "${address}"`), { statusCode: 400 });
  }
  const safeLimit = Math.max(1, Math.min(12, Number(limit) || 12));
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

  const uniqueMints = new Set([WSOL_MINT]);
  for (const s of parsedSwaps) {
    if (s.inMint && !STABLE_MINTS.has(s.inMint)) uniqueMints.add(s.inMint);
    if (s.outMint && !STABLE_MINTS.has(s.outMint)) uniqueMints.add(s.outMint);
  }

  return {
    address: cleanAddress,
    parsedSwaps,
    uniqueMints: [...uniqueMints],
    allSigsCount: allSigs.length,
    okSigsCount: okSigs.length,
    rpcUrl: sigRes.rpcUrl || CONFIG.solanaRpcUrl
  };
}

function scoreWalletSwaps({
  address,
  parsedSwaps = [],
  allSigsCount = 0,
  okSigsCount = 0,
  rpcUrl = CONFIG.solanaRpcUrl,
  cgSimple = {},
  onchainMulti = { data: [] },
  sources = {}
}) {
  const onchainMetaByMint = new Map();
  for (const item of onchainMulti?.data || []) {
    const a = item?.attributes || {};
    const addr = a.address || item?.id?.replace(/^solana_/, '');
    if (addr) {
      onchainMetaByMint.set(addr, {
        symbol: a.symbol || null,
        priceUsd: Number.isFinite(Number(a.price_usd)) && Number(a.price_usd) > 0 ? Number(a.price_usd) : null
      });
    }
  }

  const getBench = (mint) => {
    if (STABLE_MINTS.has(mint)) return { priceUsd: 1.0, source: 'USD_STABLE_PEG' };
    const cg = cgSimple?.[mint] || cgSimple?.[mint?.toLowerCase?.()];
    if (cg && Number.isFinite(Number(cg.usd)) && Number(cg.usd) > 0) {
      return { priceUsd: Number(cg.usd), source: 'COINGECKO_AGGREGATE' };
    }
    const gt = onchainMetaByMint.get(mint);
    if (gt?.priceUsd) return { priceUsd: gt.priceUsd, source: 'COINGECKO_ONCHAIN_SPOT' };
    return { priceUsd: null, source: null };
  };

  const enrichSym = (mint, fallback) => {
    const known = getKnownTokenByMint(mint);
    if (known?.symbol) return known.symbol;
    const gt = onchainMetaByMint.get(mint);
    if (gt?.symbol) return gt.symbol;
    return fallback || shortMint(mint);
  };

  const solPriceUsd = getBench(WSOL_MINT).priceUsd || 0;
  const nowSec = Math.floor(Date.now() / 1000);

  const swaps = parsedSwaps.map((s) => {
    const inSymbol = enrichSym(s.inMint, s.inSymbol);
    const outSymbol = enrichSym(s.outMint, s.outSymbol);
    const inBench = getBench(s.inMint);
    const outBench = getBench(s.outMint);

    let side = 'SWAP';
    let baseSymbol = outSymbol;
    let quoteSymbol = inSymbol;
    let notionalUsd = null;
    let effectivePriceUsd = null;
    let benchmarkPriceUsd = null;
    let benchmarkSource = null;

    if (STABLE_MINTS.has(s.inMint)) {
      side = 'BUY';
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
      rawSlippageBps =
        side === 'BUY'
          ? ((effectivePriceUsd - benchmarkPriceUsd) / benchmarkPriceUsd) * 10000
          : ((benchmarkPriceUsd - effectivePriceUsd) / benchmarkPriceUsd) * 10000;
    }

    const ageSeconds = s.blockTime ? Math.max(0, nowSec - s.blockTime) : null;
    const isHistoricalDrift = ageSeconds != null && ageSeconds > 7200 && rawSlippageBps != null && Math.abs(rawSlippageBps) > 300;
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
    const hiddenSlippageUsd = slippageBps != null && slippageBps > 0 && notionalUsd != null ? (notionalUsd * slippageBps) / 10000 : 0;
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

  let avgSlippageBps = null;
  if (pricedSwaps.length > 0) {
    const pricedVol = pricedSwaps.reduce((acc, s) => acc + (s.notionalUsd || 0), 0);
    avgSlippageBps =
      pricedVol > 0
        ? pricedSwaps.reduce((acc, s) => acc + s.slippageBps * (s.notionalUsd || 0), 0) / pricedVol
        : pricedSwaps.reduce((acc, s) => acc + s.slippageBps, 0) / pricedSwaps.length;
  }
  const worstSlippageBps = pricedSwaps.length > 0 ? Math.max(...pricedSwaps.map((s) => s.slippageBps)) : null;

  return {
    generatedAt: new Date().toISOString(),
    address,
    mode: 'solana_rpc_hybrid',
    presets: PRESET_WALLETS,
    summary: {
      signaturesScanned: allSigsCount,
      successfulSignatures: okSigsCount,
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
      mode: 'public_rpc_hybrid',
      note: 'Historical realized wallet PnL auto-unlocks with CoinGecko Analyst/Pro API key; execution slippage audit runs 100% live via Solana Mainnet RPC + CoinGecko benchmarks.'
    },
    swaps,
    sources: {
      solanaRpc: rpcUrl,
      coingeckoPrices: sources.coingeckoPrices || null,
      coingeckoOnchainTokens: sources.coingeckoOnchainTokens || null,
      tier: 'public'
    },
    attribution: CONFIG.attribution
  };
}

// =========================================================================
// EDGE COMPUTE BACKTESTER (reuses exact runBacktestOnCandles!)
// =========================================================================
function computeSharpeSortino(returns, periodsPerYear) {
  let sharpeRatio = 0;
  let sortinoRatio = 0;
  if (returns.length >= 2) {
    const meanR = returns.reduce((a, b) => a + b, 0) / returns.length;
    const varR = returns.reduce((a, b) => a + (b - meanR) ** 2, 0) / (returns.length - 1);
    const stdR = Math.sqrt(Math.max(0, varR));
    if (stdR > 1e-12) sharpeRatio = (meanR / stdR) * Math.sqrt(periodsPerYear);
    const downside = returns.filter((r) => r < 0);
    if (downside.length >= 2) {
      const dStd = Math.sqrt(Math.max(0, downside.reduce((a, b) => a + b ** 2, 0) / downside.length));
      if (dStd > 1e-12) sortinoRatio = (meanR / dStd) * Math.sqrt(periodsPerYear);
    }
  }
  return { sharpeRatio, sortinoRatio };
}

function buildAlignedCohort(poolRuns, primaryCurve, { initialCapitalUsd, isDaily, periodsPerYear }) {
  const keyFn = (iso) => (isDaily ? String(iso || '').slice(0, 10) : String(iso || '').slice(0, 13));
  const series = poolRuns.map((entry) => {
    const byKey = new Map();
    for (const pt of entry.result.equityCurve) byKey.set(keyFn(pt.iso), pt);
    return { entry, byKey, lastEq: initialCapitalUsd, lastBh: initialCapitalUsd };
  });

  const combinedCurve = [];
  const barReturns = [];
  let peakEq = initialCapitalUsd;
  let maxDdPct = 0;

  for (const basePt of primaryCurve) {
    const k = keyFn(basePt.iso);
    let sumEq = 0;
    let sumBh = 0;
    for (const p of series) {
      const hit = p.byKey.get(k);
      if (hit) {
        p.lastEq = hit.equityUsd;
        p.lastBh = hit.benchmarkUsd;
      }
      sumEq += p.lastEq;
      sumBh += p.lastBh;
    }
    const eq = sumEq / series.length;
    const bh = sumBh / series.length;
    if (eq > peakEq) peakEq = eq;
    const ddPct = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
    if (combinedCurve.length > 0) {
      const prev = combinedCurve[combinedCurve.length - 1].equityUsd;
      if (prev > 0) barReturns.push((eq - prev) / prev);
    }
    combinedCurve.push({
      ts: basePt.ts,
      iso: basePt.iso,
      dateKey: k,
      equityUsd: roundNum(eq, 2),
      benchmarkUsd: roundNum(bh, 2),
      drawdownPct: roundNum(ddPct, 2)
    });
  }

  const finalEq = combinedCurve.length ? combinedCurve[combinedCurve.length - 1].equityUsd : initialCapitalUsd;
  const finalBh = combinedCurve.length ? combinedCurve[combinedCurve.length - 1].benchmarkUsd : initialCapitalUsd;
  const totalReturnPct = ((finalEq - initialCapitalUsd) / initialCapitalUsd) * 100;
  const buyAndHoldReturnPct = ((finalBh - initialCapitalUsd) / initialCapitalUsd) * 100;
  const { sharpeRatio, sortinoRatio } = computeSharpeSortino(barReturns, periodsPerYear);
  const totalTrades = poolRuns.reduce((s, r) => s + r.result.metrics.tradeCount, 0);
  const totalWins = poolRuns.reduce((s, r) => s + r.result.trades.filter((t) => t.pnlUsd > 0).length, 0);
  const avgFriction = poolRuns.reduce((s, r) => s + r.result.metrics.totalFrictionUsd, 0) / poolRuns.length;
  const avgSlip = poolRuns.reduce((s, r) => s + (r.result.metrics.avgDynamicSlippageBps || 0), 0) / poolRuns.length;
  const maxSlip = Math.max(...poolRuns.map((r) => r.result.metrics.maxDynamicSlippageBps || 0));

  return {
    metrics: {
      initialCapitalUsd,
      finalEquityUsd: roundNum(finalEq, 2),
      totalReturnPct: roundNum(totalReturnPct, 2),
      buyAndHoldReturnPct: roundNum(buyAndHoldReturnPct, 2),
      excessReturnPct: roundNum(totalReturnPct - buyAndHoldReturnPct, 2),
      sharpeRatio: roundNum(sharpeRatio, 2),
      sortinoRatio: roundNum(sortinoRatio, 2),
      maxDrawdownPct: roundNum(maxDdPct, 2),
      tradeCount: totalTrades,
      winRatePct: totalTrades > 0 ? roundNum((totalWins / totalTrades) * 100, 1) : 0,
      totalFrictionUsd: roundNum(avgFriction, 2),
      totalFrictionPct: roundNum((avgFriction / initialCapitalUsd) * 100, 3),
      avgDynamicSlippageBps: roundNum(avgSlip, 2),
      maxDynamicSlippageBps: roundNum(maxSlip, 2)
    },
    equityCurve: combinedCurve
  };
}

async function computeEdgeBacktest(body) {
  const token = body.token || 'JUP';
  const base = findTokenBySymbolOrMint(token);
  if (!base) throw Object.assign(new Error(`Unknown token: "${token}"`), { statusCode: 400 });

  const strategy = body.strategy || 'mean-reversion';
  const rawDays = body.days != null ? Number(body.days) : 90;
  const { timeframe, timeframeLabel, limit } = resolveWindowConfig({ days: rawDays });
  const isDaily = timeframe === 'day';
  const periodsPerYear = isDaily ? 365 : 24 * 365;
  const capital = orderNumber(body.initialCapitalUsd ?? 10000, 'capital', 100, 1000000, 2);
  const normalizedCohort = String(body.cohort || 'survivorship-free').toLowerCase() === 'live-only' ? 'live-only' : 'survivorship-free';
  const useDynamic = body.dynamicSlippage !== false && String(body.dynamicSlippage).toLowerCase() !== 'false';

  const pools = body.poolsPayload ? normalizePoolsForMint(body.poolsPayload, base.mint) : [];
  const basePools = pools.filter((p) => p.isTargetBase);
  const scorePool = (p) => Math.sqrt(Math.max(1, p.reserveUsd) * Math.max(1, p.volume24hUsd));
  const primaryPool =
    (basePools.length ? [...basePools].sort((a, b) => scorePool(b) - scorePool(a))[0] : null) ||
    pools[0] ||
    body.primaryPoolMeta ||
    null;

  if (!primaryPool) {
    throw Object.assign(new Error(`No Solana DEX pool found for ${base.symbol}`), { statusCode: 422 });
  }

  const asOfSec = Date.now() / 1000;
  const parsed = closedCandleWindow(computeHourlyVolatilityFromOhlcv(body.primaryOhlcvPayload), timeframe, limit, asOfSec);
  if (parsed.candles.length < 10) {
    throw Object.assign(new Error(`Insufficient OHLCV candles (${parsed.candles.length}) for ${base.symbol}`), { statusCode: 422 });
  }

  let decimals = base.decimals;
  const [slotInfo, supplyInfo, jupSeed] = await Promise.all([
    getSolanaSlot(),
    decimals == null ? getSplTokenSupply(base.mint) : Promise.resolve({ ok: false }),
    body.slippageBps == null && base.decimals != null
      ? simulateRoundTripExecution({ mint: base.mint, decimals: base.decimals, notionalUsd: capital }).catch(() => null)
      : Promise.resolve(null)
  ]);
  if (supplyInfo.ok && decimals == null) decimals = supplyInfo.decimals;

  let effectiveSlippageBps =
    body.slippageBps != null && Number.isFinite(Number(body.slippageBps)) ? Number(body.slippageBps) : null;
  let slippageSource = 'USER_OVERRIDE';
  if (effectiveSlippageBps == null) {
    if (jupSeed?.routable && Number.isFinite(jupSeed.buyImpactBps)) {
      effectiveSlippageBps = Math.max(2, roundNum(Math.abs(jupSeed.buyImpactBps), 2));
      slippageSource = `LIVE_JUPITER_${capital}USD_QUOTE`;
    } else {
      effectiveSlippageBps = 30;
      slippageSource = 'FALLBACK_CONSERVATIVE_30BPS';
    }
  }

  const defaultLookback = isDaily ? 10 : 12;
  const reqLb = body.lookback != null && Number.isFinite(Number(body.lookback)) ? Number(body.lookback) : defaultLookback;
  const safeLookback = Math.max(4, Math.min(Math.floor(parsed.candles.length / 3), Math.round(reqLb)));

  const strategyParams = {
    strategy,
    initialCapitalUsd: capital,
    lookback: safeLookback,
    entryZ: Number(body.entryZ) || 1.35,
    exitZ: Number.isFinite(Number(body.exitZ)) ? Number(body.exitZ) : 0,
    maxAnnualVolPct: Number(body.maxAnnualVolPct) || 180,
    stopLossBps: Number(body.stopLossBps) || 350,
    feeBps: orderNumber(body.feeBps ?? 25, 'fee', 0, 10000, 4),
    slippageBps: effectiveSlippageBps,
    baseSlippageBps: effectiveSlippageBps,
    dynamicSlippage: useDynamic,
    timeframe
  };

  const liveResult = runBacktestOnCandles(parsed.candles, {
    ...strategyParams,
    poolReserveUsd: primaryPool.reserveUsd > 0 ? primaryPool.reserveUsd : 500000
  });

  const livePoolEntry = {
    symbol: base.symbol,
    name: base.name,
    poolName: primaryPool.name,
    poolAddress: primaryPool.address,
    dexName: primaryPool.dexName,
    reserveUsd: roundNum(primaryPool.reserveUsd, 2),
    cohortRole: 'LIVE_PRIMARY',
    selectionReason: `Primary active Solana DEX pool for ${base.symbol}`,
    candleCount: parsed.candleCount,
    firstCandleUtc: parsed.candles[0]?.iso || null,
    lastCandleUtc: parsed.candles[parsed.candles.length - 1]?.iso || null,
    avgBarVolumeUsd: roundNum(parsed.candles.reduce((s, c) => s + (c.volumeUsd || 0), 0) / parsed.candles.length, 2),
    ohlcvEndpoint: body.primaryOhlcvEndpoint || null,
    result: liveResult
  };

  const depletedRuns = [];
  const depletedMap = body.depletedOhlcvByAddress || {};
  if (normalizedCohort === 'survivorship-free') {
    for (const pool of DEPLETED_SOLANA_POOLS) {
      if (pool.address === primaryPool.address) continue;
      const raw = depletedMap[pool.address];
      if (!raw) continue;
      const depParsed = closedCandleWindow(computeHourlyVolatilityFromOhlcv(raw), timeframe, limit, asOfSec, parsed.candles);
      if (depParsed.candles.length < Math.max(safeLookback + 3, 10)) continue;
      const depLookback = Math.max(4, Math.min(Math.floor(depParsed.candles.length / 3), safeLookback));
      const depResult = runBacktestOnCandles(depParsed.candles, {
        ...strategyParams,
        lookback: depLookback,
        poolReserveUsd: pool.reserveUsd
      });
      depletedRuns.push({
        symbol: pool.symbol,
        name: pool.name,
        poolName: pool.poolName,
        poolAddress: pool.address,
        dexName: pool.dexName,
        reserveUsd: pool.reserveUsd,
        cohortRole: pool.cohortRole,
        selectionReason: pool.selectionReason,
        candleCount: depParsed.candleCount,
        firstCandleUtc: depParsed.candles[0]?.iso || null,
        lastCandleUtc: depParsed.candles[depParsed.candles.length - 1]?.iso || null,
        avgBarVolumeUsd: roundNum(depParsed.candles.reduce((s, c) => s + (c.volumeUsd || 0), 0) / depParsed.candles.length, 2),
        ohlcvEndpoint: `https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool.address}/ohlcv/${timeframe}`,
        result: depResult
      });
    }
  }

  const allPoolRuns = [livePoolEntry, ...depletedRuns];
  const survivorshipPortfolio =
    depletedRuns.length > 0
      ? buildAlignedCohort(allPoolRuns, liveResult.equityCurve, { initialCapitalUsd: capital, isDaily, periodsPerYear })
      : {
          metrics: liveResult.metrics,
          equityCurve: liveResult.equityCurve.map((pt) => ({
            ts: pt.ts,
            iso: pt.iso,
            dateKey: isDaily ? pt.iso.slice(0, 10) : pt.iso.slice(0, 13),
            equityUsd: pt.equityUsd,
            benchmarkUsd: pt.benchmarkUsd,
            drawdownPct: pt.drawdownPct
          }))
        };

  const survivorshipBiasGapPct = roundNum(liveResult.metrics.totalReturnPct - survivorshipPortfolio.metrics.totalReturnPct, 2);
  const benchmarkSurvivorshipGapPct = roundNum(
    liveResult.metrics.buyAndHoldReturnPct - survivorshipPortfolio.metrics.buyAndHoldReturnPct,
    2
  );
  const observedSlot = (slotInfo.ok ? slotInfo.slot : null) || jupSeed?.contextSlot || null;

  return {
    generatedAt: new Date().toISOString(),
    token: { symbol: base.symbol, name: base.name, mint: base.mint, decimals: decimals ?? 6, cgId: base.cgId || null },
    solana: { rpcSlot: observedSlot, rpcConnected: Boolean(slotInfo.ok || observedSlot), rpcUrl: CONFIG.solanaRpcUrl },
    pool: {
      address: primaryPool.address,
      name: primaryPool.name,
      dexName: primaryPool.dexName,
      reserveUsd: primaryPool.reserveUsd
    },
    provenance: {
      candleCount: parsed.candleCount,
      timeframe: timeframeLabel,
      days: rawDays,
      firstCandleUtc: parsed.candles[0]?.iso || null,
      lastCandleUtc: parsed.candles[parsed.candles.length - 1]?.iso || null,
      executionModel: useDynamic
        ? 'Next-Bar Open Fill (Zero Look-Ahead) + Dynamic Reserve/Volume Slippage'
        : 'Next-Bar Open Fill (Zero Look-Ahead) + Flat Slippage',
      ohlcvEndpoint: body.primaryOhlcvEndpoint || null,
      cohortPoolsVerified: allPoolRuns.length
    },
    parameters: {
      strategy,
      days: rawDays,
      hours: rawDays * 24,
      timeframe: timeframeLabel,
      cohort: normalizedCohort,
      dynamicSlippage: useDynamic,
      initialCapitalUsd: capital,
      lookback: safeLookback,
      entryZ: strategyParams.entryZ,
      exitZ: strategyParams.exitZ,
      maxAnnualVolPct: strategyParams.maxAnnualVolPct,
      stopLossBps: strategyParams.stopLossBps,
      feeBps: strategyParams.feeBps,
      slippageBps: effectiveSlippageBps,
      slippageSource
    },
    ...liveResult,
    cohortComparison: {
      mode: normalizedCohort,
      alignmentKey: isDaily ? 'UTC_DAY' : 'UTC_HOUR',
      livePoolCount: 1,
      depletedPoolCount: depletedRuns.length,
      totalCohortPools: allPoolRuns.length,
      survivorshipBiasGapPct,
      benchmarkSurvivorshipGapPct,
      interpretation:
        depletedRuns.length > 0
          ? `Live-only ${base.symbol} returned ${liveResult.metrics.totalReturnPct}% vs ${survivorshipPortfolio.metrics.totalReturnPct}% across this selected comparison (${allPoolRuns.length} real pools incl. ${depletedRuns.map((d) => d.symbol).join(', ')}) with a ${survivorshipBiasGapPct >= 0 ? '+' : ''}${survivorshipBiasGapPct} percentage point return gap.`
          : normalizedCohort === 'live-only' ? 'Live-only mode selected.' : 'No comparable depleted pools returned.',
      liveOnly: { metrics: liveResult.metrics, equityCurve: liveResult.equityCurve },
      survivorshipFree: survivorshipPortfolio,
      pools: allPoolRuns.map((entry) => ({
        symbol: entry.symbol,
        name: entry.name,
        poolName: entry.poolName,
        poolAddress: entry.poolAddress,
        dexName: entry.dexName,
        reserveUsd: entry.reserveUsd,
        cohortRole: entry.cohortRole,
        selectionReason: entry.selectionReason,
        candleCount: entry.candleCount,
        firstCandleUtc: entry.firstCandleUtc,
        lastCandleUtc: entry.lastCandleUtc,
        avgBarVolumeUsd: entry.avgBarVolumeUsd,
        ohlcvEndpoint: entry.ohlcvEndpoint,
        metrics: {
          totalReturnPct: entry.result.metrics.totalReturnPct,
          buyAndHoldReturnPct: entry.result.metrics.buyAndHoldReturnPct,
          excessReturnPct: entry.result.metrics.excessReturnPct,
          maxDrawdownPct: entry.result.metrics.maxDrawdownPct,
          sharpeRatio: entry.result.metrics.sharpeRatio,
          tradeCount: entry.result.metrics.tradeCount,
          winRatePct: entry.result.metrics.winRatePct,
          avgDynamicSlippageBps: entry.result.metrics.avgDynamicSlippageBps,
          maxDynamicSlippageBps: entry.result.metrics.maxDynamicSlippageBps,
          totalFrictionUsd: entry.result.metrics.totalFrictionUsd
        }
      }))
    },
    attribution: CONFIG.attribution
  };
}

// =========================================================================
// EDGE COMPUTE LONG-TAIL LEADERBOARD (on-demand progressive disclosure)
// =========================================================================
function normalizeGtPools(payload) {
  const included = Array.isArray(payload?.included) ? payload.included : [];
  const dexMap = new Map();
  const tokMap = new Map();
  for (const item of included) {
    if (item?.type === 'dex') dexMap.set(item.id, item?.attributes?.name || item.id);
    if (item?.type === 'token') tokMap.set(item.id, item?.attributes || {});
  }
  return (Array.isArray(payload?.data) ? payload.data : []).map((item) => {
    const a = item?.attributes || {};
    const rel = item?.relationships || {};
    const dexId = rel?.dex?.data?.id || 'unknown';
    const baseId = rel?.base_token?.data?.id || '';
    const baseMint = baseId.replace(/^solana_/, '');
    const buys = Number(a.transactions?.h24?.buys || 0);
    const sells = Number(a.transactions?.h24?.sells || 0);
    const tot = buys + sells;
    return {
      poolAddress: a.address || item.id?.replace(/^solana_/, ''),
      poolName: a.name || 'Unknown',
      dexName: dexMap.get(dexId) || dexId,
      baseSymbol: (tokMap.get(baseId)?.symbol || a.name?.split('/')[0] || 'TOKEN').trim(),
      baseMint,
      spotPriceUsd: Number(a.base_token_price_usd || 0),
      reserveUsd: roundNum(Number(a.reserve_in_usd || 0), 2),
      volume24hUsd: roundNum(Number(a.volume_usd?.h24 || 0), 2),
      txOfiPct: tot > 0 ? roundNum(((buys - sells) / tot) * 100, 1) : 0
    };
  });
}

function computeEdgeLeaderboard(body) {
  const pools = normalizeGtPools(body.trendingPayload).slice(0, 14);
  const cgPrices = body.trendingCgPrices || {};
  for (const tp of pools) {
    const cg = cgPrices[tp.baseMint] || cgPrices[tp.baseMint?.toLowerCase?.()];
    if (cg?.usd && tp.spotPriceUsd > 0) {
      tp.cgPriceUsd = Number(cg.usd);
      const rawBps = ((tp.spotPriceUsd - tp.cgPriceUsd) / tp.cgPriceUsd) * 10000;
      // Avoid displaying misleading 0.0 bps when GeckoTerminal onchain token price equals a single-pool self-reference
      tp.spotVsCgBps =
        cg.source === 'geckoterminal_onchain' && Math.abs(rawBps) < 0.05 ? null : roundNum(rawBps, 2);
    } else {
      tp.cgPriceUsd = null;
      tp.spotVsCgBps = null;
    }
  }
  const opportunities = pools
    .filter((p) => (p.spotVsCgBps != null && Math.abs(p.spotVsCgBps) >= 35) || Math.abs(p.txOfiPct || 0) >= 15)
    .map((p) => ({
      id: `pool:${p.poolAddress}`,
      vertical: 'LONG_TAIL_DISLOCATION',
      symbol: p.baseSymbol,
      name: p.poolName,
      mint: p.baseMint,
      edgeBps: p.spotVsCgBps,
      venues: p.dexName
    }));
  return {
    generatedAt: new Date().toISOString(),
    opportunities,
    trendingPools: pools,
    attribution: CONFIG.attribution
  };
}

// =========================================================================
// WORKER FETCH ENTRYPOINT + CLOUDFLARE EDGE CACHE (45s TTL on GET JSON)
// =========================================================================
const CACHEABLE_GET_ROUTES = new Set([
  '/api/rwa-scanner',
  '/api/perp-basis',
  '/api/slicer',
  '/api/stress-curve',
  '/api/wallet-audit',
  '/api/backtest',
  '/api/leaderboard',
  '/api/spread-matrix',
  '/api/microstructure',
  '/api/actions/safe-swap'
]);

export default {
  async fetch(request, env, ctx) {
    const response = await router.fetch(request, env, ctx);
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
    return new Response(request.method === 'HEAD' ? null : response.body, {
      status: response.status, statusText: response.statusText, headers
    });
  }
};

const router = {
  async fetch(request, env, ctx) {
    setRuntimeEnv({
      COINGECKO_API_KEY: env?.COINGECKO_API_KEY || '',
      COINGECKO_API_TIER: env?.COINGECKO_API_TIER || 'auto',
      SOLANA_RPC_URL: env?.SOLANA_RPC_URL || 'https://solana-rpc.publicnode.com'
    });

    const url = new URL(request.url);
    const pathname = url.pathname;
    const q = url.searchParams;
    const rawMethod = (request.method || 'GET').toUpperCase();
    const isHead = rawMethod === 'HEAD';
    const method = isHead ? 'GET' : rawMethod;

    const finalizeHead = (res) => {
      if (!isHead || !res) return res;
      return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
    };

    if (rawMethod === 'OPTIONS') {
      return new Response(null, { status: 204, headers: SOLANA_ACTIONS_HEADERS });
    }

    // Serve bundled static assets (GET and HEAD)
    if (method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC_ASSETS, pathname)) {
      const asset = STATIC_ASSETS[pathname];
      return new Response(isHead ? null : asset.body, {
        status: 200,
        headers: {
          'content-type': asset.contentType,
          'cache-control': 'no-cache, must-revalidate',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'strict-origin-when-cross-origin'
        }
      });
    }

    // Check Cloudflare Edge Cache for GET JSON API routes
    const edgeCache = typeof caches !== 'undefined' ? caches.default : null;
    const canCacheGet =
      method === 'GET' &&
      CACHEABLE_GET_ROUTES.has(pathname) &&
      q.get('format') !== 'csv' &&
      q.get('nocache') !== '1';
    const cacheKey = canCacheGet ? new Request(url.toString(), { method: 'GET' }) : null;

    if (edgeCache && cacheKey) {
      const hit = await edgeCache.match(cacheKey);
      if (hit) return finalizeHead(hit);
    }

    const maybeCacheAndReturn = (response, ttlSec = 45) => {
      if (edgeCache && cacheKey && response.status === 200) {
        const cloned = new Response(response.body, response);
        cloned.headers.set('cache-control', `public, max-age=${ttlSec}`);
        const putPromise = edgeCache.put(cacheKey, cloned.clone());
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(putPromise);
        return finalizeHead(cloned);
      }
      return finalizeHead(response);
    };

    const sanitizeTokenParam = (raw, fallback) => {
      const val = String(raw || fallback || '').trim();
      if (!val) return fallback || '';
      if (val.length > 64 || /[<>'"\r\n]/.test(val)) {
        throw Object.assign(new Error('Invalid token symbol or Solana SPL mint address.'), { statusCode: 400 });
      }
      return val;
    };

    try {
      // Solana Actions discovery
      if (pathname === '/actions.json' && method === 'GET') {
        return jsonResponse(buildActionsJson(), 200, SOLANA_ACTIONS_HEADERS);
      }

      // Solana Actions / Blink v2.1.3
      if (pathname === '/api/actions/safe-swap' || pathname === '/actions/safe-swap') {
        if (method === 'GET') {
          const token = q.get('token') || 'JUP';
          const amountUsd = orderNumber(q.get('amount') ?? q.get('size') ?? 500, 'amountUsd', 1, 250000, 2);
          const maxImpactBps = orderNumber(q.get('maxImpactBps') ?? 50, 'maxImpactBps', 5, 2000);
          const payload = await buildSafeSwapActionGet({ origin: url.origin, token, amountUsd, maxImpactBps });
          return maybeCacheAndReturn(jsonResponse(payload, 200, SOLANA_ACTIONS_HEADERS), 30);
        }
        if (method === 'POST') {
          const body = await readJsonBody(request);
          validateOrderInputs(body);
          const token = q.get('token') || body.token || 'JUP';
          const amountUsd = orderNumber(q.get('amount') ?? body.amount ?? body.amountUsd ?? 100, 'amountUsd', 1, 250000, 2);
          const slippageBps = orderNumber(q.get('slippageBps') ?? body.slippageBps ?? 50, 'slippageBps', 5, 2500);
          const payload = await buildSafeSwapActionPost({
            account: body.account,
            token,
            amountUsd,
            slippageBps
          });
          return jsonResponse(payload, 200, SOLANA_ACTIONS_HEADERS);
        }
        return jsonResponse({ error: 'Only GET, POST, OPTIONS supported.' }, 405, SOLANA_ACTIONS_HEADERS);
      }

      // Non-custodial Mainnet simulateTransaction dry-run (KRW 0)
      if (pathname === '/api/simulate-slice') {
        if (method !== 'POST') return jsonResponse({ error: 'Use POST /api/simulate-slice' }, 405);
        const body = await readJsonBody(request);
        validateOrderInputs(body);
        const report = await simulateSafeSwapSlice({
          token: body.token || q.get('token') || 'JUP',
          amountUsd: orderNumber(body.amountUsd ?? body.amount ?? q.get('amountUsd') ?? 500, 'amount', 1, 250000, 2),
          slippageBps: orderNumber(body.slippageBps ?? q.get('slippageBps') ?? 50, 'slippage', 5, 2500),
          userPublicKey: body.userPublicKey || body.account || null
        });
        return jsonResponse(report, report.ok ? 200 : 422);
      }

      // =====================================================================
      // HYBRID EDGE COMPUTE ENDPOINTS (Browser IP CoinGecko -> Worker Math)
      // =====================================================================
      if (method === 'POST' && pathname === '/api/edge/rwa') {
        const body = await readJsonBody(request);
        validateOrderInputs(body);
        const report = await computeEdgeRwaReport(body);
        return jsonResponse(report, 200);
      }

      if (method === 'POST' && pathname === '/api/edge/perp-basis') {
        const body = await readJsonBody(request);
        validateOrderInputs(body);
        const report = await computeEdgePerpReport(body);
        return jsonResponse(report, 200);
      }

      if (method === 'POST' && pathname === '/api/edge/slicer') {
        const body = await readJsonBody(request);
        validateOrderInputs(body);
        const report = await runWorkerSlicer(body);
        return jsonResponse(report, 200);
      }

      if (method === 'POST' && pathname === '/api/edge/stress-curve') {
        const body = await readJsonBody(request);
        validateOrderInputs(body);
        const report = await computeEdgeStressCurve(body);
        return jsonResponse(report, 200);
      }

      if (method === 'POST' && pathname === '/api/edge/wallet-audit') {
        const body = await readJsonBody(request);
        if (body.phase === 'parse') {
          const parsed = await parseWalletOnWorker({
            address: body.address || PRESET_WALLETS[2].address,
            limit: parseOptionalNumber(body.limit) ?? 12
          });
          return jsonResponse(parsed, 200);
        }
        if (body.phase === 'full') {
          const cleanAddress = String(body.address || PRESET_WALLETS[2].address).trim();
          if (!isValidSolanaAddress(cleanAddress)) {
            throw Object.assign(new Error(`Invalid Solana wallet address: "${cleanAddress}"`), { statusCode: 400 });
          }
          const rawTxs = Array.isArray(body.txs) ? body.txs : [];
          const parsedSwaps = [];
          for (const tx of rawTxs) {
            const sw = parseSolanaSwapFromRpcTx(tx, cleanAddress);
            if (sw) parsedSwaps.push(sw);
          }
          const report = scoreWalletSwaps({
            address: cleanAddress,
            parsedSwaps,
            allSigsCount: Number(body.allSigsCount) || rawTxs.length,
            okSigsCount: Number(body.okSigsCount) || rawTxs.length,
            rpcUrl: body.rpcUrl || CONFIG.solanaRpcUrl,
            cgSimple: body.cgSimple || {},
            onchainMulti: body.onchainMulti || { data: [] },
            sources: body.sources || {}
          });
          return jsonResponse(report, 200);
        }
        const report = scoreWalletSwaps(body);
        return jsonResponse(report, 200);
      }

      if (method === 'POST' && pathname === '/api/edge/backtest') {
        const body = await readJsonBody(request);
        const report = await computeEdgeBacktest(body);
        return jsonResponse(report, 200);
      }

      if (method === 'POST' && pathname === '/api/edge/leaderboard') {
        const body = await readJsonBody(request);
        return jsonResponse(computeEdgeLeaderboard(body), 200);
      }

      if (method !== 'GET') {
        return jsonResponse({ error: `Method ${method} not allowed on ${pathname}.` }, 405);
      }

      // =====================================================================
      // DIRECT GET API ENDPOINTS (full parity with src/server.mjs)
      // =====================================================================
      if (pathname === '/api/health') {
        const slot = await getSolanaSlot();
        const tier = resolveCoinGeckoTier();
        return finalizeHead(jsonResponse({
          status: 'ok',
          service: 'SolSpread',
          version: CONFIG.version,
          runtime: 'cloudflare-workers-free',
          nonCustodial: true,
          simulationEnabled: true,
          actionsSpec: '2.1.3',
          timestamp: new Date().toISOString(),
          coingeckoTier: tier,
          coingeckoKeyConfigured: tier.hasKey,
          solana: slot,
          catalog: getCatalogSummary(),
          rwaCatalog: RWA_CATALOG,
          presetWallets: PRESET_WALLETS,
          attribution: CONFIG.attribution
        }));
      }

      const tier = resolveCoinGeckoTier();

      if (pathname === '/api/slicer') {
        const token = q.get('token') || 'DRIFT';
        const totalSizeUsd = orderNumber(q.get('size') ?? q.get('totalSizeUsd') ?? 5000, 'totalSizeUsd', 50, 250000, 2);
        const maxImpactBps = orderNumber(q.get('maxImpactBps') ?? 50, 'maxImpactBps', 5, 2000);
        const intervalSec = orderNumber(q.get('intervalSec') ?? 30, 'intervalSec', 5, 3600);
        const cexFeeBps = parseOptionalNumber(q.get('cexFeeBps')) ?? CONFIG.defaultCexFeeBps;
        const report = tier.hasKey
          ? await computeTwapSlicePlan({ token, totalSizeUsd, maxImpactBps, intervalSec, cexFeeBps })
          : await runWorkerSlicer({ token, totalSizeUsd, maxImpactBps, intervalSec, cexFeeBps });
        if (q.get('format') === 'csv') return csvResponse(`solspread-twap-${report.token.symbol.toLowerCase()}.csv`, twapSlicerToCsv(report));
        return maybeCacheAndReturn(jsonResponse(report, 200), 45);
      }

      if (pathname === '/api/rwa-scanner') {
        const notionalUsd = orderNumber(q.get('notional') ?? 1000, 'notionalUsd', 10, 250000, 2);
        const issuerFeeBps = parseOptionalNumber(q.get('issuerFeeBps') ?? q.get('cexFeeBps')) ?? CONFIG.defaultCexFeeBps;
        const full = q.get('full') === '1' || q.get('full') === 'true';
        const assets = full ? RWA_CATALOG : RWA_CATALOG.slice(0, 5);
        let report;
        if (tier.hasKey) {
          report = await scanRwaOpportunities({ notionalUsd, issuerFeeBps, assets });
        } else {
          // Fast single-attempt public fetch with automatic GeckoTerminal multi-token fallback (never stalls 37s!)
          let rwaItems = [];
          let gtPayload = null;
          let srcEp = null;
          try {
            srcEp = 'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&category=xstocks-ecosystem&order=market_cap_desc&per_page=30&page=1&price_change_percentage=1h,24h,7d';
            rwaItems = await fastFetchJson(srcEp, 5000);
          } catch {
            try {
              const mints = assets.map((a) => a.mint).join(',');
              srcEp = `https://api.geckoterminal.com/api/v2/networks/solana/tokens/multi/${encodeURIComponent(mints)}`;
              gtPayload = await fastFetchJson(srcEp, 5500);
            } catch {
              gtPayload = null;
            }
          }
          report = await computeEdgeRwaReport({
            notionalUsd,
            issuerFeeBps,
            full,
            rwaMarketItems: Array.isArray(rwaItems) ? rwaItems : [],
            gtTokensPayload: gtPayload,
            sourceEndpoint: srcEp
          });
        }
        if (q.get('format') === 'csv') return csvResponse('solspread-rwa-scanner.csv', rwaScannerToCsv(report));
        return maybeCacheAndReturn(jsonResponse(report, 200), 45);
      }

      if (pathname === '/api/perp-basis') {
        const notionalUsd = orderNumber(q.get('notional') ?? 1000, 'notionalUsd', 10, 250000, 2);
        const perpFeeBps = parseOptionalNumber(q.get('perpFeeBps')) ?? 5;
        const holdDays = parseOptionalNumber(q.get('holdDays')) ?? 30;
        if (tier.hasKey) {
          const report = await scanPerpBasisCarry({ notionalUsd, perpFeeBps, holdDays });
          if (q.get('format') === 'csv') return csvResponse('solspread-perp-basis.csv', perpBasisToCsv(report));
          return maybeCacheAndReturn(jsonResponse(report, 200), 45);
        }
        // Fast single-shot public derivatives check (no 37s retry storm if shared Worker IP is 429'd)
        const tickersByExchange = {};
        const exchangeEndpoints = {};
        let anyLoaded = false;
        let lastFeedError;
        for (const exId of ['binance_futures', 'bybit', 'hyperliquid']) {
          const ep = `https://api.coingecko.com/api/v3/derivatives/exchanges/${exId}?include_tickers=unexpired`;
          try {
            const p = await fastFetchJson(ep, 5500);
            tickersByExchange[exId] = { id: exId, name: p?.name || exId, tickers: Array.isArray(p?.tickers) ? p.tickers.filter(validFundingTick) : [] };
            exchangeEndpoints[exId] = ep;
            if (tickersByExchange[exId].tickers.length > 0) anyLoaded = true;
          } catch (err) {
            lastFeedError = err;
            tickersByExchange[exId] = { id: exId, name: exId, tickers: [] };
          }
        }
        if (!anyLoaded) {
          if (lastFeedError?.httpStatus === 429) throw lastFeedError;
          throw Object.assign(new Error('No current funding rates'), { statusCode: 503 });
        }
        const report = await computeEdgePerpReport({ notionalUsd, perpFeeBps, holdDays, tickersByExchange, exchangeEndpoints });
        if (q.get('format') === 'csv') return csvResponse('solspread-perp-basis.csv', perpBasisToCsv(report));
        return maybeCacheAndReturn(jsonResponse(report, 200), 45);
      }

      if (pathname === '/api/wallet-audit') {
        const address = (q.get('address') || PRESET_WALLETS[2].address).trim();
        if (!isValidSolanaAddress(address)) {
          throw Object.assign(new Error('Invalid Solana wallet address.'), { statusCode: 400 });
        }
        const limit = parseOptionalNumber(q.get('limit')) ?? 12;
        let report;
        if (tier.hasKey) {
          report = await auditWalletExecution({ address, limit });
        } else {
          let parsed;
          try {
            parsed = await parseWalletOnWorker({ address, limit });
          } catch (rpcErr) {
            return jsonResponse(
              {
                error: `Public Solana RPC rate-limited shared Cloudflare edge IP (${rpcErr.message}). Open the web UI to run via visitor-IP Hybrid Edge Bridge or configure a dedicated SOLANA_RPC_URL.`,
                code: 'UPSTREAM_RPC_SHARED_IP_BLOCKED',
                attribution: CONFIG.attribution
              },
              503,
              { 'retry-after': '30' }
            );
          }
          let cgSimple = {};
          let onchainMulti = { data: [] };
          const mints = parsed.uniqueMints;
          const sources = {};
          if (mints.length > 0) {
            const gtUrl = `https://api.geckoterminal.com/api/v2/networks/solana/tokens/multi/${encodeURIComponent(mints.join(','))}`;
            const tasks = [fastFetchJson(gtUrl, 5500)];
            // Public /simple/token_price/solana rejects >1 contract address with HTTP 400 (error 10012)
            const cgUrl =
              mints.length === 1
                ? `https://api.coingecko.com/api/v3/simple/token_price/solana?contract_addresses=${encodeURIComponent(mints[0])}&vs_currencies=usd`
                : null;
            if (cgUrl) tasks.push(fastFetchJson(cgUrl, 4500));
            const [gtRes, cgRes] = await Promise.allSettled(tasks);
            if (gtRes.status === 'fulfilled') {
              onchainMulti = gtRes.value;
              sources.coingeckoOnchainTokens = gtUrl;
            }
            if (cgRes && cgRes.status === 'fulfilled') {
              cgSimple = cgRes.value;
              sources.coingeckoPrices = cgUrl;
            }
          }
          report = scoreWalletSwaps({ ...parsed, cgSimple, onchainMulti, sources });
        }
        if (q.get('format') === 'csv') return csvResponse(`solspread-wallet-audit-${address.slice(0, 6)}.csv`, walletAuditToCsv(report));
        return maybeCacheAndReturn(jsonResponse(report, 200), 45);
      }

      if (pathname === '/api/stress-curve') {
        const token = sanitizeTokenParam(q.get('token'), 'DRIFT');
        const customSizeUsd = orderNumber(q.get('size') ?? 5000, 'customSizeUsd', 100, 250000, 2);
        const maxImpactBps = orderNumber(q.get('maxImpactBps') ?? 50, 'maxImpactBps', 5, 2000);
        const cexFeeBps = parseOptionalNumber(q.get('cexFeeBps')) ?? CONFIG.defaultCexFeeBps;
        let report;
        if (tier.hasKey) {
          report = await runSlippageStressTest({ token, customSizeUsd, maxImpactBps, cexFeeBps });
        } else {
          const base = findTokenBySymbolOrMint(token);
          if (!base) throw Object.assign(new Error(`Unknown token: "${token}"`), { statusCode: 400 });
          let poolsPayload = null;
          let srcUrl = null;
          try {
            srcUrl = `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(base.mint)}/pools?include=dex,base_token,quote_token&page=1`;
            poolsPayload = await fastFetchJson(srcUrl, 5500);
          } catch {
            poolsPayload = null;
          }
          report = await computeEdgeStressCurve({
            token,
            customSizeUsd,
            maxImpactBps,
            cexFeeBps,
            poolsPayload,
            sources: { coingeckoOnchain: srcUrl }
          });
        }
        if (q.get('format') === 'csv') return csvResponse(`solspread-stress-${report.token.symbol.toLowerCase()}.csv`, stressCurveToCsv(report));
        return maybeCacheAndReturn(jsonResponse(report, 200), 45);
      }

      if (pathname === '/api/backtest') {
        const token = sanitizeTokenParam(q.get('token'), 'JUP');
        const strategy = q.get('strategy') || 'mean-reversion';
        const days = parseOptionalNumber(q.get('days')) ?? 90;
        const hours = parseOptionalNumber(q.get('hours')) ?? null;
        const cohort = q.get('cohort') || 'survivorship-free';
        const dynamicSlippage = q.get('dynamicSlippage') !== 'false' && q.get('dynamicSlippage') !== '0';
        const initialCapitalUsd = orderNumber(q.get('capital') ?? 10000, 'capital', 100, 1000000, 2);
        const lookback = parseOptionalNumber(q.get('lookback')) ?? null;
        const entryZ = parseOptionalNumber(q.get('entryZ')) ?? 1.35;
        const exitZ = parseOptionalNumber(q.get('exitZ')) ?? 0.0;
        const maxAnnualVolPct = parseOptionalNumber(q.get('maxVol')) ?? 180;
        const stopLossBps = parseOptionalNumber(q.get('stopLossBps')) ?? 350;
        const feeBps = orderNumber(q.get('feeBps') ?? 25, 'fee', 0, 10000, 4);
        const slippageBps = parseOptionalNumber(q.get('slippageBps')) ?? null;

        let report;
        if (tier.hasKey) {
          report = await runLivePaperBacktest({
            token, strategy, days, hours, cohort, dynamicSlippage, initialCapitalUsd, lookback, entryZ, exitZ, maxAnnualVolPct, stopLossBps, feeBps, slippageBps
          });
        } else {
          const base = findTokenBySymbolOrMint(token);
          if (!base) throw Object.assign(new Error(`Unknown token: "${token}"`), { statusCode: 400 });
          const isDaily = days > 7;
          const tf = isDaily ? 'day' : 'hour';
          const lim = isDaily ? Math.max(14, Math.min(180, Math.round(days))) : Math.max(24, Math.min(168, Math.round(days * 24)));
          const poolsPayload = await fastFetchJson(
            `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(base.mint)}/pools?include=dex,base_token,quote_token&page=1`,
            5500
          );
          const pools = normalizePoolsForMint(poolsPayload, base.mint);
          const primaryPool = pools.filter(p => p.isTargetBase)
            .sort((a, b) => Math.max(1, b.reserveUsd) * Math.max(1, b.volume24hUsd) -
              Math.max(1, a.reserveUsd) * Math.max(1, a.volume24hUsd))[0] || pools[0];
          if (!primaryPool) throw Object.assign(new Error(`No active DEX pool for ${base.symbol}`), { statusCode: 422 });
          const primaryOhlcvEndpoint = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(primaryPool.address)}/ohlcv/${tf}?aggregate=1&limit=${lim + 1}${primaryPool.isTargetBase ? '' : '&token=quote'}`;
          const primaryOhlcvPayload = await fastFetchJson(primaryOhlcvEndpoint, 6000);
          const depletedOhlcvByAddress = {};
          if (cohort !== 'live-only') {
            for (const dep of DEPLETED_SOLANA_POOLS) {
              if (dep.address === primaryPool.address) continue;
              try {
                depletedOhlcvByAddress[dep.address] = await fastFetchJson(
                  `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(dep.address)}/ohlcv/${tf}?aggregate=1&limit=${lim + 1}`,
                  5500
                );
              } catch {
                // Skip if a single depleted pool rate-limits
              }
            }
          }
          report = await computeEdgeBacktest({
            token, strategy, days, cohort, dynamicSlippage, initialCapitalUsd, lookback, entryZ, exitZ, maxAnnualVolPct, stopLossBps, feeBps, slippageBps,
            poolsPayload, primaryOhlcvPayload, primaryOhlcvEndpoint, depletedOhlcvByAddress
          });
        }
        if (q.get('format') === 'csv') return csvResponse(`solspread-backtest-${report.token.symbol.toLowerCase()}.csv`, backtestTradesToCsv(report));
        return maybeCacheAndReturn(jsonResponse(report, 200), 45);
      }

      if (pathname === '/api/spread-matrix') {
        const token = q.get('token') || 'JUP';
        const cexFeeBps = parseOptionalNumber(q.get('cexFeeBps')) ?? CONFIG.defaultCexFeeBps;
        if (!tier.hasKey) {
          // Fast-fail precheck on zero-key shared Cloudflare IP so callers get a clean 503 instead of a 37s retry storm
          const base = findTokenBySymbolOrMint(token);
          if (!base) throw Object.assign(new Error(`Unknown token: "${token}"`), { statusCode: 400 });
          await fastFetchJson(
            `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(base.mint)}/pools?include=dex,base_token,quote_token&page=1`,
            5000
          );
        }
        const report = await analyzeSpreadMatrix({ token, cexFeeBps });
        if (q.get('format') === 'csv') return csvResponse(`solspread-matrix-${report.token.symbol.toLowerCase()}.csv`, spreadMatrixToCsv(report));
        return maybeCacheAndReturn(jsonResponse(report, 200), 45);
      }

      if (pathname === '/api/microstructure') {
        const token = q.get('token') || 'JUP';
        const poolAddress = q.get('pool') || null;
        if (!tier.hasKey) {
          const base = findTokenBySymbolOrMint(token);
          if (!base) throw Object.assign(new Error(`Unknown token: "${token}"`), { statusCode: 400 });
          await fastFetchJson(
            `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(base.mint)}/pools?include=dex,base_token,quote_token&page=1`,
            5000
          );
        }
        const report = await analyzeMicrostructure({ token, poolAddress });
        return maybeCacheAndReturn(jsonResponse(report, 200), 45);
      }

      if (pathname === '/api/leaderboard') {
        const notionalUsd = orderNumber(q.get('notional') ?? 1000, 'notionalUsd', 10, 250000, 2);
        const cexFeeBps = parseOptionalNumber(q.get('cexFeeBps')) ?? CONFIG.defaultCexFeeBps;
        if (tier.hasKey) {
          const report = await scanDislocationsLeaderboard({ notionalUsd, cexFeeBps });
          return maybeCacheAndReturn(jsonResponse(report, 200), 45);
        }
        const trendingPayload = await fastFetchJson(
          'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?include=dex,base_token,quote_token&page=1',
          5500
        );
        return maybeCacheAndReturn(jsonResponse(computeEdgeLeaderboard({ trendingPayload, trendingCgPrices: {} }), 200), 45);
      }

      return finalizeHead(jsonResponse({ error: `Not found: ${pathname}` }, 404));
    } catch (err) {
      const rawMsg = String(err?.message || 'Internal Worker error');
      const isValidation =
        /^(Unknown token|Invalid Solana|Invalid |Missing |Token .* not found|Malformed )/i.test(rawMsg);
      const status =
        err?.httpStatus === 429
          ? 503
          : Number(err?.statusCode) || (isValidation ? 400 : 500);
      const safeMsg = rawMsg.length > 220 ? `${rawMsg.slice(0, 217)}...` : rawMsg;
      return finalizeHead(
        jsonResponse(
          {
            error: status >= 500 ? 'Market service unavailable. Please retry shortly.' : safeMsg,
            attribution: CONFIG.attribution
          },
          status,
          status === 503 ? { 'retry-after': String(err.retryAfterSec || 30) } : {}
        )
      );
    }
  }
};
