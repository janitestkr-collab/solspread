import { CONFIG, RWA_CATALOG } from '../config.mjs';
import { getRwaMarkets, getSimpleTokenPriceByMint } from '../clients/coingecko.mjs';
import { runWithConcurrency, simulateRoundTripExecution } from '../clients/jupiter.mjs';
import { roundNum } from './spread-matrix.mjs';

/**
 * Classifies the current US Equity market session in America/New_York time.
 * Works identically in Node.js 22+ and Cloudflare Workers V8 (Web Intl API only).
 */
export function getUsEquityMarketSession(now = new Date()) {
  const dt = now instanceof Date ? now : new Date(now);
  const partsFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = Object.fromEntries(partsFmt.formatToParts(dt).map((p) => [p.type, p.value]));
  const weekday = parts.weekday || 'Mon';
  const rawHour = Number(parts.hour || 0);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(parts.minute || 0);
  const minutesOfDay = hour * 60 + minute;
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const nyTimeFormatted = `${weekday}, ${parts.month} ${parts.day}, ${parts.year} ${hh}:${mm} ET`;

  if (weekday === 'Sat' || weekday === 'Sun') {
    return {
      code: 'WEEKEND_CLOSED',
      label: 'US Equities Weekend Closed (Solana 24/7 Active)',
      isTraditionalMarketOpen: false,
      sessionNote:
        'NYSE & Nasdaq are closed for the weekend while Backed xStocks trade continuously on Solana DEXs — prime window for off-hours basis dislocation.',
      nyTimeFormatted
    };
  }

  if (minutesOfDay >= 570 && minutesOfDay < 960) {
    return {
      code: 'REGULAR_OPEN',
      label: 'US Equities Regular Session Open (09:30–16:00 ET)',
      isTraditionalMarketOpen: true,
      sessionNote:
        'Primary US equity venues are live; authorized participant mint/redeem arbitrage keeps xStocks near parity except during volatile order-flow bursts.',
      nyTimeFormatted
    };
  }

  if (minutesOfDay >= 240 && minutesOfDay < 570) {
    return {
      code: 'PRE_MARKET',
      label: 'US Equities Pre-Market (04:00–09:30 ET)',
      isTraditionalMarketOpen: false,
      sessionNote:
        'Extended pre-market session before the 09:30 ET primary auction; earnings and macro releases often widen Solana xStocks spreads.',
      nyTimeFormatted
    };
  }

  if (minutesOfDay >= 960 && minutesOfDay < 1200) {
    return {
      code: 'AFTER_HOURS',
      label: 'US Equities After-Hours (16:00–20:00 ET)',
      isTraditionalMarketOpen: false,
      sessionNote:
        'Primary cash equities are closed; after-hours earnings prints frequently create measurable Solana DEX premiums or discounts.',
      nyTimeFormatted
    };
  }

  return {
    code: 'OVERNIGHT_CLOSED',
    label: 'US Equities Overnight Closed (Solana 24/7 Active)',
    isTraditionalMarketOpen: false,
    sessionNote:
      'Traditional NYSE/Nasdaq order books are closed overnight; Solana xStocks DEX pools act as live 24/7 price discovery venues.',
    nyTimeFormatted
  };
}

/**
 * Engine A — Tokenized Stocks & RWA Off-Hours / Weekend Premium Scanner.
 * Compares CoinGecko RWA/xStocks reference pricing against live executable Jupiter
 * bidirectional quotes on Solana mainnet across Backed xStocks (NVDAx, TSLAx, SPYx, QQQx, GLDx).
 */
