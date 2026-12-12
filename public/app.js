// SolSpread v2 — Human-Centered Institutional Solana Terminal
// Zero external dependencies · Strict XSS escaping · Progressive disclosure

const DEFAULT_BLINK_ORIGIN = 'https://solspread.quiet-ledger-27a12e8884b5.workers.dev';
const DEFAULT_AUDIT_WALLET = 'Hasda78TSaT9bjiPxDBvP4GpohFpP3TDTaJEcCYK5kyN';

const state = {
  activeStage: 'radar',
  health: null,
  lastSlot: null,
  walletPubkey: null,
  walletProvider: null,

  // Stage 1: Alpha Radar
  rwaNotional: 1000,
  rwaReport: null,
  perpReport: null,
  leaderboardReport: null,
  radarTopSymbol: 'DRIFT',
  radarLoaded: false,
  radarReqSeq: 0,
  simulationAt: 0,
  quoteExpiry: null,
  simulatedInput: null,
  signing: false,

  // Stage 2: Cliff & TWAP Slicer
  slicerToken: 'DRIFT',
  slicerSizeUsd: 5000,
  slicerMaxImpactBps: 50,
  slicerReport: null,
  stressReport: null,
  slicerLoaded: false,

  // Stage 3: Execute & Wallet Audit
  simToken: 'JUP',
  simAmountUsd: 250,
  simSlippageBps: 50,
  simReport: null,
  blinkGetReport: null,
  blinkPostReport: null,
  auditAddress: DEFAULT_AUDIT_WALLET,
  auditReport: null,
  auditShowAll: false,
  executeLoaded: false,

  // Stage 4: 90d Survivorship Backtest
  btToken: 'JUP',
  btDays: 90,
  btStrategy: 'mean-reversion',
  btCohort: 'survivorship-free',
  btReport: null,
  backtestLoaded: false,

  // Inspector Drawer
  drawerOpen: false,
  drawerTab: 'provenance',

  // Monotonic async request guards (prevent stale out-of-order race overwrites)
  slicerReqSeq: 0,
  simReqSeq: 0,
  blinkReqSeq: 0,
  auditReqSeq: 0,
  backtestReqSeq: 0
};

const $ = (id) => document.getElementById(id);
const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  window.matchMedia &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtUsd(val, digits = 2) {
  if (val == null || !Number.isFinite(Number(val))) return '—';
  const n = Number(val);
  const abs = Math.abs(n);
  if (abs >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (abs >= 10000) return `$${Math.round(n).toLocaleString('en-US')}`;
  if (abs > 0 && abs < 0.01) return `$${n.toPrecision(4)}`;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function fmtPrice(val) {
  if (val == null || !Number.isFinite(Number(val))) return '—';
  const n = Number(val);
  if (n >= 100) return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (n >= 1) return `$${n.toFixed(4)}`;
  if (n >= 0.001) return `$${n.toFixed(5)}`;
  return `$${n.toPrecision(4)}`;
}

function fmtBps(val, signed = true) {
  if (val == null || !Number.isFinite(Number(val))) return '—';
  const n = Number(val);
  const sign = signed && n > 0 ? '+' : '';
  return `${sign}${n.toFixed(1)} bps`;
}

function fmtPct(val, signed = true, digits = 1) {
  if (val == null || !Number.isFinite(Number(val))) return '—';
  const n = Number(val);
  const sign = signed && n > 0 ? '+' : '';
  return `${sign}${n.toFixed(digits)}%`;
}

function niceTicks(min, max, count = 5) {
  let lo = Number(min);
  let hi = Number(max);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    return { min: 0, max: 100, step: 25, ticks: [0, 25, 50, 75, 100] };
  }
  if (hi <= lo) hi = lo + 10;
  const targetSteps = Math.max(2, count - 1);
  const rawStep = (hi - lo) / targetSteps;
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  let niceNorm;
  if (norm <= 1.2) niceNorm = 1;
  else if (norm <= 2) niceNorm = 2;
  else if (norm <= 2.5) niceNorm = 2.5;
  else if (norm <= 3) niceNorm = 3;
  else if (norm <= 5) niceNorm = 5;
  else niceNorm = 10;
  const step = niceNorm * mag;
  const niceMin = Math.floor(lo / step) * step;
  const niceMax = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let i = 0; i <= 20; i++) {
    const v = Number((niceMin + i * step).toFixed(8));
    if (v > niceMax + step * 1e-6) break;
    ticks.push(v);
  }
  return { min: niceMin, max: niceMax, step, ticks };
}

function fmtBpsTick(val, includeUnit = false) {
  const n = Math.round(Number(val) || 0);
  const base = n.toLocaleString('en-US');
  return includeUnit ? `${base} bps` : base;
}

function fmtBpsBar(val) {
  if (val == null || !Number.isFinite(Number(val))) return '—';
  const n = Math.abs(Number(val));
  if (n >= 100) return `${Math.round(n).toLocaleString('en-US')} bps`;
  return `${n.toFixed(1)} bps`;
}

