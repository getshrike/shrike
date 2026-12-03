/** Small deterministic statistics helpers (no external dependencies). */

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

export function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}

export function mean(values) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

export function stdev(values) {
  if (values.length < 2) return 0;
  const avg = mean(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (values.length - 1));
}

/** Seeded PRNG so bootstrap intervals are byte-reproducible. */
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** [low, high] percentile bootstrap CI for the median. */
export function medianCI(values, { samples = 10000, seed = 42 } = {}) {
  if (values.length < 2) return null;
  const random = rng(seed);
  const draws = [];
  for (let s = 0; s < samples; s += 1) {
    const draw = [];
    for (let i = 0; i < values.length; i += 1) draw.push(values[Math.floor(random() * values.length)]);
    draws.push(median(draw));
  }
  draws.sort((a, b) => a - b);
  return [draws[Math.floor(samples * 0.025)], draws[Math.floor(samples * 0.975)]];
}

/** Paired bootstrap CI for ratio competitor/shrike, resampling round indices. */
export function pairedRatioCI(shrike, competitor, { samples = 10000, seed = 42 } = {}) {
  const length = Math.min(shrike.length, competitor.length);
  if (length < 2) return null;
  const random = rng(seed);
  const draws = [];
  for (let s = 0; s < samples; s += 1) {
    let total = 0;
    for (let i = 0; i < length; i += 1) {
      const index = Math.floor(random() * length);
      total += competitor[index] / Math.max(shrike[index], 1e-9);
    }
    draws.push(total / length);
  }
  draws.sort((a, b) => a - b);
  return [draws[Math.floor(samples * 0.025)], draws[Math.floor(samples * 0.975)]];
}

export function summarize(values, options) {
  return {
    n: values.length,
    min: values.length ? Math.min(...values) : null,
    median: median(values),
    p95: percentile(values, 0.95),
    max: values.length ? Math.max(...values) : null,
    mean: mean(values),
    stdev: stdev(values),
    medianCI: medianCI(values, options),
  };
}
