import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoRoot = path.resolve(__dirname, '..');
const publicDir = path.resolve(demoRoot, '..', 'public');
const outFile = path.join(demoRoot, 'src', 'static-assets.mjs');

const rawHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const targetTag = '<script type="module" src="/app.js"></script>';
if (!rawHtml.includes(targetTag)) {
  throw new Error(`Expected ${targetTag} in public/index.html`);
}

const buildVer = Date.now().toString(36);
// Inject edge-bridge.js before app.js ONLY in the Cloudflare Workers hosted bundle, with cache-busting query params
const workerHtml = rawHtml
  .replace('href="/styles.css"', `href="/styles.css?v=${buildVer}"`)
  .replace(
    targetTag,
    `<script src="/edge-bridge.js?v=${buildVer}"></script>\n  <script type="module" src="/app.js?v=${buildVer}"></script>`
  );

const stylesCss = fs.readFileSync(path.join(publicDir, 'styles.css'), 'utf8');
const appJs = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
const blinkSvg = fs.readFileSync(path.join(publicDir, 'blink-icon.svg'), 'utf8');
const edgeBridgeJs = fs.readFileSync(path.join(demoRoot, 'src', 'edge-bridge.js'), 'utf8');

const out = `// Auto-generated from ../public/ + src/edge-bridge.js via scripts/sync-assets.mjs
const INDEX_HTML = ${JSON.stringify(workerHtml)};
export const STATIC_ASSETS = {
  "/": { contentType: "text/html; charset=utf-8", body: INDEX_HTML },
  "/index.html": { contentType: "text/html; charset=utf-8", body: INDEX_HTML },
  "/styles.css": { contentType: "text/css; charset=utf-8", body: ${JSON.stringify(stylesCss)} },
  "/app.js": { contentType: "application/javascript; charset=utf-8", body: ${JSON.stringify(appJs)} },
  "/edge-bridge.js": { contentType: "application/javascript; charset=utf-8", body: ${JSON.stringify(edgeBridgeJs)} },
  "/blink-icon.svg": { contentType: "image/svg+xml; charset=utf-8", body: ${JSON.stringify(blinkSvg)} }
};
`;
fs.writeFileSync(outFile, out, 'utf8');
console.log(`Synced 6 static assets into cloudflare-demo/src/static-assets.mjs (${out.length} B)`);
