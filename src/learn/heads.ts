/**
 * @pocket-graph/learn: head evaluators over node vectors (gnn-build-50.md §4a, §4b).
 *
 * Graph heads (found by tensor name):
 *   link(a,b,r) = sigmoid(sum(h_a * link_diag[r] * h_b) + link_mlp([facts, onehot(r)]) + link_bias[r])
 *   same(a,b)   = sigmoid(same_mlp([|h_a - h_b|, h_a * h_b, facts]))
 *   odd(edge)   = 1 - link(edge) on vectors computed with every why-link left out
 *   rerank      = rr_mlp([rr_node(h) . (q @ vproj[e]), fusion, words, vector, hops, recency])
 *
 * Declared heads (header.heads[], HeadSpec): an MLP over a declared input, read by type:
 *   binary      p = sigmoid(a * logit + b)                        (per item when `items`)
 *   ranking     a score per item (sigmoid of the logit), best first
 *   regression  value * std + mean, with an interval from log_std (z * std) or q_lo / q_hi
 *   pairwise    binary over (a, b) pairs of the declared kinds
 */
import { dot, mlpOf, runMlp, sigmoid, type Mlp } from './tensor';
import type { ModelInput } from './features';
import type { Calib, HeadSpec, InputPart, OutputSpec, Weights } from './types';
import { tensor } from './weights';

const mlpCache = new WeakMap<Weights, Map<string, Mlp>>();
export function mlp(w: Weights, prefix: string): Mlp {
  let m = mlpCache.get(w);
  if (!m) mlpCache.set(w, (m = new Map()));
  let x = m.get(prefix);
  if (!x) m.set(prefix, (x = mlpOf(w, prefix)));
  return x;
}

// ---------- graph heads ----------

/** Link logits for pairs. `r` indexes header.vocab.link_rels. */
export function linkLogits(w: Weights, H: Float32Array, pairs: { a: number; b: number; r: number; facts: number[] }[]): Float32Array {
  const d = w.header.cfg.d;
  const diag = tensor(w, 'link_diag').data;
  const bias = tensor(w, 'link_bias').data;
  const L = tensor(w, 'link_diag').shape[0];
  const m = mlp(w, 'link_mlp');
  const F = m.inn - L;
  const X = new Float32Array(pairs.length * m.inn);
  pairs.forEach((p, i) => {
    for (let k = 0; k < F; k++) X[i * m.inn + k] = p.facts[k] ?? 0;
    X[i * m.inn + F + p.r] = 1;
  });
  const y = runMlp(m, X, pairs.length);
  const out = new Float32Array(pairs.length);
  pairs.forEach((p, i) => {
    let s = 0;
    for (let k = 0; k < d; k++) s += H[p.a * d + k] * diag[p.r * d + k] * H[p.b * d + k];
    out[i] = s + y[i] + bias[p.r];
  });
  return out;
}

export function sameLogits(w: Weights, H: Float32Array, pairs: { a: number; b: number; facts: number[] }[]): Float32Array {
  const d = w.header.cfg.d;
  const m = mlp(w, 'same_mlp');
  const X = new Float32Array(pairs.length * m.inn);
  pairs.forEach((p, i) => {
    const o = i * m.inn;
    for (let k = 0; k < d; k++) {
      const x = H[p.a * d + k];
      const z = H[p.b * d + k];
      X[o + k] = Math.abs(x - z);
      X[o + d + k] = x * z;
    }
    for (let k = 0; k < m.inn - 2 * d; k++) X[o + 2 * d + k] = p.facts[k] ?? 0;
  });
  return runMlp(m, X, pairs.length);
}

/** Question vector projected like a node name (q @ vproj[embedder]). */
export function projectQuestion(w: Weights, q: Float32Array, embedder: number): Float32Array | null {
  const v = w.t.get('vproj');
  if (!v || q.length !== v.shape[1]) return null;
  const [, vin, vout] = v.shape;
  const out = new Float32Array(vout);
  for (let k = 0; k < vin; k++) for (let j = 0; j < vout; j++) out[j] += q[k] * v.data[embedder * vin * vout + k * vout + j];
  return out;
}