function fmtDollarTick(val) {
  const n = Number(val) || 0;
  if (Math.abs(n) >= 1000) {
    const k = n / 1000;
    return `$${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return `$${Math.round(n)}`;
}

function shortAddr(addr) {
  if (!addr || addr.length < 12) return addr || '—';
  return `${addr.slice(0, 5)}…${addr.slice(-4)}`;
}

function formatLadderStatus(status) {
  const map = {
    CLIFF_AVOIDED: 'Cliff Avoided',
    LIQUIDITY_EXHAUSTED: 'Liquidity Cliff',
    SAVES_COST: 'Saves Cost',
    BASELINE: 'Baseline',
    NO_SAVINGS: 'No Savings',
    NO_BASELINE: 'Routable',
    MEAN_REVERSION_EXIT: 'Mean Reversion',
    VOL_BREAKOUT_EXIT: 'Vol Breakout',
    STOP_LOSS: 'Stop Loss',
    END_OF_WINDOW: 'End of Window'
  };
  if (map[status]) return map[status];
  return String(status || '—')
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function updateScrollCueState(el, cueEl) {
  if (!el) return;
  const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
  const hasMoreRight = maxScroll > 4 && el.scrollLeft < maxScroll - 4;
  el.classList.toggle('has-scroll-right', hasMoreRight);
  if (cueEl) cueEl.classList.toggle('is-visible', hasMoreRight);
}

function refreshScrollCues() {
  document.querySelectorAll('.table-wrap').forEach((wrap) => {
    const table = wrap.querySelector('table');
    if (table) {
      const headers = Array.from(table.querySelectorAll('thead th'), th => th.textContent.trim());
      table.querySelectorAll('tbody tr').forEach(row => {
        Array.from(row.cells).forEach((cell, index) => {
          if (cell.colSpan === 1 && headers[index]) cell.dataset.label = headers[index];
        });
        if (row.dataset.handoffToken && !row.hasAttribute('tabindex')) {
          row.tabIndex = 0;
          row.addEventListener('keydown', event => {
            if (event.target === row && ['Enter', ' '].includes(event.key)) {
              event.preventDefault();
              row.click();
            }
          });
        }
      });
    }
    wrap.tabIndex = wrap.scrollWidth > wrap.clientWidth + 1 ? 0 : -1;
    let cue = wrap.previousElementSibling;
    if (!cue || !cue.classList.contains('table-scroll-cue')) {
      cue = document.createElement('div');
      cue.className = 'table-scroll-cue';
      cue.setAttribute('aria-hidden', 'true');
      const table = wrap.querySelector('table');
      const isSpreadTable = table && (table.id === 'rwa-table' || table.id === 'perp-table');
      cue.textContent = isSpreadTable ? 'Swipe for spread →' : 'Swipe table →';
      wrap.parentNode?.insertBefore(cue, wrap);
    }
    if (!wrap.dataset.scrollCueBound) {
      wrap.dataset.scrollCueBound = '1';
      wrap.addEventListener('scroll', () => updateScrollCueState(wrap, cue), { passive: true });
    }
    updateScrollCueState(wrap, cue);
  });

  document.querySelectorAll('.chart-box').forEach((box) => {
    let cue = box.previousElementSibling;
    if (!cue || !cue.classList.contains('chart-scroll-cue')) {
      cue = document.createElement('div');
      cue.className = 'chart-scroll-cue';
      cue.setAttribute('aria-hidden', 'true');
      cue.textContent = 'Swipe chart →';
      box.parentNode?.insertBefore(cue, box);
    }
    if (!box.dataset.scrollCueBound) {
      box.dataset.scrollCueBound = '1';
      box.addEventListener('scroll', () => updateScrollCueState(box, cue), { passive: true });
    }
    updateScrollCueState(box, cue);
  });
}

function fmtTimeAgo(isoOrSec) {
  if (!isoOrSec) return '—';
  const ms = typeof isoOrSec === 'number' ? isoOrSec * 1000 : Date.parse(isoOrSec);
  if (!Number.isFinite(ms)) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function animateNumber(el, targetValue, formatter) {
  // Display the actual observation immediately, including while requests race.
  if (el) el.textContent = Number.isFinite(targetValue) ? formatter(targetValue) : '—';
}

let noticeTimer = null;
function showNotice(message, type = 'info', autoHideMs = 4500) {
  const banner = $('notice-banner');
  if (!banner) return;
  clearTimeout(noticeTimer);
  banner.textContent = message;
  banner.className = `notice-banner${type === 'error' ? ' notice-error' : type === 'ok' ? ' notice-ok' : ''}`;
  if (autoHideMs > 0) {
    noticeTimer = setTimeout(() => banner.classList.add('hidden'), autoHideMs);
  }
}

function clearNotice() {
  const banner = $('notice-banner');
  if (banner) banner.classList.add('hidden');
}

// =========================================================================
// LIVE SLOT HYDRATION (NEVER "Slot N/A")
// =========================================================================
function setLiveSlot(candidate) {
  const n = Number(candidate);
  if (Number.isFinite(n) && n > 100_000_000) {
    if (state.lastSlot == null || n >= state.lastSlot) {
      state.lastSlot = n;
      const slotEl = $('slot-value');
      if (slotEl) slotEl.textContent = n.toLocaleString('en-US');
    }
  }
}

function hydrateSlotFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  setLiveSlot(payload.solana?.slot);
  setLiveSlot(payload.solana?.rpcSlot);
  setLiveSlot(payload.simulation?.slot);
  setLiveSlot(payload.quote?.contextSlot);
  setLiveSlot(payload.contextSlot);
  if (Array.isArray(payload.items)) {
    for (const item of payload.items) setLiveSlot(item?.contextSlot);
  }
  if (Array.isArray(payload.pairs)) {
    for (const pair of payload.pairs) setLiveSlot(pair?.spotExecution?.contextSlot);
  }
  if (Array.isArray(payload.candidates)) {
    for (const c of payload.candidates) setLiveSlot(c?.contextSlot);
  }
  if (Array.isArray(payload.curve)) {
    for (const pt of payload.curve) setLiveSlot(pt?.contextSlot);
  }
}

async function fetchJson(url, opts = {}) {
  const signal = opts.signal || AbortSignal.timeout(url.startsWith('/api/backtest') ? 85000 : 36000);
  const res = await fetch(url, { ...opts, signal });
  const data = await res.json().catch(() => null);
  if (res.ok && (!data || typeof data !== 'object')) throw new Error('No market data returned. Refresh to retry.');
  hydrateSlotFromPayload(data);
  if (!res.ok) {
    const msg = [429, 503].includes(res.status)
      ? `Data source busy. Retry in ${Number(res.headers.get('Retry-After')) || 30}s.`
      : data?.error || data?.message || `Request failed (${res.status}).`;
    const err = new Error(msg);
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data;
}

function downloadCsv(filename, headers, rows) {
  const escapeCell = (v) => {
    if (v === null || v === undefined) return '';
    const raw = String(v);
    const s = typeof v === 'string' && /^[\s]*[=+@-]/.test(raw) && !Number.isFinite(Number(raw)) ? "'" + raw : raw;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.map(escapeCell).join(',')];
  for (const r of rows) {
    lines.push(headers.map((h) => escapeCell(r[h])).join(','));
  }
  const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// =========================================================================
// HEALTH & OPTIONAL NON-CUSTODIAL WALLET CONNECTION
// =========================================================================
async function loadHealth() {
  try {
    const data = await fetchJson('/api/health');
    state.health = data;
    hydrateSlotFromPayload(data);
    const tierEl = $('tier-value');
    if (tierEl) {
      tierEl.textContent = data.coingeckoTier?.shortLabel || (data.coingeckoKeyConfigured ? 'Analyst Pro' : 'Public Hybrid');
    }
    if (Array.isArray(data.presetWallets) && data.presetWallets.length >= 3) {
      renderPresetWalletPills(data.presetWallets);
    }
  } catch {
    const tierEl = $('tier-value');
    if (tierEl) tierEl.textContent = 'Public Hybrid';
  }
}

async function handleConnectWallet() {
  const btn = $('btn-connect-wallet');
  const label = $('wallet-btn-label');

  if (state.walletPubkey) {
    try {
      await state.walletProvider?.disconnect?.();
    } catch {
      // ignore disconnect error
    }
    state.walletPubkey = null;
    state.walletProvider = null;
    clearSimulation('Wallet disconnected. Run a new simulation.');
    btn?.classList.remove('connected');
    if (label) label.textContent = 'Connect Phantom';
    updateSignButtonState();
    showNotice('Disconnected wallet. 0 SOL mainnet simulateTransaction remains active.', 'info', 3000);
    return;
  }

  const provider =
    (window.solana?.isPhantom && window.solana) ||
    (window.solflare?.isSolflare && window.solflare) ||
    window.solana ||
    null;

  if (!provider || typeof provider.connect !== 'function') {
    showNotice(
      'No Phantom or Solflare browser extension detected — 0 SOL mainnet simulateTransaction dry-runs work without connecting a wallet.',
      'info',
      5000
    );
    return;
  }

  try {
    const resp = await provider.connect();
    const pubkey = resp?.publicKey?.toString?.() || provider.publicKey?.toString?.() || null;
    if (!pubkey) throw new Error('Wallet did not return a public key.');
    state.walletPubkey = pubkey;
    state.walletProvider = provider;
    clearSimulation('Wallet connected. Run a simulation with this account.');
    const changed = next => {
      if (state.walletProvider !== provider || state.walletPubkey !== pubkey) return;
      if (next?.toString() === pubkey) return;
      state.walletPubkey = null;
      state.walletProvider = null;
      btn?.classList.remove('connected');
      if (label) label.textContent = 'Connect Phantom';
      clearSimulation('Wallet changed. Reconnect and run a new simulation.');
    };
    provider.on?.('accountChanged', changed);
    provider.on?.('disconnect', () => changed(null));
    btn?.classList.add('connected');
    if (label) label.textContent = shortAddr(pubkey);
    updateSignButtonState();
    showNotice(`Connected non-custodial wallet ${shortAddr(pubkey)}. Signing remains strictly user-initiated.`, 'ok', 4000);
  } catch (err) {
    showNotice(`Wallet connection cancelled: ${err.message}`, 'info', 3500);
  }
}

function orderInputsValid() {
  const amount = $('sim-amount');
  const slip = $('sim-slippage');
  return Boolean($('sim-token').value && amount.value && slip.value &&
    amount.validity.valid && slip.validity.valid && /^\d+(?:\.\d{1,2})?$/.test(amount.value) &&
    /^\d+$/.test(slip.value));
}

function canReviewQuote() {
  const r = state.simReport;
  const wallet = state.walletProvider?.publicKey?.toString?.();
  const asset = $('sim-token').value;
  return Boolean(!state.signing && orderInputsValid() && state.walletPubkey &&
    wallet === state.walletPubkey && wallet === r?.userPublicKey &&
    r.walletSource === 'USER_SUPPLIED' && r.ok && r.simulation?.passed &&
    r.safetyVerdict === 'SIMULATION_PASSED' && r.swapTransaction &&
    r.amountUsd === Number($('sim-amount').value) && r.slippageBps === Number($('sim-slippage').value) &&
    state.simulatedInput === asset && (r.token?.mint === asset || r.token?.symbol?.toLowerCase() === asset.toLowerCase()) &&
    r.quote?.inAmount != null && Number(r.quote.inAmount) === Math.round(r.amountUsd * 1e6) &&
    Date.now() >= state.simulationAt && Date.now() - state.simulationAt < 30000);
}

function clearSimulation(message) {
  state.simReqSeq++;
  state.blinkReqSeq++;
  state.simReport = state.blinkGetReport = state.blinkPostReport = state.simulatedInput = null;
  state.simulationAt = 0;
  clearTimeout(state.quoteExpiry);
  $('btn-run-sim').disabled = false;
  $('sim-receipt').className = 'sim-receipt';
  $('sim-receipt').textContent = message;
  $('blink-preview').textContent = 'Preview updates with the next simulation.';
  $('blink-verify-status').textContent = 'Not checked';
  $('btn-copy-blink').disabled = $('btn-verify-blink-post').disabled = !orderInputsValid();
  renderExecuteHero();
  updateSignButtonState();
  if (state.drawerOpen) renderInspectorBody();
}

function updateSignButtonState() {
  const btn = $('btn-sign-phantom');
  if (!btn) return;
  const ready = canReviewQuote();
  btn.disabled = Boolean(state.walletPubkey && !ready);
  btn.textContent = !state.walletPubkey ? 'Connect wallet' : ready ? 'Review in wallet' : 'New simulation needed';
  btn.title = ready ? 'Review the current unsigned swap. Your wallet controls signing.' : 'Connect and simulate this order first.';
}

function setActiveStage(stageName, opts = {}) {
  state.activeStage = stageName;
  const nextHash = '#' + stageName;
  if (location.hash !== nextHash) history.replaceState(null, '', nextHash);
  let activeTab = null;
  document.querySelectorAll('.stage-tab').forEach((tab) => {
    const isAct = tab.dataset.stage === stageName;
    tab.classList.toggle('active', isAct);
    tab.setAttribute('aria-selected', String(isAct));
    if (isAct) activeTab = tab;
  });
  if (activeTab && typeof activeTab.scrollIntoView === 'function') {
    activeTab.scrollIntoView({
      inline: 'center',
      block: 'nearest',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth'
    });
  }
  document.querySelectorAll('.stage-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `panel-${stageName}`);
  });
  clearNotice();

  if (stageName === 'radar' && (!state.radarLoaded || opts.force)) {
    loadStageRadar();
  } else if (stageName === 'slicer' && (!state.slicerLoaded || opts.force)) {
    loadStageSlicer();
  } else if (stageName === 'execute' && (!state.executeLoaded || opts.force)) {
    loadStageExecute({ runSim: true, runAudit: !state.auditReport || opts.force });
  } else if (stageName === 'backtest' && (!state.backtestLoaded || opts.force)) {
    loadStageBacktest();
  }

  requestAnimationFrame(() => refreshScrollCues());
  if (state.drawerOpen) renderInspectorBody();
}

function handoffToSlicer(tokenSymbol, orderSizeUsd = null) {
  state.slicerToken = tokenSymbol || 'DRIFT';
  $('slicer-mint-input').value = '';
  if (orderSizeUsd != null && Number.isFinite(Number(orderSizeUsd))) {
    state.slicerSizeUsd = Number(orderSizeUsd);
  }
  syncSlicerControlsUI();
  setActiveStage('slicer', { force: true });
}

function handoffToExecute(tokenSymbol, sliceSizeUsd) {
  state.simToken = tokenSymbol || 'JUP';
  state.simAmountUsd = Number(sliceSizeUsd);
  syncExecuteControlsUI();
  state.executeLoaded = true;
  setActiveStage('execute', { force: false });
  loadStageExecute({ runSim: true, runAudit: !state.auditReport });
}

// =========================================================================
// STAGE 01: ALPHA RADAR (RWA xSTOCKS + PERP BASIS CARRY)
// =========================================================================
async function loadStageRadar() {
  state.radarLoaded = true;
  const seq = ++state.radarReqSeq;
  const notional = state.rwaNotional;
  state.rwaReport = state.perpReport = null;
  $('perp-foot-meta').textContent = '';
  $('hero-rwa-val').textContent = $('hero-perp-val').textContent = '—';
  $('hero-rwa-sub').textContent = $('hero-perp-sub').textContent = 'Updating…';
  $('radar-hero-headline').textContent = `Comparing quotes for ${fmtUsd(notional, 0)}…`;
  $('rwa-session-time').textContent = $('rwa-foot-meta').textContent = '';
  $('rwa-session-pill').textContent = 'Checking session';
  $('btn-radar-handoff').disabled = true;
  $('btn-csv-rwa').disabled = $('btn-csv-perp').disabled = true;
  $('perp-chart-box').innerHTML = '<div class="skel-chart"></div>';
  const loading = count => `<tr><td colspan="${count}"><div class="skel-row"></div></td></tr>`.repeat(3);
  $('rwa-tbody').innerHTML = loading(5);
  $('perp-tbody').innerHTML = loading(6);
  const load = async kind => {
    const rwa = kind === 'rwa';
    const path = rwa ? 'rwa-scanner' : 'perp-basis';
    try {
      const report = await fetchJson(`/api/${path}?notional=${notional}${rwa ? '' : '&holdDays=30'}`);
      if (seq !== state.radarReqSeq) return;
      const items = rwa ? report.items : report.pairs;
      if (!Array.isArray(items) || !items.length) throw new Error('No matching quotes.');
      if (rwa) renderRwaCard(report);
      else renderPerpCard(report);
      state[kind + 'Report'] = report;
      $('btn-csv-' + kind).disabled = false;
    } catch (err) {
      if (seq !== state.radarReqSeq) return;
      if (!rwa) $('perp-chart-box').textContent = '';
      $(kind + '-tbody').innerHTML = `<tr><td colspan="${rwa ? 5 : 6}">${esc(err.message)} Click Refresh to retry.</td></tr>`;
    }
    if (seq === state.radarReqSeq) renderRadarHero();
  };
  await Promise.all([load('rwa'), load('perp')]);
  if (seq !== state.radarReqSeq) return;
  if (!state.rwaReport) $('hero-rwa-sub').textContent = 'No current quote';
  if (!state.perpReport) $('hero-perp-sub').textContent = 'No current funding data';
  if (!state.rwaReport && !state.perpReport) $('radar-hero-headline').textContent = 'Market data unavailable. Refresh to retry.';
  if (state.drawerOpen) renderInspectorBody();
}

function formatSessionBadge(session) {
  if (!session) return { text: 'Session unavailable', cls: 'session-pill' };
  switch (session.code) {
    case 'REGULAR_OPEN':
      return { text: 'NYSE Regular Open', cls: 'session-pill is-open' };
    case 'AFTER_HOURS':
      return { text: 'NYSE After-Hours · 24/7 Discovery', cls: 'session-pill is-offhours' };
    case 'PRE_MARKET':
      return { text: 'NYSE Pre-Market · 24/7 Discovery', cls: 'session-pill is-offhours' };
    case 'WEEKEND_CLOSED':
      return { text: 'Weekend 24/7 Discovery', cls: 'session-pill is-offhours' };
    default:
      return { text: 'Overnight 24/7 Discovery', cls: 'session-pill is-offhours' };
  }
}

function renderRadarHero() {
  const rwa = state.rwaReport;
  const perp = state.perpReport;

  const badge = formatSessionBadge(rwa?.session);
  const pillEl = $('rwa-session-pill');
  if (pillEl) {
    pillEl.textContent = badge.text;
    pillEl.className = badge.cls;
  }
  const timeEl = $('rwa-session-time');
  if (timeEl) {
    timeEl.textContent = rwa?.session?.nyTimeFormatted || '';
  }

  const topRwa = [rwa?.summary?.bestOpportunity, ...(rwa?.items || [])].find(r => r?.routable && r.headlinePremiumBps != null && Number.isFinite(Number(r.headlinePremiumBps))) || null;
  const topPerp = perp?.summary?.bestCarryPair?.netCarryAprPct != null ? perp.summary.bestCarryPair : null;
  state.radarTopSymbol = topRwa?.symbol || 'DRIFT';

  const rwaValEl = $('hero-rwa-val');
  const rwaSubEl = $('hero-rwa-sub');
  if (topRwa) {
    const hasActionableNet = topRwa.netArbBps != null && topRwa.netArbBps >= 5;
    const hasNet = topRwa.netArbBps != null && topRwa.netArbBps > 0;
    const shownBps = hasNet ? topRwa.netArbBps : topRwa.headlinePremiumBps;
    rwaValEl.className = `metric-value mono ${hasActionableNet ? 'text-emerald' : 'text-amber'}`;
    animateNumber(rwaValEl, Number(shownBps || 0), (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} bps`);
    rwaSubEl.textContent = hasNet
      ? `${topRwa.symbol} · ${fmtUsd(topRwa.executableEdgeUsd, 2)} net / ${fmtUsd(rwa.notionalUsd, 0)}`
      : `${topRwa.symbol} · DEX vs Ref Basis`;
  }

  const perpValEl = $('hero-perp-val');
  const perpSubEl = $('hero-perp-sub');
  if (topPerp) {
    const netApr = Number(topPerp.netCarryAprPct ?? 0);
    perpValEl.className = `metric-value mono ${netApr > 0 ? 'text-emerald' : 'text-amber'}`;
    animateNumber(perpValEl, netApr, (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}% APR`);
    perpSubEl.textContent = `${topPerp.symbol} · ${topPerp.bestExchange || topPerp.primaryExchange}${topPerp.breakEvenDays != null ? ` (${topPerp.breakEvenDays}d BE)` : ''}`;
  }

  const headlineEl = $('radar-hero-headline');
  if (headlineEl) {
    const parts = [];
    if (topRwa) {
      parts.push(
        topRwa.netArbBps != null && topRwa.netArbBps >= 5
          ? `${topRwa.symbol} leads tokenized equity arbitrage`
          : `${topRwa.symbol} leads Solana xStocks parity`
      );
    }
    if (topPerp) {
      const apr = Number(topPerp.netCarryAprPct ?? 0);
      parts.push(
        apr > 0
          ? `${topPerp.symbol} tops delta-neutral funding carry`
          : `${topPerp.symbol} leads perpetual carry after spot drag`
      );
    }
    headlineEl.textContent = parts.length
      ? `${parts.join(' · ')}.`
      : 'Waiting for usable quotes.';
  }

  const handoffBtn = $('btn-radar-handoff');
  if (handoffBtn) handoffBtn.disabled = !topRwa?.symbol;
  if (handoffBtn && topRwa?.symbol) {
    const labelSpan = handoffBtn.querySelector('span');
    if (labelSpan) labelSpan.textContent = `Slice ${topRwa.symbol}`;
  }
}

function renderRwaCard(report) {
  const tbody = $('rwa-tbody');
  const items = Array.isArray(report?.items) ? report.items : [];
  if (!items.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="text-muted">No routable xStocks quotes returned.</td></tr>';
    return;
  }

  tbody.innerHTML = items
    .map((item) => {
      const netBps = item.netArbBps != null && Number.isFinite(Number(item.netArbBps)) ? Number(item.netArbBps) : null;
      const isActionableNet = item.routable && netBps != null && netBps >= 5;
      const isMarginalNet = item.routable && netBps != null && netBps > 0 && netBps < 5;
      const isOffHours = item.signal === 'OFF_HOURS_SPREAD';

      let sigCls = 'sig-muted';
      let sigLabel = 'TIGHT PARITY';
      if (!item.routable) {
        sigCls = 'sig-rose';
        sigLabel = 'UNROUTABLE';
      } else if (item.signal === 'NO_REFERENCE' || item.referencePriceUsd == null) {
        sigCls = 'sig-amber';
        sigLabel = 'NO CG REF';
      } else if (isActionableNet) {
        sigCls = 'sig-emerald';
        sigLabel = `${item.bestDirection === 'BUY_SOLANA_DISCOUNT' ? 'BUY DISC' : 'SELL PREM'} +${fmtUsd(item.executableEdgeUsd, 2)}`;
      } else if (isMarginalNet) {
        sigCls = 'sig-muted';
        sigLabel = `MARGINAL +${fmtUsd(item.executableEdgeUsd, 2)}`;
      } else if (isOffHours) {
        sigCls = 'sig-amber';
        sigLabel = 'OFF-HOURS BASIS';
      }

      let spreadHtml;
      if (!item.routable) {
        spreadHtml = '<div class="text-rose">Unroutable</div><div class="asset-sub">No Jupiter quote</div>';
      } else {
        const cleanNet = netBps != null && Math.abs(netBps) < 0.05 ? 0 : netBps;
        const netCls = isActionableNet ? 'text-emerald' : 'text-muted';
        const netText = cleanNet != null ? `${cleanNet > 0 ? '+' : ''}${cleanNet.toFixed(1)} bps net` : '— net';
        const topLine = isActionableNet
          ? `<div class="${netCls}"><strong>${netText}</strong></div>`
          : `<div class="${netCls}">${netText}</div>`;
        const rawVal =
          item.headlinePremiumBps != null && Number.isFinite(Number(item.headlinePremiumBps))
            ? Math.abs(Number(item.headlinePremiumBps)) < 0.05
              ? 0
              : Number(item.headlinePremiumBps)
            : null;
        const rawPart = rawVal != null ? `${rawVal > 0 ? '+' : ''}${rawVal.toFixed(1)} raw` : '— raw';
        const rtPart =
          item.roundTripCostBps != null && Number.isFinite(Number(item.roundTripCostBps))
            ? `${Math.abs(Number(item.roundTripCostBps)).toFixed(1)} RT`
            : '— RT';
        spreadHtml = `${topLine}<div class="asset-sub">${rawPart} · ${rtPart}</div>`;
      }

      return `<tr class="clickable" data-handoff-token="${esc(item.symbol)}" title="Click to analyze ${esc(item.symbol)} liquidity curve & TWAP slices">
        <td>
          <div class="asset-cell">
            <span class="asset-sym">${esc(item.symbol)} <span class="text-muted mono" style="font-weight:500;font-size:12px">${esc(item.underlyingTicker || '')}</span></span>
            <span class="asset-sub">${esc(item.venues || item.issuer || 'Backed xStocks')}</span>
          </div>
        </td>
        <td class="num">${fmtPrice(item.referencePriceUsd)}</td>
        <td class="num">${fmtPrice(item.dexMidPriceUsd)}</td>
        <td class="num">${spreadHtml}</td>
        <td class="right"><span class="sig-pill ${sigCls}">${esc(sigLabel)}</span></td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('tr[data-handoff-token]').forEach((tr) => {
    tr.addEventListener('click', () => handoffToSlicer(tr.dataset.handoffToken, state.rwaNotional));
  });

  const s = report.summary || {};
  const foot = $('rwa-foot-meta');
  if (foot) {
    const execCount = s.executableCount ?? items.filter((i) => i.routable && i.netArbBps > 0).length;
    const totalCount = s.assetsScanned ?? items.length;
    const avgBasis = s.avgAbsPremiumBps != null ? `${Number(s.avgAbsPremiumBps).toFixed(1)} bps` : '—';
    foot.textContent = `${execCount}/${totalCount} executable · Avg |Basis| ${avgBasis} · ${report.issuerFeeBps ?? 10} bps issuer fee`;
  }
  requestAnimationFrame(() => refreshScrollCues());
}

function renderPerpCard(report) {
  const venues = report?.sources?.exchangesLoaded;
  const cached = report?.sources?.staleExchanges?.length;
  $('perp-foot-meta').textContent = Array.isArray(venues)
    ? venues.length + '/3 venues' + (cached ? ' · ' + cached + ' delayed' : '') : '';
  const pairs = Array.isArray(report?.pairs) ? report.pairs : [];
  const topPairs = pairs.slice(0, 6);
  renderPerpSvgChart(topPairs);

  const tbody = $('perp-tbody');
  if (!topPairs.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="text-muted">No matched Solana perpetual pairs.</td></tr>';
    return;
  }

  tbody.innerHTML = topPairs
    .map((p) => {
      const best = p.bestCarryVenue || p.primaryVenue;
      const grossApr = best?.grossFundingAprPct ?? p.carry?.grossFundingAprPct ?? 0;
      const spotUnroutable = p.carry?.signal === 'SPOT_UNROUTABLE' || p.carry?.spotRoundTripBps == null;
      const netApr = spotUnroutable ? null : (best?.netCarryAprPct ?? p.carry?.netCarryAprPct ?? 0);
      const beDays = spotUnroutable ? null : (best?.breakEvenDays ?? p.carry?.breakEvenDays);
      const spotDrag = p.carry?.spotRoundTripBps;
      const venueName = (best?.exchangeName || p.primaryVenue?.exchangeName || '—').replace(' Futures', '').replace(' Perps', '');
      const netCls = netApr == null ? 'text-rose' : netApr > 0 ? 'text-emerald' : netApr < -5 ? 'text-rose' : 'text-amber';

      return `<tr class="clickable" data-handoff-token="${esc(p.symbol)}" title="Click to size ${esc(p.symbol)} spot leg in Stage 02">
        <td><strong>${esc(p.symbol)}</strong></td>
        <td class="text-muted">${esc(venueName)}</td>
        <td class="num">${fmtPct(grossApr, true, 1)}</td>
        <td class="num ${spotUnroutable ? 'text-rose' : 'text-muted'}">${spotUnroutable ? 'Unroutable' : `${Number(spotDrag).toFixed(1)} bps`}</td>
        <td class="num ${netCls}"><strong>${netApr == null ? 'Unroutable' : fmtPct(netApr, true, 1)}</strong></td>
        <td class="num">${beDays != null ? `${Number(beDays).toFixed(1)}d` : '—'}</td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('tr[data-handoff-token]').forEach((tr) => {
    tr.addEventListener('click', () => handoffToSlicer(tr.dataset.handoffToken, 5000));
  });
  requestAnimationFrame(() => refreshScrollCues());
}

function renderPerpSvgChart(pairs) {
  const box = $('perp-chart-box');
  if (!pairs.length) {
    box.innerHTML = '<div class="empty-note">No perpetual carry pairs available.</div>';
    return;
  }

  const rows = pairs.map((p) => {
    const best = p.bestCarryVenue || p.primaryVenue;
    const spotUnroutable = p.carry?.signal === 'SPOT_UNROUTABLE' || p.carry?.spotRoundTripBps == null;
    return {
      symbol: p.symbol,
      gross: Number(best?.grossFundingAprPct ?? p.carry?.grossFundingAprPct ?? 0),
      net: spotUnroutable ? null : Number(best?.netCarryAprPct ?? p.carry?.netCarryAprPct ?? 0)
    };
  });

  // Symmetric clean round bounds (e.g. -15%, 0%, +15%) while clamping extreme illiquid outliers
  const finiteVals = rows.flatMap((r) => [r.gross, r.net]).filter((v) => v != null && Number.isFinite(v));
  const posVals = finiteVals.filter((v) => v > 0);
  const negInRange = finiteVals
    .filter((v) => v < 0 && v >= -35)
    .map((v) => Math.abs(v));
  const maxAbs = Math.min(35, Math.max(8, ...posVals, ...negInRange));
  const bound = Math.ceil((maxAbs * 1.15) / 5) * 5;
  const minVal = -bound;
  const maxVal = bound;
  const span = Math.max(1, maxVal - minVal);
  const clampV = (v) => Math.max(minVal, Math.min(maxVal, v));

  const W = 580;
  const rowH = 31;
  const padTop = 8;
  const padBottom = 22;
  const padLeft = 64;
  const padRight = 88;
  const plotW = W - padLeft - padRight;
  const H = padTop + rows.length * rowH + padBottom;

  const xOf = (v) => padLeft + ((clampV(v) - minVal) / span) * plotW;
  const zeroX = xOf(0);

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Gross Funding APR vs Net Carry APR horizontal bar chart">`;
  // Symmetric reference gridlines at -bound, 0, and +bound
  svg += `<line x1="${padLeft}" y1="${padTop - 2}" x2="${padLeft}" y2="${H - padBottom}" stroke="rgba(148,163,184,0.1)" />`;
  svg += `<line x1="${zeroX.toFixed(1)}" y1="${padTop - 2}" x2="${zeroX.toFixed(1)}" y2="${H - padBottom}" stroke="rgba(148,163,184,0.34)" stroke-dasharray="3 3" />`;
  svg += `<line x1="${(W - padRight).toFixed(1)}" y1="${padTop - 2}" x2="${(W - padRight).toFixed(1)}" y2="${H - padBottom}" stroke="rgba(148,163,184,0.1)" />`;
  svg += `<text x="${padLeft}" y="${H - 4}" text-anchor="start" fill="#94a3b8" font-size="12" font-family="var(--font-mono)">${minVal}%</text>`;
  svg += `<text x="${zeroX.toFixed(1)}" y="${H - 4}" text-anchor="middle" fill="#cbd5e1" font-size="12" font-family="var(--font-mono)">0%</text>`;
  svg += `<text x="${(W - padRight).toFixed(1)}" y="${H - 4}" text-anchor="end" fill="#94a3b8" font-size="12" font-family="var(--font-mono)">+${maxVal}%</text>`;

  rows.forEach((r, i) => {
    const y = padTop + i * rowH;
    const gx = Math.min(zeroX, xOf(r.gross));
    const gw = Math.max(2, Math.abs(xOf(r.gross) - zeroX));
    const isUnroutable = r.net == null;
    const nx = isUnroutable ? zeroX : Math.min(zeroX, xOf(r.net));
    const nw = isUnroutable ? 0 : Math.max(2, Math.abs(xOf(r.net) - zeroX));
    const netColor = isUnroutable ? '#f43f5e' : r.net > 0 ? '#10b981' : '#f43f5e';
    const isCappedNeg = !isUnroutable && r.net < minVal;

    // Row label
    svg += `<text x="6" y="${(y + 18.5).toFixed(1)}" fill="#e2e8f0" font-size="12.5" font-weight="700" font-family="var(--font-mono)">${esc(r.symbol)}</text>`;
    // Subtle track
    svg += `<rect x="${padLeft}" y="${y + 2}" width="${plotW}" height="22" rx="3" fill="rgba(148,163,184,0.04)" />`;
    // Gross APR top bar
    svg += `<rect x="${gx.toFixed(1)}" y="${y + 3}" width="${gw.toFixed(1)}" height="6" rx="2" fill="rgba(56,189,248,0.52)" />`;
    // Net Carry APR bottom solid bar
    if (!isUnroutable) {
      svg += `<rect x="${nx.toFixed(1)}" y="${y + 10.5}" width="${nw.toFixed(1)}" height="12.5" rx="2" fill="${netColor}" />`;
    }
    if (isCappedNeg) {
      svg += `<text x="${(padLeft + 6).toFixed(1)}" y="${(y + 20.5).toFixed(1)}" fill="#fff1f2" font-size="12" font-weight="700" font-family="var(--font-mono)">◀ capped</text>`;
    }
    svg += `<text x="${W - 6}" y="${(y + 18.5).toFixed(1)}" text-anchor="end" fill="${netColor}" font-size="12.5" font-weight="700" font-family="var(--font-mono)">${isUnroutable ? 'CLIFF' : `${r.net > 0 ? '+' : ''}${r.net.toFixed(1)}%`}</text>`;
  });

  svg += '</svg>';
  box.innerHTML = svg;
  requestAnimationFrame(() => refreshScrollCues());
}

async function loadLongTailDisclosure() {
  const pill = $('longtail-status-pill');
  const body = $('longtail-body');
  if (state.leaderboardReport) return;

  if (pill) pill.textContent = 'Loading…';
  body.innerHTML = '<div style="padding:12px 0"><div class="skel-row"></div></div>';
  try {
    const report = await fetchJson(`/api/leaderboard?notional=${encodeURIComponent(state.rwaNotional)}`);
    state.leaderboardReport = report;
    if (pill) pill.textContent = `${report.opportunities?.length || 0} Signals · ${report.trendingPools?.length || 0} Pools`;

    const pools = (report.trendingPools || []).slice(0, 8);
    if (!pools.length) {
      body.innerHTML = '<div class="empty-note">No long-tail Solana pool dislocations returned at this moment.</div>';
      return;
    }

    body.innerHTML = `<div class="table-wrap" style="margin-top:10px">
      <table class="fin-table fin-table-compact">
        <thead>
          <tr>
            <th>Solana Pool</th>
            <th>DEX</th>
            <th class="num">Reserve USD</th>
            <th class="num">24h Vol</th>
            <th class="num">Pool vs CG Ref</th>
            <th class="num">24h OFI</th>
          </tr>
        </thead>
        <tbody>
          ${pools
            .map(
              (p) => `<tr class="clickable" data-handoff-token="${esc(p.baseMint || p.baseSymbol)}">
                <td><strong>${esc(p.poolName)}</strong></td>
                <td class="text-muted">${esc(p.dexName)}</td>
                <td class="num">${fmtUsd(p.reserveUsd, 0)}</td>
                <td class="num">${fmtUsd(p.volume24hUsd, 0)}</td>
                <td class="num ${p.spotVsCgBps != null && Math.abs(p.spotVsCgBps) >= 40 ? 'text-amber' : ''}">${p.spotVsCgBps != null ? fmtBps(p.spotVsCgBps) : '—'}</td>
                <td class="num ${p.txOfiPct > 10 ? 'text-emerald' : p.txOfiPct < -10 ? 'text-rose' : 'text-muted'}">${p.txOfiPct != null ? fmtPct(p.txOfiPct, true, 1) : '—'}</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;

    body.querySelectorAll('tr[data-handoff-token]').forEach((tr) => {
      tr.addEventListener('click', () => handoffToSlicer(tr.dataset.handoffToken, 2500));
    });
    requestAnimationFrame(() => refreshScrollCues());
  } catch (err) {
    if (pill) pill.textContent = 'Retry';
    body.innerHTML = `<div class="empty-note">Long-tail radar fetch failed: ${esc(err.message)}</div>`;
  }
}

// =========================================================================
// STAGE 02: CLIFF & TWAP SLICER (DEFAULT: DRIFT $5,000)
// =========================================================================
function syncSlicerControlsUI() {
  document.querySelectorAll('#slicer-token-pills .tok-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.token.toLowerCase() === String(state.slicerToken).toLowerCase());
  });
  const range = $('slicer-size-range');
  if (range) range.value = String(Math.max(500, Math.min(50000, state.slicerSizeUsd)));
  const readout = $('slicer-size-readout');
  if (readout) readout.textContent = `$${Math.round(state.slicerSizeUsd).toLocaleString('en-US')}`;

  document.querySelectorAll('#slicer-size-chips .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.size) === Number(state.slicerSizeUsd));
  });
  document.querySelectorAll('#slicer-impact-chips .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.impact) === Number(state.slicerMaxImpactBps));
  });
}

