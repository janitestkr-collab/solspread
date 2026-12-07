import { CONFIG } from '../config.mjs';

const rpcCache = new Map();
let lastKnownSlot = null;

export function isValidSolanaAddress(address) {
  return typeof address === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address.trim());
}

function getCached(key) {
  const hit = rpcCache.get(key);
  if (!hit || Date.now() > hit.expiresAt) return null;
  return hit.value;
}

function setCached(key, value, ttlMs) {
  rpcCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function getRpcUrls() {
  const primary = CONFIG.solanaRpcUrl;
  const urls = [primary, ...CONFIG.solanaRpcFallbacks.filter((u) => u !== primary)];
  return urls;
}

async function rpcCall(method, params = [], ttlMs = 15000, timeoutMs = 9000) {
  const key = `${method}:${JSON.stringify(params)}`;
  if (ttlMs > 0) {
    const hit = getCached(key);
    if (hit) return { ...hit, cached: true };
  }

  let lastErr = null;
  for (const rpcUrl of getRpcUrls()) {
    try {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'SolSpread/2.0' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!res.ok) {
        lastErr = new Error(`Solana RPC HTTP ${res.status} (${rpcUrl})`);
        continue;
      }
      const json = await res.json();
      if (json.error) {
        lastErr = new Error(`Solana RPC error: ${json.error.message || JSON.stringify(json.error)}`);
        continue;
      }
      const out = { result: json.result, rpcUrl, fetchedAt: new Date().toISOString(), cached: false };
      if (ttlMs > 0) setCached(key, out, ttlMs);
      return out;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Solana RPC ${method} failed across all endpoints`);
}

export function rememberObservedSlot(slot) {
  if (Number.isFinite(Number(slot)) && Number(slot) > 100000000) {
    lastKnownSlot = Number(slot);
  }
}

export async function getSolanaSlot() {
  try {
    const res = await rpcCall('getSlot', [{ commitment: 'confirmed' }], 10000);
    const slot = Number(res.result);
    if (Number.isFinite(slot) && slot > 0) {
      lastKnownSlot = slot;
      return { ok: true, slot, fetchedAt: res.fetchedAt, rpcUrl: res.rpcUrl };
    }
  } catch (err) {
    if (lastKnownSlot) {
      return {
        ok: true,
        slot: lastKnownSlot,
        cachedFallback: true,
        fetchedAt: new Date().toISOString(),
        rpcUrl: CONFIG.solanaRpcUrl,
        warning: err.message
      };
    }
    return { ok: false, slot: null, error: err.message, rpcUrl: CONFIG.solanaRpcUrl };
  }
  return { ok: Boolean(lastKnownSlot), slot: lastKnownSlot, rpcUrl: CONFIG.solanaRpcUrl };
}

export async function getSplTokenSupply(mint) {
  try {
    const res = await rpcCall('getTokenSupply', [mint], 300000);
    const val = res.result?.value;
    if (val && typeof val.decimals === 'number') {
      const slot = res.result?.context?.slot ?? null;
      rememberObservedSlot(slot);
      return {
        ok: true,
        decimals: val.decimals,
        uiAmount: Number(val.uiAmount),
        uiAmountString: val.uiAmountString,
        slot,
        fetchedAt: res.fetchedAt
      };
    }
  } catch {
    // Fallback to getAccountInfo(jsonParsed), which also handles Token-2022 mints cleanly
  }

  try {
    const acct = await rpcCall('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }], 300000);
    const slot = acct.result?.context?.slot ?? null;
    rememberObservedSlot(slot);
    const info = acct.result?.value?.data?.parsed?.info;
    if (info && typeof info.decimals === 'number') {
      const rawSupply = Number(info.supply || 0);
      const uiAmount = rawSupply / 10 ** info.decimals;
      return {
        ok: true,
        decimals: info.decimals,
        uiAmount,
        uiAmountString: String(uiAmount),
        program: acct.result?.value?.owner || null,
        extensions: Array.isArray(info.extensions) ? info.extensions.map((e) => e.extension) : [],
        slot,
        fetchedAt: acct.fetchedAt
      };
    }
    return { ok: false, decimals: null, uiAmount: null, slot };
  } catch (err) {
    return { ok: false, decimals: null, uiAmount: null, error: err.message };
  }
}

/**
 * Zero-cost Solana Mainnet transaction dry-run via RPC `simulateTransaction`.
 * Uses `sigVerify: false` and `replaceRecentBlockhash: true` so non-custodial simulation
 * verifies actual route execution, compute units, fee, and program logs without signing or spending SOL.
 */
export async function simulateSerializedTransaction(base64Tx) {
  if (!base64Tx || typeof base64Tx !== 'string') {
    throw new Error('Missing base64 serialized transaction for simulation');
  }
  const res = await rpcCall(
    'simulateTransaction',
    [
      base64Tx,
      {
        encoding: 'base64',
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: 'confirmed'
      }
    ],
    0,
    12000
  );
  const slot = res.result?.context?.slot ?? null;
  rememberObservedSlot(slot);
  const val = res.result?.value || {};
  const logs = Array.isArray(val.logs) ? val.logs : [];
  const passed = val.err === null || val.err === undefined;
  return {
    ok: true,
    passed,
    err: val.err ?? null,
    slot,
    unitsConsumed: val.unitsConsumed ?? null,
    feeLamports: val.fee ?? null,
    logsCount: logs.length,
    logsPreview: logs.slice(0, 14),
    rpcUrl: res.rpcUrl,
    fetchedAt: res.fetchedAt
  };
}

export async function getRecentWalletSignatures(address, limit = 16) {
  if (!isValidSolanaAddress(address)) {
    throw new Error(`Invalid Solana wallet address: ${address}`);
  }
  const clamped = Math.max(1, Math.min(30, Number(limit) || 16));
  const res = await rpcCall(
    'getSignaturesForAddress',
    [address.trim(), { limit: clamped, commitment: 'confirmed' }],
    45000,
    10000
  );
  return {
    signatures: Array.isArray(res.result) ? res.result : [],
    rpcUrl: res.rpcUrl,
    fetchedAt: res.fetchedAt
  };
}

export async function getParsedTransaction(signature) {
  if (!signature) return null;
  const res = await rpcCall(
    'getTransaction',
    [
      signature,
      {
        encoding: 'jsonParsed',
        maxSupportedTransactionVersion: 0,
        commitment: 'confirmed'
      }
    ],
    300000,
    10000
  );
  return res.result || null;
}