/** Re-rank scores; `extra` rows are [fusion, words, vector, hops, recency]. */
export function rerankScores(w: Weights, H: Float32Array, q64: Float32Array | null, ids: number[], extra: number[][]): Float32Array {
  const d = w.header.cfg.d;
  const rn = tensor(w, 'rr_node.weight');
  const rb = tensor(w, 'rr_node.bias').data;
  const k = rn.shape[0];
  const m = mlp(w, 'rr_mlp');
  const X = new Float32Array(ids.length * m.inn);
  ids.forEach((n, i) => {
    let s = 0;
    if (q64 && n >= 0)
      for (let o = 0; o < k; o++) {
        let z = rb[o];
        for (let j = 0; j < d; j++) z += H[n * d + j] * rn.data[o * d + j];
        s += z * q64[o];
      }
    X[i * m.inn] = s;
    for (let j = 0; j < m.inn - 1; j++) X[i * m.inn + 1 + j] = extra[i]?.[j] ?? 0;
  });
  return runMlp(m, X, ids.length);
}

// ---------- declared heads ----------

/** One evaluation row of a declared head: the node, the pair, the item, extra facts. */
export type HeadRow = { node?: number; a?: number; b?: number; item?: number; facts?: number[] };
export type HeadOut = { row: HeadRow; item: string | null; values: Record<string, number> };

/** What a head's input needs besides the rows. */
export type HeadCtx = { x: ModelInput; H: Float32Array; person: number; pool: Float32Array };

export function poolOf(H: Float32Array, n: number, d: number): Float32Array {
  const p = new Float32Array(d);
  if (!n) return p;
  for (let i = 0; i < n; i++) for (let k = 0; k < d; k++) p[k] += H[i * d + k];
  for (let k = 0; k < d; k++) p[k] /= n;
  return p;
}

export const defaultOutputs = (s: HeadSpec): OutputSpec[] => s.outputs ?? (s.type === 'regression' ? [{ name: 'value', kind: 'value' }] : [{ name: 'p', kind: 'logit' }]);

export function partSize(part: InputPart, w: Weights, s: HeadSpec, x: ModelInput): number {
  const d = w.header.cfg.d;
  switch (part) {
    case 'person':
    case 'pool':
    case 'h':
    case 'h_a':
    case 'h_b':
    case 'abs_diff':
    case 'prod':
      return d;
    case 'feat':
      return x.nFeat;
    case 'item':
      return s.item_emb ? tensor(w, s.item_emb).shape[1] : 0;
    case 'item_onehot':
      return s.items?.length ?? 0;
    case 'facts':
      return s.facts?.length ?? 0;
  }
}

/** True when the head takes the item as an input (one evaluation per item); else items are output columns. */
export const itemIsInput = (s: HeadSpec): boolean => !!(s.items?.length && (s.item_emb || s.input.includes('item_onehot')));

/** The head's input matrix: one row of `inn` numbers per (expanded) row. Shared by runHead and explain.ts. */
export function headInputs(w: Weights, s: HeadSpec, c: HeadCtx, rows: HeadRow[]): { X: Float32Array; inn: number; expanded: HeadRow[] } {
  const d = w.header.cfg.d;
  const m = mlp(w, s.mlp);
  const perItem = !!(s.items?.length && (s.item_emb || s.input.includes('item_onehot')));
  // A row that names its item keeps it (its facts are about that item); a row without one runs for every item.
  const expanded: HeadRow[] = perItem ? rows.flatMap((r) => (r.item != null && r.item >= 0 ? [r] : s.items!.map((_, i) => ({ ...r, item: i })))) : rows;
  const emb = s.item_emb ? tensor(w, s.item_emb) : null;
  const inn = s.input.reduce((a, p) => a + partSize(p, w, s, c.x), 0);
  if (inn !== m.inn) throw new Error(`pgw: head ${s.name} input is ${inn} numbers, its first layer takes ${m.inn}`);
  const X = new Float32Array(expanded.length * inn);
  const H = c.H;
  expanded.forEach((r, i) => {
    let o = i * inn;
    const vec = (n: number | undefined) => (n == null || n < 0 ? null : H.subarray(n * d, n * d + d));
    for (const part of s.input) {
      const size = partSize(part, w, s, c.x);
      const a = vec(r.a ?? r.node);
      const b = vec(r.b);
      switch (part) {
        case 'person': {
          const p = vec(c.person);
          if (p) X.set(p, o);
          break;
        }
        case 'pool':
          X.set(c.pool, o);
          break;
        case 'h':
        case 'h_a':
          if (a) X.set(a, o);
          break;
        case 'h_b':
          if (b) X.set(b, o);
          break;
        case 'abs_diff':
          if (a && b) for (let k = 0; k < d; k++) X[o + k] = Math.abs(a[k] - b[k]);
          break;
        case 'prod':
          if (a && b) for (let k = 0; k < d; k++) X[o + k] = a[k] * b[k];
          break;
        case 'feat': {
          const n = r.node ?? r.a;
          if (n != null && n >= 0) X.set(c.x.feat.subarray(n * c.x.nFeat, (n + 1) * c.x.nFeat), o);
          break;
        }
        case 'item':
          if (emb && r.item != null) X.set(emb.data.subarray(r.item * size, (r.item + 1) * size), o);
          break;
        case 'item_onehot':
          if (r.item != null) X[o + r.item] = 1;
          break;
        case 'facts':
          for (let k = 0; k < size; k++) X[o + k] = r.facts?.[k] ?? 0;
          break;
      }
      o += size;
    }
  });
  return { X, inn, expanded };
}

