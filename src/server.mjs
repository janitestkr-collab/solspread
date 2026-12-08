import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CONFIG,
  PRESET_WALLETS,
  PROJECT_ROOT,
  RWA_CATALOG,
  resolveCoinGeckoTier
} from './config.mjs';
import { getSolanaSlot } from './clients/solana-rpc.mjs';
import { simulateSafeSwapSlice } from './clients/jupiter.mjs';
import { analyzeSpreadMatrix, getCatalogSummary } from './engine/spread-matrix.mjs';
import { runSlippageStressTest } from './engine/stress-curve.mjs';
import { analyzeMicrostructure, scanDislocationsLeaderboard } from './engine/microstructure.mjs';
import { runLivePaperBacktest } from './engine/backtester.mjs';
import { scanRwaOpportunities } from './engine/rwa-scanner.mjs';
import { scanPerpBasisCarry } from './engine/perp-basis.mjs';
import { auditWalletExecution } from './engine/wallet-audit.mjs';
import { computeTwapSlicePlan } from './engine/slicer.mjs';
import {
  SOLANA_ACTIONS_HEADERS,
  buildActionsJson,
  buildSafeSwapActionGet,
  buildSafeSwapActionPost
} from './engine/actions.mjs';
import {
  backtestTradesToCsv,
  perpBasisToCsv,
  rwaScannerToCsv,
  spreadMatrixToCsv,
  stressCurveToCsv,
  twapSlicerToCsv,
  walletAuditToCsv
} from './engine/reports.mjs';

const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    ...extraHeaders
  });
  res.end(body);
}

function sendCsv(res, filename, csvBody) {
  const safeName = String(filename || 'export.csv').replace(/[^A-Za-z0-9._-]/g, '_');
  res.writeHead(200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${safeName}"`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin'
  });
  res.end(csvBody);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(reqPath, res) {
  let decoded = reqPath;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  const cleanRel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const fullPath = path.resolve(PUBLIC_DIR, cleanRel);
  const relCheck = path.relative(PUBLIC_DIR, fullPath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME_TYPES[ext] || 'application/octet-stream',
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin'
  });
  fs.createReadStream(fullPath).pipe(res);
}

