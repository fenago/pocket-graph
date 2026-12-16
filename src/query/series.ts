/**
 * pocket-graph query layer: a series of numbers over time, worked out in code (docs/design.md
 * §2 "series"). Pure: takes the records' points, returns first, last, lowest, highest, change, the
 * least-squares slope per year, how many were out of each record's own range, and at most 24 points for a
 * chart (both ends kept). Values with different units are never mixed: each unit is its own series.
 */
import type { IsoDay, Props } from '../core/model';
import type { Series, SeriesPoint } from '../core/query';
import { dayMs } from './time';

export const SERIES_CHART_POINTS = 24;

/** A record's own range: numeric `low` / `high` props, or a `range` text ('4.0-5.6', '<200', '>=40'). */
export function rangeOf(p: Props): { low: number | null; high: number | null } | null {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const low = num(p.low);
  const high = num(p.high);
  if (low != null || high != null) return { low, high };
  const r = typeof p.range === 'string' ? p.range.replace(/,/g, '').trim() : '';
  if (!r) return null;
  let m = /^(-?\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(-?\d+(?:\.\d+)?)/.exec(r);
  if (m) return { low: +m[1], high: +m[2] };
  m = /^(<=?|≤)\s*(-?\d+(?:\.\d+)?)/.exec(r);
  if (m) return { low: null, high: +m[2] };
  m = /^(>=?|≥)\s*(-?\d+(?:\.\d+)?)/.exec(r);
  if (m) return { low: +m[2], high: null };
  return null;
}

export type RawPoint = { day: IsoDay; value: number; unit: string | null; record: string; props: Props };

/** Points spread evenly, both ends kept, at most `max`. */
export function downsample<T>(xs: readonly T[], max: number): T[] {
  if (xs.length <= max) return [...xs];
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(xs[Math.round((i * (xs.length - 1)) / (max - 1))]);
  return out;
}

/** Least-squares slope of value over time, per 365 days. Null with fewer than two different days. */
export function slopePerYear(pts: readonly { day: IsoDay; value: number }[]): number | null {
  const xs = pts.map((p) => dayMs(p.day) / 864e5);
  const ok = pts.map((_, i) => Number.isFinite(xs[i]));
  const n = ok.filter(Boolean).length;
  if (n < 2) return null;
  let sx = 0, sy = 0;
  pts.forEach((p, i) => ok[i] && ((sx += xs[i]), (sy += p.value)));
  const mx = sx / n, my = sy / n;
  let num = 0, den = 0;
  pts.forEach((p, i) => {
    if (!ok[i]) return;
    num += (xs[i] - mx) * (p.value - my);
    den += (xs[i] - mx) ** 2;
  });
  return den === 0 ? null : (num / den) * 365;
}

function one(thing: string, field: string, unit: string | null, raw: readonly RawPoint[]): Series {
  const pts: SeriesPoint[] = raw.map((r) => {
    const rg = rangeOf(r.props);
    const out = rg ? (rg.low != null && r.value < rg.low) || (rg.high != null && r.value > rg.high) : null;
    return { day: r.day, value: r.value, unit: r.unit, record: r.record, outOfRange: out };
  });
  // Oldest first; the same day keeps the record order (stable).
  pts.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const first = pts[0] ?? null;
  const last = pts[pts.length - 1] ?? null;
  let min: SeriesPoint | null = null, max: SeriesPoint | null = null;
  // The newest of equal values wins (the most recent time it was that high or low).
  for (const p of pts) {
    if (!min || p.value <= min.value) min = p;
    if (!max || p.value >= max.value) max = p;
  }
  return {
    thing,
    field,
    unit,
    n: pts.length,
    first,
    last,
    min,
    max,
    change: first && last ? round(last.value - first.value) : null,
    perYear: (() => {
      const s = slopePerYear(pts);
      return s == null ? null : round(s);
    })(),
    outOfRange: pts.filter((p) => p.outOfRange).length,
    points: downsample(pts, SERIES_CHART_POINTS),
    others: [],
  };
}

const round = (x: number) => Math.round(x * 1e6) / 1e6;

/** The series of one thing, split by unit: the unit with the most points (ties: the newest point's) leads. */
export function buildSeries(thing: string, field: string, raw: readonly RawPoint[]): Series {
  const byUnit = new Map<string, RawPoint[]>();
  for (const r of raw) byUnit.set(r.unit ?? '', [...(byUnit.get(r.unit ?? '') ?? []), r]);
  if (!byUnit.size) return one(thing, field, null, []);
  const newest = (rs: RawPoint[]) => rs.reduce((m, r) => (r.day > m ? r.day : m), '');
  const units = [...byUnit.entries()].sort((a, b) => b[1].length - a[1].length || (newest(b[1]) > newest(a[1]) ? 1 : -1) || (a[0] < b[0] ? -1 : 1));
  const [lead, ...rest] = units.map(([u, rs]) => one(thing, field, u || null, rs));
  return { ...lead, others: rest };
}
