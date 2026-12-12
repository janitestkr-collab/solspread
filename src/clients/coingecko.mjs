import { getEnv, resolveCoinGeckoTier, RWA_CATALOG, TOKEN_CATALOG } from '../config.mjs';

const cache = new Map();
const lastGoodCache = new Map();
const inflight = new Map();
const hostNextAt = new Map();

const ANALYST_RWA_ENDPOINTS = [
  '/rwas/list',
  '/rwas/issuers/xstocks-ecosystem',
  '/rwas/{id}',
  '/rwas/{id}/tickers'
];

const CORE_XSTOCK_IDS = [
  'nvidia-xstock',
  'tesla-xstock',
  'sp500-xstock',
  'nasdaq-xstock',
  'gold-xstock',
  'apple-xstock',
  'coinbase-xstock'
];

const DERIVATIVE_EXCHANGE_IDS = ['binance_futures', 'bybit', 'hyperliquid'];

function makeTimeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rateLimit(host, delayMs) {
  return Object.assign(new Error(`HTTP 429 rate-limited by ${host}`), {
    httpStatus: 429, retryAfterSec: Math.ceil(delayMs / 1000)
  });
}

async function politeSpace(url, isPro) {
  const host = new URL(url).host;
  const gap = isPro ? 40 : host.includes('geckoterminal') ? 2100 : 650;
  // Recheck on wake: another request may have received a Retry-After meanwhile.
  for (;;) {
    const wait = (hostNextAt.get(host) || 0) - Date.now();
    if (wait > 30000) throw rateLimit(host, wait);
    if (wait <= 0) break;
    await sleep(wait);
  }
  hostNextAt.set(host, Date.now() + gap);
}

function retryDelay(header, attempt) {
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? delay : [4000, 8000, 15000, 20000, 30000][attempt];
}

function getCache(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function setCache(key, value, ttlMs) {
  const entry = { value, expiresAt: Date.now() + ttlMs };
  if (!lastGoodCache.has(key) && lastGoodCache.size >= 256) {
    const oldest = lastGoodCache.keys().next().value;
    cache.delete(oldest);
    lastGoodCache.delete(oldest);
  }
  cache.set(key, entry);
  lastGoodCache.set(key, { value, savedAt: Date.now() });
}

function buildRestBase() {
  const { tier, hasKey } = resolveCoinGeckoTier();
  const key = getEnv('COINGECKO_API_KEY', '').trim();
  if (tier === 'pro' && hasKey) {
    return {
      restBase: 'https://pro-api.coingecko.com/api/v3',
      onchainBase: 'https://pro-api.coingecko.com/api/v3/onchain',
      headers: { accept: 'application/json', 'x-cg-pro-api-key': key, 'user-agent': 'SolSpread/2.0' },
      tier: 'pro',
      hasKey: true
    };
  }
  if (tier === 'demo' && hasKey) {
    return {
      restBase: 'https://api.coingecko.com/api/v3',
      onchainBase: 'https://api.geckoterminal.com/api/v2',
      headers: { accept: 'application/json', 'x-cg-demo-api-key': key, 'user-agent': 'SolSpread/2.0' },
      tier: 'demo',
      hasKey: true
    };
  }
  return {
    restBase: 'https://api.coingecko.com/api/v3',
    onchainBase: 'https://api.geckoterminal.com/api/v2',
    headers: { accept: 'application/json', 'user-agent': 'SolSpread/2.0' },
    tier: 'public',
    hasKey: false
  };
}

async function fetchJsonWithRetry(url, headers, cacheKey, ttlMs = 45000, fallbackUrl = null) {
  const cached = getCache(cacheKey);
  if (cached) {
    return { data: cached.data, meta: { ...cached.meta, cached: true } };
  }
  if (inflight.has(cacheKey)) {
    return inflight.get(cacheKey);
  }

  const run = (async () => {
    let targetUrl = url;
    let activeHeaders = headers;
    let lastError = null;

    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const isPro = targetUrl.includes('pro-api.coingecko.com');
        await politeSpace(targetUrl, isPro);
        const res = await fetch(targetUrl, {
          headers: activeHeaders,
          signal: makeTimeoutSignal(14000)
        });
        if (res.status === 429) {
          const host = new URL(targetUrl).host;
          const waitMs = retryDelay(res.headers.get('retry-after') || '', attempt);
          lastError = rateLimit(host, waitMs);
          hostNextAt.set(host, Math.max(hostNextAt.get(host) || 0, Date.now() + waitMs));
          if (waitMs > 30000 || attempt === 4 || lastGoodCache.has(cacheKey)) break;
          continue;
        }
        if ((res.status === 401 || res.status === 403) && fallbackUrl && targetUrl !== fallbackUrl) {
          // Graceful automatic downgrade to public endpoint if an expired/invalid Pro key is present
          targetUrl = fallbackUrl;
          activeHeaders = { accept: 'application/json', 'user-agent': 'SolSpread/2.0' };
          continue;
        }
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          const err = new Error(`HTTP ${res.status} from ${new URL(targetUrl).host}: ${body.slice(0, 140)}`);
          // Do not waste retries on deterministic client errors
          if (res.status === 400 || res.status === 404 || res.status === 401 || res.status === 403) {
            lastError = err;
            break;
          }
          throw err;
        }
        const data = await res.json();
        const meta = {
          endpoint: targetUrl,
          fetchedAt: new Date().toISOString(),
          tier: isPro ? 'pro' : resolveCoinGeckoTier().tier,
          cached: false,
          staleFallback: false
        };
        setCache(cacheKey, { data, meta }, ttlMs);
        return { data, meta };
      } catch (err) {
        lastError = err;
        if (err?.httpStatus === 429) break;
        if (attempt < 4) await sleep(600 * (attempt + 1));
      }
    }

    // Stale-while-error fallback: return last genuine fetched payload on transient upstream failure
    const stale = lastGoodCache.get(cacheKey);
    if (stale && Date.now() - stale.savedAt <= 10 * 60 * 1000) {
      return {
        data: stale.value.data,
        meta: {
          ...stale.value.meta,
          cached: true,
          staleFallback: true,
          staleAgeMs: Date.now() - stale.savedAt,
          staleReason: lastError?.message || 'upstream_unavailable'
        }
      };
    }

    throw lastError || new Error(`Failed to fetch ${url}`);
  })();

  inflight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    inflight.delete(cacheKey);
  }
}

