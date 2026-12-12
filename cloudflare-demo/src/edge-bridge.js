// SolSpread v2 — Cloudflare Workers Hybrid Edge Bridge (Zero-Key Shared-IP 429 Bypass)
// When COINGECKO_API_KEY is not configured on the Worker, Cloudflare's shared egress IPs
// are rate-limited by CoinGecko/GeckoTerminal public endpoints. This bridge transparently
// fetches live CoinGecko & GeckoTerminal JSON from the visitor's own browser IP (CORS-enabled)
// and posts the live grounded facts to POST /api/edge/* on the Worker, where exact
// deterministic math, live Jupiter quotes, and Solana mainnet RPC run server-side.
(() => {
  const nativeFetch = window.fetch.bind(window);
  let useDirectBrowserFetch = true;

  const RWA_MINTS = [
    'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh', // NVDAx
    'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB', // TSLAx
    'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W', // SPYx
    'Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ', // QQQx
    'Xsv9hRk1z5ystj9MhnA7Lq4vjSsLwzL2nxrwmwtD3re', // GLDx
    'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp', // AAPLx
    'Xs7ZdzSHLU9ftNJsii5fCeJhoRWsc32SQGzGQtePxNu'  // COINx
  ];

  const KNOWN_TOKENS = {
    jup: { mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', cgId: 'jupiter-exchange-solana', perpBases: ['JUP'] },
    sol: { mint: 'So11111111111111111111111111111111111111112', cgId: 'solana', perpBases: ['SOL'] },
    drift: { mint: 'DriFtupJYLTosbwoN8koMbEYSx54aFAVLddWsbksjwg7', cgId: 'drift-protocol', perpBases: ['DRIFT'] },
    jto: { mint: 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL', cgId: 'jito-governance-token', perpBases: ['JTO'] },
    pyth: { mint: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', cgId: 'pyth-network', perpBases: ['PYTH'] },
    wif: { mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', cgId: 'dogwifcoin', perpBases: ['WIF'] },
    bonk: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', cgId: 'bonk', perpBases: ['BONK', '1000BONK', 'KBONK'] },
    ray: { mint: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R', cgId: 'raydium', perpBases: ['RAY'] },
    orca: { mint: 'orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE', cgId: 'orca', perpBases: ['ORCA'] },
    kmno: { mint: 'KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS', cgId: 'kamino', perpBases: ['KMNO'] },
    popcat: { mint: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr', cgId: 'popcat', perpBases: ['POPCAT'] },
    nvdax: { mint: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh', cgId: 'nvidia-xstock', perpBases: [] },
    tslax: { mint: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB', cgId: 'tesla-xstock', perpBases: [] },
    spyx: { mint: 'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W', cgId: 'sp500-xstock', perpBases: [] },
    qqqx: { mint: 'Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ', cgId: 'nasdaq-xstock', perpBases: [] },
    gldx: { mint: 'Xsv9hRk1z5ystj9MhnA7Lq4vjSsLwzL2nxrwmwtD3re', cgId: 'gold-xstock', perpBases: [] },
    aaplx: { mint: 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp', cgId: 'apple-xstock', perpBases: [] },
    coinx: { mint: 'Xs7ZdzSHLU9ftNJsii5fCeJhoRWsc32SQGzGQtePxNu', cgId: 'coinbase-xstock', perpBases: [] }
  };

  const DEPLETED_POOLS = [
    'HiYggjP2fN53Jw46e5UuskqNP3HH98jceRxEgVoeRwNw', // SBR
    '6nJes56KF999Q8VtQTrgWEHJGAfGMuJktGb8x2uWff2u', // PORT
    '4Sx1NLrQiK4b9FdLKe2DhQ9FHvRzJhzKN3LoD6BrEPnf'  // STEP
  ];

  const CATALOG_CG_IDS = new Set(Object.values(KNOWN_TOKENS).map((t) => t.cgId).filter(Boolean));
  const CATALOG_PERP_BASES = new Set(Object.values(KNOWN_TOKENS).flatMap((t) => t.perpBases || []));

  const CACHE_PREFIX = 'solspread_eb_v2:';
  const cache = new Map();
  const inflight = new Map();
  let nextGtAt = 0;
  let nextCgAt = 0;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function getCached(key, ttlMs) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.t < ttlMs) return hit.d;
    try {
      const store = window.localStorage || window.sessionStorage;
      const raw = store?.getItem(CACHE_PREFIX + key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Date.now() - parsed.t < ttlMs) {
          cache.set(key, parsed);
          return parsed.d;
        }
      }
    } catch {
      // Storage may be unavailable or full
    }
    return null;
  }

  function setCached(key, data) {
    const entry = { t: Date.now(), d: data };
    cache.set(key, entry);
    try {
      const serialized = JSON.stringify(entry);
      if (serialized.length < 350000) {
        const store = window.localStorage || window.sessionStorage;
        store?.setItem(CACHE_PREFIX + key, serialized);
      }
    } catch {
      // Ignore quota errors cleanly
    }
  }

  const cooldowns = new Map();
  async function browserJson(url, ttlMs = 120000, isGt = false, opts = {}) {
    const hit = getCached(url, ttlMs);
    if (hit) return hit;

    if (inflight.has(url)) return inflight.get(url);
    const host = new URL(url).host;
    if (Date.now() < (cooldowns.get(host) || 0)) throw new Error('Data source cooling down');

    const backoffs = Array.isArray(opts.backoffs) ? opts.backoffs : [1800, 3600];
    const maxAttempts = Number(opts.maxAttempts) || backoffs.length + 1;

    const promise = (async () => {
      let lastErr = null;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const now = Date.now();
          if (isGt) {
            // Stay safely beneath GeckoTerminal's 30 req/min sliding window (avoid CORS-less 429s)
            const wait = nextGtAt - now;
            nextGtAt = Math.max(now, nextGtAt) + 2500;
            if (wait > 0) await sleep(wait);
          } else {
            const wait = nextCgAt - now;
            nextCgAt = Math.max(now, nextCgAt) + 550;
            if (wait > 0) await sleep(wait);
          }
          if (Date.now() < (cooldowns.get(host) || 0)) throw new Error('Data source cooling down');
          const res = await nativeFetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(6500) });
          if (res.status === 429) {
            const retry = res.headers.get('Retry-After');
            const pause = Number(retry) * 1000 || Date.parse(retry) - Date.now() || 30000;
            cooldowns.set(host, Date.now() + Math.max(1000, pause));
            throw new Error('Market rate limit reached');
          }
          if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
          const data = await res.json();
          setCached(url, data);
          return data;
        } catch (err) {
          lastErr = err;
          if (Date.now() < (cooldowns.get(host) || 0) || err.name === 'TimeoutError') break;
          // GeckoTerminal 429 responses omit ACAO headers, causing Chrome fetch() to throw TypeError: Failed to fetch
          if (attempt < maxAttempts - 1) {
            const waitMs = backoffs[Math.min(attempt, backoffs.length - 1)] || 2200;
            if (isGt) nextGtAt = Math.max(nextGtAt, Date.now() + waitMs);
            else nextCgAt = Math.max(nextCgAt, Date.now() + waitMs);
            await sleep(waitMs);
            continue;
          }
        }
      }
      throw lastErr || new Error(`Failed fetching ${url}`);
    })().finally(() => {
      inflight.delete(url);
    });

    inflight.set(url, promise);
    return promise;
  }

  function resolveMintFromQuery(tokenQuery) {
    const q = String(tokenQuery || 'JUP').trim();
    const hit = KNOWN_TOKENS[q.toLowerCase()];
    if (hit) return hit.mint;
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(q)) return q;
    return null;
  }

  function pickPrimaryPool(poolsPayload, targetMint) {
    const targetId = `solana_${targetMint}`;
    const rows = Array.isArray(poolsPayload?.data) ? poolsPayload.data : [];
    const scored = rows
      .map((item) => {
        const a = item?.attributes || {};
        const baseId = item?.relationships?.base_token?.data?.id || '';
        const quoteId = item?.relationships?.quote_token?.data?.id || '';
        const price = Number(baseId === targetId ? a.base_token_price_usd : a.quote_token_price_usd);
        const res = Number(a.reserve_in_usd || 0);
        const vol = Number(a.volume_usd?.h24 || 0);
        return {
          address: a.address || item.id?.replace(/^solana_/, ''),
          isBase: baseId === targetId,
          matches: (baseId === targetId || quoteId === targetId) && Number.isFinite(price) && price > 0,
          reserve: res,
          item,
          score: Math.sqrt(Math.max(1, res) * Math.max(1, vol))
        };
      })
      .filter((p) => p.address && p.matches);
    const baseOnly = scored.filter((p) => p.isBase).sort((a, b) => b.score - a.score);
    if (baseOnly.length) return baseOnly[0];
    scored.sort((a, b) => b.reserve - a.reserve);
    return scored[0] || null;
  }

  function postEdge(path, payload) {
    return nativeFetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(35000)
    });
  }

  async function bridgeRwa(params) {
    const notionalUsd = Number(params.get('notional') || 1000);
    const issuerFeeBps = Number(params.get('issuerFeeBps') ?? params.get('cexFeeBps') ?? 10);
    const full = params.get('full') === '1' || params.get('full') === 'true';

    let rwaMarketItems = [];
    let gtTokensPayload = null;
    let sourceEndpoint = null;

    const cgUrl = 'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&category=xstocks-ecosystem&order=market_cap_desc&per_page=30&page=1&price_change_percentage=1h,24h,7d';
    try {
      rwaMarketItems = await browserJson(cgUrl, 120000, false);
      sourceEndpoint = cgUrl;
    } catch {
      const mints = (full ? RWA_MINTS : RWA_MINTS.slice(0, 5)).join(',');
      const gtUrl = `https://api.geckoterminal.com/api/v2/networks/solana/tokens/multi/${encodeURIComponent(mints)}`;
      gtTokensPayload = await browserJson(gtUrl, 90000, true);
      sourceEndpoint = gtUrl;
    }

    return postEdge('/api/edge/rwa', {
      notionalUsd,
      issuerFeeBps,
      full,
      rwaMarketItems: Array.isArray(rwaMarketItems) ? rwaMarketItems : [],
      gtTokensPayload,
      sourceEndpoint
    });
  }

  async function bridgePerpBasis(params) {
    const notionalUsd = Number(params.get('notional') || 1000);
    const perpFeeBps = Number(params.get('perpFeeBps') ?? 5);
    const holdDays = Number(params.get('holdDays') ?? 30);

    const tickersByExchange = {};
    const exchangeEndpoints = {};
    const exIds = ['binance_futures', 'bybit', 'hyperliquid'];

    for (const exId of exIds) {
      const ep = `https://api.coingecko.com/api/v3/derivatives/exchanges/${exId}?include_tickers=unexpired`;
      try {
        const raw = await browserJson(ep, 120000, false);
        const filtered = (Array.isArray(raw?.tickers) ? raw.tickers : []).filter((t) => {
          if (t?.contract_type !== 'perpetual') return false;
          const target = String(t?.target || '').toUpperCase();
          if (target !== 'USDT' && target !== 'USDC' && target !== 'USD') return false;
          const cid = String(t?.coin_id || '').toLowerCase();
          const base = String(t?.base || '').toUpperCase();
          return (cid && CATALOG_CG_IDS.has(cid)) || CATALOG_PERP_BASES.has(base);
        });
        tickersByExchange[exId] = {
          id: exId,
          name: raw?.name || exId,
          tickers: filtered
        };
        exchangeEndpoints[exId] = ep;
      } catch {
        tickersByExchange[exId] = { id: exId, name: exId, tickers: [] };
      }
      await sleep(180);
    }

    if (!Object.values(tickersByExchange).some(entry => entry.tickers.length)) {
      throw new Error('No exchange data');
    }
    return postEdge('/api/edge/perp-basis', {
      notionalUsd,
      perpFeeBps,
      holdDays,
      tickersByExchange,
      exchangeEndpoints
    });
  }

  async function bridgeSlicer(params) {
    const token = params.get('token') || 'DRIFT';
    const totalSizeUsd = Number(params.get('size') ?? params.get('totalSizeUsd') ?? 5000);
    const maxImpactBps = Number(params.get('maxImpactBps') ?? 50);
    const intervalSec = Number(params.get('intervalSec') ?? 30);
    const cexFeeBps = Number(params.get('cexFeeBps') ?? 10);
    return postEdge('/api/edge/slicer', { token, totalSizeUsd, maxImpactBps, intervalSec, cexFeeBps });
  }

  async function bridgeStressCurve(params) {
    const token = params.get('token') || 'DRIFT';
    const customSizeUsd = Number(params.get('size') ?? 5000);
    const maxImpactBps = Number(params.get('maxImpactBps') ?? 50);
    const cexFeeBps = Number(params.get('cexFeeBps') ?? 10);
    const mint = resolveMintFromQuery(token);
    if (!mint) throw new Error(`Unknown token symbol or invalid SPL mint: "${token}"`);

    const poolsUrl = `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(mint)}/pools?include=dex,base_token,quote_token&page=1`;
    let poolsPayload = null;
    try {
      poolsPayload = await browserJson(poolsUrl, 120000, true);
    } catch {
      poolsPayload = null;
    }

    return postEdge('/api/edge/stress-curve', {
      token,
      customSizeUsd,
      maxImpactBps,
      cexFeeBps,
      poolsPayload,
      sources: { coingeckoOnchain: poolsUrl }
    });
  }

  async function browserRpc(method, params) {
    const rpcUrl = 'https://solana-rpc.publicnode.com';
    const res = await nativeFetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    });
    if (!res.ok) throw new Error(`Solana RPC HTTP ${res.status}`);
    const json = await res.json();
    if (json.error) throw new Error(json.error.message || 'Solana RPC error');
    return { result: json.result, rpcUrl };
  }

  function compactRpcTx(tx) {
    if (!tx || !tx.meta || tx.meta.err) return null;
    // Strip heavy logMessages & unparsed instruction noise to keep edge POST compact and fast
    return {
      blockTime: tx.blockTime ?? null,
      transaction: {
        signatures: tx.transaction?.signatures?.slice(0, 1) || [],
        message: {
          accountKeys: tx.transaction?.message?.accountKeys || [],
          instructions: (tx.transaction?.message?.instructions || []).filter((ix) => ix?.parsed)
        }
      },
      meta: {
        err: tx.meta.err ?? null,
        fee: tx.meta.fee ?? 0,
        preBalances: tx.meta.preBalances || [],
        postBalances: tx.meta.postBalances || [],
        preTokenBalances: tx.meta.preTokenBalances || [],
        postTokenBalances: tx.meta.postTokenBalances || [],
        innerInstructions: (tx.meta.innerInstructions || []).map((inGroup) => ({
          instructions: (inGroup?.instructions || []).filter((ix) => ix?.parsed)
        }))
      }
    };
  }

  async function bridgeWalletAudit(params) {
    const address = (params.get('address') || 'Hasda78TSaT9bjiPxDBvP4GpohFpP3TDTaJEcCYK5kyN').trim();
    const limit = Math.max(1, Math.min(12, Number(params.get('limit') ?? 12)));

    // Phase 1: Fetch recent signatures & jsonParsed txs directly from visitor IP via publicnode CORS RPC
    const sigRes = await browserRpc('getSignaturesForAddress', [
      address,
      { limit: Math.min(28, Math.max(limit * 2, 22)), commitment: 'confirmed' }
    ]);
    const allSigs = Array.isArray(sigRes.result) ? sigRes.result : [];
    const okSigs = allSigs.filter((s) => !s?.err && s?.signature);
    const targetSigs = okSigs.slice(0, limit);

    const txs = [];
    const mintSet = new Set(['So11111111111111111111111111111111111111112']);
    for (let i = 0; i < targetSigs.length; i += 3) {
      const batch = targetSigs.slice(i, i + 3);
      const resBatch = await Promise.allSettled(
        batch.map((s) =>
          browserRpc('getTransaction', [
            s.signature,
            { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }
          ])
        )
      );
      for (const item of resBatch) {
        if (item.status === 'fulfilled' && item.value?.result) {
          const compact = compactRpcTx(item.value.result);
          if (compact) {
            txs.push(compact);
            for (const b of [...compact.meta.preTokenBalances, ...compact.meta.postTokenBalances]) {
              if (b?.mint) mintSet.add(b.mint);
            }
          }
        }
      }
    }

    // Phase 2: Fetch live GeckoTerminal / CoinGecko Onchain multi-token prices & symbols (up to 30 mints per 200 OK call)
    // Note: CoinGecko Public /simple/token_price/solana rejects >1 contract address with HTTP 400 (error 10012),
    // so Public Hybrid mode uses CoinGecko Onchain tokens/multi directly (zero 400 retries, instant resolution).
    const mints = [...mintSet].filter(
      (m) => m !== 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' && m !== 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
    ).slice(0, 28);
    let cgSimple = {};
    let onchainMulti = { data: [] };
    const sources = {};
    if (mints.length > 0) {
      const gtUrl = `https://api.geckoterminal.com/api/v2/networks/solana/tokens/multi/${encodeURIComponent(mints.join(','))}`;
      try {
        onchainMulti = await browserJson(gtUrl, 90000, true);
        sources.coingeckoOnchainTokens = gtUrl;
      } catch {
        onchainMulti = { data: [] };
      }
    }

    // Phase 3: Send live compact txs & benchmarks to Worker deterministic parser & scorer
    return postEdge('/api/edge/wallet-audit', {
      phase: 'full',
      address,
      txs,
      allSigsCount: allSigs.length,
      okSigsCount: okSigs.length,
      rpcUrl: sigRes.rpcUrl,
      cgSimple,
      onchainMulti,
      sources
    });
  }

  async function bridgeBacktest(params) {
    const token = params.get('token') || 'JUP';
    const days = Number(params.get('days') || 90);
    const strategy = params.get('strategy') || 'mean-reversion';
    const cohort = params.get('cohort') || 'survivorship-free';
    const dynamicSlippage = params.get('dynamicSlippage') !== 'false' && params.get('dynamicSlippage') !== '0';
    const initialCapitalUsd = Number(params.get('capital') || 10000);
    const lookback = params.get('lookback') ? Number(params.get('lookback')) : null;
    const entryZ = Number(params.get('entryZ') || 1.35);
    const exitZ = Number(params.get('exitZ') || 0);
    const stopLossBps = Number(params.get('stopLossBps') || 350);
    const feeBps = Number(params.get('feeBps') || 25);

    const mint = resolveMintFromQuery(token);
    if (!mint) throw new Error(`Unknown token symbol or invalid SPL mint: "${token}"`);
    const isDaily = days > 7;
    const tf = isDaily ? 'day' : 'hour';
    const lim = isDaily ? Math.max(14, Math.min(180, Math.round(days))) : Math.max(24, Math.min(168, Math.round(days * 24)));
    const ohlcvTtlMs = isDaily ? 600000 : 180000;

    const poolsUrl = `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(mint)}/pools?include=dex,base_token,quote_token&page=1`;
    const poolsPayload = await browserJson(poolsUrl, 300000, true, { maxAttempts: 3, backoffs: [3500, 7000] });
    const primaryPool = pickPrimaryPool(poolsPayload, mint);
    const primaryPoolAddr = primaryPool?.address;
    if (!primaryPoolAddr) throw new Error(`No Solana DEX pool found for ${token}`);

    const primaryOhlcvEndpoint = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(primaryPoolAddr)}/ohlcv/${tf}?aggregate=1&limit=${lim + 1}${primaryPool.isBase ? '' : '&token=quote'}`;
    const primaryOhlcvPayload = await browserJson(primaryOhlcvEndpoint, ohlcvTtlMs, true, { maxAttempts: 3, backoffs: [4000, 8000] });

    const depletedOhlcvByAddress = {};
    if (cohort !== 'live-only') {
      let consecutiveFailures = 0;
      for (const addr of DEPLETED_POOLS) {
        if (addr === primaryPoolAddr) continue;
        try {
          const depUrl = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(addr)}/ohlcv/${tf}?aggregate=1&limit=${lim + 1}`;
          depletedOhlcvByAddress[addr] = await browserJson(depUrl, ohlcvTtlMs, true, {
            maxAttempts: 2,
            backoffs: [4000]
          });
          consecutiveFailures = 0;
        } catch {
          consecutiveFailures++;
          // Stop hammering GeckoTerminal if 2 consecutive depleted pools hit rate limits
          if (consecutiveFailures >= 2 && Object.keys(depletedOhlcvByAddress).length >= 1) break;
        }
      }
    }

    const compactPoolsPayload = {
      data: [primaryPool.item],
      included: Array.isArray(poolsPayload?.included)
        ? poolsPayload.included.filter((x) => x?.type === 'dex')
        : []
    };

    return postEdge('/api/edge/backtest', {
      token,
      days,
      strategy,
      cohort,
      dynamicSlippage,
      initialCapitalUsd,
      lookback,
      entryZ,
      exitZ,
      stopLossBps,
      feeBps,
      poolsPayload: compactPoolsPayload,
      primaryOhlcvPayload,
      primaryOhlcvEndpoint,
      depletedOhlcvByAddress
    });
  }

  async function bridgeLeaderboard() {
    const trendingUrl = 'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?include=dex,base_token,quote_token&page=1';
    const trendingPayload = await browserJson(trendingUrl, 120000, true);
    const mints = [
      ...new Set(
        (trendingPayload?.data || [])
          .slice(0, 12)
          .map((p) => (p.relationships?.base_token?.data?.id || '').replace(/^solana_/, ''))
          .filter(Boolean)
      )
    ];
    let trendingCgPrices = {};
    if (mints.length > 0) {
      try {
        const gtMulti = await browserJson(
          `https://api.geckoterminal.com/api/v2/networks/solana/tokens/multi/${encodeURIComponent(mints.slice(0, 20).join(','))}`,
          90000,
          true
        );
        for (const item of gtMulti?.data || []) {
          const a = item?.attributes || {};
          const addr = a.address || item?.id?.replace(/^solana_/, '');
          const px = Number(a.price_usd);
          if (addr && Number.isFinite(px) && px > 0) {
            trendingCgPrices[addr] = { usd: px, source: 'geckoterminal_onchain' };
          }
        }
      } catch {
        trendingCgPrices = {};
      }
    }
    return postEdge('/api/edge/leaderboard', { trendingPayload, trendingCgPrices });
  }

  window.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input?.url || '';
    const method = (init?.method || 'GET').toUpperCase();

    if (urlStr === '/api/health' && method === 'GET') {
      const res = await nativeFetch(input, init);
      try {
        const cfg = await res.clone().json();
        useDirectBrowserFetch = !cfg.coingeckoKeyConfigured;
      } catch {
        // keep default
      }
      return res;
    }

    if (useDirectBrowserFetch && method === 'GET') {
      try {
        const u = new URL(urlStr, window.location.origin);
        if (u.origin === window.location.origin && u.searchParams.get('format') !== 'csv') {
          if (u.pathname === '/api/rwa-scanner') return await bridgeRwa(u.searchParams);
          if (u.pathname === '/api/perp-basis') return await bridgePerpBasis(u.searchParams);
          if (u.pathname === '/api/slicer') return await bridgeSlicer(u.searchParams);
          if (u.pathname === '/api/stress-curve') return await bridgeStressCurve(u.searchParams);
          if (u.pathname === '/api/wallet-audit') return await bridgeWalletAudit(u.searchParams);
          if (u.pathname === '/api/backtest') return await bridgeBacktest(u.searchParams);
          if (u.pathname === '/api/leaderboard') return await bridgeLeaderboard();
        }
      } catch (err) {
        // The public, read-only Worker route is independent of browser CORS and rate limits.
        if (init?.signal?.aborted) throw err;
        return nativeFetch(input, init);
      }
    }

    return nativeFetch(input, init);
  };
})();