function clearSlicePlan(message) {
  ++state.slicerReqSeq;
  state.slicerReport = state.stressReport = null;
  $('btn-slicer-handoff').disabled = true;
  $('btn-slicer-handoff').querySelector('span').textContent = 'Awaiting quote';
  $('slicer-headline').textContent = message;
  $('slicer-verdict-badge').textContent = 'Pending';
  $('slicer-verdict-badge').className = 'verdict-badge';
  for (const part of ['single-val', 'single-sub', 'rec-val', 'rec-sub']) $('slicer-' + part).textContent = '—';
  $('schedule-summary').textContent = message;
  $('schedule-venue-pill').textContent = '';
  $('stress-chart-box').textContent = $('twap-chart-box').textContent = message;
  renderLadderDisclosure();
}

async function loadStageSlicer() {
  clearSlicePlan('Comparing available routes…');
  state.slicerLoaded = true;
  const reqSeq = ++state.slicerReqSeq;
  syncSlicerControlsUI();

  const qs = `token=${encodeURIComponent(state.slicerToken)}&size=${encodeURIComponent(state.slicerSizeUsd)}&maxImpactBps=${encodeURIComponent(state.slicerMaxImpactBps)}`;
  $('slicer-verdict-badge').textContent = 'Comparing…';
  $('slicer-verdict-badge').className = 'verdict-badge';
  $('slicer-token-meta').textContent = `${state.slicerToken} · ${fmtUsd(state.slicerSizeUsd, 0)} Order · ${state.slicerMaxImpactBps} bps Guardrail`;
  $('stress-chart-box').innerHTML = '<div class="skel-chart"></div>';
  $('twap-chart-box').innerHTML = '<div class="skel-chart"></div>';

  const [slicerRes, stressRes] = await Promise.allSettled([
    fetchJson(`/api/slicer?${qs}&intervalSec=30`),
    fetchJson(`/api/stress-curve?${qs}`)
  ]);
  if (reqSeq !== state.slicerReqSeq) return;

  if (slicerRes.status === 'fulfilled') {
    state.slicerReport = slicerRes.value;
    renderSlicerHeroAndBars(slicerRes.value);
  } else {
    $('slicer-verdict-badge').textContent = 'No quote';
    $('slicer-headline').textContent = 'Could not price this plan. Check the token and retry.';
    $('schedule-summary').textContent = 'No current schedule.';
    $('twap-chart-box').innerHTML = `<div class="empty-note">${esc(slicerRes.reason?.message)}</div>`;
  }

  if (stressRes.status === 'fulfilled') {
    state.stressReport = stressRes.value;
    renderStressCurveSvg(stressRes.value);
  } else {
    $('stress-chart-box').innerHTML = `<div class="empty-note">Stress curve unavailable: ${esc(stressRes.reason?.message)}</div>`;
  }

  renderLadderDisclosure();
  if (state.drawerOpen) renderInspectorBody();
}

function renderSlicerHeroAndBars(report) {
  const hero = $('slicer-hero');
  const badge = $('slicer-verdict-badge');
  const headline = $('slicer-headline');
  const h = report.headline || {};
  const single = report.singleShot;
  const rec = report.recommended;
  const sym = report.token?.symbol || state.slicerToken;
  const totalUsd = report.parameters?.totalSizeUsd ?? state.slicerSizeUsd;
  const guardBps = Number(report.parameters?.maxImpactBps ?? state.slicerMaxImpactBps ?? 50);
  const recImpact = rec?.buyImpactBps == null ? null : Math.abs(rec.buyImpactBps);
  const meetsGuard = rec?.meetsImpactTarget === true && Number.isFinite(recImpact) && recImpact <= guardBps;

  hero.classList.toggle('hero-cliff', Boolean(h.cliffAvoided));
  $('slicer-token-meta').textContent = `${sym} · ${fmtUsd(totalUsd, 0)} Order · ${guardBps} bps Guardrail`;

  if (!rec || !rec.routable) {
    const paused = report.candidates?.some(c => c.reason === 'RATE_LIMITED' || c.reason === 'QUOTE_MISMATCH');
    badge.textContent = paused ? 'Quotes pending' : 'No route';
    badge.className = 'verdict-badge badge-rose';
    headline.textContent = paused ? 'Quotes are unavailable. Refresh in a moment to compare order sizes.'
      : `No Jupiter route for ${fmtUsd(totalUsd, 2)} of ${sym}. Try a smaller order.`;
  } else if (!meetsGuard) {
    badge.textContent = `Above ${guardBps} bps limit`;
    badge.className = 'verdict-badge badge-amber';
    headline.textContent = 'No split meets your impact limit. Reduce the order before simulating.';
  } else {
    badge.textContent = rec.slices === 1 ? 'One order' : 'Split order';
    badge.className = 'verdict-badge badge-emerald';
    headline.textContent = rec.slices === 1
      ? `One ${fmtUsd(totalUsd, 2)} order for ${sym} is within your ${guardBps} bps limit.`
      : `${rec.slices} smaller orders for ${sym} fit the ${guardBps} bps limit at current quotes.`;
  }

  const singleEl = $('slicer-single-val');
  const singleSub = $('slicer-single-sub');
  if (!single?.routable) {
    singleEl.textContent = 'LIQUIDITY CLIFF';
    singleEl.className = 'metric-value mono text-rose';
    singleSub.textContent = `No Jupiter route at ${fmtUsd(totalUsd, 0)}`;
  } else {
    singleEl.textContent = fmtBpsBar(single.buyImpactBps);
    singleEl.className = `metric-value mono ${Math.abs(single.buyImpactBps ?? 0) > guardBps ? 'text-amber' : 'text-emerald'}`;
    singleSub.textContent = `Est. cost ${fmtUsd(single.totalExecutionCostUsd, 2)}`;
  }

  const recEl = $('slicer-rec-val');
  const recSub = $('slicer-rec-sub');
  const handoffBtn = $('btn-slicer-handoff');
  if (rec) {
    const firstSize = report.schedule?.[0]?.sizeUsd ?? rec.sliceSizeUsd;
    const uneven = report.schedule?.some(slice => slice.sizeUsd !== firstSize);
    recEl.textContent = uneven ? `${rec.slices} orders · ${fmtUsd(totalUsd, 2)}` : `${rec.slices} × ${fmtUsd(firstSize, 2)}`;
    recEl.className = `metric-value mono ${meetsGuard ? 'text-emerald' : 'text-amber'}`;
    recSub.textContent = `${fmtBpsBar(recImpact)} · ${fmtUsd(rec.totalExecutionCostUsd, 2)} total`;
    if (handoffBtn) {
      handoffBtn.disabled = !meetsGuard;
      handoffBtn.querySelector('span').textContent = meetsGuard ? `Simulate ${fmtUsd(firstSize, 2)}` : 'Over your limit';
    }
  } else {
    recEl.textContent = 'No Route';
    recEl.className = 'metric-value mono text-rose';
    recSub.textContent = 'Try smaller order size';
    if (handoffBtn) handoffBtn.disabled = true;
  }

  renderTwapBarsSvg(report, meetsGuard);
  renderScheduleStrip(report);
}