export async function getCatalogMarkets() {
  const { restBase, headers } = buildRestBase();
  const ids = TOKEN_CATALOG.map((t) => t.cgId).filter(Boolean).join(',');
  const qs = `vs_currency=usd&ids=${encodeURIComponent(ids)}&order=market_cap_desc&sparkline=false&price_change_percentage=1h,24h,7d`;
  const url = `${restBase}/coins/markets?${qs}`;
  const fallback = `https://api.coingecko.com/api/v3/coins/markets?${qs}`;
  return fetchJsonWithRetry(url, headers, `cg:markets:${ids}`, 60000, fallback);
}

export async function getSimpleTokenPriceByMint(mint) {
  const { restBase, headers } = buildRestBase();
  const qs = `contract_addresses=${encodeURIComponent(mint)}&vs_currencies=usd&include_24hr_vol=true&include_24hr_change=true&include_last_updated_at=true`;
  const url = `${restBase}/simple/token_price/solana?${qs}`;
  const fallback = `https://api.coingecko.com/api/v3/simple/token_price/solana?${qs}`;
  return fetchJsonWithRetry(url, headers, `cg:mint_price:${mint}`, 45000, fallback);
}

export async function getSimplePricesByIds(ids) {
  const { restBase, headers } = buildRestBase();
  const joined = Array.isArray(ids) ? ids.join(',') : ids;
  const qs = `ids=${encodeURIComponent(joined)}&vs_currencies=usd&include_24hr_vol=true&include_24hr_change=true&include_last_updated_at=true`;
  const url = `${restBase}/simple/price?${qs}`;
  const fallback = `https://api.coingecko.com/api/v3/simple/price?${qs}`;
  return fetchJsonWithRetry(url, headers, `cg:simple:${joined}`, 45000, fallback);
}

export async function getOnchainTokenInfo(mint) {
  const { onchainBase, headers } = buildRestBase();
  const pathPart = `/networks/solana/tokens/${encodeURIComponent(mint)}`;
  const url = `${onchainBase}${pathPart}`;
  const fallback = `https://api.geckoterminal.com/api/v2${pathPart}`;
  return fetchJsonWithRetry(url, headers, `onchain:token:${mint}`, 60000, fallback);
}

export async function getOnchainTokensMulti(mints = []) {
  const list = [...new Set((Array.isArray(mints) ? mints : String(mints).split(',')).map((m) => String(m || '').trim()).filter(Boolean))].slice(0, 30);
  if (list.length === 0) {
    return { data: { data: [] }, meta: { endpoint: null, fetchedAt: new Date().toISOString(), tier: resolveCoinGeckoTier().tier, cached: false } };
  }
  const { onchainBase, headers } = buildRestBase();
  const joined = list.join(',');
  const pathPart = `/networks/solana/tokens/multi/${encodeURIComponent(joined)}`;
  const url = `${onchainBase}${pathPart}`;
  const fallback = `https://api.geckoterminal.com/api/v2${pathPart}`;
  return fetchJsonWithRetry(url, headers, `onchain:tokens_multi:${joined}`, 60000, fallback);
}

export async function getOnchainTokenPools(mint, page = 1) {
  const { onchainBase, headers } = buildRestBase();
  const pathPart = `/networks/solana/tokens/${encodeURIComponent(mint)}/pools?include=dex,base_token,quote_token&page=${page}`;
  const url = `${onchainBase}${pathPart}`;
  const fallback = `https://api.geckoterminal.com/api/v2${pathPart}`;
  return fetchJsonWithRetry(url, headers, `onchain:pools:${mint}:${page}`, 120000, fallback);
}

