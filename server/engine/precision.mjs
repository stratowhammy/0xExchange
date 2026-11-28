export function stepDecimals(step) {
  const s = String(step);
  if (!s.includes('.')) return 0;
  return s.split('.')[1].length;
}

export function roundToStep(value, step) {
  if (!Number.isFinite(value) || !Number.isFinite(step) || step <= 0) return value;
  const decimals = stepDecimals(step);
  const rounded = Math.round(value / step) * step;
  return Number(rounded.toFixed(decimals));
}

export function formatStep(value, step) {
  const decimals = stepDecimals(step);
  return roundToStep(value, step).toFixed(decimals);
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}