function renderTwapBarsSvg(report, meetsGuard = true) {
  const box = $('twap-chart-box');
  const candidates = Array.isArray(report?.candidates) ? report.candidates : [];
  if (!candidates.length) {
    box.innerHTML = '<div class="empty-note">No TWAP slice candidates computed.</div>';
    return;
  }

  const optSwatch = $('leg-twap-opt-swatch');
  const optLabel = $('leg-twap-opt-label');
  if (optSwatch) optSwatch.className = `swatch ${meetsGuard ? 'swatch-emerald' : 'swatch-amber'}`;
  if (optLabel) optLabel.textContent = meetsGuard ? 'Lowest cost within limit' : 'Lowest cost over limit';

  const recSlices = report.recommended?.slices ?? null;
  const W = 600;
  const H = 254;
  const pad = { left: 82, right: 18, top: 44, bottom: 48 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const routableImpacts = candidates.filter((c) => c.routable).map((c) => Math.abs(c.buyImpactBps ?? 0));
  const rawMaxY = Math.max(report.parameters?.maxImpactBps || 50, ...routableImpacts, 10) * 1.08;
  const yAxis = niceTicks(0, rawMaxY, 5);
  const maxY = Math.max(10, yAxis.max);
  const yOf = (val) => pad.top + plotH - (Math.min(val, maxY) / maxY) * plotH;

  const n = candidates.length;
  const slotW = plotW / n;
  const barW = Math.min(54, slotW * 0.56);

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Single-Shot vs TWAP Slice Impact comparison">`;

  // Clean round horizontal gridlines with explicit bps unit on top tick
  yAxis.ticks.forEach((val, idx) => {
    const y = yOf(val);
    const isTop = idx === yAxis.ticks.length - 1;
    svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.1)" />`;
    svg += `<text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#94a3b8" font-size="12" font-family="var(--font-mono)">${fmtBpsTick(val, isTop)}</text>`;
  });

  // Max impact guardrail dashed line (labeled cleanly in legend to avoid ever colliding with short bars)
  const guardVal = report.parameters?.maxImpactBps || 50;
  if (guardVal <= maxY) {
    const gy = yOf(guardVal);
    svg += `<line x1="${pad.left}" y1="${gy.toFixed(1)}" x2="${W - pad.right}" y2="${gy.toFixed(1)}" stroke="#10b981" stroke-opacity="0.55" stroke-dasharray="4 4" />`;
  }
  const guardLeg = $('leg-twap-guard-label');
  if (guardLeg) guardLeg.textContent = `${guardVal} bps Guardrail`;

  candidates.forEach((c, idx) => {
    const cx = pad.left + slotW * (idx + 0.5);
    const bx = cx - barW / 2;
    const isRec = recSlices != null && c.slices === recSlices;

    if (!c.routable || c.buyImpactBps == null) {
      const topY = pad.top + 8;
      const bh = pad.top + plotH - topY;
      svg += `<rect x="${bx.toFixed(1)}" y="${topY.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="5" fill="rgba(244,63,94,0.16)" stroke="#f43f5e" stroke-dasharray="4 3" stroke-width="1.3" />`;
      svg += `<text x="${cx.toFixed(1)}" y="${(topY - 7).toFixed(1)}" text-anchor="middle" fill="#fda4af" font-size="12" font-weight="700" font-family="var(--font-mono)">N/A</text>`;
    } else {
      const imp = Math.abs(c.buyImpactBps ?? 0);
      const topY = Math.min(pad.top + plotH - 6, yOf(imp));
      const bh = Math.max(6, pad.top + plotH - topY);
      const fill = isRec ? (meetsGuard ? '#10b981' : '#f59e0b') : 'rgba(56,189,248,0.62)';
      const stroke = isRec ? (meetsGuard ? '#34d399' : '#fbbf24') : '#38bdf8';
      const valFill = isRec ? (meetsGuard ? '#6ee7b7' : '#fcd34d') : '#cbd5e1';

      svg += `<rect x="${bx.toFixed(1)}" y="${topY.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="5" fill="${fill}" stroke="${stroke}" stroke-width="${isRec ? '1.6' : '1'}" />`;
      svg += `<text x="${cx.toFixed(1)}" y="${(topY - 7).toFixed(1)}" text-anchor="middle" fill="${valFill}" font-size="12" font-weight="700" font-family="var(--font-mono)">${fmtBpsBar(imp)}</text>`;
      if (isRec) {
        const tagText = meetsGuard ? 'IN LIMIT' : 'OVER LIMIT';
        const tagColor = meetsGuard ? '#10b981' : '#f59e0b';
        const tagX = Math.max(pad.left + 48, Math.min(W - pad.right - 48, cx));
        svg += `<text x="${tagX.toFixed(1)}" y="${Math.max(14, topY - 23).toFixed(1)}" text-anchor="middle" fill="${tagColor}" font-size="12" font-weight="800" font-family="var(--font-mono)">${tagText}</text>`;
      }
    }

    const xLabelColor = isRec ? (meetsGuard ? '#6ee7b7' : '#fcd34d') : '#e2e8f0';
    svg += `<text x="${cx.toFixed(1)}" y="${H - 25}" text-anchor="middle" fill="${xLabelColor}" font-size="12.5" font-weight="700" font-family="var(--font-mono)">${c.slices}×</text>`;
    const sliceFmt =
      c.sliceSizeUsd >= 1000
        ? `$${Number((c.sliceSizeUsd / 1000).toFixed(2))}k`
        : `$${Math.round(c.sliceSizeUsd)}`;
    svg += `<text x="${cx.toFixed(1)}" y="${H - 7}" text-anchor="middle" fill="#94a3b8" font-size="12" font-family="var(--font-mono)">${sliceFmt}</text>`;
  });

  svg += '</svg>';
  box.innerHTML = svg;
  requestAnimationFrame(() => refreshScrollCues());

  // Detect non-monotonic Jupiter AMM route switching across slice sizes
  let isNonMonotonic = false;
  const routableCands = candidates.filter((c) => c.routable && c.buyImpactBps != null);
  for (let i = 1; i < routableCands.length; i++) {
    if (Math.abs(routableCands[i].buyImpactBps) > Math.abs(routableCands[i - 1].buyImpactBps) + 2) {
      isNonMonotonic = true;
      break;
    }
  }
  const footLeft = $('twap-foot-left');
  if (footLeft) {
    footLeft.textContent = isNonMonotonic
      ? 'Live Jupiter AMM quotes · routes can shift across slice sizes'
      : 'Solana tx fee $0.0025/slice included';
  }

  const footRight = $('twap-foot-right');
  if (footRight && report.recommended) {
    footRight.textContent = `${meetsGuard ? 'Safe Optimal' : 'Best Routable'}: ${report.recommended.slices}×${fmtUsd(report.recommended.sliceSizeUsd, 0)} · Tx fees ${fmtUsd(report.recommended.totalTxFeesUsd, 3)}`;
  }
}

function renderStressCurveSvg(report) {
  const box = $('stress-chart-box');
  const curve = Array.isArray(report?.curve) ? report.curve : [];
  if (!curve.length) {
    box.innerHTML = '<div class="empty-note">No stress curve points available.</div>';
    return;
  }

  const bounds = report.bounds || {};
  const maxImpactUsd = Number(bounds.maxImpactBoundedUsd ?? 0);
  const recMaxUsd = Number(bounds.recommendedMaxSizeUsd ?? 0);

  $('stress-max-pill').textContent = `Max Viable: ${recMaxUsd > 0 ? fmtUsd(recMaxUsd, 0) : 'Slice Required'}`;
  $('stress-foot-left').textContent = 'Live Jupiter execution curve vs nominal CoinGecko pool depth';
  $('stress-foot-right').textContent = bounds.liquidityCliffUsd
    ? `Cliff at ${fmtUsd(bounds.liquidityCliffUsd, 0)} · CG 2% Depth: ${fmtUsd(bounds.depthGuardrailUsd, 0)}`
    : `All sizes routable · CG 2% Depth: ${fmtUsd(bounds.depthGuardrailUsd, 0)}`;

  const W = 600;
  const H = 254;
  const pad = { left: 82, right: 24, top: 36, bottom: 36 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const minNotional = Math.min(...curve.map((p) => p.notionalUsd), 250);
  const maxNotional = Math.max(...curve.map((p) => p.notionalUsd), 100000);
  const logMin = Math.log10(Math.max(10, minNotional));
  const logMax = Math.log10(Math.max(100, maxNotional));
  const xOf = (usd) => pad.left + ((Math.log10(Math.max(10, usd)) - logMin) / Math.max(0.01, logMax - logMin)) * plotW;

  const routablePts = curve.filter((p) => p.routable);
  const impacts = routablePts.flatMap((p) => [Math.abs(p.buyImpactBps ?? 0), Math.abs(p.roundTripCostBps ?? 0)]);
  const rawMaxY = Math.max(report.parameters?.maxImpactBps || 50, ...impacts, 25);
  const yAxis = niceTicks(0, rawMaxY, 5);
  const capY = Math.max(25, yAxis.max);
  const yOf = (bps) => pad.top + plotH - (Math.min(Math.abs(bps), capY) / capY) * plotH;

  // Hide "-- Max Viable" legend whenever maxImpactBoundedUsd <= 0 (or no line is plotted)
  const hasMaxViableLine = maxImpactUsd > 0 && recMaxUsd > 0 && recMaxUsd < maxNotional;
  const legMaxEl = $('leg-max-viable');
  if (legMaxEl) legMaxEl.classList.toggle('hidden', !hasMaxViableLine);

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Live Liquidity Stress Curve from $250 to $100k">`;

  // Clean round horizontal gridlines with explicit bps unit on top tick
  yAxis.ticks.forEach((val, idx) => {
    const y = yOf(val);
    const isTop = idx === yAxis.ticks.length - 1;
    svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.1)" />`;
    svg += `<text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#94a3b8" font-size="12" font-family="var(--font-mono)">${fmtBpsTick(val, isTop)}</text>`;
  });

  // Liquidity Cliff shaded zone
  let cliffBadgeX = null;
  if (bounds.liquidityCliffUsd != null) {
    const cx = Math.max(pad.left, Math.min(W - pad.right - 24, xOf(bounds.liquidityCliffUsd)));
    const cw = W - pad.right - cx;
    svg += `<rect x="${cx.toFixed(1)}" y="${pad.top}" width="${cw.toFixed(1)}" height="${plotH}" fill="rgba(244,63,94,0.13)" />`;
    svg += `<line x1="${cx.toFixed(1)}" y1="${pad.top}" x2="${cx.toFixed(1)}" y2="${pad.top + plotH}" stroke="#f43f5e" stroke-dasharray="4 3" stroke-width="1.3" />`;
    cliffBadgeX = Math.max(pad.left + 58, Math.min(W - pad.right - 56, cx + cw / 2));
    svg += `<text x="${cliffBadgeX.toFixed(1)}" y="${pad.top - 10}" text-anchor="middle" fill="#fda4af" font-size="12" font-weight="700" font-family="var(--font-mono)">CLIFF ${fmtUsd(bounds.liquidityCliffUsd, 0)}+</text>`;
  }

  // Max Viable vertical marker (only when maxImpactBoundedUsd > 0)
  if (hasMaxViableLine) {
    const mx = xOf(recMaxUsd);
    svg += `<line x1="${mx.toFixed(1)}" y1="${pad.top}" x2="${mx.toFixed(1)}" y2="${pad.top + plotH}" stroke="#10b981" stroke-dasharray="4 3" stroke-width="1.2" />`;
    let maxBadgeX = Math.max(pad.left + 48, Math.min(W - pad.right - 48, mx));
    if (cliffBadgeX != null && Math.abs(maxBadgeX - cliffBadgeX) < 120) {
      maxBadgeX = Math.max(pad.left + 48, cliffBadgeX - 122);
    }
    svg += `<text x="${maxBadgeX.toFixed(1)}" y="${pad.top - 10}" text-anchor="middle" fill="#6ee7b7" font-size="12" font-weight="700" font-family="var(--font-mono)">MAX ${fmtUsd(recMaxUsd, 0)}</text>`;
  }

  // Buy Impact polyline (amber) & Round-Trip polyline (rose)
  const buyCoords = routablePts
    .filter((p) => p.buyImpactBps != null)
    .map((p) => ({ x: xOf(p.notionalUsd), y: yOf(p.buyImpactBps), p }));
  const rtCoords = routablePts
    .filter((p) => p.roundTripCostBps != null)
    .map((p) => ({ x: xOf(p.notionalUsd), y: yOf(p.roundTripCostBps), p }));

  if (rtCoords.length >= 2) {
    const d = rtCoords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    svg += `<path d="${d}" fill="none" stroke="#f43f5e" stroke-width="2" class="svg-draw-line" />`;
  }
  if (buyCoords.length >= 2) {
    const d = buyCoords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    svg += `<path d="${d}" fill="none" stroke="#f59e0b" stroke-width="2.2" class="svg-draw-line" />`;
  }

  rtCoords.forEach((c) => {
    svg += `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3.2" fill="#f43f5e" />`;
  });
  buyCoords.forEach((c) => {
    svg += `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3.6" fill="#f59e0b" stroke="#070a0f" stroke-width="1" />`;
  });

  // Clean spaced X-axis ticks including $2.5k
  const xTicks = [250, 1000, 2500, 5000, 25000, 100000];
  xTicks.forEach((val, idx) => {
    const x = xOf(val);
    const lbl = val >= 1000 ? `$${val % 1000 === 0 ? val / 1000 : (val / 1000).toFixed(1)}k` : `$${val}`;
    const anchor = idx === 0 ? 'start' : idx === xTicks.length - 1 ? 'end' : 'middle';
    svg += `<text x="${x.toFixed(1)}" y="${H - 9}" text-anchor="${anchor}" fill="#94a3b8" font-size="12" font-family="var(--font-mono)">${lbl}</text>`;
  });

  svg += '</svg>';
  box.innerHTML = svg;
  requestAnimationFrame(() => refreshScrollCues());
}

function renderScheduleStrip(report) {
  const schedule = Array.isArray(report?.schedule) ? report.schedule : [];
  const summary = $('schedule-summary');
  const venuePill = $('schedule-venue-pill');

  if (!schedule.length || !report?.recommended) {
    if (summary) summary.textContent = 'No routable TWAP schedule for this order size — reduce order size or widen guardrail.';
    if (venuePill) venuePill.textContent = 'Route: Unroutable';
    return;
  }

  const rec = report.recommended;
  const endOffset = schedule[schedule.length - 1]?.offsetLabel || 'T+0s';
  const gasStr = rec.totalTxFeesUsd != null ? fmtUsd(rec.totalTxFeesUsd, 2) : fmtUsd(schedule.length * 0.0025, 2);
  if (summary) {
    summary.textContent = `${rec.meetsImpactTarget ? 'Plan' : 'Over-limit example'} · ${schedule.length} order(s), total ${fmtUsd(schedule.reduce((sum, item) => sum + item.sizeUsd, 0), 2)} · interval ${report.parameters?.intervalSec || 30}s (T+0s → ${endOffset}) · Est. Gas ${gasStr}`;
  }
  if (venuePill) {
    venuePill.textContent = `Route: ${rec.buyVenues || 'Jupiter Aggregator'}`;
  }
}