export async function getOnchainPoolOhlcv(
  poolAddress,
  { timeframe = 'hour', aggregate = 1, limit = 24, beforeTimestamp = null, token = 'base' } = {}
) {
  const { onchainBase, headers } = buildRestBase();
  const safeTf = timeframe === 'day' || timeframe === 'minute' ? timeframe : 'hour';
  const safeAgg = Math.max(1, Number(aggregate) || 1);
  const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 24));
  const beforeTs =
    beforeTimestamp != null && Number.isFinite(Number(beforeTimestamp)) && Number(beforeTimestamp) > 0
      ? Math.floor(Number(beforeTimestamp))
      : null;

  // Only batch hourly non-paginated queries to 168 bars; never force 168 on daily or paginated queries
  const fetchLimit = safeTf === 'hour' && safeAgg === 1 && !beforeTs && safeLimit <= 168 ? 168 : safeLimit;
  const side = token === 'quote' ? 'quote' : 'base';
  const beforeQs = beforeTs ? `&before_timestamp=${beforeTs}` : '';
  const pathPart = `/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/${encodeURIComponent(safeTf)}?aggregate=${safeAgg}&limit=${fetchLimit}${beforeQs}${side === 'quote' ? '&token=quote' : ''}`;
  const url = `${onchainBase}${pathPart}`;
  const fallback = `https://api.geckoterminal.com/api/v2${pathPart}`;
  const cacheKey = `onchain:ohlcv:${poolAddress}:${side}:${safeTf}:${safeAgg}:${fetchLimit}:${beforeTs || 'latest'}`;

  const res = await fetchJsonWithRetry(url, headers, cacheKey, 180000, fallback);
  if (fetchLimit > safeLimit && Array.isArray(res.data?.data?.attributes?.ohlcv_list)) {
    const sliced = {
      ...res.data,
      data: {
        ...res.data.data,
        attributes: {
          ...res.data.data.attributes,
          // GeckoTerminal returns newest candles first
          ohlcv_list: res.data.data.attributes.ohlcv_list.slice(0, safeLimit)
        }
      }
    };
    return { data: sliced, meta: res.meta };
  }
  return res;
}

export async function getOnchainPoolOhlcvPaginated(
  poolAddress,
  { timeframe = 'day', aggregate = 1, targetBars = 90 } = {}
) {
  const safeTf = timeframe === 'day' || timeframe === 'minute' ? timeframe : 'hour';
  const safeAgg = Math.max(1, Number(aggregate) || 1);
  const desired = Math.max(1, Math.min(720, Number(targetBars) || 90));
  const maxPerPage = safeTf === 'day' ? 180 : safeTf === 'hour' ? 168 : 180;
  const maxPages = 4;

  const byTs = new Map();
  let beforeTimestamp = null;
  let pagesFetched = 0;
  let lastMeta = null;

  while (pagesFetched < maxPages && byTs.size < desired) {
    const remaining = desired - byTs.size;
    const pageLimit = Math.min(maxPerPage, Math.max(remaining, safeTf === 'day' && desired <= 180 ? desired : Math.min(maxPerPage, remaining + 4)));
    const res = await getOnchainPoolOhlcv(poolAddress, {
      timeframe: safeTf,
      aggregate: safeAgg,
      limit: pageLimit,
      beforeTimestamp
    });
    pagesFetched += 1;
    lastMeta = res.meta;

    const list = res.data?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(list) || list.length === 0) break;

    let oldestTs = Infinity;
    let added = 0;
    for (const row of list) {
      if (!Array.isArray(row) || row.length < 5) continue;
      const ts = Number(row[0]);
      const close = Number(row[4]);
      if (!Number.isFinite(ts) || !Number.isFinite(close) || close <= 0) continue;
      if (ts < oldestTs) oldestTs = ts;
      if (!byTs.has(ts)) {
        byTs.set(ts, {
          ts,
          iso: new Date(ts * 1000).toISOString(),
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close,
          volumeUsd: Number(row[5] || 0)
        });
        added += 1;
      }
    }

    if (byTs.size >= desired || added === 0 || !Number.isFinite(oldestTs)) break;
    if (beforeTimestamp !== null && oldestTs >= beforeTimestamp) break;
    beforeTimestamp = oldestTs - 1;
  }

  const candles = [...byTs.values()].sort((a, b) => a.ts - b.ts).slice(-desired);
  return {
    candles,
    meta: {
      endpoint: lastMeta?.endpoint || null,
      pagesFetched,
      timeframe: safeTf,
      aggregate: safeAgg,
      tier: lastMeta?.tier || resolveCoinGeckoTier().tier,
      fetchedAt: lastMeta?.fetchedAt || new Date().toISOString(),
      cached: Boolean(lastMeta?.cached),
      staleFallback: Boolean(lastMeta?.staleFallback)
    }
  };
}

