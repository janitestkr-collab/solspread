function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function toCsv(headers, rows) {
  const lines = [headers.map(csvEscape).join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => csvEscape(row[h])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

export function spreadMatrixToCsv(report) {
  const headers = [
    'generatedAt',
    'symbol',
    'mint',
    'cgPriceUsd',
    'notionalUsd',
    'routable',
    'effectiveBuyPriceUsd',
    'effectiveSellPriceUsd',
    'buyImpactBps',
    'sellImpactBps',
    'buyVsCgBps',
    'sellVsCgBps',
    'roundTripCostBps',
    'netBuyDexSellCexBps',
    'netBuyCexSellDexBps',
    'bestNetArbBps',
    'bestDirection',
    'volAdjustedEdgeRatio',
    'cexFeeBps',
    'txFeeBps',
    'riskStatus',
    'buyVenues'
  ];
  const rows = (report.executionMatrix || []).map((r) => ({
    generatedAt: report.generatedAt,
    symbol: report.token?.symbol,
    mint: report.token?.mint,
    cgPriceUsd: report.cgReference?.priceUsd ?? '',
    ...r
  }));
  return toCsv(headers, rows);
}

export function stressCurveToCsv(report) {
  const headers = [
    'generatedAt',
    'symbol',
    'notionalUsd',
    'routable',
    'effectiveBuyPriceUsd',
    'effectiveSellPriceUsd',
    'buyImpactBps',
    'roundTripCostBps',
    'bestNetArbBps',
    'bestDirection',
    'riskStatus',
    'buyVenues'
  ];
  const rows = (report.curve || []).map((r) => ({
    generatedAt: report.generatedAt,
    symbol: report.token?.symbol,
    ...r
  }));
  return toCsv(headers, rows);
}

export function backtestTradesToCsv(report) {
  const headers = [
    'symbol',
    'poolAddress',
    'strategy',
    'firstCandleUtc',
    'lastCandleUtc',
    'side',
    'entryTime',
    'exitTime',
    'entryPrice',
    'exitPrice',
    'entrySlippageBps',
    'exitSlippageBps',
    'frictionRoundTripBps',
    'pnlUsd',
    'pnlPct',
    'exitReason'
  ];
  const rows = (report.trades || []).map((t) => ({
    symbol: report.token?.symbol,
    poolAddress: report.pool?.address,
    strategy: report.parameters?.strategy,
    firstCandleUtc: report.provenance?.firstCandleUtc,
    lastCandleUtc: report.provenance?.lastCandleUtc,
    ...t
  }));
  return toCsv(headers, rows);
}

export function rwaScannerToCsv(report) {
  const headers = [
    'generatedAt',
    'sessionCode',
    'notionalUsd',
    'symbol',
    'name',
    'underlyingTicker',
    'issuer',
    'mint',
    'routable',
    'referencePriceUsd',
    'dexBuyPriceUsd',
    'dexSellPriceUsd',
    'dexMidPriceUsd',
    'headlinePremiumBps',
    'buyVsRefBps',
    'sellVsRefBps',
    'buyImpactBps',
    'roundTripCostBps',
    'netArbBps',
    'bestDirection',
    'executableEdgeUsd',
    'signal',
    'venues',
    'volume24hUsd',
    'change24hPct',
    'contextSlot'
  ];
  const rows = (report.items || []).map((item) => ({
    generatedAt: report.generatedAt,
    sessionCode: report.session?.code ?? '',
    notionalUsd: report.notionalUsd ?? '',
    ...item
  }));
  return toCsv(headers, rows);
}

export function perpBasisToCsv(report) {
  const headers = [
    'generatedAt',
    'notionalUsd',
    'holdDays',
    'symbol',
    'name',
    'mint',
    'primaryExchange',
    'contractSymbol',
    'fundingRatePct',
    'fundingIntervalHours',
    'indexBasisPct',
    'grossFundingAprPct',
    'spotRoundTripBps',
    'entryExitFrictionBps',
    'netCarryReturnHoldBps',
    'netCarryAprPct',
    'breakEvenDays',
    'bestCarryExchange',
    'bestCarryNetAprPct',
    'crossVenueFundingSpreadAprPct',
    'totalOpenInterestUsd',
    'direction',
    'signal',
    'spotVenues'
  ];
  const rows = (report.pairs || []).map((p) => ({
    generatedAt: report.generatedAt,
    notionalUsd: report.parameters?.notionalUsd ?? '',
    holdDays: report.parameters?.holdDays ?? '',
    symbol: p.symbol,
    name: p.name,
    mint: p.mint,
    primaryExchange: p.primaryVenue?.exchangeName ?? '',
    contractSymbol: p.primaryVenue?.contractSymbol ?? '',
    fundingRatePct: p.primaryVenue?.fundingRatePct ?? '',
    fundingIntervalHours: p.primaryVenue?.fundingIntervalHours ?? '',
    indexBasisPct: p.primaryVenue?.indexBasisPct ?? '',
    grossFundingAprPct: p.carry?.grossFundingAprPct ?? '',
    spotRoundTripBps: p.carry?.spotRoundTripBps ?? '',
    entryExitFrictionBps: p.carry?.entryExitFrictionBps ?? '',
    netCarryReturnHoldBps: p.carry?.netCarryReturnHoldBps ?? '',
    netCarryAprPct: p.carry?.netCarryAprPct ?? '',
    breakEvenDays: p.carry?.breakEvenDays ?? '',
    bestCarryExchange: p.bestCarryVenue?.exchangeName ?? '',
    bestCarryNetAprPct: p.bestCarryVenue?.netCarryAprPct ?? '',
    crossVenueFundingSpreadAprPct: p.crossVenueFundingSpreadAprPct ?? '',
    totalOpenInterestUsd: p.totalOpenInterestUsd ?? '',
    direction: p.carry?.direction ?? '',
    signal: p.carry?.signal ?? '',
    spotVenues: p.spotExecution?.venues ?? ''
  }));
  return toCsv(headers, rows);
}

export function twapSlicerToCsv(report) {
  const headers = [
    'generatedAt',
    'symbol',
    'mint',
    'totalSizeUsd',
    'maxImpactBps',
    'intervalSec',
    'slices',
    'sliceSizeUsd',
    'routable',
    'reason',
    'effectiveBuyPriceUsd',
    'effectiveSellPriceUsd',
    'buyImpactBps',
    'sellImpactBps',
    'roundTripCostBps',
    'totalTxFeesUsd',
    'estimatedImpactCostUsd',
    'totalExecutionCostUsd',
    'estimatedRoundTripCostUsd',
    'savingsVsSingleUsd',
    'savingsVsSingleBps',
    'savingsStatus',
    'cliffAvoided',
    'meetsImpactTarget',
    'totalDurationSec',
    'isRecommended',
    'buyVenues'
  ];
  const recSlices = report.recommended?.slices ?? null;
  const rows = (report.candidates || []).map((c) => ({
    generatedAt: report.generatedAt,
    symbol: report.token?.symbol,
    mint: report.token?.mint,
    totalSizeUsd: report.parameters?.totalSizeUsd ?? '',
    maxImpactBps: report.parameters?.maxImpactBps ?? '',
    intervalSec: report.parameters?.intervalSec ?? '',
    ...c,
    isRecommended: recSlices != null && c.slices === recSlices
  }));
  return toCsv(headers, rows);
}

export function walletAuditToCsv(report) {
  const headers = [
    'generatedAt',
    'address',
    'mode',
    'executionGrade',
    'signature',
    'blockTimeUtc',
    'attributionMode',
    'side',
    'pair',
    'inSymbol',
    'inAmount',
    'outSymbol',
    'outAmount',
    'notionalUsd',
    'effectivePriceUsd',
    'benchmarkPriceUsd',
    'benchmarkSource',
    'benchmarkFreshness',
    'slippageBps',
    'hiddenSlippageUsd',
    'txFeeUsd',
    'estimatedTwapSavingsUsd',
    'solscanUrl'
  ];
  const rows = (report.swaps || []).map((s) => ({
    generatedAt: report.generatedAt,
    address: report.address,
    mode: report.mode,
    executionGrade: report.summary?.executionGrade ?? '',
    ...s
  }));
  return toCsv(headers, rows);
}