function renderLadderDisclosure() {
  const body = $('ladder-body');
  const curve = state.stressReport?.curve || [];
  const cands = state.slicerReport?.candidates || [];
  if (!curve.length && !cands.length) { body.textContent = 'No current quotes.'; return; }

  let html = '';
  if (cands.length) {
    html += `<div class="table-wrap" style="margin-top:10px">
      <table class="fin-table fin-table-compact">
        <thead>
          <tr>
            <th>Plan</th>
            <th class="num">Slice Size</th>
            <th class="num">Buy Impact</th>
            <th class="num">Round-Trip</th>
            <th class="num">Total Est. Cost</th>
            <th>Status</th>
            <th>Jupiter Route</th>
          </tr>
        </thead>
        <tbody>
          ${cands
            .map(
              (c) => `<tr>
                <td class="mono"><strong>${c.slices}×</strong></td>
                <td class="num">${fmtUsd(c.sliceSizeUsd, 0)}</td>
                <td class="num">${c.routable ? fmtBpsBar(c.buyImpactBps) : '<span class="text-rose">N/A</span>'}</td>
                <td class="num">${c.roundTripCostBps != null ? `${Math.abs(c.roundTripCostBps).toFixed(1)} bps` : '—'}</td>
                <td class="num">${c.totalExecutionCostUsd != null ? fmtUsd(c.totalExecutionCostUsd, 2) : '—'}</td>
                <td><span class="sig-pill ${c.routable ? (c.meetsImpactTarget ? 'sig-emerald' : 'sig-amber') : 'sig-rose'}">${esc(formatLadderStatus(c.savingsStatus))}</span></td>
                <td class="text-muted">${esc(c.buyVenues)}</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
  }
  body.innerHTML = html;
  requestAnimationFrame(() => refreshScrollCues());
}

// =========================================================================
// STAGE 03: EXECUTE (SIMULATE + BLINK v2.1.3) & WALLET AUDIT
// =========================================================================
function syncExecuteControlsUI() {
  const sel = $('sim-token');
  if (sel) {
    const exists = [...sel.options].some((o) => o.value.toLowerCase() === String(state.simToken).toLowerCase());
    if (!exists) {
      const opt = document.createElement('option');
      opt.value = state.simToken;
      opt.textContent = `${state.simToken} (Selected)`;
      sel.appendChild(opt);
    }
    sel.value = [...sel.options].find((o) => o.value.toLowerCase() === String(state.simToken).toLowerCase())?.value || state.simToken;
  }
  const amt = $('sim-amount');
  if (amt) amt.value = String(state.simAmountUsd);
  const slip = $('sim-slippage');
  if (slip) slip.value = String(state.simSlippageBps);
  updateBlinkUrlDisplay();
}

function updateBlinkUrlDisplay() {
  const origin = window.location.origin.includes('workers.dev') ? window.location.origin : DEFAULT_BLINK_ORIGIN;
  const el = $('blink-url-display');
  if (el) {
    el.textContent = `${origin}/api/actions/safe-swap?token=${encodeURIComponent(state.simToken)}&amount=${encodeURIComponent(state.simAmountUsd)}`;
  }
}

async function loadStageExecute({ runSim = true, runAudit = true } = {}) {
  state.executeLoaded = true;
  syncExecuteControlsUI();

  const tasks = [];
  if (runSim) {
    tasks.push(runMainnetDryRun());
    tasks.push(loadBlinkPreview());
  }
  if (runAudit) {
    tasks.push(runWalletAudit(state.auditAddress));
  }
  await Promise.allSettled(tasks);
}

async function runMainnetDryRun() {
  clearSimulation('Requesting simulation…');
  if (!orderInputsValid()) {
    $('sim-receipt').textContent = 'Enter $5 to $250,000 with up to two decimals, and 5 to 2,500 bps in steps of 5.';
    return;
  }
  const reqSeq = ++state.simReqSeq;
  const requestedAt = Date.now();
  const requestedAsset = $('sim-token').value;
  const receipt = $('sim-receipt');
  const btn = $('btn-run-sim');
  if (btn) btn.disabled = true;
  receipt.className = 'sim-receipt';
  receipt.innerHTML = '<div class="skel-row"></div><div class="skel-row"></div>';
  updateBlinkUrlDisplay();

  try {
    const body = {
      token: state.simToken,
      amountUsd: state.simAmountUsd,
      slippageBps: state.simSlippageBps
    };
    if (state.walletPubkey) body.userPublicKey = state.walletPubkey;

    const report = await fetchJson('/api/simulate-slice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (reqSeq !== state.simReqSeq) return;
    state.simReport = report;
    state.simulationAt = requestedAt;
    state.simulatedInput = requestedAsset;
    if (state.walletPubkey) state.quoteExpiry = setTimeout(updateSignButtonState, Math.max(0, requestedAt + 30000 - Date.now()));
    renderSimulationReceipt(report);
    renderExecuteHero();
    updateSignButtonState();
  } catch (err) {
    if (reqSeq !== state.simReqSeq) return;
    state.simReport = null;
    updateSignButtonState();
    receipt.className = 'sim-receipt state-fail';
    receipt.innerHTML = `<div class="receipt-head"><span class="verdict-badge badge-rose">SIMULATION ERROR</span></div><div class="muted-meta">${esc(err.message)}</div>`;
    renderExecuteHero();
  } finally {
    if (reqSeq === state.simReqSeq) {
      if (btn) btn.disabled = false;
      if (state.drawerOpen) renderInspectorBody();
    }
  }
}

function renderExecuteHero() {
  const sim = state.simReport;
  const audit = state.auditReport;
  const badge = $('exec-hero-badge');
  const meta = $('exec-hero-meta');
  const headline = $('exec-hero-headline');
  const cuEl = $('exec-hero-cu');
  const cuSub = $('exec-hero-cu-sub');
  const gradeEl = $('exec-hero-grade');
  const slipSub = $('exec-hero-slip-sub');

  const sym = sim?.token?.symbol || state.simToken;
  const amtStr = Number.isFinite(state.simAmountUsd) ? fmtUsd(state.simAmountUsd, 2) : '—';
  const passed = Boolean(sim?.simulation?.passed);
  const verdict = sim?.safetyVerdict || (passed ? 'SIMULATION_PASSED' : 'SIMULATION_WARNING');

  if (badge) {
    if (!sim) {
      badge.textContent = 'DRY-RUN READY';
      badge.className = 'verdict-badge';
    } else if (verdict === 'SIMULATION_ELEVATED_IMPACT') {
      badge.textContent = 'DRY-RUN PASSED · ELEVATED IMPACT';
      badge.className = 'verdict-badge badge-amber';
    } else if (passed) {
      badge.textContent = 'DRY-RUN VERIFIED';
      badge.className = 'verdict-badge badge-emerald';
    } else {
      badge.textContent = 'SIMULATION WARNING';
      badge.className = 'verdict-badge badge-rose';
    }
  }

  const slotNum = sim?.simulation?.slot || sim?.quote?.contextSlot || state.lastSlot;
  if (meta) {
    meta.textContent = `${amtStr} USDC → ${sym}${slotNum ? ` · Slot ${Number(slotNum).toLocaleString('en-US')}` : ''} · 0 SOL spent`;
  }

  if (cuEl && cuSub) {
    if (sim?.simulation?.unitsConsumed != null) {
      cuEl.textContent = `${Number(sim.simulation.unitsConsumed).toLocaleString('en-US')} CU`;
      cuEl.className = `metric-value mono ${passed ? 'text-emerald' : 'text-amber'}`;
      const impStr = sim.quote?.priceImpactBps != null ? `${Math.abs(sim.quote.priceImpactBps).toFixed(2)} bps` : '—';
      const bytesStr = sim.transactionBytes ? `${Number(sim.transactionBytes).toLocaleString('en-US')} B` : '—';
      cuSub.textContent = `${impStr} impact · ${bytesStr} tx`;
    } else if (sim) {
      cuEl.textContent = 'Warning';
      cuEl.className = 'metric-value mono text-rose';
      const errRaw = sim.simulation?.err;
      const errBrief = errRaw ? (typeof errRaw === 'string' ? errRaw : JSON.stringify(errRaw)).slice(0, 40) : 'See simulation note';
      cuSub.textContent = (sim.simulation?.logsCount ?? 0) > 0 ? 'Check RPC logs' : errBrief;
    }
  }

  if (!sim) { cuEl.textContent = '—'; cuSub.textContent = 'Run a simulation'; }
  if (!audit) { gradeEl.textContent = '—'; slipSub.textContent = 'No current audit'; }
  const s = audit?.summary || null;
  if (gradeEl && slipSub && s) {
    const grade = s.executionGrade || 'N/A';
    const gCls = grade.startsWith('A') ? 'text-emerald' : grade === 'B' ? 'text-sky' : grade === 'C' ? 'text-amber' : 'text-rose';
    gradeEl.textContent = `Grade ${grade}`;
    gradeEl.className = `metric-value mono ${gCls}`;
    slipSub.textContent = `Hidden ${fmtUsd(s.totalHiddenSlippageUsd ?? 0, 2)} · Save ${fmtUsd(s.estimatedTwapSavingsUsd ?? 0, 2)}`;
  }

  if (headline) {
    const simPart = sim
      ? passed
        ? `${amtStr} ${sym} unsigned swap verified on Solana Mainnet`
        : `${amtStr} ${sym} simulation flagged a warning`
      : `Simulation pending for ${amtStr} ${sym}`;
    const auditPart = s
      ? `Wallet ${shortAddr(state.auditAddress)} audited (${s.swapsAnalyzed || 0} mainnet swaps)`
      : `No wallet audit yet`;
    headline.textContent = `${simPart} · ${auditPart}.`;
  }
}

function renderSimulationReceipt(report) {
  const receipt = $('sim-receipt');
  const passed = Boolean(report.simulation?.passed);
  const verdict = report.safetyVerdict || (passed ? 'SIMULATION_PASSED' : 'SIMULATION_WARNING');

  let stateCls = 'state-pass';
  let badgeCls = 'badge-emerald';
  let badgeLabel = 'MAINNET DRY-RUN PASSED';
  if (verdict === 'SIMULATION_ELEVATED_IMPACT') {
    stateCls = 'state-warn';
    badgeCls = 'badge-amber';
    badgeLabel = 'PASSED · ELEVATED IMPACT';
  } else if (!passed) {
    stateCls = 'state-fail';
    badgeCls = 'badge-rose';
    badgeLabel = 'SIMULATION WARNING';
  }

  receipt.className = `sim-receipt ${stateCls}`;
  const slotStr = report.simulation?.slot || report.quote?.contextSlot;
  const cuStr = report.simulation?.unitsConsumed != null ? `${Number(report.simulation.unitsConsumed).toLocaleString('en-US')} CU` : '—';
  const outStr = report.outTokens != null ? `${Number(report.outTokens).toLocaleString('en-US', { maximumFractionDigits: 4 })} ${report.token?.symbol || ''}` : '—';
  const impactStr = report.quote?.priceImpactBps != null ? `${Math.abs(report.quote.priceImpactBps).toFixed(2)} bps` : '—';
  const bytesStr = report.transactionBytes ? `${Number(report.transactionBytes).toLocaleString('en-US')} B` : '—';
  const venueStr = report.quote?.venueSummary || 'Jupiter Aggregator';

  const errInline = !passed
    ? `<div class="muted-meta" role="status">${esc(report.safetyDetail || 'Simulation unavailable. Retry with a fresh quote.')}</div>`
    : '';

  receipt.innerHTML = `
    <div class="receipt-head">
      <span class="verdict-badge ${badgeCls}">${esc(badgeLabel)}</span>
      <span class="receipt-logs-meta mono muted-meta">
        <span>${report.simulation?.logsCount ?? 0} RPC program logs</span>
        <span aria-hidden="true">·</span>
        <button type="button" class="btn-link" id="btn-inspect-tx">Inspect Logs ↗</button>
      </span>
    </div>
    <div class="receipt-grid">
      <div class="receipt-kv"><span>Mainnet Slot</span><strong class="mono">${slotStr ? Number(slotStr).toLocaleString('en-US') : '—'}</strong></div>
      <div class="receipt-kv"><span>Compute Units</span><strong class="mono">${esc(cuStr)}</strong></div>
      <div class="receipt-kv"><span>Expected Output</span><strong class="mono text-emerald">${esc(outStr)}</strong></div>
      <div class="receipt-kv"><span>Price Impact</span><strong class="mono">${esc(impactStr)}</strong></div>
      <div class="receipt-kv"><span>Unsigned Tx</span><strong class="mono">${esc(bytesStr)}</strong></div>
      <div class="receipt-kv"><span>Jupiter Route</span><strong title="${esc(venueStr)}">${esc(venueStr)}</strong></div>
    </div>
    ${errInline}
  `;

  $('btn-inspect-tx')?.addEventListener('click', () => openInspectorDrawer('txlogs'));
}

async function loadBlinkPreview() {
  const reqSeq = ++state.blinkReqSeq;
  const box = $('blink-preview');
  const statusEl = $('blink-verify-status');
  box.innerHTML = '<div class="skel-row"></div>';
  if (statusEl) {
    statusEl.textContent = 'Blink preview · Not checked';
    statusEl.className = 'blink-status-pill mono';
  }
  try {
    const data = await fetchJson(
      `/api/actions/safe-swap?token=${encodeURIComponent(state.simToken)}&amount=${encodeURIComponent(state.simAmountUsd)}`
    );
    if (reqSeq !== state.blinkReqSeq) return;
    state.blinkGetReport = data;
    const actions = (data.links?.actions || []).filter((a) => !a.parameters).slice(0, 3);
    const cleanDesc = String(data.description || '')
      .replace(/LIQUIDITY_EXHAUSTED/g, 'a liquidity cliff')
      .replace(/\s*Non-custodial unsigned Jupiter v1 swap transaction \(you review & sign in your wallet\)\.\s*/gi, ' ')
      .replace(/\s*Data powered by CoinGecko\.?\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();

    box.innerHTML = `
      <img class="blink-icon" src="/blink-icon.svg" alt="SolSpread Blink icon" width="56" height="56" />
      <div class="blink-meta">
        <div class="blink-title">${esc(data.title || `SolSpread Safe Swap: USDC → ${state.simToken}`)}</div>
        <div class="blink-desc">${esc(cleanDesc || `Shareable Solana Action for non-custodial USDC → ${state.simToken} safe slice execution.`)}</div>
        <div class="blink-actions">
          ${actions
            .map((act) => {
              const m = String(act.href || '').match(/amount=(\d+)/);
              const amt = m ? m[1] : '250';
              const cleanLabel = String(act.label || '')
                .replace(/\s*★\s*/g, ' (Rec.) ')
                .replace(/\s*\(Rec\.\)\s*\(Rec\.\)/g, ' (Rec.)')
                .replace(/\s+/g, ' ')
                .trim();
              return `<button type="button" class="blink-action-btn" data-blink-amt="${esc(amt)}">${esc(cleanLabel)}</button>`;
            })
            .join('')}
        </div>
      </div>
    `;
    box.querySelectorAll('.blink-action-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.simAmountUsd = Number(btn.dataset.blinkAmt) || 250;
        syncExecuteControlsUI();
        runMainnetDryRun();
        loadBlinkPreview();
      });
    });
  } catch (err) {
    if (reqSeq !== state.blinkReqSeq) return;
    box.innerHTML = `<div class="muted-meta">Blink preview unavailable: ${esc(err.message)}</div>`;
  }
}