// Pool trade kinds are quoted from the perspective of the base asset.
export function tradeSide(kind, isTargetBase) {
  if (kind !== 'buy' && kind !== 'sell') return null;
  return isTargetBase ? kind : kind === 'buy' ? 'sell' : 'buy';
}

export async function getOnchainPoolTrades(poolAddress, minVolumeUsd = 10) {
  const { onchainBase, headers } = buildRestBase();
  const pathPart = `/networks/solana/pools/${encodeURIComponent(poolAddress)}/trades?trade_volume_in_usd_greater_than=${minVolumeUsd}`;
  const url = `${onchainBase}${pathPart}`;
  const fallback = `https://api.geckoterminal.com/api/v2${pathPart}`;
  return fetchJsonWithRetry(url, headers, `onchain:trades:${poolAddress}:${minVolumeUsd}`, 60000, fallback);
}

export async function getOnchainTrendingPools(page = 1) {
  const { onchainBase, headers } = buildRestBase();
  const pathPart = `/networks/solana/trending_pools?include=dex,base_token,quote_token&page=${page}`;
  const url = `${onchainBase}${pathPart}`;
  const fallback = `https://api.geckoterminal.com/api/v2${pathPart}`;
  return fetchJsonWithRetry(url, headers, `onchain:trending:${page}`, 120000, fallback);
}

/**
 * CoinGecko Analyst/Pro RWA markets (`/rwas/list`, `/rwas/issuers/xstocks-ecosystem`, `/rwas/{id}`, `/rwas/{id}/tickers`)
 * with 100% live Public Free fallback (`/coins/markets?category=xstocks-ecosystem`).
 */
export async function getRwaMarkets() {
  const { restBase, headers, tier, hasKey } = buildRestBase();

  if (tier === 'pro' && hasKey) {
    try {
      const [listRes, issuerRes] = await Promise.all([
        fetchJsonWithRetry(`${restBase}/rwas/list`, headers, 'cg:pro:rwas:list', 120000),
        fetchJsonWithRetry(
          `${restBase}/rwas/issuers/xstocks-ecosystem`,
          headers,
          'cg:pro:rwas:issuer:xstocks',
          120000
        ).catch(() => null)
      ]);

      const detailItems = [];
      for (const rwaId of CORE_XSTOCK_IDS) {
        try {
          const [detailRes, tickersRes] = await Promise.all([
            fetchJsonWithRetry(`${restBase}/rwas/${encodeURIComponent(rwaId)}`, headers, `cg:pro:rwas:${rwaId}`, 120000),
            fetchJsonWithRetry(
              `${restBase}/rwas/${encodeURIComponent(rwaId)}/tickers`,
              headers,
              `cg:pro:rwas:${rwaId}:tickers`,
              120000
            ).catch(() => null)
          ]);
          const d = detailRes.data || {};
          const md = d.market_data || {};
          const px = Number(md.current_price?.usd ?? d.current_price ?? d.price_usd ?? 0);
          if (Number.isFinite(px) && px > 0) {
            detailItems.push({
              id: d.id || rwaId,
              rwaId: d.id || rwaId,
              symbol: (d.symbol || rwaId.split('-')[0]).toLowerCase(),
              name: d.name || rwaId,
              current_price: px,
              market_cap: Number(md.market_cap?.usd ?? d.market_cap ?? 0),
              total_volume: Number(md.total_volume?.usd ?? d.total_volume ?? 0),
              price_change_percentage_1h_in_currency:
                md.price_change_percentage_1h_in_currency?.usd ?? null,
              price_change_percentage_24h:
                md.price_change_percentage_24h ?? d.price_change_percentage_24h ?? null,
              price_change_percentage_7d_in_currency:
                md.price_change_percentage_7d_in_currency?.usd ?? null,
              last_updated: d.last_updated || detailRes.meta.fetchedAt,
              tickers: Array.isArray(tickersRes?.data?.tickers) ? tickersRes.data.tickers.slice(0, 10) : []
            });
          }
        } catch {
          // Continue other core xStocks
        }
      }

      if (detailItems.length > 0) {
        return {
          items: detailItems,
          meta: {
            endpoint: `${restBase}/rwas/issuers/xstocks-ecosystem`,
            listEndpoint: listRes?.meta?.endpoint || null,
            issuerEndpoint: issuerRes?.meta?.endpoint || null,
            mode: 'coingecko_analyst_rwa',
            analystEndpoints: ANALYST_RWA_ENDPOINTS,
            tier: 'pro',
            fetchedAt: new Date().toISOString()
          }
        };
      }
    } catch {
      // Automatically fall through to live CoinGecko Public xstocks-ecosystem category endpoint
    }
  }

  const qs = 'vs_currency=usd&category=xstocks-ecosystem&order=market_cap_desc&per_page=30&page=1&price_change_percentage=1h,24h,7d';
  const url = `${restBase}/coins/markets?${qs}`;
  const fallback = `https://api.coingecko.com/api/v3/coins/markets?${qs}`;
  const res = await fetchJsonWithRetry(url, headers, 'cg:rwa:xstocks_markets', 120000, fallback);
  const items = Array.isArray(res.data) ? res.data : [];

  // Ensure every core RWA catalog asset is priced even if outside top-30 category page
  const presentIds = new Set(items.map((x) => x.id));
  const missingCatalog = RWA_CATALOG.filter((a) => a.cgId && !presentIds.has(a.cgId));
  if (missingCatalog.length > 0) {
    try {
      const extra = await getSimplePricesByIds(missingCatalog.map((a) => a.cgId));
      for (const asset of missingCatalog) {
        const entry = extra.data?.[asset.cgId];
        if (entry && Number.isFinite(Number(entry.usd)) && Number(entry.usd) > 0) {
          items.push({
            id: asset.cgId,
            symbol: asset.symbol.toLowerCase(),
            name: asset.name,
            current_price: Number(entry.usd),
            market_cap: 0,
            total_volume: Number(entry.usd_24h_vol || 0),
            price_change_percentage_1h_in_currency: null,
            price_change_percentage_24h: entry.usd_24h_change != null ? Number(entry.usd_24h_change) : null,
            price_change_percentage_7d_in_currency: null,
            last_updated: entry.last_updated_at
              ? new Date(entry.last_updated_at * 1000).toISOString()
              : extra.meta.fetchedAt
          });
        }
      }
    } catch {
      // Non-fatal; return top-30 category items
    }
  }

  return {
    items,
    meta: {
      endpoint: res.meta.endpoint,
      mode: 'public_xstocks_category',
      analystEndpoints: ANALYST_RWA_ENDPOINTS,
      tier: res.meta.tier,
      fetchedAt: res.meta.fetchedAt,
      cached: res.meta.cached,
      staleFallback: Boolean(res.meta.staleFallback)
    }
  };
}

