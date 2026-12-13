// Small, dependency-free statistics helpers used by the index.

/** Weighted median (lower median on ties). Returns null for empty input. */
export function weightedMedian(values: number[], weights: number[]): number | null {
  const pts = values.map((v, i) => [v, weights[i]] as const).filter(([, w]) => w > 0).sort((a, b) => a[0] - b[0]);
  const total = pts.reduce((a, [, w]) => a + w, 0);
  if (!pts.length || total <= 0) return null;
  let acc = 0;
  for (const [v, w] of pts) {
    acc += w;
    if (acc >= total / 2) return v;
  }
  return pts[pts.length - 1][0];
}

/** Deterministic PRNG (mulberry32), so bootstrap intervals are reproducible run to run. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Ratio-estimator bootstrap over units (wallets): resample units with replacement within each sampling
 * stratum (keeping each stratum's size, as the design did), recompute sum(w*num)/sum(w*den).
 * Returns the 95% percentile interval. Units without a stratum form one group.
 */
/**
 * 95% interval on the difference of two ratios measured on the same units (a wallet can sell at a profit and at a
 * loss the same day): each draw resamples units once and recomputes both ratios, so the pairing is kept.
 */
export function bootstrapRatioDiff(
  units: { numA: number; denA: number; numB: number; denB: number; w: number; stratum?: number }[],
  iterations = 1000,
  seed = 42,
): [number, number] | null {
  if (units.length < 2) return null;
  const groups = new Map<number, typeof units>();
  for (const u of units) { const k = u.stratum ?? -1; const g = groups.get(k) ?? []; g.push(u); groups.set(k, g); }
  const r = rng(seed);
  const stats: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let na = 0, da = 0, nb = 0, db = 0;
    for (const g of groups.values()) for (let j = 0; j < g.length; j++) {
      const u = g[Math.floor(r() * g.length)];
      na += u.w * u.numA; da += u.w * u.denA; nb += u.w * u.numB; db += u.w * u.denB;
    }
    if (da > 0 && db > 0) stats.push(na / da - nb / db);
  }
  if (stats.length < iterations / 2) return null;
  stats.sort((a, b) => a - b);
  return [quantile(stats, 0.025), quantile(stats, 0.975)];
}

export function bootstrapRatio(
  units: { num: number; den: number; w: number; stratum?: number }[],
  iterations = 1000,
  seed = 42,
): [number, number] | null {
  if (units.length < 2) return null;
  const groups = new Map<number, typeof units>();
  for (const u of units) { const k = u.stratum ?? -1; const g = groups.get(k) ?? []; g.push(u); groups.set(k, g); }
  const r = rng(seed);
  const stats: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let num = 0, den = 0;
    for (const g of groups.values()) for (let j = 0; j < g.length; j++) {
      const u = g[Math.floor(r() * g.length)];
      num += u.w * u.num;
      den += u.w * u.den;
    }
    if (den > 0) stats.push(num / den);
  }
  stats.sort((a, b) => a - b);
  return [quantile(stats, 0.025), quantile(stats, 0.975)];
}
