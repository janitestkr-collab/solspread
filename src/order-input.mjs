// Reject invalid orders. Only absent optional parameters get defaults.
function invalid(field) {
  throw Object.assign(new Error(`Invalid ${field}. Check the value and try again.`), { statusCode: 400 });
}

export function parseOptionalNumber(value) {
  if (value == null) return undefined;
  if (typeof value !== 'string' && typeof value !== 'number') invalid('number');
  const raw = String(value).trim();
  if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw) || !Number.isFinite(Number(raw))) invalid('number');
  return Number(raw);
}

export function orderNumber(value, field, min, max, places = 0) {
  const n = parseOptionalNumber(value);
  if (n === undefined || n < min || n > max || Number(n.toFixed(places)) !== n) invalid(field);
  return n;
}

export function validateOrderInputs(input) {
  const minimums = { amountUsd: 1, amount: 1, totalSizeUsd: 50, customSizeUsd: 100, notionalUsd: 10 };
  for (const [key, min] of Object.entries(minimums)) {
    if (key in input) orderNumber(input[key], key, min, 250000, 2);
  }
  if ('maxImpactBps' in input) orderNumber(input.maxImpactBps, 'impact', 5, 2000);
  if ('slippageBps' in input) orderNumber(input.slippageBps, 'slippage', 5, 2500);
  if ('intervalSec' in input) orderNumber(input.intervalSec, 'interval', 5, 3600);
  return input;
}