/**
 * Live Perpetual Derivatives markets across Binance Futures, Bybit, and Hyperliquid.
 * Works natively in both Public Free and Analyst/Pro tiers with polite spacing + 120s cache.
 */
export function validFundingTick(ticker) {
  const rate = ticker?.funding_rate;
  return ticker?.contract_type === 'perpetual' &&
    (typeof rate === 'number' || (typeof rate === 'string' && rate.trim() !== '')) &&
    Number.isFinite(Number(rate));
}

export async function getDerivativesMarkets() {
  const { restBase, headers, tier, hasKey } = buildRestBase();
  // Each venue already returns its summary. Conserve the public quota for
  // the actual quotes and keep the wider exchange directory for keyed tiers.
  const listUrl = restBase + '/derivatives/exchanges?per_page=15&page=1';
  const listFallback = 'https://api.coingecko.com/api/v3/derivatives/exchanges?per_page=15&page=1';
  const tickersByExchange = {};
  const exchangeEndpoints = {};
  const exchangeErrors = {};
  const staleExchanges = [];
  const summaries = [];
  let lastError;
  let firstSource;
  for (const exId of DERIVATIVE_EXCHANGE_IDS) {
    const suffix = '/derivatives/exchanges/' + exId + '?include_tickers=unexpired';
    try {
      const { data, meta } = await fetchJsonWithRetry(restBase + suffix, headers, 'cg:deriv:ex:' + exId,
        120000, 'https://api.coingecko.com/api/v3' + suffix);
      const tickers = Array.isArray(data?.tickers) ? data.tickers.filter(validFundingTick) : [];
      if (!tickers.length) throw new Error('No current funding rates');
      firstSource ??= meta;
      if (meta.staleFallback) staleExchanges.push(exId);
      summaries.push({
        id: exId, name: data.name || exId, open_interest_btc: data.open_interest_btc,
        trade_volume_24h_btc: data.trade_volume_24h_btc, number_of_perpetual_pairs: data.number_of_perpetual_pairs
      });
      tickersByExchange[exId] = {
        id: exId, name: data.name || exId, openInterestBtc: Number(data.open_interest_btc || 0),
        volume24hBtc: Number(data.trade_volume_24h_btc || 0),
        perpetualPairs: Number(data.number_of_perpetual_pairs ?? tickers.length), tickers
      };
      exchangeEndpoints[exId] = meta.endpoint;
    } catch (err) {
      lastError = err;
      exchangeErrors[exId] = err?.httpStatus === 429 ? 'Rate limited' : 'Funding data unavailable';
      tickersByExchange[exId] = { id: exId, name: exId, tickers: [] };
    }
  }
  if (!firstSource) {
    if (lastError?.httpStatus === 429) throw lastError;
    throw Object.assign(new Error('No current funding rates'), { statusCode: 503 });
  }
  const list = hasKey && await fetchJsonWithRetry(listUrl, headers, 'cg:deriv:exchanges:list', 120000, listFallback).catch(() => null);
  return {
    exchanges: Array.isArray(list?.data) ? list.data : summaries,
    tickersByExchange,
    meta: {
      endpoint: list?.meta?.endpoint ?? firstSource.endpoint,
      exchangeEndpoints,
      exchangeErrors: Object.keys(exchangeErrors).length ? exchangeErrors : null,
      exchangesLoaded: Object.keys(exchangeEndpoints),
      staleExchanges,
      mode: tier === 'pro' ? 'coingecko_pro_derivatives' : 'coingecko_public_derivatives',
      tier: firstSource.tier,
      fetchedAt: firstSource.fetchedAt
    }
  };
}