function parseOptionalNumber(val) {
  if (val === null || val === undefined || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

export function createSolSpreadServer() {
  return http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host || '127.0.0.1'}`;
      const url = new URL(req.url || '/', origin);
      const pathname = url.pathname;
      const q = url.searchParams;
      const method = (req.method || 'GET').toUpperCase();

      // CORS / Solana Actions preflight
      if (method === 'OPTIONS') {
        res.writeHead(204, SOLANA_ACTIONS_HEADERS);
        res.end();
        return;
      }

      // Solana Actions discovery file
      if (pathname === '/actions.json' && method === 'GET') {
        return sendJson(res, 200, buildActionsJson(), SOLANA_ACTIONS_HEADERS);
      }

      // Solana Actions / Blink v2.1.3 — Safe Swap (GET metadata + POST real transaction)
      if (pathname === '/api/actions/safe-swap' || pathname === '/actions/safe-swap') {
        if (method === 'GET') {
          const token = q.get('token') || 'JUP';
          const amountUsd = parseOptionalNumber(q.get('amount') ?? q.get('size')) ?? 500;
          const maxImpactBps = parseOptionalNumber(q.get('maxImpactBps')) ?? 50;
          const payload = await buildSafeSwapActionGet({ origin, token, amountUsd, maxImpactBps });
          return sendJson(res, 200, payload, SOLANA_ACTIONS_HEADERS);
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const token = q.get('token') || body.token || 'JUP';
          const amountUsd = parseOptionalNumber(q.get('amount') ?? body.amount ?? body.amountUsd) ?? 100;
          const slippageBps = parseOptionalNumber(q.get('slippageBps') ?? body.slippageBps) ?? 50;
          const payload = await buildSafeSwapActionPost({
            account: body.account,
            token,
            amountUsd,
            slippageBps
          });
          return sendJson(res, 200, payload, SOLANA_ACTIONS_HEADERS);
        }
        return sendJson(res, 405, { error: 'Only GET, POST, OPTIONS supported on Solana Action endpoint.' }, SOLANA_ACTIONS_HEADERS);
      }

      // Non-custodial Mainnet simulateTransaction dry-run (₩0)
      if (pathname === '/api/simulate-slice') {
        if (method !== 'POST') {
          return sendJson(res, 405, { error: 'Use POST /api/simulate-slice with JSON body.' });
        }
        const body = await readJsonBody(req);
        const token = body.token || q.get('token') || 'JUP';
        const amountUsd = parseOptionalNumber(body.amountUsd ?? body.amount ?? q.get('amountUsd')) ?? 500;
        const slippageBps = parseOptionalNumber(body.slippageBps ?? q.get('slippageBps')) ?? 50;
        const userPublicKey = body.userPublicKey || body.account || null;
        const report = await simulateSafeSwapSlice({
          token,
          amountUsd,
          slippageBps,
          userPublicKey
        });
        return sendJson(res, report.ok ? 200 : 422, report);
      }

      if (method !== 'GET') {
        return sendJson(res, 405, {
          error: `Method ${method} not allowed on ${pathname}. Use POST only on /api/simulate-slice or /api/actions/safe-swap.`
        });
      }

      if (pathname === '/api/health') {
        const slot = await getSolanaSlot();
        const tier = resolveCoinGeckoTier();
        return sendJson(res, 200, {
          status: 'ok',
          service: 'SolSpread',
          version: CONFIG.version,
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
        });
      }

      if (pathname === '/api/rwa-scanner') {
        const notionalUsd = parseOptionalNumber(q.get('notional')) ?? 1000;
        const issuerFeeBps = parseOptionalNumber(q.get('issuerFeeBps') ?? q.get('cexFeeBps')) ?? CONFIG.defaultCexFeeBps;
        const full = q.get('full') === '1' || q.get('full') === 'true';
        const assets = full ? RWA_CATALOG : RWA_CATALOG.slice(0, 5);
        const report = await scanRwaOpportunities({ notionalUsd, issuerFeeBps, assets });
        if (q.get('format') === 'csv') {
          return sendCsv(res, 'solspread-rwa-scanner.csv', rwaScannerToCsv(report));
        }
        return sendJson(res, 200, report);
      }

      if (pathname === '/api/perp-basis') {
        const notionalUsd = parseOptionalNumber(q.get('notional')) ?? 1000;
        const perpFeeBps = parseOptionalNumber(q.get('perpFeeBps')) ?? 5;
        const holdDays = parseOptionalNumber(q.get('holdDays')) ?? 30;
        const report = await scanPerpBasisCarry({ notionalUsd, perpFeeBps, holdDays });
        if (q.get('format') === 'csv') {
          return sendCsv(res, 'solspread-perp-basis.csv', perpBasisToCsv(report));
        }
        return sendJson(res, 200, report);
      }

      if (pathname === '/api/wallet-audit') {
        const address = (q.get('address') || PRESET_WALLETS[2]?.address || PRESET_WALLETS[0].address).trim();
        const limit = parseOptionalNumber(q.get('limit')) ?? 14;
        const report = await auditWalletExecution({ address, limit });
        if (q.get('format') === 'csv') {
          return sendCsv(res, `solspread-wallet-audit-${address.slice(0, 6)}.csv`, walletAuditToCsv(report));
        }
        return sendJson(res, 200, report);
      }

      if (pathname === '/api/slicer') {
        const token = q.get('token') || 'DRIFT';
        const totalSizeUsd = parseOptionalNumber(q.get('size') ?? q.get('totalSizeUsd')) ?? 5000;
        const maxImpactBps = parseOptionalNumber(q.get('maxImpactBps')) ?? 50;
        const intervalSec = parseOptionalNumber(q.get('intervalSec')) ?? 30;
        const cexFeeBps = parseOptionalNumber(q.get('cexFeeBps')) ?? CONFIG.defaultCexFeeBps;
        const report = await computeTwapSlicePlan({
          token,
          totalSizeUsd,
          maxImpactBps,
          intervalSec,
          cexFeeBps
        });
        if (q.get('format') === 'csv') {
          return sendCsv(res, `solspread-twap-${report.token.symbol.toLowerCase()}.csv`, twapSlicerToCsv(report));
        }
        return sendJson(res, 200, report);
      }

      if (pathname === '/api/spread-matrix') {
        const token = q.get('token') || 'JUP';
        const cexFeeBps = parseOptionalNumber(q.get('cexFeeBps')) ?? CONFIG.defaultCexFeeBps;
        const report = await analyzeSpreadMatrix({ token, cexFeeBps });
        if (q.get('format') === 'csv') {
          return sendCsv(res, `solspread-matrix-${report.token.symbol.toLowerCase()}.csv`, spreadMatrixToCsv(report));
        }
        return sendJson(res, 200, report);
      }

      if (pathname === '/api/stress-curve') {
        const token = q.get('token') || 'DRIFT';
        const customSizeUsd = parseOptionalNumber(q.get('size')) ?? 5000;
        const maxImpactBps = parseOptionalNumber(q.get('maxImpactBps')) ?? 50;
        const cexFeeBps = parseOptionalNumber(q.get('cexFeeBps')) ?? CONFIG.defaultCexFeeBps;
        const report = await runSlippageStressTest({ token, customSizeUsd, maxImpactBps, cexFeeBps });
        if (q.get('format') === 'csv') {
          return sendCsv(res, `solspread-stress-${report.token.symbol.toLowerCase()}.csv`, stressCurveToCsv(report));
        }
        return sendJson(res, 200, report);
      }

      if (pathname === '/api/microstructure') {
        const token = q.get('token') || 'JUP';
        const poolAddress = q.get('pool') || null;
        const report = await analyzeMicrostructure({ token, poolAddress });
        return sendJson(res, 200, report);
      }

      if (pathname === '/api/leaderboard') {
        const notionalUsd = parseOptionalNumber(q.get('notional')) ?? 1000;
        const cexFeeBps = parseOptionalNumber(q.get('cexFeeBps')) ?? CONFIG.defaultCexFeeBps;
        const report = await scanDislocationsLeaderboard({ notionalUsd, cexFeeBps });
        return sendJson(res, 200, report);
      }

      if (pathname === '/api/backtest') {
        const token = q.get('token') || 'JUP';
        const strategy = q.get('strategy') || 'mean-reversion';
        const days = parseOptionalNumber(q.get('days')) ?? null;
        const hours = parseOptionalNumber(q.get('hours')) ?? null;
        const cohort = q.get('cohort') || 'survivorship-free';
        const dynamicSlippage = q.get('dynamicSlippage') !== 'false' && q.get('dynamicSlippage') !== '0';
        const initialCapitalUsd = parseOptionalNumber(q.get('capital')) ?? 10000;
        const lookback = parseOptionalNumber(q.get('lookback')) ?? null;
        const entryZ = parseOptionalNumber(q.get('entryZ')) ?? 1.35;
        const exitZ = parseOptionalNumber(q.get('exitZ')) ?? 0.0;
        const maxAnnualVolPct = parseOptionalNumber(q.get('maxVol')) ?? 180;
        const stopLossBps = parseOptionalNumber(q.get('stopLossBps')) ?? 350;
        const feeBps = parseOptionalNumber(q.get('feeBps')) ?? 25;
        const slippageBps = parseOptionalNumber(q.get('slippageBps'));

        const report = await runLivePaperBacktest({
          token,
          strategy,
          days,
          hours,
          cohort,
          dynamicSlippage,
          initialCapitalUsd,
          lookback,
          entryZ,
          exitZ,
          maxAnnualVolPct,
          stopLossBps,
          feeBps,
          slippageBps: slippageBps ?? null
        });
        if (q.get('format') === 'csv') {
          return sendCsv(res, `solspread-backtest-${report.token.symbol.toLowerCase()}.csv`, backtestTradesToCsv(report));
        }
        return sendJson(res, 200, report);
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: `Unknown API endpoint: ${pathname}` });
      }

      return serveStatic(pathname, res);
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      return sendJson(res, code, {
        error: err?.message || 'Internal server error',
        attribution: CONFIG.attribution
      });
    }
  });
}

export async function startServer({ host = CONFIG.host, port = CONFIG.port } = {}) {
  const server = createSolSpreadServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const server = await startServer();
  const addr = server.address();
  console.log(`SolSpread v${CONFIG.version} Terminal running at http://${addr.address}:${addr.port}`);
  console.log(`CoinGecko API Tier: ${resolveCoinGeckoTier().label}`);
  console.log(`Solana Actions / Blink: http://${addr.address}:${addr.port}/actions.json`);
  console.log(`Attribution: ${CONFIG.attribution.text} (${CONFIG.attribution.url})`);
  console.log(`Disclaimer: ${CONFIG.attribution.disclaimer}`);
}
