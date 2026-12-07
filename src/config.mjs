import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let resolvedRoot = '.';
try {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  resolvedRoot = path.resolve(__dirname, '..');
} catch {
  resolvedRoot = '.';
}
export const PROJECT_ROOT = resolvedRoot;

const runtimeEnv = {};

export function setRuntimeEnv(env = {}) {
  if (!env || typeof env !== 'object') return;
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && v !== null) {
      runtimeEnv[k] = String(v);
    }
  }
}

export function getEnv(key, fallback = '') {
  if (key in runtimeEnv && runtimeEnv[key] !== '') return runtimeEnv[key];
  try {
    if (typeof process !== 'undefined' && process.env && process.env[key]) {
      return process.env[key];
    }
  } catch {
    // Edge runtime without process.env
  }
  return fallback;
}

function loadDotEnv() {
  try {
    if (typeof process === 'undefined' || !process.versions?.node) return;
    const envPath = path.join(PROJECT_ROOT, '.env');
    if (!fs.existsSync(envPath)) return;
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && !(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore unreadable .env (e.g. Cloudflare Workers edge runtime)
  }
}

loadDotEnv();

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDC_DECIMALS = 6;
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

export const RWA_CATALOG = [
  {
    symbol: 'NVDAx',
    name: 'NVIDIA xStock',
    underlyingTicker: 'NVDA',
    issuer: 'Backed xStocks',
    rwaId: 'nvidia-xstock',
    cgId: 'nvidia-xstock',
    mint: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh',
    decimals: 8,
    category: 'RWA · Tokenized Equity',
    isRwa: true
  },
  {
    symbol: 'TSLAx',
    name: 'Tesla xStock',
    underlyingTicker: 'TSLA',
    issuer: 'Backed xStocks',
    rwaId: 'tesla-xstock',
    cgId: 'tesla-xstock',
    mint: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB',
    decimals: 8,
    category: 'RWA · Tokenized Equity',
    isRwa: true
  },
  {
    symbol: 'SPYx',
    name: 'S&P 500 xStock',
    underlyingTicker: 'SPY',
    issuer: 'Backed xStocks',
    rwaId: 'sp500-xstock',
    cgId: 'sp500-xstock',
    mint: 'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W',
    decimals: 8,
    category: 'RWA · Tokenized ETF',
    isRwa: true
  },
  {
    symbol: 'QQQx',
    name: 'Nasdaq 100 xStock',
    underlyingTicker: 'QQQ',
    issuer: 'Backed xStocks',
    rwaId: 'nasdaq-xstock',
    cgId: 'nasdaq-xstock',
    mint: 'Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ',
    decimals: 8,
    category: 'RWA · Tokenized ETF',
    isRwa: true
  },
  {
    symbol: 'GLDx',
    name: 'Gold xStock',
    underlyingTicker: 'GLD',
    issuer: 'Backed xStocks',
    rwaId: 'gold-xstock',
    cgId: 'gold-xstock',
    mint: 'Xsv9hRk1z5ystj9MhnA7Lq4vjSsLwzL2nxrwmwtD3re',
    decimals: 8,
    category: 'RWA · Commodity ETF',
    isRwa: true
  },
  {
    symbol: 'AAPLx',
    name: 'Apple xStock',
    underlyingTicker: 'AAPL',
    issuer: 'Backed xStocks',
    rwaId: 'apple-xstock',
    cgId: 'apple-xstock',
    mint: 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp',
    decimals: 8,
    category: 'RWA · Tokenized Equity',
    isRwa: true
  },
  {
    symbol: 'COINx',
    name: 'Coinbase xStock',
    underlyingTicker: 'COIN',
    issuer: 'Backed xStocks',
    rwaId: 'coinbase-xstock',
    cgId: 'coinbase-xstock',
    mint: 'Xs7ZdzSHLU9ftNJsii5fCeJhoRWsc32SQGzGQtePxNu',
    decimals: 8,
    category: 'RWA · Tokenized Equity',
    isRwa: true
  }
];

export const TOKEN_CATALOG = [
  {
    symbol: 'JUP',
    name: 'Jupiter',
    mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
    decimals: 6,
    cgId: 'jupiter-exchange-solana',
    perpBase: 'JUP',
    category: 'DeFi'
  },
  {
    symbol: 'SOL',
    name: 'Solana',
    mint: 'So11111111111111111111111111111111111111112',
    decimals: 9,
    cgId: 'solana',
    perpBase: 'SOL',
    category: 'L1'
  },
  {
    symbol: 'DRIFT',
    name: 'Drift Protocol',
    mint: 'DriFtupJYLTosbwoN8koMbEYSx54aFAVLddWsbksjwg7',
    decimals: 6,
    cgId: 'drift-protocol',
    perpBase: 'DRIFT',
    category: 'Perps / Long-Tail'
  },
  {
    symbol: 'JTO',
    name: 'Jito',
    mint: 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL',
    decimals: 9,
    cgId: 'jito-governance-token',
    perpBase: 'JTO',
    category: 'Liquid Staking'
  },
  {
    symbol: 'PYTH',
    name: 'Pyth Network',
    mint: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3',
    decimals: 6,
    cgId: 'pyth-network',
    perpBase: 'PYTH',
    category: 'Oracle'
  },
  {
    symbol: 'WIF',
    name: 'dogwifhat',
    mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
    decimals: 6,
    cgId: 'dogwifcoin',
    perpBase: 'WIF',
    category: 'Long-Tail Meme'
  },
  {
    symbol: 'BONK',
    name: 'Bonk',
    mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
    decimals: 5,
    cgId: 'bonk',
    perpBase: '1000BONK',
    category: 'Long-Tail Meme'
  },
  {
    symbol: 'RAY',
    name: 'Raydium',
    mint: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R',
    decimals: 6,
    cgId: 'raydium',
    perpBase: 'RAY',
    category: 'DEX'
  },
  {
    symbol: 'ORCA',
    name: 'Orca',
    mint: 'orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE',
    decimals: 6,
    cgId: 'orca',
    perpBase: 'ORCA',
    category: 'DEX'
  },
  {
    symbol: 'KMNO',
    name: 'Kamino',
    mint: 'KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS',
    decimals: 6,
    cgId: 'kamino',
    perpBase: 'KMNO',
    category: 'Lending / Long-Tail'
  },
  {
    symbol: 'POPCAT',
    name: 'Popcat',
    mint: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr',
    decimals: 9,
    cgId: 'popcat',
    perpBase: 'POPCAT',
    category: 'Long-Tail Meme'
  }
];

export const ALL_KNOWN_TOKENS = [...TOKEN_CATALOG, ...RWA_CATALOG];

// Verified live active Solana mainnet trader wallets observed on JUP & NVDAx DEX pools
export const PRESET_WALLETS = [
  {
    id: 'cross-market-trader',
    label: 'Active xStocks + JUP Trader',
    tag: 'NVDAx / JUP Flow',
    address: 'HYe4vSaEGqQKnDrxWDrk3o5H2gznv7qtij5G6NNG8WHd',
    description: 'High-frequency Solana router active across JUP and NVDAx pools'
  },
  {
    id: 'rwa-equity-trader',
    label: 'Tokenized Equity Desk',
    tag: 'NVDAx Pool',
    address: '8StkTM9BXnsWwWcbihCL8pUn9xBePvjQfXHqTkNjuyGD',
    description: 'Active Solana xStocks DEX trader executing NVDAx / USDC legs'
  },
  {
    id: 'solana-dex-whale',
    label: 'Multi-Venue DEX Router',
    tag: 'SOL / RWA Swaps',
    address: 'Hasda78TSaT9bjiPxDBvP4GpohFpP3TDTaJEcCYK5kyN',
    description: 'Active Solana multi-pool swapper across Raydium, Orca & Meteora'
  }
];

export function resolveCoinGeckoTier() {
  const key = getEnv('COINGECKO_API_KEY', '').trim();
  const explicit = getEnv('COINGECKO_API_TIER', 'auto').trim().toLowerCase();
  if (!key || explicit === 'public') {
    return {
      tier: 'public',
      label: 'Public Hybrid (Auto-Promotes with Analyst Key)',
      shortLabel: 'Public Hybrid',
      hasKey: false
    };
  }
  if (explicit === 'demo') {
    return {
      tier: 'demo',
      label: 'CoinGecko Demo API',
      shortLabel: 'Demo API',
      hasKey: true
    };
  }
  return {
    tier: 'pro',
    label: 'CoinGecko Analyst / Pro API',
    shortLabel: 'Analyst Pro',
    hasKey: true
  };
}

export const CONFIG = {
  version: '2.0.0',
  get host() {
    return getEnv('HOST', '127.0.0.1');
  },
  get port() {
    return Number(getEnv('PORT', '3848')) || 3848;
  },
  get solanaRpcUrl() {
    return getEnv('SOLANA_RPC_URL', 'https://solana-rpc.publicnode.com');
  },
  solanaRpcFallbacks: [
    'https://solana-rpc.publicnode.com',
    'https://api.mainnet-beta.solana.com'
  ],
  get jupiterQuoteUrl() {
    return getEnv('JUPITER_QUOTE_URL', 'https://lite-api.jup.ag/swap/v1/quote');
  },
  jupiterFallbackUrl: 'https://api.jup.ag/swap/v1/quote',
  get jupiterSwapUrl() {
    return getEnv('JUPITER_SWAP_URL', 'https://lite-api.jup.ag/swap/v1/swap');
  },
  jupiterSwapFallbackUrl: 'https://api.jup.ag/swap/v1/swap',
  get defaultCexFeeBps() {
    return Number(getEnv('DEFAULT_CEX_FEE_BPS', '10')) || 10;
  },
  get defaultSolTxFeeUsd() {
    return Number(getEnv('DEFAULT_SOL_TX_FEE_USD', '0.0025')) || 0.0025;
  },
  attribution: {
    text: 'Data powered by CoinGecko',
    url: 'https://www.coingecko.com/en/api',
    disclaimer:
      'AS-IS market microstructure analytics, non-custodial mainnet dry-run simulation, and deterministic paper backtesting. Not financial or investment advice. Zero custody and zero private keys; any wallet signing is strictly user-initiated.'
  }
};

export function findTokenBySymbolOrMint(query) {
  if (!query) return TOKEN_CATALOG[0];
  const trimmed = String(query).trim();
  const bySymbol = ALL_KNOWN_TOKENS.find((t) => t.symbol.toLowerCase() === trimmed.toLowerCase());
  if (bySymbol) return bySymbol;
  const byMint = ALL_KNOWN_TOKENS.find((t) => t.mint === trimmed);
  if (byMint) return byMint;
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(trimmed)) {
    return {
      symbol: trimmed.slice(0, 4).toUpperCase() + '..' + trimmed.slice(-3),
      name: 'Custom SPL Token',
      mint: trimmed,
      decimals: null,
      cgId: null,
      category: 'Custom Mint',
      isCustom: true
    };
  }
  return null;
}

export function getKnownTokenByMint(mint) {
  if (!mint) return null;
  if (mint === USDC_MINT) return { symbol: 'USDC', name: 'USD Coin', mint: USDC_MINT, decimals: 6 };
  if (mint === USDT_MINT) return { symbol: 'USDT', name: 'Tether USD', mint: USDT_MINT, decimals: 6 };
  return ALL_KNOWN_TOKENS.find((t) => t.mint === mint) || null;
}