function normalizeOnchainPoolList(payload) {
  const included = Array.isArray(payload?.included) ? payload.included : [];
  const dexMap = new Map();
  const tokenMap = new Map();
  for (const item of included) {
    if (item?.type === 'dex') dexMap.set(item.id, item?.attributes?.name || item.id);
    if (item?.type === 'token') tokenMap.set(item.id, item?.attributes || {});
  }

  const rows = Array.isArray(payload?.data) ? payload.data : [];
  return rows.map((item) => {
    const a = item?.attributes || {};
    const rel = item?.relationships || {};
    const dexId = rel?.dex?.data?.id || 'unknown';
    const baseTokenId = rel?.base_token?.data?.id || '';
    const quoteTokenId = rel?.quote_token?.data?.id || '';
    const baseMint = baseTokenId.replace(/^solana_/, '');
    const quoteMint = quoteTokenId.replace(/^solana_/, '');
    const baseMeta = tokenMap.get(baseTokenId) || {};
    const quoteMeta = tokenMap.get(quoteTokenId) || {};
    const buys24h = Number(a.transactions?.h24?.buys || 0);
    const sells24h = Number(a.transactions?.h24?.sells || 0);
    const totalTx = buys24h + sells24h;
    const txOfiPct = totalTx > 0 ? ((buys24h - sells24h) / totalTx) * 100 : 0;
    const reserveUsd = Number(a.reserve_in_usd || 0);
    const volume24hUsd = Number(a.volume_usd?.h24 || 0);
    const change24hPct = a.price_change_percentage?.h24 != null ? Number(a.price_change_percentage.h24) : null;
    const change1hPct = a.price_change_percentage?.h1 != null ? Number(a.price_change_percentage.h1) : null;

    return {
      poolAddress: a.address || item.id?.replace(/^solana_/, ''),
      poolName: a.name || 'Unknown',
      dexId,
      dexName: dexMap.get(dexId) || dexId,
      baseSymbol: (baseMeta.symbol || a.name?.split('/')[0] || 'TOKEN').trim(),
      baseMint,
      quoteSymbol: (quoteMeta.symbol || a.name?.split('/')[1] || '').trim(),
      quoteMint,
      spotPriceUsd: Number(a.base_token_price_usd || 0),
      reserveUsd,
      volume24hUsd,
      change1hPct,
      change24hPct,
      buys24h,
      sells24h,
      txOfiPct,
      poolCreatedAt: a.pool_created_at || null
    };
  });
}

/**
 * CoinGecko Analyst/Pro Onchain Megafilter (`/onchain/pools/megafilter`)
 * with 100% live Public fallback merging `trending_pools` + `/networks/solana/pools`.
 */
