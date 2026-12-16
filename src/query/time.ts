/**
 * pocket-graph query layer: time (docs/design.md §2 "asOf").
 *
 * Days are partial ISO text ('2024', '2024-06', '2024-06-15'). A point in time uses the contract's
 * `edgeTrueOn` / `nodeTrueOn`. A span compares prefixes, so '2024' overlaps '2024-06-15' and the other way round.
 * An edge that ended on an unknown day (`valid_until = 'ended'`) or a node that ended on one (`ended = ''`)
 * is never true on a given day, and overlaps a span only when it had started by the span's end.
 */
import type { GEdge, GNode, IsoDay } from '../core/model';
import { edgeTrueOn, nodeTrueOn, type When } from '../core/query';

/** The prefix of `d` as long as `p` (so '2024-06-15' is compared to '2024' as '2024'). */
const cut = (d: string, p: string) => d.slice(0, p.length);

/** A span [start, end] (either may be missing) overlaps `from`..`to`. `end` 'unknown' = ended on an unknown day. */
function overlaps(start: IsoDay | null, end: IsoDay | null | 'unknown', from?: IsoDay, to?: IsoDay): boolean {
  if (to && start && cut(start, to) > to) return false;
  if (end === 'unknown') return !!start || !from;
  if (from && end && cut(end, from) < from) return false;
  return true;
}

export function edgeIn(e: Pick<GEdge, 'valid_from' | 'valid_until'>, w: When | undefined): boolean {
  if (!w) return true;
  if ('asOf' in w) return edgeTrueOn(e, w.asOf);
  return overlaps(e.valid_from, e.valid_until === 'ended' ? 'unknown' : e.valid_until, w.from, w.to);
}

export function nodeIn(n: Pick<GNode, 'first_on' | 'ended'>, w: When | undefined): boolean {
  if (!w) return true;
  if ('asOf' in w) return nodeTrueOn(n, w.asOf);
  return overlaps(n.first_on, n.ended === '' ? 'unknown' : n.ended, w.from, w.to);
}

/** The same tests as SQL, for `match` (one statement). Returns the condition and its binds. */
export function edgeInSql(e: string, w: When | undefined): [string, string[]] {
  if (!w) return ['', []];
  if ('asOf' in w)
    return [`(${e}.valid_from IS NULL OR ${e}.valid_from <= ?) AND ${e}.valid_until IS NOT 'ended' AND (${e}.valid_until IS NULL OR ${e}.valid_until > ?)`, [w.asOf, w.asOf]];
  const parts: string[] = [];
  const b: string[] = [];
  if (w.to) {
    parts.push(`(${e}.valid_from IS NULL OR substr(${e}.valid_from, 1, ${w.to.length}) <= ?)`);
    b.push(w.to);
  }
  if (w.from) {
    parts.push(`(${e}.valid_until IS NULL OR (${e}.valid_until = 'ended' AND ${e}.valid_from IS NOT NULL) OR (${e}.valid_until <> 'ended' AND substr(${e}.valid_until, 1, ${w.from.length}) >= ?))`);
    b.push(w.from);
  }
  return [parts.join(' AND '), b];
}

export function nodeInSql(n: string, w: When | undefined): [string, string[]] {
  if (!w) return ['', []];
  if ('asOf' in w) return [`(${n}.first_on IS NULL OR ${n}.first_on <= ?) AND ${n}.ended IS NOT '' AND (${n}.ended IS NULL OR ${n}.ended > ?)`, [w.asOf, w.asOf]];
  const parts: string[] = [];
  const b: string[] = [];
  if (w.to) {
    parts.push(`(${n}.first_on IS NULL OR substr(${n}.first_on, 1, ${w.to.length}) <= ?)`);
    b.push(w.to);
  }
  if (w.from) {
    parts.push(`(${n}.ended IS NULL OR (${n}.ended = '' AND ${n}.first_on IS NOT NULL) OR (${n}.ended <> '' AND substr(${n}.ended, 1, ${w.from.length}) >= ?))`);
    b.push(w.from);
  }
  return [parts.join(' AND '), b];
}

/** Milliseconds of a partial ISO day (a month is its 15th, a year its July 1st), or NaN. */
export function dayMs(d: IsoDay | null | undefined): number {
  if (!d) return NaN;
  const m = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/.exec(d);
  if (!m) return NaN;
  return Date.UTC(+m[1], m[2] ? +m[2] - 1 : 6, m[3] ? +m[3] : m[2] ? 15 : 1);
}