/** Raw head outputs (before calibration and scaling): one row of numbers per (row, item). */
export function runHead(w: Weights, s: HeadSpec, c: HeadCtx, rows: HeadRow[]): { row: HeadRow; item: number | null; raw: Float32Array }[] {
  const m = mlp(w, s.mlp);
  const outs = defaultOutputs(s);
  const perItem = itemIsInput(s);
  const { X, expanded } = headInputs(w, s, c, rows);
  const Y = runMlp(m, X, expanded.length);
  const per = m.out;
  const out: { row: HeadRow; item: number | null; raw: Float32Array }[] = [];
  if (perItem || !s.items?.length) {
    expanded.forEach((r, i) => out.push({ row: r, item: perItem ? r.item! : null, raw: Y.subarray(i * per, i * per + per) }));
  } else {
    // No item input: the MLP outputs n_items * len(outputs) numbers (item-major).
    const k = outs.length;
    if (per !== s.items.length * k) throw new Error(`pgw: head ${s.name} gives ${per} numbers, expected ${s.items.length} items x ${k}`);
    expanded.forEach((r, i) => s.items!.forEach((_, it) => out.push({ row: r, item: it, raw: Y.subarray(i * per + it * k, i * per + it * k + k) })));
  }
  return out;
}

const pick = <T,>(v: T | Record<string, T> | undefined, item: string | null, isT: (x: unknown) => x is T): T | undefined => {
  if (v == null) return undefined;
  if (isT(v)) return v;
  return item != null ? (v as Record<string, T>)[item] : undefined;
};
const isCalib = (x: unknown): x is Calib => !!x && typeof x === 'object' && typeof (x as Calib).a === 'number' && typeof (x as Calib).b === 'number';
const isNum = (x: unknown): x is number => typeof x === 'number';

/** Interpret raw outputs: probabilities, values (de-normalized) and intervals. */
export function readHead(s: HeadSpec, raw: { row: HeadRow; item: number | null; raw: Float32Array }[]): HeadOut[] {
  const outs = defaultOutputs(s);
  const z = s.z ?? 1.2816;
  return raw.map(({ row, item, raw: r }) => {
    const name = item != null ? (s.items?.[item] ?? String(item)) : null;
    const values: Record<string, number> = {};
    const cal = pick(s.calibration, name, isCalib) ?? { a: 1, b: 0 };
    const sc = (o: OutputSpec): [number, number] => o.scale ?? (name != null ? s.scale?.[name] : undefined) ?? [0, 1];
    let mean: number | null = null;
    let std: number | null = null;
    outs.forEach((o, k) => {
      const v = r[k];
      if (o.kind === 'logit') {
        values[o.name] = sigmoid(cal.a * v + cal.b);
        values[`${o.name}_logit`] = v;
      } else if (o.kind === 'value') {
        const [m, sd] = sc(o);
        values[o.name] = v * sd + m;
        if (mean == null) mean = values[o.name];
      } else if (o.kind === 'log_std') {
        const [, sd] = sc(o);
        std = Math.exp(v) * sd;
        values[o.name] = std;
      } else {
        const [m, sd] = sc(o);
        values[o.name] = v * sd + m;
      }
    });
    if (mean != null && std != null && !('lo' in values)) {
      values.lo = (mean as number) - z * (std as number);
      values.hi = (mean as number) + z * (std as number);
    }
    for (const o of outs) {
      if (o.kind === 'q_lo') values.lo = values[o.name];
      if (o.kind === 'q_hi') values.hi = values[o.name];
    }
    return { row, item: name, values };
  });
}

/**
 * The threshold a declared head sets for an item (or overall). Safety: null (for the head, or for the item) means
 * NEVER SHOW (Infinity), as does an item missing from a per-item map. `dflt` applies only when the head sets none.
 */
export function headThreshold(s: HeadSpec, item: string | null, dflt: number): number {
  const t = s.thresholds;
  if (t === undefined) return dflt;
  if (t === null) return Infinity;
  if (isNum(t)) return t;
  const m = t as Record<string, number | null>;
  const v = item != null && item in m ? m[item] : '*' in m ? m['*'] : undefined;
  return isNum(v) ? v : Infinity;
}

export { dot };