export async function getOnchainMegafilterPools({
  minReserveUsd = 25000,
  minVolume24hUsd = 25000,
  page = 1
} = {}) {
  const { onchainBase, headers, tier, hasKey } = buildRestBase();
  const safeMinRes = Math.max(0, Number(minReserveUsd) || 0);
  const safeMinVol = Math.max(0, Number(minVolume24hUsd) || 0);
  const safePage = Math.max(1, Number(page) || 1);

  if (tier === 'pro' && hasKey) {
    try {
      const megaPath =
        `/pools/megafilter?networks=solana&checks=good_gt_score` +
        `&reserve_in_usd_min=${safeMinRes}&h24_volume_usd_min=${safeMinVol}` +
        `&sort=h24_volume_usd_desc&include=base_token,quote_token,dex&page=${safePage}`;
      const res = await fetchJsonWithRetry(
        `${onchainBase}${megaPath}`,
        headers,
        `cg:pro:megafilter:${safeMinRes}:${safeMinVol}:${safePage}`,
        120000
      );
      const pools = normalizeOnchainPoolList(res.data);
      return {
        pools,
        rawCount: pools.length,
        filteredCount: pools.length,
        meta: {
          endpoint: res.meta.endpoint,
          mode: 'coingecko_analyst_megafilter',
          analystEndpoints: ['/onchain/pools/megafilter'],
          tier: 'pro',
          fetchedAt: res.meta.fetchedAt,
          minReserveUsd: safeMinRes,
          minVolume24hUsd: safeMinVol
        }
      };
    } catch {
      // Automatically fall through to live public trending + top Solana pools merge
    }
  }

  const topPoolsPath = `/networks/solana/pools?include=dex,base_token,quote_token&page=${safePage}`;
  const topUrl = `${onchainBase}${topPoolsPath}`;
  const topFallback = `https://api.geckoterminal.com/api/v2${topPoolsPath}`;

  const [trendingRes, topPoolsRes] = await Promise.all([
    getOnchainTrendingPools(safePage).catch(() => null),
    fetchJsonWithRetry(topUrl, headers, `onchain:top_pools:${safePage}`, 120000, topFallback).catch(() => null)
  ]);

  if (!trendingRes && !topPoolsRes) {
    throw new Error('Both CoinGecko Onchain trending_pools and solana/pools endpoints are temporarily unavailable');
  }

  const mergedByAddress = new Map();
  if (trendingRes?.data) {
    for (const p of normalizeOnchainPoolList(trendingRes.data)) {
      if (p.poolAddress) mergedByAddress.set(p.poolAddress, { ...p, discoverySource: 'trending_pools' });
    }
  }
  if (topPoolsRes?.data) {
    for (const p of normalizeOnchainPoolList(topPoolsRes.data)) {
      if (p.poolAddress && !mergedByAddress.has(p.poolAddress)) {
        mergedByAddress.set(p.poolAddress, { ...p, discoverySource: 'solana_pools' });
      }
    }
  }

  const allMerged = [...mergedByAddress.values()];
  const filtered = allMerged
    .filter((p) => p.reserveUsd >= safeMinRes && p.volume24hUsd >= safeMinVol && p.spotPriceUsd > 0)
    .sort((a, b) => b.volume24hUsd - a.volume24hUsd);

  return {
    pools: filtered,
    allPools: allMerged,
    rawCount: allMerged.length,
    filteredCount: filtered.length,
    meta: {
      endpoint: topPoolsRes?.meta?.endpoint || trendingRes?.meta?.endpoint || null,
      trendingEndpoint: trendingRes?.meta?.endpoint || null,
      mode: 'public_trending_and_pools_filter',
      analystEndpoints: ['/onchain/pools/megafilter'],
      tier: trendingRes?.meta?.tier || topPoolsRes?.meta?.tier || tier,
      fetchedAt: new Date().toISOString(),
      minReserveUsd: safeMinRes,
      minVolume24hUsd: safeMinVol
    }
  };
}

/**
 * CoinGecko Analyst/Pro Token Top Traders (`/onchain/networks/solana/tokens/{mint}/top_traders`)
 * with 100% live Public fallback aggregating real active wallets from `getOnchainPoolTrades`.
 */
