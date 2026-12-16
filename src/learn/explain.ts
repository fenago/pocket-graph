/**
 * @pocket-graph/learn: why a declared head gave a row its score ("because"), as numbers the app turns into words.
 *
 * Method (first order, cheap, on the phone): the gradient of the head's first output (the logit, or the value) with
 * respect to its input vector, by finite differences through the head's MLP (one batched run of inn + 1 rows). Then
 * gradient x input:
 *   - facts: g_k * fact_k (a fact at 0 gives no credit; a one-hot gives its active slot the credit);
 *   - 'pool' (mean of every node vector): node j gets g_pool . h_j / n;
 *   - 'person', 'h' / 'h_a', 'h_b': each graph neighbour j of that node gets g_part . h_j / degree. This is a proxy
 *     (h_j reaches the node through the layers, not by addition), good for ranking which linked things mattered most.
 * Only credit that pushes the output UP is returned (what made it show), strongest first. The subject nodes of the row
 * and the person node are never their own reason. Pure; reads nothing but the vectors it is given.
 */
import { runMlp } from './tensor';
import { defaultOutputs, headInputs, itemIsInput, mlp, partSize, type HeadCtx, type HeadRow } from './heads';
import type { ModelInput } from './features';
import type { HeadSpec, Weights } from './types';

export type Credit = { facts: { name: string; index: number; w: number }[]; nodes: { i: number; w: number }[] };

const nbrCache = new WeakMap<ModelInput, number[][]>();
/** Undirected neighbour lists from the message edges. */
export function neighboursOf(x: ModelInput): number[][] {
  let a = nbrCache.get(x);
  if (a) return a;
  const sets = Array.from({ length: x.n }, () => new Set<number>());
  for (let e = 0; e < x.src.length; e++) {
    const s = x.src[e];
    const t = x.dst[e];
    if (s === t || s < 0 || t < 0) continue;
    sets[s].add(t);
    sets[t].add(s);
  }
  a = sets.map((s) => [...s]);
  nbrCache.set(x, a);
  return a;
}

/**
 * Credit for one row of a head (the row as runHead saw it; `item` = the item index when the head has items).
 * `top` caps each list (default 5).
 */
export function explainRow(w: Weights, s: HeadSpec, c: HeadCtx, row: HeadRow, item: number | null, o: { top?: number; eps?: number } = {}): Credit {
  const top = o.top ?? 5;
  const eps = o.eps ?? 1e-3;
  const d = w.header.cfg.d;
  const m = mlp(w, s.mlp);
  const perItem = itemIsInput(s);
  const r: HeadRow = perItem && item != null ? { ...row, item } : row;
  const { X: X0, inn } = headInputs(w, s, c, [r]);
  const k = defaultOutputs(s).length;
  const oi = !perItem && s.items?.length && item != null ? item * k : 0;
  // Row 0: the input as is; row 1 + j: input j nudged by eps.
  const B = new Float32Array((inn + 1) * inn);
  for (let j = 0; j <= inn; j++) B.set(X0.subarray(0, inn), j * inn);
  for (let j = 0; j < inn; j++) B[(j + 1) * inn + j] += eps;
  const Y = runMlp(m, B, inn + 1);
  const y0 = Y[oi];
  const g = new Float32Array(inn);
  for (let j = 0; j < inn; j++) g[j] = (Y[(j + 1) * m.out + oi] - y0) / eps;

  const facts: Credit['facts'] = [];
  const nodeW = new Map<number, number>();
  const add = (i: number, v: number) => nodeW.set(i, (nodeW.get(i) ?? 0) + v);
  const H = c.H;
  const dotH = (off: number, j: number) => {
    let t = 0;
    for (let q = 0; q < d; q++) t += g[off + q] * H[j * d + q];
    return t;
  };
  const nb = neighboursOf(c.x);
  const viaNeighbours = (off: number, node: number | undefined) => {
    if (node == null || node < 0) return;
    const ns = nb[node] ?? [];
    for (const j of ns) add(j, dotH(off, j) / ns.length);
  };
  let off = 0;
  for (const part of s.input) {
    const size = partSize(part, w, s, c.x);
    switch (part) {
      case 'facts':
        for (let q = 0; q < size; q++) {
          const v = g[off + q] * X0[off + q];
          if (v > 0) facts.push({ name: s.facts?.[q] ?? String(q), index: q, w: v });
        }
        break;
      case 'pool':
        for (let j = 0; j < c.x.n; j++) add(j, dotH(off, j) / Math.max(1, c.x.n));
        break;
      case 'person':
        viaNeighbours(off, c.person);
        break;
      case 'h':
      case 'h_a':
        viaNeighbours(off, r.a ?? r.node);
        break;
      case 'h_b':
        viaNeighbours(off, r.b);
        break;
      default:
        break;
    }
    off += size;
  }
  const skip = new Set([c.person, r.node, r.a, r.b].filter((v): v is number => v != null && v >= 0));
  const nodes = [...nodeW]
    .filter(([i, v]) => v > 0 && !skip.has(i))
    .map(([i, v]) => ({ i, w: v }))
    .sort((a, b) => b.w - a.w)
    .slice(0, top);
  facts.sort((a, b) => b.w - a.w);
  return { facts: facts.slice(0, top), nodes };
}
