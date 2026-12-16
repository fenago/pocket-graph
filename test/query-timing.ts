/**
 * Timing of each query call on the garden fixture at 10x, for query-selftest (speed floors). SYNTHETIC DATA ONLY.
 */
import type { Ask, GNode, Plan } from '../src/core';
import { executePlan } from '../src/plan';
import type { SqlGraphQuery } from '../src/query';

/** docs/design.md §2: Mac p95 in ms (plan = plan + execute). A check fails above 1.5x. */
export const BUDGET: Record<string, number> = { node: 1, findByName: 1, neighbors: 3, match2: 8, path3: 15, series: 5, plan: 10 };

/** A plant's first record → the outing nearest it → its keeper now → a gauge's series: a typical multi-step plan. */
export const BENCH_PLAN: Plan = {
  steps: [
    { op: 'thing', name: 'royal fernwort', kind: ['plant'] },
    { op: 'neighbors', of: 0, rel: ['is'], dir: 'in', pick: 'first' },
    { op: 'nearest', of: 0, kind: ['outing'], day: 1, which: 'first_on' },
    { op: 'neighbors', of: 0, rel: ['kept by'], pick: 'current' },
    { op: 'thing', name: 'moisture', kind: ['gauge'] },
    { op: 'series', of: 4 },
  ],
  pins: [2, 3, 5],
};

/** p95 of each call over `n` rounds (after one warm round), on the scaled garden. */
export async function timeCalls(Q: SqlGraphQuery, a: Ask, n: number) {
  const pick = async (name: string, kind: string) => (await Q.findByName(name, { layer: 'thing', kind }, a))[0] as GNode;
  const [fern, moss, star, moisture] = [await pick('king fern', 'plant'), await pick('mossbell', 'plant'), await pick('marsh starleaf', 'plant'), await pick('moisture', 'gauge')];
  const t: Record<string, number[]> = { node: [], findByName: [], neighbors: [], match2: [], path3: [], series: [], plan: [] };
  const time = async (k: string, f: () => Promise<unknown>) => {
    const s = performance.now();
    await f();
    t[k].push(performance.now() - s);
  };
  for (let i = 0; i <= n; i++) {
    await time('node', () => Q.node(fern.id, a));
    await time('findByName', () => Q.findByName(i % 2 ? 'king fern' : 'silver reed', { layer: 'thing' }, a));
    await time('neighbors', () => Q.neighbors(i % 2 ? fern.id : moss.id, { dir: 'both', layer: 'thing' }, a));
    await time('match2', () => Q.match({ start: { layer: 'thing', kind: 'plant' }, hops: [{ dir: 'out', rel: 'kept by', to: {} }, { dir: 'in', rel: 'kept by', to: {} }] }, a));
    await time('path3', () => Q.path(moss.id, star.id, { maxHops: 3 }, a));
    await time('series', () => Q.series(moisture.id, {}, a));
    await time('plan', () => executePlan(Q, BENCH_PLAN, a));
    if (i === 0) for (const k of Object.keys(t)) t[k] = [];
  }
  return t;
}