export async function getOnchainTokenTopTraders(mint, poolAddress = null, isTargetBase = true) {
  const { onchainBase, headers, tier, hasKey } = buildRestBase();
  const analystEndpoints = ['/onchain/networks/solana/tokens/{address}/top_traders'];

  if (tier === 'pro' && hasKey && mint) {
    try {
      const pathPart = `/networks/solana/tokens/${encodeURIComponent(mint)}/top_traders?traders=10`;
      const res = await fetchJsonWithRetry(
        `${onchainBase}${pathPart}`,
        headers,
        `cg:pro:top_traders:${mint}`,
        120000
      );
      const rawTraders = Array.isArray(res.data?.data?.attributes?.traders)
        ? res.data.data.attributes.traders
        : Array.isArray(res.data?.data)
          ? res.data.data
          : [];
      const traders = rawTraders.slice(0, 10).map((t) => {
        const a = t?.attributes || t || {};
        const buyVolumeUsd = Number(a.bought_usd ?? a.buy_volume_usd ?? 0);
        const sellVolumeUsd = Number(a.sold_usd ?? a.sell_volume_usd ?? 0);
        const address = a.address || a.wallet_address || '';
        return {
          address,
          buyVolumeUsd,
          sellVolumeUsd,
          totalVolumeUsd: buyVolumeUsd + sellVolumeUsd,
          netFlowUsd: buyVolumeUsd - sellVolumeUsd,
          tradeCount: Number(a.total_trades ?? a.trades_count ?? 0),
          realizedPnlUsd: a.realized_pnl_usd != null ? Number(a.realized_pnl_usd) : null,
          solscanUrl: address ? `https://solscan.io/account/${address}` : null
        };
      });
      if (traders.length > 0) {
        return {
          traders,
          meta: {
            endpoint: res.meta.endpoint,
            mode: 'coingecko_analyst_top_traders',
            analystEndpoints,
            poolAddress,
            tier: 'pro',
            fetchedAt: res.meta.fetchedAt
          }
        };
      }
    } catch {
      // Fall through to live pool trades aggregation
    }
  }

  let resolvedPool = poolAddress;
  if (!resolvedPool && mint) {
    try {
      const poolsRes = await getOnchainTokenPools(mint, 1);
      const list = normalizeOnchainPoolList(poolsRes.data).sort((a, b) => b.volume24hUsd - a.volume24hUsd);
      resolvedPool = list[0]?.poolAddress || null;
    } catch {
      resolvedPool = null;
    }
  }

  if (!resolvedPool) {
    return {
      traders: [],
      meta: {
        endpoint: null,
        mode: 'public_pool_trades_aggregation',
        analystEndpoints,
        poolAddress: null,
        tier,
        fetchedAt: new Date().toISOString()
      }
    };
  }

  const tradesRes = await getOnchainPoolTrades(resolvedPool, 10);
  const rows = Array.isArray(tradesRes.data?.data) ? tradesRes.data.data : [];
  const byWallet = new Map();

  for (const item of rows) {
    const a = item?.attributes || {};
    const address = a.tx_from_address;
    const vol = Number(a.volume_in_usd || 0);
    if (!address || !Number.isFinite(vol) || vol <= 0) continue;
    const kind = tradeSide(a.kind, isTargetBase);
    if (!kind) continue;
    const cur = byWallet.get(address) || {
      address,
      buyVolumeUsd: 0,
      sellVolumeUsd: 0,
      buyCount: 0,
      sellCount: 0,
      lastTradeUtc: null
    };
    if (kind === 'buy') {
      cur.buyVolumeUsd += vol;
      cur.buyCount += 1;
    } else {
      cur.sellVolumeUsd += vol;
      cur.sellCount += 1;
    }
    if (a.block_timestamp && (!cur.lastTradeUtc || a.block_timestamp > cur.lastTradeUtc)) {
      cur.lastTradeUtc = a.block_timestamp;
    }
    byWallet.set(address, cur);
  }

  const traders = [...byWallet.values()]
    .map((w) => ({
      address: w.address,
      buyVolumeUsd: Math.round(w.buyVolumeUsd * 100) / 100,
      sellVolumeUsd: Math.round(w.sellVolumeUsd * 100) / 100,
      totalVolumeUsd: Math.round((w.buyVolumeUsd + w.sellVolumeUsd) * 100) / 100,
      netFlowUsd: Math.round((w.buyVolumeUsd - w.sellVolumeUsd) * 100) / 100,
      buyCount: w.buyCount,
      sellCount: w.sellCount,
      tradeCount: w.buyCount + w.sellCount,
      lastTradeUtc: w.lastTradeUtc,
      solscanUrl: `https://solscan.io/account/${w.address}`
    }))
    .sort((a, b) => b.totalVolumeUsd - a.totalVolumeUsd)
    .slice(0, 10);

  return {
    traders,
    meta: {
      endpoint: tradesRes.meta.endpoint,
      mode: 'public_pool_trades_aggregation',
      analystEndpoints,
      poolAddress: resolvedPool,
      tier: tradesRes.meta.tier,
      fetchedAt: tradesRes.meta.fetchedAt
    }
  };
}

/**
 * CoinGecko Analyst/Pro Wallet Trades & PnL endpoints with clean Solana RPC fallback signal in Public mode.
 */
export async function getWalletTradesAndPnl(address) {
  const { onchainBase, headers, tier, hasKey } = buildRestBase();
  const analystEndpoints = [
    '/onchain/networks/solana/wallets/{address}/trades',
    '/onchain/wallets/{address}/pnl'
  ];

  if (tier === 'pro' && hasKey && address) {
    try {
      const tradesUrl = `${onchainBase}/networks/solana/wallets/${encodeURIComponent(address)}/trades`;
      const pnlUrl = `${onchainBase}/wallets/${encodeURIComponent(address)}/pnl?networks=solana`;
      const [tradesRes, pnlRes] = await Promise.all([
        fetchJsonWithRetry(tradesUrl, headers, `cg:pro:wallet_trades:${address}`, 60000),
        fetchJsonWithRetry(pnlUrl, headers, `cg:pro:wallet_pnl:${address}`, 60000).catch(() => null)
      ]);
      return {
        supported: true,
        mode: 'coingecko_analyst_wallet',
        trades: tradesRes.data,
        pnl: pnlRes?.data || null,
        analystEndpoints,
        meta: {
          tradesEndpoint: tradesRes.meta.endpoint,
          pnlEndpoint: pnlRes?.meta?.endpoint || null,
          tier: 'pro',
          fetchedAt: tradesRes.meta.fetchedAt
        }
      };
    } catch {
      // Fall back to Solana Mainnet RPC audit
    }
  }

  return {
    supported: false,
    mode: 'solana_rpc_fallback',
    analystEndpoints,
    tier,
    fetchedAt: new Date().toISOString()
  };
}

export function clearCoinGeckoCache() {
  cache.clear();
  lastGoodCache.clear();
}