async function verifyBlinkPostLive() {
  if (!orderInputsValid()) return;
  const reqSeq = state.blinkReqSeq;
  const statusEl = $('blink-verify-status');
  const btn = $('btn-verify-blink-post');
  if (btn) btn.disabled = true;
  if (statusEl) {
    statusEl.textContent = 'Blink Action v2.1.3 · Testing POST…';
    statusEl.className = 'blink-status-pill mono';
  }
  try {
    const account = state.walletPubkey || state.auditAddress || DEFAULT_AUDIT_WALLET;
    const payload = await fetchJson(
      `/api/actions/safe-swap?token=${encodeURIComponent(state.simToken)}&amount=${encodeURIComponent(state.simAmountUsd)}&slippageBps=${encodeURIComponent(state.simSlippageBps)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ account })
      }
    );
    if (reqSeq !== state.blinkReqSeq) return;
    if (payload.type !== 'transaction' || typeof payload.transaction !== 'string' ||
        atob(payload.transaction).length < 65) throw new Error('Invalid transaction');
    state.blinkPostReport = payload;
    const txLen = atob(payload.transaction).length;
    if (statusEl) {
      statusEl.textContent = `Blink v2.1.3 · Unsigned transaction (${txLen.toLocaleString('en-US')} B)`;
      statusEl.className = 'blink-status-pill mono is-verified';
    }
    if (state.drawerOpen) renderInspectorBody();
  } catch (err) {
    if (reqSeq !== state.blinkReqSeq) return;
    if (statusEl) {
      statusEl.textContent = /RATE_LIMITED|busy|429/.test(err.message)
          ? 'Jupiter is busy. Retry in a moment.' : 'No unsigned transaction returned. Refresh the quote and retry.';
      statusEl.className = 'blink-status-pill mono is-error';
    }
  } finally {
    if (btn && reqSeq === state.blinkReqSeq) btn.disabled = !orderInputsValid();
  }
}

async function handleSignInPhantom() {
  if (!state.walletPubkey) {
    await handleConnectWallet();
    return;
  }
  if (!canReviewQuote()) {
    updateSignButtonState();
    showNotice('Run a fresh simulation with this wallet and order.', 'error');
    return;
  }
  state.signing = true;
  updateSignButtonState();
  showNotice(
    'Unsigned Jupiter VersionedTransaction prepared for wallet review. Use Phantom/Solflare wallet prompt to inspect or cancel safely.',
    'info',
    5000
  );
  try {
    const raw = atob(state.simReport.swapTransaction);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    if (typeof state.walletProvider.request === 'function') {
      await state.walletProvider.request({ method: 'signTransaction', params: { message: state.simReport.swapTransaction } });
      showNotice('Wallet signed the transaction locally (not broadcast automatically).', 'ok', 4500);
    } else {
      showNotice(`Prepared ${bytes.length} B unsigned transaction — sign directly via Solana Blink in Phantom.`, 'info', 4500);
    }
  } catch (err) {
    showNotice(`Wallet signing cancelled or unsupported: ${err.message}`, 'info', 4000);
  } finally {
    state.signing = false;
    updateSignButtonState();
  }
}

function renderPresetWalletPills(presets) {
  const wrap = $('preset-wallet-pills');
  if (!wrap) return;
  wrap.innerHTML = presets
    .slice(0, 3)
    .map(
      (w) => `<button type="button" class="wallet-pill${w.address === state.auditAddress ? ' active' : ''}" data-address="${esc(w.address)}" title="${esc(w.description || w.label)}">
        <span class="wp-name">${esc(w.label)}</span>
        <span class="wp-addr mono">${esc(shortAddr(w.address))}</span>
      </button>`
    )
    .join('');

  wrap.querySelectorAll('.wallet-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.auditAddress = btn.dataset.address;
      $('wallet-address-input').value = state.auditAddress;
      wrap.querySelectorAll('.wallet-pill').forEach((b) => b.classList.toggle('active', b === btn));
      runWalletAudit(state.auditAddress);
    });
  });
}

async function runWalletAudit(address) {
  const reqSeq = ++state.auditReqSeq;
  state.auditAddress = String(address || DEFAULT_AUDIT_WALLET).trim();
  state.auditShowAll = false;
  state.auditReport = null;
  renderExecuteHero();
  const kpisEl = $('audit-kpis');
  const tbody = $('audit-tbody');
  kpisEl.innerHTML = '<div class="kpi-tile"><div class="skel-row"></div></div><div class="kpi-tile"><div class="skel-row"></div></div><div class="kpi-tile"><div class="skel-row"></div></div>';
  tbody.innerHTML = '<tr><td colspan="6"><div class="skel-row"></div></td></tr><tr><td colspan="6"><div class="skel-row"></div></td></tr><tr><td colspan="6"><div class="skel-row"></div></td></tr>';

  try {
    const report = await fetchJson(`/api/wallet-audit?address=${encodeURIComponent(state.auditAddress)}&limit=12`);
    if (reqSeq !== state.auditReqSeq) return;
    state.auditReport = report;
    renderWalletAudit(report);
    renderExecuteHero();
  } catch (err) {
    if (reqSeq !== state.auditReqSeq) return;
    kpisEl.innerHTML = `<div class="kpi-tile" style="grid-column:span 3"><span class="text-rose">${esc(err.message)}</span></div>`;
    tbody.innerHTML = '<tr><td colspan="6" class="text-muted">Could not audit wallet. Verify base58 address and retry.</td></tr>';
  }
  if (state.drawerOpen) renderInspectorBody();
}

function renderWalletAudit(report) {
  const s = report.summary || {};
  const grade = s.executionGrade || 'N/A';
  const gradeCls = grade.startsWith('A') ? 'grade-A' : grade === 'B' ? 'grade-B' : grade === 'C' ? 'grade-C' : 'grade-D';

  $('audit-kpis').innerHTML = `
    <div class="kpi-tile">
      <span class="kpi-tile-label">Execution Grade</span>
      <span class="grade-badge mono ${gradeCls}">${esc(grade)}</span>
      <span class="kpi-tile-sub mono">${s.avgSlippageBps != null ? `Avg ${fmtBps(s.avgSlippageBps, false)}` : `${s.swapsAnalyzed || 0} swaps`}</span>
    </div>
    <div class="kpi-tile">
      <span class="kpi-tile-label">Hidden Slippage</span>
      <strong class="kpi-tile-val mono ${(s.totalHiddenSlippageUsd || 0) > 1 ? 'text-rose' : 'text-amber'}">${fmtUsd(s.totalHiddenSlippageUsd ?? 0, 2)}</strong>
      <span class="kpi-tile-sub mono">${s.swapsAnalyzed || 0} mainnet swap${(s.swapsAnalyzed || 0) === 1 ? '' : 's'}</span>
    </div>
    <div class="kpi-tile">
      <span class="kpi-tile-label">Est. TWAP Savings</span>
      <strong class="kpi-tile-val mono text-emerald">${fmtUsd(s.estimatedTwapSavingsUsd ?? 0, 2)}</strong>
      <span class="kpi-tile-sub mono">${fmtUsd(s.totalVolumeUsd ?? 0, 0)} vol audited</span>
    </div>
  `;

  const swaps = Array.isArray(report.swaps) ? report.swaps : [];
  const limitCount = state.auditShowAll ? swaps.length : Math.min(7, swaps.length);
  const shown = swaps.slice(0, limitCount);
  const tbody = $('audit-tbody');

  if (!shown.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="text-muted">No recent SPL swaps parsed in the latest mainnet signatures for this wallet.</td></tr>';
  } else {
    tbody.innerHTML = shown
      .map((sw) => {
        const slip = sw.slippageBps;
        const slipCls = slip == null ? 'text-muted' : slip > 25 ? 'text-rose' : slip > 10 ? 'text-amber' : 'text-emerald';
        const sideCls = sw.side === 'BUY' ? 'sig-emerald' : 'sig-amber';
        const fmtDustUsd = (v) => {
          const n = Number(v);
          if (!Number.isFinite(n)) return '—';
          if (n > 0 && n < 0.01) return '<$0.01';
          return fmtUsd(n, 2);
        };
        return `<tr>
          <td class="mono text-muted">${esc(fmtTimeAgo(sw.blockTimeUtc || sw.blockTime))}</td>
          <td><span class="sig-pill ${sideCls}" style="margin-right:5px;padding:1px 6px">${esc(sw.side)}</span><strong>${esc(sw.pair || `${sw.inSymbol}/${sw.outSymbol}`)}</strong></td>
          <td class="num">${fmtDustUsd(sw.notionalUsd)}</td>
          <td class="num ${slipCls}">${slip != null ? fmtBps(slip) : '—'}</td>
          <td class="num ${(sw.hiddenSlippageUsd || 0) > 0.5 ? 'text-rose' : 'text-muted'}">${fmtDustUsd(sw.hiddenSlippageUsd ?? 0)}</td>
          <td class="right">${typeof sw.solscanUrl === 'string' && /^https:\/\/solscan\.io\//i.test(sw.solscanUrl) ? `<a class="tx-link" href="${esc(sw.solscanUrl)}" target="_blank" rel="noopener noreferrer">${esc(sw.signature?.slice(0, 4) || 'Tx')}↗</a>` : '-'}</td>
        </tr>`;
      })
      .join('');
  }

  const showAllBtn = $('btn-audit-show-all');
  if (showAllBtn) {
    if (swaps.length > 7) {
      showAllBtn.classList.remove('hidden');
      showAllBtn.textContent = state.auditShowAll ? 'Show top 7' : `Show all ${swaps.length} swaps`;
    } else {
      showAllBtn.classList.add('hidden');
    }
  }
  const hasOlderFills = swaps.some((sw) => sw.benchmarkFreshness && sw.benchmarkFreshness !== 'LIVE_CONTEMPORANEOUS');
  const freshNote = hasOlderFills
    ? 'vs current CG spot (older fills include market drift)'
    : 'vs live contemporaneous CG spot';
  $('audit-foot-left').textContent = `Scanned ${s.signaturesScanned || 0} mainnet sigs · ${s.pricedSwapsCount || 0} priced ${freshNote}`;
  requestAnimationFrame(() => refreshScrollCues());
}

// =========================================================================
// STAGE 04: 90d SURVIVORSHIP-BIAS-FREE BACKTESTER
// =========================================================================
function syncBacktestControlsUI() {
  document.querySelectorAll('#bt-token-pills .tok-pill').forEach((b) => {
    b.classList.toggle('active', b.dataset.token.toLowerCase() === state.btToken.toLowerCase());
  });
  document.querySelectorAll('#bt-window-pills .seg-btn').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.days) === Number(state.btDays));
  });
  document.querySelectorAll('#bt-strategy-pills .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.strategy === state.btStrategy);
  });
  document.querySelectorAll('#bt-cohort-pills .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.cohort === state.btCohort);
  });
}

function clearBacktest(message) {
  state.backtestReqSeq++;
  $('bt-headline').textContent = message;
  $('bt-gap-badge').textContent = 'PAPER BACKTEST';
  $('bt-gap-badge').className = 'verdict-badge';
  $('leg-cohort-wrap').classList.add('hidden');
  $('leg-live-name').textContent = 'Live pool';
  state.btReport = null;
  $('btn-csv-backtest').disabled = true;
  for (const field of ['live-ret','live-sub','cohort-ret','cohort-sub','gap-val','oos-sub','dd-meta','range-pill','pools-count','trades-pill']) {
    $('bt-' + field).textContent = '—';
  }
  $('bt-trades-body').textContent = '';
  $('bt-pools-tbody').replaceChildren();
  $('bt-equity-box').textContent = '';
  $('bt-dd-box').textContent = '';
  if (state.drawerOpen) renderInspectorBody();
}

async function loadStageBacktest() {
  state.backtestLoaded = true;
  clearBacktest('Loading price history…');
  const reqSeq = state.backtestReqSeq;
  syncBacktestControlsUI();
  const invalid = [...document.querySelectorAll('#bt-advanced-drawer input[type=number]')]
    .find(input => !input.validity.valid || (input.id !== 'bt-lookback' && !input.value));
  if (invalid) {
    $('bt-headline').textContent = 'Check the highlighted strategy setting before running.';
    $('bt-advanced-drawer').classList.remove('hidden');
    $('btn-bt-params').setAttribute('aria-expanded', 'true');
    invalid.focus();
    invalid.reportValidity();
    return;
  }

  const params = new URLSearchParams({
    token: state.btToken,
    days: String(state.btDays),
    strategy: state.btStrategy,
    cohort: state.btCohort,
    capital: String(Number($('bt-capital')?.value) || 10000),
    entryZ: String(Number($('bt-entryz')?.value) || 1.35),
    exitZ: String(Number($('bt-exitz')?.value) || 0),
    stopLossBps: String(Number($('bt-stoploss')?.value) || 350),
    feeBps: $('bt-fee').value,
    dynamicSlippage: $('bt-dynamic-slippage')?.checked ? 'true' : 'false'
  });
  const lb = $('bt-lookback')?.value;
  if (lb && Number(lb) >= 4) params.set('lookback', String(Math.round(Number(lb))));

  $('bt-equity-box').innerHTML = '<div class="skel-chart"></div>';
  $('bt-dd-box').innerHTML = '';

  try {
    const report = await fetchJson(`/api/backtest?${params.toString()}`);
    if (reqSeq !== state.backtestReqSeq) return;
    state.btReport = report;
    renderBacktest(report);
    $('btn-csv-backtest').disabled = !report.trades?.length;
  } catch (err) {
    if (reqSeq !== state.backtestReqSeq) return;
    clearBacktest(`Backtest failed. ${err.message}`);
    $('bt-equity-box').innerHTML = `<div class="empty-note">Use <strong>Run</strong> to retry when price history is available.</div>`;
    const poolsBody = $('bt-pools-tbody');
    if (poolsBody) poolsBody.innerHTML = '<tr><td colspan="6" class="text-muted">No pool comparison available.</td></tr>';
  }
  if (state.drawerOpen) renderInspectorBody();
}

function renderBacktest(report) {
  const m = report.metrics || {};
  const cc = report.cohortComparison || {};
  const sf = cc.survivorshipFree?.metrics || m;
  const wf = report.walkForward || {};
  const isCohort = cc.mode === 'survivorship-free' && (cc.depletedPoolCount || 0) > 0;
  const sym = report.token?.symbol || state.btToken;
  const gapVal = Number(cc.survivorshipBiasGapPct ?? 0);

  // Single crisp status pill + concise 1-line headline (no pill soup or duplicated numbers)
  const gapBadge = $('bt-gap-badge');
  if (gapBadge) {
    gapBadge.textContent = isCohort ? 'RETURN GAP' : 'LIVE-ONLY BACKTEST';
    gapBadge.className = `verdict-badge ${isCohort ? 'badge-rose' : 'badge-emerald'}`;
  }

  const depletedSyms = (cc.pools || [])
    .filter((p) => p.cohortRole !== 'LIVE_PRIMARY')
    .map((p) => p.symbol)
    .filter(Boolean);
  const depList =
    depletedSyms.length > 2
      ? `${depletedSyms.slice(0, -1).join(', ')}, and ${depletedSyms[depletedSyms.length - 1]}`
      : depletedSyms.length === 2
        ? `${depletedSyms[0]} and ${depletedSyms[1]}`
        : depletedSyms[0] || 'depleted Solana pools';

  const days = report.parameters?.days || state.btDays;
  const detail = cc.mode === 'live-only' ? 'Single pool selected.' : 'No other pool had enough comparable history.';
  $('bt-headline').textContent = isCohort
    ? `${sym} over ${days}d compared with an equal-weight mix of ${sym}, ${depList}.`
    : `Live-only ${sym} ${days}d. ${detail}`;

  const liveRetEl = $('bt-live-ret');
  liveRetEl.className = `metric-value mono ${(m.totalReturnPct ?? 0) >= 0 ? 'text-emerald' : 'text-rose'}`;
  animateNumber(liveRetEl, Number(m.totalReturnPct ?? 0), (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`);
  $('bt-live-sub').textContent =
    wf.inSample && wf.outOfSample
      ? `IS ${fmtPct(wf.inSample.totalReturnPct)} · OOS ${fmtPct(wf.outOfSample.totalReturnPct)}`
      : `Sharpe ${Number(m.sharpeRatio ?? 0).toFixed(2)} · Max DD -${Number(m.maxDrawdownPct ?? 0).toFixed(1)}%`;

  const cohortRetEl = $('bt-cohort-ret');
  cohortRetEl.className = `metric-value mono ${(sf.totalReturnPct ?? 0) >= 0 ? 'text-emerald' : 'text-rose'}`;
  animateNumber(cohortRetEl, isCohort ? Number(sf.totalReturnPct) : NaN, (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`);
  const cohortPoolCount = cc.totalCohortPools || 1;
  $('bt-cohort-sub').textContent = !isCohort ? 'No comparison' : `${cohortPoolCount} pool${cohortPoolCount === 1 ? '' : 's'} · Max DD -${Number(sf.maxDrawdownPct ?? 0).toFixed(1)}%`;

  const gapEl = $('bt-gap-val');
  gapEl.className = `metric-value mono ${isCohort ? 'text-rose' : 'text-muted'}`;
  animateNumber(gapEl, isCohort ? gapVal : NaN, (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} pp`);
  const avgSlipBps = Math.round(Number(sf.avgDynamicSlippageBps ?? m.avgDynamicSlippageBps ?? 0));
  $('bt-oos-sub').textContent = isCohort
    ? `Live vs ${cohortPoolCount}-pool mix · avg ${avgSlipBps.toLocaleString('en-US')} bps ${m.dynamicSlippageEnabled ? 'dyn.' : 'flat'}`
    : `Single-pool baseline · avg ${avgSlipBps.toLocaleString('en-US')} bps ${m.dynamicSlippageEnabled ? 'dyn.' : 'flat'}`;

  // Legend & chart headers
  $('leg-live-name').textContent = `Live-Only Pool (${sym})`;
  const cohortNameEl = $('leg-cohort-name');
  if (cohortNameEl) {
    cohortNameEl.textContent = depletedSyms.length
      ? `Selected pool mix (Live + ${depletedSyms.join(', ')})`
      : 'Selected pool mix (Live + Depleted Pools)';
  }
  $('leg-cohort-wrap').classList.toggle('hidden', !isCohort);
  const startDay = String(report.provenance?.firstCandleUtc || '').slice(0, 10);
  const endDay = String(report.provenance?.lastCandleUtc || '').slice(0, 10);
  $('bt-range-pill').textContent = `${startDay} → ${endDay} (${report.provenance?.candleCount || 0} ${report.provenance?.timeframe || '1d'} bars)`;

  renderEquityAndDrawdownSvgs(report, isCohort);
  renderPoolsProvenanceTable(cc.pools || []);
  renderTradesDisclosure(report.trades || []);
}

function renderEquityAndDrawdownSvgs(report, isCohort) {
  const liveCurve = report.equityCurve || [];
  const cohortCurve = isCohort ? report.cohortComparison?.survivorshipFree?.equityCurve || [] : [];
  const eqBox = $('bt-equity-box');
  const ddBox = $('bt-dd-box');

  if (liveCurve.length < 2) {
    eqBox.innerHTML = '<div class="empty-note">Insufficient OHLCV points to plot equity curve.</div>';
    ddBox.innerHTML = '';
    return;
  }

  // W=1280 matches desktop container width so rendered height stays ~238px (equity) + ~104px (drawdown) unclipped above fold
  const W = Math.min(1280, Math.max(600, eqBox.clientWidth - 18));
  eqBox.style.setProperty('--curve-width', W + 'px');
  ddBox.style.setProperty('--curve-width', W + 'px');
  const H = 238;
  const pad = { left: 76, right: 24, top: 28, bottom: 30 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const allY = [
    ...liveCurve.map((p) => p.equityUsd),
    ...liveCurve.map((p) => p.benchmarkUsd),
    ...cohortCurve.map((p) => p.equityUsd)
  ].filter(Number.isFinite);

  const rawMinY = Math.min(...allY) * 0.97;
  const rawMaxY = Math.max(...allY) * 1.03;
  const eqAxis = niceTicks(rawMinY, rawMaxY, 5);
  const minY = eqAxis.min;
  const maxY = eqAxis.max;
  const spanY = Math.max(100, maxY - minY);
  const n = liveCurve.length;
  const xOf = (i) => pad.left + (i / Math.max(1, n - 1)) * plotW;
  const yOf = (v) => pad.top + plotH - ((v - minY) / spanY) * plotH;

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Live-Only vs Selected pool mix Equity Curve">`;

  // Clean round dollar horizontal gridlines (e.g. $3k, $6k, $9k, $12k, $15k)
  eqAxis.ticks.forEach((val) => {
    const y = yOf(val);
    svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.1)" />`;
    svg += `<text x="${pad.left - 10}" y="${(y + 4.5).toFixed(1)}" text-anchor="end" fill="#94a3b8" font-size="13" font-family="var(--font-mono)">${fmtDollarTick(val)}</text>`;
  });

  // 70/30 Walk-Forward Split vertical divider — captions strictly in top margin
  const splitIdx = report.walkForward?.splitIndex;
  const hasSplit = splitIdx != null && splitIdx > 0 && splitIdx < n - 1;
  if (hasSplit) {
    const sx = xOf(splitIdx);
    svg += `<rect x="${sx.toFixed(1)}" y="${pad.top}" width="${(W - pad.right - sx).toFixed(1)}" height="${plotH}" fill="rgba(56,189,248,0.04)" />`;
    svg += `<line x1="${sx.toFixed(1)}" y1="${pad.top}" x2="${sx.toFixed(1)}" y2="${pad.top + plotH}" stroke="#38bdf8" stroke-opacity="0.55" stroke-dasharray="4 4" stroke-width="1.2" />`;
    svg += `<text x="${(sx - 8).toFixed(1)}" y="18" text-anchor="end" fill="#94a3b8" font-size="12.5" font-weight="600" font-family="var(--font-mono)">In sample 70%</text>`;
    svg += `<text x="${(sx + 8).toFixed(1)}" y="18" text-anchor="start" fill="#7dd3fc" font-size="12.5" font-weight="600" font-family="var(--font-mono)">Out of sample 30%</text>`;
  }

  // Benchmark dashed line
  const bhPath = liveCurve.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.benchmarkUsd).toFixed(1)}`).join(' ');
  svg += `<path d="${bhPath}" fill="none" stroke="#94a3b8" stroke-width="1.5" stroke-dasharray="5 4" />`;

  // Selected pool mix line (rose)
  if (cohortCurve.length >= 2) {
    const cohPath = cohortCurve.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.equityUsd).toFixed(1)}`).join(' ');
    svg += `<path d="${cohPath}" fill="none" stroke="#f43f5e" stroke-width="2.4" class="svg-draw-line" />`;
    const last = cohortCurve[cohortCurve.length - 1];
    svg += `<circle cx="${xOf(cohortCurve.length - 1).toFixed(1)}" cy="${yOf(last.equityUsd).toFixed(1)}" r="4" fill="#f43f5e" stroke="#070a0f" stroke-width="1.2" />`;
  }

  // Live-Only Pool line (emerald)
  const livePath = liveCurve.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.equityUsd).toFixed(1)}`).join(' ');
  svg += `<path d="${livePath}" fill="none" stroke="#10b981" stroke-width="2.5" class="svg-draw-line" />`;
  const lastLive = liveCurve[liveCurve.length - 1];
  svg += `<circle cx="${xOf(n - 1).toFixed(1)}" cy="${yOf(lastLive.equityUsd).toFixed(1)}" r="4" fill="#10b981" stroke="#070a0f" stroke-width="1.2" />`;

  // Evenly spaced X-axis UTC date labels (5 ticks)
  for (let k = 0; k < 5; k++) {
    const idx = Math.round((k * (n - 1)) / 4);
    const pt = liveCurve[idx];
    const lbl = String(pt?.iso || '').slice(5, 10);
    const anchor = k === 0 ? 'start' : k === 4 ? 'end' : 'middle';
    svg += `<text x="${xOf(idx).toFixed(1)}" y="${H - 8}" text-anchor="${anchor}" fill="#94a3b8" font-size="12.5" font-family="var(--font-mono)">${esc(lbl)}</text>`;
  }

  svg += '</svg>';
  eqBox.innerHTML = svg;

  // Underwater Drawdown Strip with clean 0% / -25% / -50% / -75% ticks, gridlines & aligned date ticks
  const Hdd = 104;
  const ddPad = { left: 76, right: 24, top: 10, bottom: 26 };
  const ddH = Hdd - ddPad.top - ddPad.bottom;
  const rawMaxDd = Math.max(
    15,
    ...liveCurve.map((p) => Number(p.drawdownPct || 0)),
    ...cohortCurve.map((p) => Number(p.drawdownPct || 0))
  );
  const ddAxis =
    rawMaxDd > 75
      ? { min: 0, max: 100, ticks: [0, 25, 50, 75, 100] }
      : rawMaxDd > 50
        ? { min: 0, max: 75, ticks: [0, 25, 50, 75] }
        : niceTicks(0, rawMaxDd, 4);
  const maxDd = Math.max(15, ddAxis.max);
  const yDd = (dd) => ddPad.top + (Math.min(Math.max(0, dd), maxDd) / maxDd) * ddH;

  let ddSvg = `<svg viewBox="0 0 ${W} ${Hdd}" role="img" aria-label="Underwater Drawdown Chart">`;

  ddAxis.ticks.forEach((val, idx) => {
    const y = yDd(val);
    const strokeAlpha = idx === 0 ? '0.18' : '0.09';
    ddSvg += `<line x1="${ddPad.left}" y1="${y.toFixed(1)}" x2="${W - ddPad.right}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,${strokeAlpha})" />`;
    ddSvg += `<text x="${ddPad.left - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#94a3b8" font-size="12.5" font-family="var(--font-mono)">${val === 0 ? '0%' : `-${Math.round(val)}%`}</text>`;
  });

  if (hasSplit) {
    const sx = xOf(splitIdx);
    ddSvg += `<line x1="${sx.toFixed(1)}" y1="${ddPad.top}" x2="${sx.toFixed(1)}" y2="${(ddPad.top + ddH).toFixed(1)}" stroke="#38bdf8" stroke-opacity="0.4" stroke-dasharray="4 4" stroke-width="1" />`;
  }

  if (cohortCurve.length >= 2) {
    const pts = cohortCurve.map((p, i) => `${xOf(i).toFixed(1)},${yDd(p.drawdownPct || 0).toFixed(1)}`).join(' ');
    ddSvg += `<polygon points="${ddPad.left},${ddPad.top} ${pts} ${xOf(cohortCurve.length - 1).toFixed(1)},${ddPad.top}" fill="rgba(244,63,94,0.16)" />`;
    ddSvg += `<polyline points="${pts}" fill="none" stroke="#f43f5e" stroke-width="1.4" />`;
  }
  const liveDdPts = liveCurve.map((p, i) => `${xOf(i).toFixed(1)},${yDd(p.drawdownPct || 0).toFixed(1)}`).join(' ');
  ddSvg += `<polygon points="${ddPad.left},${ddPad.top} ${liveDdPts} ${xOf(n - 1).toFixed(1)},${ddPad.top}" fill="rgba(16,185,129,0.14)" />`;
  ddSvg += `<polyline points="${liveDdPts}" fill="none" stroke="#10b981" stroke-width="1.4" />`;

  // Aligned UTC date ticks below underwater drawdown chart
  for (let k = 0; k < 5; k++) {
    const idx = Math.round((k * (n - 1)) / 4);
    const pt = liveCurve[idx];
    const lbl = String(pt?.iso || '').slice(5, 10);
    const anchor = k === 0 ? 'start' : k === 4 ? 'end' : 'middle';
    ddSvg += `<text x="${xOf(idx).toFixed(1)}" y="${Hdd - 6}" text-anchor="${anchor}" fill="#94a3b8" font-size="12.5" font-family="var(--font-mono)">${esc(lbl)}</text>`;
  }

  ddSvg += '</svg>';
  ddBox.innerHTML = ddSvg;
  $('bt-dd-meta').textContent = `Sharpe ${Number(report.metrics?.sharpeRatio ?? 0).toFixed(2)} · Live Max DD: -${Number(report.metrics?.maxDrawdownPct ?? 0).toFixed(1)}%${isCohort ? ` · Cohort Max DD: -${Number(report.cohortComparison?.survivorshipFree?.metrics?.maxDrawdownPct ?? 0).toFixed(1)}%` : ''}`;
  requestAnimationFrame(() => refreshScrollCues());
}

function renderPoolsProvenanceTable(pools) {
  const tbody = $('bt-pools-tbody');
  $('bt-pools-count').textContent = `${pools.length} Verified Pool${pools.length === 1 ? '' : 's'}`;
  if (!pools.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="text-muted">No cohort pools available.</td></tr>';
    return;
  }

  tbody.innerHTML = pools
    .map((p) => {
      const isLive = p.cohortRole === 'LIVE_PRIMARY';
      const ret = p.metrics?.totalReturnPct ?? 0;
      const slip = p.metrics?.avgDynamicSlippageBps ?? 0;
      const winStr = `${String(p.firstCandleUtc || '').slice(0, 10)} → ${String(p.lastCandleUtc || '').slice(0, 10)} (${p.candleCount || 0})`;
      return `<tr>
        <td>
          <span class="sig-pill ${isLive ? 'sig-emerald' : 'sig-rose'}" style="margin-right:6px">${isLive ? 'LIVE' : 'DEPLETED'}</span>
          <strong>${esc(p.symbol)}</strong>
          <span class="text-muted" style="font-size:12px;margin-left:4px">${esc(p.poolName || '')}</span>
        </td>
        <td class="text-muted">${esc(p.dexName || '—')}</td>
        <td class="mono"><a class="tx-link" href="https://www.geckoterminal.com/solana/pools/${encodeURIComponent(p.poolAddress || '')}" target="_blank" rel="noopener noreferrer">${esc(shortAddr(p.poolAddress))} ↗</a></td>
        <td class="num">${fmtUsd(p.reserveUsd, 0)}</td>
        <td class="mono text-muted" style="font-size:12px">${esc(winStr)}</td>
        <td class="num ${ret >= 0 ? 'text-emerald' : 'text-rose'}"><strong>${fmtPct(ret, true, 1)}</strong></td>
        <td class="num ${slip > 100 ? 'text-amber' : 'text-muted'}">${Number(slip).toFixed(1)} bps</td>
      </tr>`;
    })
    .join('');
  requestAnimationFrame(() => refreshScrollCues());
}

function renderTradesDisclosure(trades) {
  $('bt-trades-pill').textContent = `${trades.length} fill${trades.length === 1 ? '' : 's'}`;
  const body = $('bt-trades-body');
  if (!trades.length) {
    body.innerHTML = '<div class="empty-note">Zero paper trades triggered under current parameters.</div>';
    return;
  }

  body.innerHTML = `<div class="table-wrap" style="margin-top:10px">
    <table class="fin-table fin-table-compact">
      <thead>
        <tr>
          <th>Entry UTC</th>
          <th>Exit UTC</th>
          <th class="num">Entry Fill</th>
          <th class="num">Exit Fill</th>
          <th class="num">RT Friction</th>
          <th class="num">PnL ($)</th>
          <th class="num">PnL (%)</th>
          <th>Exit Reason</th>
        </tr>
      </thead>
      <tbody>
        ${trades
          .map(
            (t) => `<tr>
              <td class="mono text-muted">${esc(String(t.entryTime || '').slice(0, 16).replace('T', ' '))}</td>
              <td class="mono text-muted">${esc(String(t.exitTime || '').slice(0, 16).replace('T', ' '))}</td>
              <td class="num">${fmtPrice(t.entryPrice)}</td>
              <td class="num">${fmtPrice(t.exitPrice)}</td>
              <td class="num text-muted">${Number(t.frictionRoundTripBps ?? 0).toFixed(1)} bps</td>
              <td class="num ${t.pnlUsd >= 0 ? 'text-emerald' : 'text-rose'}">${fmtUsd(t.pnlUsd, 2)}</td>
              <td class="num ${t.pnlPct >= 0 ? 'text-emerald' : 'text-rose'}">${fmtPct(t.pnlPct, true, 2)}</td>
              <td class="mono text-muted" style="font-size:12px">${esc(formatLadderStatus(t.exitReason))}</td>
            </tr>`
          )
          .join('')}
      </tbody>
    </table>
  </div>`;
  requestAnimationFrame(() => refreshScrollCues());
}

// =========================================================================
// GLOBAL SLIDE-OVER INSPECTOR DRAWER
// =========================================================================
function getActiveStagePayload() {
  switch (state.activeStage) {
    case 'radar':
      return { stage: '01 Alpha Radar', rwaScanner: state.rwaReport, perpBasis: state.perpReport, leaderboard: state.leaderboardReport };
    case 'slicer':
      return { stage: '02 Cliff & TWAP Slicer', slicer: state.slicerReport, stressCurve: state.stressReport };
    case 'execute':
      return { stage: '03 Execute & Wallet Audit', simulateSlice: state.simReport, blinkGet: state.blinkGetReport, blinkPost: state.blinkPostReport, walletAudit: state.auditReport };
    case 'backtest':
      return { stage: '04 90d Survivorship Backtest', backtest: state.btReport };
    default:
      return { health: state.health };
  }
}

function openInspectorDrawer(initialTab = 'provenance') {
  state.drawerOpen = true;
  state.drawerTab = initialTab;
  $('drawer-backdrop')?.classList.remove('hidden');
  $('inspector-drawer')?.classList.add('open');
  $('inspector-drawer')?.setAttribute('aria-hidden', 'false');
  document.querySelectorAll('.drawer-tab').forEach((t) => t.classList.toggle('active', t.dataset.dtab === initialTab));
  renderInspectorBody();
}

function closeInspectorDrawer() {
  state.drawerOpen = false;
  $('drawer-backdrop')?.classList.add('hidden');
  $('inspector-drawer')?.classList.remove('open');
  $('inspector-drawer')?.setAttribute('aria-hidden', 'true');
}

function renderInspectorBody() {
  const body = $('drawer-body');
  const ctxLabel = $('drawer-context-label');
  const bundle = getActiveStagePayload();
  if (ctxLabel) ctxLabel.textContent = `${bundle.stage} · Live Provenance & Payload`;

  if (state.drawerTab === 'txlogs') {
    const sim = state.simReport;
    if (!sim) {
      body.innerHTML = '<div class="empty-note">Run a Mainnet Dry-Run (0 SOL) in Stage 03 to inspect the unsigned base64 VersionedTransaction and Solana RPC program logs.</div>';
      return;
    }
    const logs = Array.isArray(sim.simulation?.logsPreview) ? sim.simulation.logsPreview : [];
    const txPreview = sim.swapTransaction
      ? `${sim.swapTransaction.slice(0, 220)}… (${sim.transactionBytes} bytes total)`
      : 'None';
    body.innerHTML = `
      <div class="prov-item">
        <span class="prov-key">Simulation Verdict &amp; Slot</span>
        <span class="prov-val mono">${esc(sim.safetyVerdict)} · Slot ${sim.simulation?.slot || sim.quote?.contextSlot || '—'} · ${sim.simulation?.unitsConsumed ?? '—'} CU</span>
      </div>
      <div class="prov-item">
        <span class="prov-key">Unsigned Base64 Transaction (Non-Custodial)</span>
        <pre class="code-block">${esc(txPreview)}</pre>
      </div>
      <div class="prov-item">
        <span class="prov-key">Solana Mainnet RPC Program Logs (${sim.simulation?.logsCount ?? logs.length})</span>
        <pre class="code-block">${esc(logs.join('\n') || 'No program logs returned.')}</pre>
      </div>
    `;
    return;
  }

  if (state.drawerTab === 'rawjson') {
    body.innerHTML = `<pre class="code-block">${esc(JSON.stringify(bundle, null, 2))}</pre>`;
    return;
  }

  // Provenance / Endpoints tab
  const entries = [];
  if (state.lastSlot) entries.push(['Solana Mainnet Slot', `${state.lastSlot.toLocaleString('en-US')} (${state.health?.solana?.rpcUrl || 'publicnode'})`]);
  if (state.health?.coingeckoTier) entries.push(['CoinGecko API Tier', state.health.coingeckoTier.label]);

  const addSources = (labelPrefix, src) => {
    if (!src || typeof src !== 'object') return;
    for (const [k, v] of Object.entries(src)) {
      if (!v) continue;
      if (typeof v === 'string') entries.push([`${labelPrefix} · ${k}`, v]);
      else if (Array.isArray(v) && v.length) entries.push([`${labelPrefix} · ${k}`, v.join(', ')]);
    }
  };
  addSources('RWA', state.rwaReport?.sources);
  addSources('Perp Basis', state.perpReport?.sources);
  addSources('TWAP Slicer', state.slicerReport?.sources);
  addSources('Stress Curve', state.stressReport?.sources);
  addSources('Wallet Audit', state.auditReport?.sources);
  if (state.btReport?.provenance?.ohlcvEndpoint) {
    entries.push(['Backtest Primary OHLCV', state.btReport.provenance.ohlcvEndpoint]);
  }
  entries.push(['Attribution', 'Data powered by CoinGecko (https://www.coingecko.com/en/api)']);

  body.innerHTML = `<div class="prov-list">${entries
    .map(
      ([k, v]) => `<div class="prov-item"><span class="prov-key">${esc(k)}</span><span class="prov-val mono">${esc(v)}</span></div>`
    )
    .join('')}</div>`;
}

// =========================================================================
// EVENT BINDINGS & INIT
// =========================================================================
function bindEvents() {
  // Topbar wallet & nav
  $('btn-connect-wallet')?.addEventListener('click', handleConnectWallet);
  document.querySelectorAll('.stage-tab').forEach((tab) => {
    tab.addEventListener('click', () => setActiveStage(tab.dataset.stage));
  });
  $('btn-refresh-stage')?.addEventListener('click', () => setActiveStage(state.activeStage, { force: true }));
  $('btn-open-inspector')?.addEventListener('click', () => openInspectorDrawer('provenance'));

  // Drawer controls
  $('btn-close-drawer')?.addEventListener('click', closeInspectorDrawer);
  $('drawer-backdrop')?.addEventListener('click', closeInspectorDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.drawerOpen) closeInspectorDrawer();
  });
  document.querySelectorAll('.drawer-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.drawerTab = tab.dataset.dtab;
      document.querySelectorAll('.drawer-tab').forEach((t) => t.classList.toggle('active', t === tab));
      renderInspectorBody();
    });
  });
  $('btn-drawer-copy')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(getActiveStagePayload(), null, 2));
      showNotice('Copied live JSON payload to clipboard.', 'ok', 2500);
    } catch {
      showNotice('Clipboard unavailable in this browser context.', 'info', 2500);
    }
  });
  $('btn-drawer-dl')?.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(getActiveStagePayload(), null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `solspread-${state.activeStage}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  // Stage 1 controls
  $('btn-radar-handoff')?.addEventListener('click', () => handoffToSlicer(state.radarTopSymbol, state.rwaNotional));
  document.querySelectorAll('#rwa-notional-group .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.rwaNotional = Number(btn.dataset.notional) || 1000;
      document.querySelectorAll('#rwa-notional-group .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      loadStageRadar();
    });
  });
  $('disclosure-longtail')?.addEventListener('toggle', (e) => {
    if (e.target.open) loadLongTailDisclosure();
  });
  $('btn-csv-rwa')?.addEventListener('click', () => {
    const items = state.rwaReport?.items || [];
    if (!items.length) return;
    downloadCsv('solspread-rwa-scanner.csv', ['symbol', 'underlyingTicker', 'referencePriceUsd', 'dexMidPriceUsd', 'headlinePremiumBps', 'netArbBps', 'executableEdgeUsd', 'signal', 'venues'], items);
  });
  $('btn-csv-perp')?.addEventListener('click', () => {
    const pairs = state.perpReport?.pairs || [];
    if (!pairs.length) return;
    downloadCsv(
      'solspread-perp-basis.csv',
      ['symbol', 'exchange', 'grossFundingAprPct', 'spotRoundTripBps', 'netCarryAprPct', 'breakEvenDays'],
      pairs.map((p) => ({
        symbol: p.symbol,
        exchange: p.bestCarryVenue?.exchangeName || p.primaryVenue?.exchangeName || '',
        grossFundingAprPct: p.bestCarryVenue?.grossFundingAprPct ?? p.carry?.grossFundingAprPct,
        spotRoundTripBps: p.carry?.spotRoundTripBps,
        netCarryAprPct: p.bestCarryVenue?.netCarryAprPct ?? p.carry?.netCarryAprPct,
        breakEvenDays: p.bestCarryVenue?.breakEvenDays ?? p.carry?.breakEvenDays
      }))
    );
  });

  // Stage 2 controls
  document.querySelectorAll('#slicer-token-pills .tok-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mintInput = $('slicer-mint-input');
      if (mintInput) mintInput.value = '';
      state.slicerToken = btn.dataset.token;
      loadStageSlicer();
    });
  });
  $('slicer-mint-input')?.addEventListener('input', () => clearSlicePlan('Token changed. Analyze to refresh this plan.'));
  $('slicer-mint-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const mint = $('slicer-mint-input')?.value.trim();
    if (!mint) return;
    state.slicerToken = mint;
    loadStageSlicer();
  });
  $('slicer-size-range')?.addEventListener('input', (e) => {
    state.slicerSizeUsd = Number(e.target.value);
    clearSlicePlan('Size changed. Analyze to refresh this plan.');
    $('slicer-size-readout').textContent = `$${Math.round(state.slicerSizeUsd).toLocaleString('en-US')}`;
    document.querySelectorAll('#slicer-size-chips .seg-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.size) === state.slicerSizeUsd));
  });
  document.querySelectorAll('#slicer-size-chips .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.slicerSizeUsd = Number(btn.dataset.size) || 5000;
      loadStageSlicer();
    });
  });
  document.querySelectorAll('#slicer-impact-chips .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.slicerMaxImpactBps = Number(btn.dataset.impact) || 50;
      loadStageSlicer();
    });
  });
  $('btn-run-slicer')?.addEventListener('click', () => {
    const mint = $('slicer-mint-input')?.value.trim();
    if (mint) state.slicerToken = mint;
    loadStageSlicer();
  });
  $('btn-slicer-handoff')?.addEventListener('click', () => {
    const rec = state.slicerReport?.recommended;
    if (!rec?.meetsImpactTarget) return;
    const asset = state.slicerReport.token;
    const target = [...$('sim-token').options].find(opt => opt.value === asset?.symbol)?.value || asset?.mint || state.slicerToken;
    handoffToExecute(target, state.slicerReport.schedule?.[0]?.sizeUsd ?? rec.sliceSizeUsd);
  });
  $('btn-csv-stress')?.addEventListener('click', () => {
    const curve = state.stressReport?.curve || [];
    if (!curve.length) return;
    downloadCsv('solspread-stress-curve.csv', ['notionalUsd', 'routable', 'buyImpactBps', 'roundTripCostBps', 'bestNetArbBps', 'riskStatus', 'buyVenues'], curve);
  });
  $('btn-csv-slicer')?.addEventListener('click', () => {
    const cands = state.slicerReport?.candidates || [];
    if (!cands.length) return;
    downloadCsv('solspread-twap-slicer.csv', ['slices', 'sliceSizeUsd', 'routable', 'buyImpactBps', 'roundTripCostBps', 'totalExecutionCostUsd', 'savingsStatus', 'buyVenues'], cands);
  });
  $('disclosure-ladder')?.addEventListener('toggle', (e) => {
    const pill = e.currentTarget.querySelector('.disclosure-pill');
    if (pill) pill.textContent = e.currentTarget.open ? 'Hide Ladder' : 'Inspect Ladder';
    if (e.currentTarget.open) requestAnimationFrame(() => refreshScrollCues());
  });

  // Stage 3 controls
  function readOrder() {
    state.simToken = $('sim-token').value;
    state.simAmountUsd = $('sim-amount').valueAsNumber;
    state.simSlippageBps = $('sim-slippage').valueAsNumber;
    clearSimulation(orderInputsValid() ? 'Order changed. Run a fresh simulation.' :
      'Enter a valid amount and slippage before simulating.');
    if (orderInputsValid()) updateBlinkUrlDisplay();
    else $('blink-url-display').textContent = 'Check the order details.';
  }
  $('sim-token').addEventListener('change', readOrder);
  $('sim-amount').addEventListener('input', readOrder);
  $('sim-slippage').addEventListener('input', readOrder);
  $('btn-run-sim')?.addEventListener('click', () => {
    readOrder();
    if (!orderInputsValid()) {
      showNotice('Use $5 to $250,000 with at most two decimals and 5 to 2,500 bps in steps of 5.', 'error');
      return;
    }
    runMainnetDryRun();
    loadBlinkPreview();
  });

  $('btn-sign-phantom')?.addEventListener('click', handleSignInPhantom);
  $('btn-copy-blink')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('blink-url-display')?.textContent || '');
      showNotice('Copied Solana Blink v2.1.3 Action URL.', 'ok', 2500);
    } catch {
      showNotice('Clipboard unavailable.', 'info', 2500);
    }
  });
  $('btn-verify-blink-post')?.addEventListener('click', verifyBlinkPostLive);

  document.querySelectorAll('#preset-wallet-pills .wallet-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.auditAddress = btn.dataset.address;
      $('wallet-address-input').value = state.auditAddress;
      document.querySelectorAll('#preset-wallet-pills .wallet-pill').forEach((b) => b.classList.toggle('active', b === btn));
      runWalletAudit(state.auditAddress);
    });
  });
  $('wallet-audit-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const addr = $('wallet-address-input')?.value.trim();
    if (!addr) return;
    runWalletAudit(addr);
  });
  $('btn-audit-show-all')?.addEventListener('click', () => {
    state.auditShowAll = !state.auditShowAll;
    if (state.auditReport) renderWalletAudit(state.auditReport);
  });
  $('btn-csv-audit')?.addEventListener('click', () => {
    const swaps = state.auditReport?.swaps || [];
    if (!swaps.length) return;
    downloadCsv('solspread-wallet-audit.csv', ['blockTimeUtc', 'side', 'pair', 'notionalUsd', 'effectivePriceUsd', 'benchmarkPriceUsd', 'slippageBps', 'hiddenSlippageUsd', 'estimatedTwapSavingsUsd', 'signature'], swaps);
  });

  // Stage 4 controls
  document.querySelectorAll('#bt-token-pills .tok-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.btToken = btn.dataset.token;
      loadStageBacktest();
    });
  });
  document.querySelectorAll('#bt-window-pills .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.btDays = Number(btn.dataset.days) || 90;
      loadStageBacktest();
    });
  });
  document.querySelectorAll('#bt-strategy-pills .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.btStrategy = btn.dataset.strategy;
      loadStageBacktest();
    });
  });
  document.querySelectorAll('#bt-cohort-pills .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.btCohort = btn.dataset.cohort;
      loadStageBacktest();
    });
  });
  $('bt-advanced-drawer').addEventListener('input', () => {
    clearBacktest('Settings changed. Select Run to recalculate.');
  });
  $('btn-bt-params')?.addEventListener('click', () => {
    const drawer = $('bt-advanced-drawer');
    const isHidden = drawer.classList.toggle('hidden');
    $('btn-bt-params').setAttribute('aria-expanded', String(!isHidden));
  });
  $('btn-run-backtest')?.addEventListener('click', () => loadStageBacktest());
  $('btn-csv-backtest')?.addEventListener('click', () => {
    const trades = state.btReport?.trades || [];
    if (!trades.length) return;
    downloadCsv('solspread-backtest-trades.csv', ['entryTime', 'exitTime', 'entryPrice', 'exitPrice', 'frictionRoundTripBps', 'pnlUsd', 'pnlPct', 'exitReason'], trades);
  });
  $('disclosure-trades')?.addEventListener('toggle', (e) => {
    if (e.currentTarget.open) requestAnimationFrame(() => refreshScrollCues());
  });
  window.addEventListener('resize', () => refreshScrollCues(), { passive: true });
}

async function init() {
  bindEvents();
  window.addEventListener('hashchange', () => {
    const stage = location.hash.slice(1);
    if (['radar', 'slicer', 'execute', 'backtest'].includes(stage)) setActiveStage(stage);
  });
  refreshScrollCues();
  await loadHealth();
  if (!state.radarLoaded && state.activeStage === 'radar') {
    const stage = location.hash.slice(1);
    setActiveStage(['slicer', 'execute', 'backtest'].includes(stage) ? stage : 'radar');
  }
}

init();