export async function scanRwaOpportunities({
  notionalUsd = 1000,
  issuerFeeBps = CONFIG.defaultCexFeeBps,
  assets = RWA_CATALOG.slice(0, 5)
} = {}) {
  const safeNotional = Math.max(10, Number(notionalUsd) || 1000);
  const safeIssuerFeeBps = Math.max(0, Number(issuerFeeBps) ?? CONFIG.defaultCexFeeBps);
  const targetAssets = Array.isArray(assets) && assets.length > 0 ? assets : RWA_CATALOG.slice(0, 5);
  const session = getUsEquityMarketSession(new Date());

  const rwaRes = await getRwaMarkets();
  const marketRows = Array.isArray(rwaRes.items) ? rwaRes.items : [];
  const byId = new Map();
  const bySymbol = new Map();
  for (const row of marketRows) {
    if (row?.id) byId.set(String(row.id).toLowerCase(), row);
    if (row?.rwaId) byId.set(String(row.rwaId).toLowerCase(), row);
    if (row?.symbol) bySymbol.set(String(row.symbol).toLowerCase(), row);
  }

  // Fallback contract lookup if any target xStock mint wasn't in the top category response
  const missingMints = targetAssets
    .filter((a) => !byId.has(String(a.cgId || '').toLowerCase()) && !bySymbol.has(String(a.symbol || '').toLowerCase()))
    .map((a) => a.mint);
  let mintPrices = {};
  if (missingMints.length > 0) {
    try {
      const mRes = await getSimpleTokenPriceByMint(missingMints.join(','));
      mintPrices = mRes.data || {};
    } catch {
      mintPrices = {};
    }
  }

  const txFeeBps = (CONFIG.defaultSolTxFeeUsd / safeNotional) * 10000;

  const items = await runWithConcurrency(targetAssets, 2, async (asset) => {
    const cgRow =
      byId.get(String(asset.cgId || '').toLowerCase()) ||
      byId.get(String(asset.rwaId || '').toLowerCase()) ||
      bySymbol.get(String(asset.symbol || '').toLowerCase()) ||
      null;
    const mintEntry = mintPrices[asset.mint] || mintPrices[asset.mint.toLowerCase()] || null;
    const referencePriceUsd =
      cgRow && Number.isFinite(Number(cgRow.current_price)) && Number(cgRow.current_price) > 0
        ? Number(cgRow.current_price)
        : mintEntry && Number.isFinite(Number(mintEntry.usd)) && Number(mintEntry.usd) > 0
          ? Number(mintEntry.usd)
          : null;

    const sim = await simulateRoundTripExecution({
      mint: asset.mint,
      decimals: asset.decimals ?? 8,
      notionalUsd: safeNotional
    });

    const volume24hUsd = cgRow
      ? Number(cgRow.total_volume || 0)
      : mintEntry
        ? Number(mintEntry.usd_24h_vol || 0)
        : 0;
    const marketCapUsd = cgRow ? Number(cgRow.market_cap || 0) : 0;
    const change24hPct =
      cgRow?.price_change_percentage_24h != null
        ? Number(cgRow.price_change_percentage_24h)
        : mintEntry?.usd_24h_change != null
          ? Number(mintEntry.usd_24h_change)
          : null;
    const change1hPct =
      cgRow?.price_change_percentage_1h_in_currency != null
        ? Number(cgRow.price_change_percentage_1h_in_currency)
        : null;
    const change7dPct =
      cgRow?.price_change_percentage_7d_in_currency != null
        ? Number(cgRow.price_change_percentage_7d_in_currency)
        : null;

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
      dexBuyPriceUsd && dexSellPriceUsd
        ? (dexBuyPriceUsd + dexSellPriceUsd) / 2
        : dexBuyPriceUsd || dexSellPriceUsd || null;

    const hasRef = Number.isFinite(referencePriceUsd) && referencePriceUsd > 0;
    const headlinePremiumBps =
      hasRef && dexMidPriceUsd ? ((dexMidPriceUsd - referencePriceUsd) / referencePriceUsd) * 10000 : null;
    const buyVsRefBps =
      hasRef && dexBuyPriceUsd ? ((dexBuyPriceUsd - referencePriceUsd) / referencePriceUsd) * 10000 : null;
    const sellVsRefBps =
      hasRef && dexSellPriceUsd ? ((dexSellPriceUsd - referencePriceUsd) / referencePriceUsd) * 10000 : null;

    // Direction A: Buy Solana xStock at discount, sell/redeem at reference minus issuerFeeBps & tx fee
    const netBuyDiscountBps =
      hasRef && dexBuyPriceUsd
        ? (((referencePriceUsd * (1 - safeIssuerFeeBps / 10000)) - dexBuyPriceUsd) / dexBuyPriceUsd) * 10000 - txFeeBps
        : null;

    // Direction B: Mint/buy at reference plus issuerFeeBps, sell Solana xStock at premium minus tx fee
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

    const executableEdgeUsd =
      netArbBps != null && netArbBps > 0 ? (safeNotional * netArbBps) / 10000 : 0;

    let signal = hasRef ? 'TIGHT_PARITY' : 'NO_REFERENCE';
    if (netArbBps != null && netArbBps > 0) {
      signal = bestDirection === 'BUY_SOLANA_DISCOUNT' ? 'EXECUTABLE_DISCOUNT' : 'EXECUTABLE_PREMIUM';
    } else if (
      headlinePremiumBps != null &&
      ((!session.isTraditionalMarketOpen && Math.abs(headlinePremiumBps) >= 12) ||
        Math.abs(headlinePremiumBps) >= 25)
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

  // Sort by highest netArbBps, then highest absolute headlinePremiumBps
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
  const avgAbsPremiumBps =
    absPrems.length > 0 ? absPrems.reduce((acc, v) => acc + v, 0) / absPrems.length : null;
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
      coingeckoRwa: rwaRes.meta?.endpoint || null,
      coingeckoMode: rwaRes.meta?.mode || null,
      analystEndpoints: rwaRes.meta?.analystEndpoints || [],
      tier: rwaRes.meta?.tier || null,
      jupiterEndpoint: CONFIG.jupiterQuoteUrl
    },
    attribution: CONFIG.attribution
  };
}
