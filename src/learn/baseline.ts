/**
 * @pocket-graph/learn: a person's own normal for a repeated measurement, and whether it really changed.
 *
 * Generic and pure (no domain words, no dates library): readings are (day number, value) pairs.
 *
 * - Usual: the median and the scaled MAD (1.4826 * median absolute deviation) of the readings in the baseline
 *   window (the `windowDays` before the recent window), once there are at least `minBaseline` of them. The scale
 *   has a floor (`minRelScale` of the median, or `minScale`), so a very steady past doesn't make every wobble a change.
 * - Recent: the readings of the last `recentDays`. A change is real only when all of these hold:
 *     at least `minRecent` readings spread over at least `minSpanDays`,
 *     a one-sided CUSUM of the robust z-scores (slack `k`) passes `h`,
 *     the EWMA of the z-scores (weight `lambda`) is past `zMin` on the same side,
 *     the recent median is past `zMin` on that side, and
 *     at least `minShare` of the recent readings sit on that side of the usual.
 *   One odd day can't pass all of that; a sustained shift of about one usual-spread or more over two weeks does.
 */

export type Reading = { day: number; value: number };
export type BaselineOpts = {
  windowDays?: number;
  recentDays?: number;
  minBaseline?: number;
  minRecent?: number;
  minSpanDays?: number;
  k?: number;
  h?: number;
  lambda?: number;
  zMin?: number;
  minShare?: number;
  minRelScale?: number;
  minScale?: number;
};
export const BASELINE_DEFAULTS: Required<BaselineOpts> = {
  windowDays: 120,
  recentDays: 21,
  minBaseline: 8,
  minRecent: 4,
  minSpanDays: 14,
  k: 0.5,
  h: 4,
  lambda: 0.3,
  zMin: 1,
  minShare: 0.7,
  minRelScale: 0.03,
  minScale: 1e-6,
};

export type BaselineResult =
  | { state: 'learning'; n: number; need: number }
  | {
      state: 'steady' | 'higher' | 'lower';
      usual: number;
      spread: number;
      n: number;
      recent: number;
      /** Recent median as a robust z-score. */
      z: number;
      /** Day of the first recent reading on the changed side (for "for 2 weeks"); null when steady. */
      since: number | null;
      /** Days from `since` to the last reading. */
      days: number;
    };

export function median(xs: readonly number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function mad(xs: readonly number[], med = median(xs)): number {
  return median(xs.map((x) => Math.abs(x - med)));
}

/** The person's usual and whether the recent readings moved away from it. `today` defaults to the last reading's day. */
export function baseline(readings: readonly Reading[], o: BaselineOpts = {}, today?: number): BaselineResult {
  const op = { ...BASELINE_DEFAULTS, ...o };
  const rs = readings.filter((r) => Number.isFinite(r.value) && Number.isFinite(r.day)).sort((a, b) => a.day - b.day);
  if (!rs.length) return { state: 'learning', n: 0, need: op.minBaseline };
  const end = today ?? rs[rs.length - 1].day;
  const cut = end - op.recentDays;
  const base = rs.filter((r) => r.day <= cut && r.day > cut - op.windowDays);
  const recent = rs.filter((r) => r.day > cut && r.day <= end);
  if (base.length < op.minBaseline) {
    // Still learning: no change is ever claimed before there is a usual to compare with.
    return { state: 'learning', n: base.length, need: op.minBaseline };
  }
  const vals = base.map((r) => r.value);
  const usual = median(vals);
  const spread = Math.max(1.4826 * mad(vals, usual), Math.abs(usual) * op.minRelScale, op.minScale);
  const z = recent.map((r) => (r.value - usual) / spread);
  const recentMed = recent.length ? median(recent.map((r) => r.value)) : usual;
  const zMed = (recentMed - usual) / spread;
  const steady = { state: 'steady' as const, usual, spread, n: base.length, recent: recent.length, z: zMed, since: null, days: 0 };
  if (recent.length < op.minRecent || recent[recent.length - 1].day - recent[0].day < op.minSpanDays) return steady;
  let up = 0;
  let dn = 0;
  let upMax = 0;
  let dnMax = 0;
  let ew = 0;
  for (const x of z) {
    up = Math.max(0, up + x - op.k);
    dn = Math.max(0, dn - x - op.k);
    upMax = Math.max(upMax, up);
    dnMax = Math.max(dnMax, dn);
    ew = op.lambda * x + (1 - op.lambda) * ew;
  }
  const side = (dir: 1 | -1) => {
    const cus = dir > 0 ? upMax : dnMax;
    const share = z.filter((x) => x * dir > 0).length / z.length;
    return cus >= op.h && ew * dir >= op.zMin && zMed * dir >= op.zMin && share >= op.minShare;
  };
  const dir: 1 | -1 | 0 = side(1) ? 1 : side(-1) ? -1 : 0;
  if (!dir) return steady;
  const first = recent.find((r) => ((r.value - usual) / spread) * dir > 0)!;
  return { ...steady, state: dir > 0 ? 'higher' : 'lower', since: first.day, days: recent[recent.length - 1].day - first.day };
}
