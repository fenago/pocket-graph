/**
 * @pocket-graph/learn: the forward pass (gnn-build-50.md §4b; the header's `recipe`, export.py RECIPE).
 *
 *   x = [kind_emb[kind] (16), code[hk] (16, v2 cfg.code_hash only), feat (nFeat), name_vec @ vproj[embedder] (64, zeros if none)] -> inp -> h (d)
 *   edges both ways: (src->dst, rel) and (dst->src, rel + N_REL); deg_inv = 1 / count(dst, rel')
 *   per layer: M[n,b,:] = sum_{e: dst_e = n} coef[rel'_e, b] * deg_inv[e] * h[src_e]
 *              agg = sum_b M[:,b,:] @ basis[b];  h = layer_norm(h + relu(self_w(h) + agg))   (eps 1e-5)
 *   v2 cfg.edge_time: the message is h[src_e] + time_l(tf_e) (Linear 5 -> d per layer); reverse edges negate t:order
 *
 * The same sums, ordered for a phone (Hermes has no JIT, so every multiply counts):
 *   agg[n] = sum_r mean_{e in (n, r)} h[src_e] @ W_r   with W_r = sum_b coef[r, b] * basis[b], made once per relation.
 *   For one relation the matrix runs once per distinct source or once per distinct target, whichever is fewer (one
 *   person linked to 1,800 records is one matrix product, not 1,800).
 *
 * After a change (`updateEncode`): z = self_w(h) + agg is linear in h, so it is corrected by what changed instead of
 * being summed again: W_r @ (new - old) for the changed links and the changed neighbors only. `p` holds the values z
 * was computed from; a value that moved less than TOL waits there, so small differences never pile up over many edits.
 */
import type { ModelInput } from './features';
import type { Weights } from './types';
import { mat, matAdd, type Mat } from './tensor';
import { tensor } from './weights';

/** A neighbor's vector is passed on when any number in it moved more than this. */
const TOL = 1e-6;
/** Matrix products between two looks at the clock. */
const CLOCK_EVERY = 8;

// ---------- kernels ----------

/** y[yo..] += c * x[xo..], d numbers. */
function axpy(c: number, x: Float32Array | Float64Array, xo: number, y: Float64Array, yo: number, d: number): void {
  let k = 0;
  for (; k + 4 <= d; k += 4) {
    const i = xo + k;
    const j = yo + k;
    y[j] += c * x[i];
    y[j + 1] += c * x[i + 1];
    y[j + 2] += c * x[i + 2];
    y[j + 3] += c * x[i + 3];
  }
  for (; k < d; k++) y[yo + k] += c * x[xo + k];
}

/** y += c * (the sum of rows list[from..to] of x), eight rows at a time. */
function sumRows(c: number, x: Float32Array, list: Int32Array, from: number, to: number, y: Float64Array, d: number): void {
  let i = from;
  for (; i + 8 <= to; i += 8) {
    const a = list[i] * d, b = list[i + 1] * d, e = list[i + 2] * d, f = list[i + 3] * d, g = list[i + 4] * d, h = list[i + 5] * d, j = list[i + 6] * d, m = list[i + 7] * d;
    for (let k = 0; k < d; k++) y[k] += c * (x[a + k] + x[b + k] + x[e + k] + x[f + k] + x[g + k] + x[h + k] + x[j + k] + x[m + k]);
  }
  for (; i < to; i++) axpy(c, x, list[i] * d, y, 0, d);
}

/** Scratch for `finishRow`: a plain array, which Hermes reads and writes fastest. Never held across an await. */
const tmpRow: number[] = [];
/** out[o..] = layer_norm(h[o..] + relu(z[o..])). */
function finishRow(h: Float32Array, z: Float64Array, out: Float32Array, o: number, d: number, g: Float32Array, b: Float32Array): void {
  const tmp = tmpRow;
  let m = 0;
  for (let k = 0; k < d; k++) {
    const q = z[o + k];
    const v = q > 0 ? h[o + k] + q : h[o + k];
    tmp[k] = v;
    m += v;
  }
  m /= d;
  let s = 0;
  for (let k = 0; k < d; k++) {
    const v = tmp[k] - m;
    tmp[k] = v;
    s += v * v;
  }
  s = 1 / Math.sqrt(s / d + 1e-5);
  for (let k = 0; k < d; k++) out[o + k] = tmp[k] * s * g[k] + b[k];
}

// ---------- weights, prepared once per model ----------

type RelW = { W: Mat; /** W_r @ time.bias and W_r @ time.weight [5][d], v2 only */ tc: Float64Array | null; tm: Float64Array | null };
type LayerW = { self: Mat; sb: Float32Array; ng: Float32Array; nb: Float32Array; rel: (RelW | undefined)[] };
type Prep = { layers: LayerW[]; kind: Map<number, Float64Array>; cols: Float32Array; code: Float32Array | null; vec: Map<number, Mat> };

const prepped = new WeakMap<Weights, Prep>();

function prep(w: Weights): Prep {
  let p = prepped.get(w);
  if (p) return p;
  const d = w.header.cfg.d;
  const layers: LayerW[] = [];
  for (let l = 0; l < w.header.cfg.layers; l++) {
    const sw = tensor(w, `layers.${l}.self_w.weight`).data;
    layers.push({
      self: mat((o, i) => sw[o * d + i], d, d),
      sb: tensor(w, `layers.${l}.self_w.bias`).data,
      ng: tensor(w, `layers.${l}.norm.weight`).data,
      nb: tensor(w, `layers.${l}.norm.bias`).data,
      rel: new Array(2 * w.header.vocab.n_rel),
    });
  }
  // the input projection by column: most features are zero, and a zero column costs nothing
  const inp = tensor(w, 'inp.weight');
  const inW = inp.shape[1];
  const cols = new Float32Array(inW * d);
  for (let i = 0; i < inW; i++) for (let o = 0; o < d; o++) cols[i * d + o] = inp.data[o * inW + i];
  p = { layers, kind: new Map(), cols, code: w.header.cfg.code_hash ? (w.t.get('code.weight')?.data ?? null) : null, vec: new Map() };
  prepped.set(w, p);
  return p;
}

function relWeights(w: Weights, L: LayerW, l: number, r: number): RelW {
  const had = L.rel[r];
  if (had) return had;
  const d = w.header.cfg.d;
  const B = w.header.cfg.bases;
  const coef = tensor(w, `layers.${l}.coef`).data;
  const basis = tensor(w, `layers.${l}.basis`).data;
  const sum = new Float64Array(d * d); // [in][out], as basis
  for (let b = 0; b < B; b++) axpy(coef[r * B + b], basis, b * d * d, sum, 0, d * d);
  const W = mat((o, i) => sum[i * d + o], d, d);
  let tc: Float64Array | null = null;
  let tm: Float64Array | null = null;
  const tw = w.header.cfg.edge_time ? w.t.get(`layers.${l}.time.weight`) : undefined;
  if (tw) {
    const nt = tw.shape[1];
    const tb = w.t.get(`layers.${l}.time.bias`)?.data;
    tc = new Float64Array(d);
    if (tb) matAdd(W, tb, 0, tc, 0, d, d);
    tm = new Float64Array(nt * d);
    const col = new Float64Array(d);
    for (let q = 0; q < nt; q++) {
      for (let o = 0; o < d; o++) col[o] = tw.data[o * nt + q];
      matAdd(W, col, 0, tm, q * d, d, d);
    }
  }
  return (L.rel[r] = { W, tc, tm });
}

// ---------- the message edges, grouped ----------

/**
 * Both-direction message edges grouped by (rel, dst), as typed arrays. Pair p is one (dst, rel) mean: its sources are
 * src[start[p] .. start[p + 1]]. Pairs of relation r are relPair[r] .. relPair[r + 1]. The pairs of the opposite
 * direction of r list the same edges by source.
 */
export type MsgEdges = { nRel: number; relPair: Int32Array; pairDst: Int32Array; start: Int32Array; src: Int32Array; edge: Int32Array };

export function msgEdges(x: ModelInput, nRel: number): MsgEdges {
  const E = x.src.length;
  const R = 2 * nRel;
  // stable counting sort by dst, then by rel. Message m < E is edge m as stored; m >= E is edge m - E reversed.
  const byDst = new Int32Array(2 * E);
  const cd = new Int32Array(x.n + 1);
  for (let e = 0; e < E; e++) {
    cd[x.dst[e] + 1]++;
    cd[x.src[e] + 1]++;
  }
  for (let i = 0; i < x.n; i++) cd[i + 1] += cd[i];
  for (let e = 0; e < E; e++) byDst[cd[x.dst[e]]++] = e;
  for (let e = 0; e < E; e++) byDst[cd[x.src[e]]++] = e + E;
  const cr = new Int32Array(R + 1);
  for (let e = 0; e < E; e++) {
    cr[x.rel[e] + 1]++;
    cr[x.rel[e] + nRel + 1]++;
  }
  for (let r = 0; r < R; r++) cr[r + 1] += cr[r];
  const edge = new Int32Array(2 * E);
  for (let i = 0; i < 2 * E; i++) {
    const m = byDst[i];
    edge[cr[m < E ? x.rel[m] : x.rel[m - E] + nRel]++] = m;
  }
  const src = new Int32Array(2 * E);
  const pairDst = new Int32Array(2 * E);
  const start = new Int32Array(2 * E + 1);
  const relPair = new Int32Array(R + 1);
  let P = 0;
  let lastR = -1;
  let lastD = -1;
  for (let i = 0; i < 2 * E; i++) {
    const m = edge[i];
    const fwd = m < E;
    const e = fwd ? m : m - E;
    const r = fwd ? x.rel[e] : x.rel[e] + nRel;
    const t = fwd ? x.dst[e] : x.src[e];
    src[i] = fwd ? x.src[e] : x.dst[e];
    if (r !== lastR || t !== lastD) {
      while (lastR < r) relPair[++lastR] = P;
      lastD = t;
      pairDst[P] = t;
      start[P++] = i;
    }
  }
  while (lastR < R) relPair[++lastR] = P;
  start[P] = 2 * E;
  return { nRel, relPair, pairDst: pairDst.slice(0, P), start: start.slice(0, P + 1), src, edge };
}

const twin = (r: number, nRel: number) => (r < nRel ? r + nRel : r - nRel);

/** q += sign * the mean time numbers of pair p (reverse messages negate t:order). */
function timeMean(x: ModelInput, me: MsgEdges, p: number, sign: number, q: Float64Array): void {
  const E = x.src.length;
  const nt = q.length;
  const c = sign / (me.start[p + 1] - me.start[p]);
  for (let i = me.start[p]; i < me.start[p + 1]; i++) {
    const m = me.edge[i];
    const o = (m < E ? m : m - E) * nt;
    for (let k = 0; k < nt; k++) q[k] += k === 2 && m >= E ? -c * x.tf![o + k] : c * x.tf![o + k];
  }
}

// ---------- the pass ----------

/** Everything a later change needs: h[0..L] node vectors per layer, z[l] before the activation, p[l] the values z[l] read. */
export type EncState = { x: ModelInput; me: MsgEdges; h: Float32Array[]; z: Float64Array[]; p: Float32Array[] };
export type EncodeOpts = {
  /** Give the thread back (the app's frame tick); called when `sliceMs` of work has passed. */
  tick?: () => Promise<void>;
  sliceMs?: number;
  me?: MsgEdges;
};

class Pacer {
  private last = Date.now();
  private n = 0;
  constructor(private o: EncodeOpts) {}
  /** True when it is time to `await rest()`. Cheap enough for inner loops. */
  due(): boolean {
    if (!this.o.tick || ++this.n < CLOCK_EVERY) return false;
    this.n = 0;
    return Date.now() - this.last >= (this.o.sliceMs ?? 5);
  }
  async rest(): Promise<void> {
    await this.o.tick!();
    this.last = Date.now();
  }
}

/** Layer-0 vector of node i. */
function inputRow(x: ModelInput, w: Weights, P: Prep, i: number, out: Float32Array, tmp: Float64Array): void {
  const d = w.header.cfg.d;
  const ke = tensor(w, 'kind.weight');
  const K = ke.shape[1];
  const kid = Math.min(x.kind[i], ke.shape[0] - 1);
  let base = P.kind.get(kid);
  if (!base) {
    base = new Float64Array(d);
    const b = tensor(w, 'inp.bias').data;
    for (let k = 0; k < d; k++) base[k] = b[k];
    for (let k = 0; k < K; k++) axpy(ke.data[kid * K + k], P.cols, k * d, base, 0, d);
    P.kind.set(kid, base);
  }
  tmp.set(base);
  let col = K;
  if (P.code) {
    // v2: the code-hash embedding sits between the kind embedding and the features (absent in older files)
    const ct = tensor(w, 'code.weight').shape;
    if (x.hk) {
      const b = Math.min(x.hk[i], ct[0] - 1) * ct[1];
      for (let k = 0; k < ct[1]; k++) axpy(P.code[b + k], P.cols, (col + k) * d, tmp, 0, d);
    }
    col += ct[1];
  }
  for (let k = 0; k < x.nFeat; k++) {
    const v = x.feat[i * x.nFeat + k];
    if (v) axpy(v, P.cols, (col + k) * d, tmp, 0, d);
  }
  col += x.nFeat;
  const vp = w.t.get('vproj');
  if (x.vec && vp && vp.shape[1] === x.vecDim) {
    const [, vin, vout] = vp.shape;
    let V = P.vec.get(x.embedder);
    if (!V) {
      // inp @ vproj in one matrix, made once per embedder
      const M = new Float64Array(vin * d);
      const at = x.embedder * vin * vout;
      for (let a = 0; a < vin; a++) for (let j = 0; j < vout; j++) axpy(vp.data[at + a * vout + j], P.cols, (col + j) * d, M, a * d, d);
      V = mat((o, a) => M[a * d + o], d, vin);
      P.vec.set(x.embedder, V);
    }
    let any = false;
    for (let k = i * vin; k < (i + 1) * vin && !any; k++) any = x.vec[k] !== 0;
    if (any) matAdd(V, x.vec, i * vin, tmp, 0, d, vin);
  }
  for (let k = 0; k < d; k++) out[i * d + k] = tmp[k];
}

/** A full pass, keeping what `updateEncode` needs. */
export async function encodeAll(x: ModelInput, w: Weights, o: EncodeOpts = {}): Promise<EncState> {
  const { d, layers: L } = w.header.cfg;
  const N = x.n;
  const P = prep(w);
  const me = o.me ?? msgEdges(x, w.header.vocab.n_rel);
  const pace = new Pacer(o);
  const tmp = new Float64Array(d);
  const inv = new Float64Array(N);
  const h0 = new Float32Array(N * d);
  for (let i = 0; i < N; i++) {
    inputRow(x, w, P, i, h0, tmp);
    if (pace.due()) await pace.rest();
  }
  const st: EncState = { x, me, h: [h0], z: [], p: [] };
  for (let l = 0; l < L; l++) {
    const W = P.layers[l];
    const h = st.h[l];
    const z = new Float64Array(N * d);
    for (let i = 0; i < N; i++) {
      for (let k = 0; k < d; k++) z[i * d + k] = W.sb[k];
      matAdd(W.self, h, i * d, z, i * d, d, d);
      if (pace.due()) await pace.rest();
    }
    for (let r = 0; r < 2 * me.nRel; r++) {
      const p0 = me.relPair[r];
      const p1 = me.relPair[r + 1];
      if (p0 === p1) continue;
      const RW = relWeights(w, W, l, r);
      const t = twin(r, me.nRel);
      const t0 = me.relPair[t];
      const t1 = me.relPair[t + 1];
      if (t1 - t0 < p1 - p0) {
        // fewer sources than targets: one product per source
        for (let p = p0; p < p1; p++) inv[me.pairDst[p]] = 1 / (me.start[p + 1] - me.start[p]);
        for (let q = t0; q < t1; q++) {
          tmp.fill(0);
          matAdd(RW.W, h, me.pairDst[q] * d, tmp, 0, d, d);
          for (let i = me.start[q]; i < me.start[q + 1]; i++) axpy(inv[me.src[i]], tmp, 0, z, me.src[i] * d, d);
          if (pace.due()) await pace.rest();
        }
      } else
        for (let p = p0; p < p1; p++) {
          const a = me.start[p];
          const b = me.start[p + 1];
          if (b - a === 1) matAdd(RW.W, h, me.src[a] * d, z, me.pairDst[p] * d, d, d);
          else {
            tmp.fill(0);
            sumRows(1 / (b - a), h, me.src, a, b, tmp, d);
            matAdd(RW.W, tmp, 0, z, me.pairDst[p] * d, d, d);
          }
          if (pace.due()) await pace.rest();
        }
      if (RW.tc && RW.tm && x.tf) {
        const q = new Float64Array(RW.tm.length / d);
        for (let p = p0; p < p1; p++) {
          q.fill(0);
          timeMean(x, me, p, 1, q);
          const zo = me.pairDst[p] * d;
          axpy(1, RW.tc, 0, z, zo, d);
          for (let k = 0; k < q.length; k++) if (q[k]) axpy(q[k], RW.tm, k * d, z, zo, d);
          if (pace.due()) await pace.rest();
        }
      }
    }
    const next = new Float32Array(N * d);
    for (let i = 0; i < N; i++) {
      finishRow(h, z, next, i * d, d, W.ng, W.nb);
      if (pace.due()) await pace.rest();
    }
    st.z.push(z);
    st.p.push(h.slice());
    st.h.push(next);
  }
  return st;
}

/** Node vectors [n, d] for one input. */
export async function encode(x: ModelInput, w: Weights, o: EncodeOpts = {}): Promise<Float32Array> {
  return lastLayer(await encodeAll(x, w, o));
}
export const lastLayer = (s: EncState): Float32Array => s.h[s.h.length - 1];

/** Rows of `a` (old node order) in the new order; `to[i]` is node i's old row or -1. Copies runs, not single rows. */
function carry<T extends Float32Array | Float64Array>(a: T, out: T, to: Int32Array, d: number): T {
  for (let i = 0; i < to.length; ) {
    const s = to[i];
    let j = i + 1;
    if (s >= 0) {
      while (j < to.length && to[j] === s + (j - i)) j++;
      out.set(a.subarray(s * d, (s + j - i) * d) as never, i * d);
    }
    i = j;
  }
  return out;
}

/**
 * The state after the graph changed from `old` to `x`: the same numbers as a full pass (selftest: within 1e-5), but
 * only the changed points, their links and what those reach are computed. `rows` = points whose final vector moved.
 * `old` is left as it was, so readers of the old vectors are never disturbed.
 */
export async function updateEncode(old: EncState, x: ModelInput, w: Weights, o: EncodeOpts = {}): Promise<{ state: EncState; rows: number[] }> {
  const { d, layers: L } = w.header.cfg;
  const N = x.n;
  const P = prep(w);
  const me = o.me ?? msgEdges(x, w.header.vocab.n_rel);
  const ox = old.x;
  const om = old.me;
  const pace = new Pacer(o);
  const tmp = new Float64Array(d);
  const to = new Int32Array(N);
  for (let i = 0; i < N; i++) to[i] = x.ids[i] === ox.ids[i] ? i : (ox.idx.get(x.ids[i]) ?? -1);

  // layer 0: points whose own input numbers differ
  const h0 = carry(old.h[0], new Float32Array(N * d), to, d);
  let moved = new Uint8Array(N); // this layer's vector differs from the old one
  const F = x.nFeat;
  const V = x.vecDim;
  for (let i = 0; i < N; i++) {
    const s = to[i];
    let same = s >= 0 && x.kind[i] === ox.kind[s] && x.embedder === ox.embedder && (x.hk?.[i] ?? 0) === (ox.hk?.[s] ?? 0) && !x.vec === !ox.vec;
    for (let k = 0; same && k < F; k++) same = x.feat[i * F + k] === ox.feat[s * F + k];
    if (x.vec && ox.vec) for (let k = 0; same && k < V; k++) same = x.vec[i * V + k] === ox.vec[s * V + k];
    if (!same) {
      inputRow(x, w, P, i, h0, tmp);
      moved[i] = 1;
      if (pace.due()) await pace.rest();
    }
  }

  // (dst, rel) means whose list of links differs: [new pair or -1, old pair or -1, dst, rel]
  const dirty: number[] = [];
  const dirtyPair = new Uint8Array(me.pairDst.length);
  const oldAt = new Int32Array(ox.n).fill(-1);
  const gone = new Int32Array(ox.n).fill(-1); // old row -> new row
  for (let i = 0; i < N; i++) if (to[i] >= 0) gone[to[i]] = i;
  const nt = x.tf ? x.tf.length / Math.max(1, x.src.length) : 0;
  for (let r = 0; r < 2 * me.nRel; r++) {
    for (let p = om.relPair[r]; p < om.relPair[r + 1]; p++) oldAt[om.pairDst[p]] = p;
    for (let p = me.relPair[r]; p < me.relPair[r + 1]; p++) {
      const t = me.pairDst[p];
      const q = to[t] >= 0 ? oldAt[to[t]] : -1;
      const a = me.start[p];
      const n = me.start[p + 1] - a;
      let same = q >= 0 && om.start[q + 1] - om.start[q] === n;
      for (let i = 0; same && i < n; i++) {
        const b = om.start[q] + i;
        same = to[me.src[a + i]] === om.src[b];
        if (same && nt) {
          const e1 = (me.edge[a + i] % x.src.length) * nt;
          const e0 = (om.edge[b] % ox.src.length) * nt;
          for (let k = 0; same && k < nt; k++) same = x.tf![e1 + k] === ox.tf![e0 + k];
        }
      }
      if (q >= 0) oldAt[to[t]] = -1;
      if (!same) {
        dirty.push(p, q, t, r);
        dirtyPair[p] = 1;
      }
    }
    for (let p = om.relPair[r]; p < om.relPair[r + 1]; p++) {
      const t = om.pairDst[p];
      if (oldAt[t] >= 0 && gone[t] >= 0) dirty.push(-1, p, gone[t], r);
      oldAt[t] = -1;
    }
  }
  if (pace.due()) await pace.rest();

  const st: EncState = { x, me, h: [h0], z: [], p: [] };
  const inv = new Float64Array(N);
  const at = new Int32Array(N); // position of a changed point in `D`
  for (let l = 0; l < L; l++) {
    const W = P.layers[l];
    const h = st.h[l];
    const z = carry(old.z[l], new Float64Array(N * d), to, d);
    const pv = carry(old.p[l], new Float32Array(N * d), to, d);
    const touched = moved.slice();
    // the points to pass on, and how far each moved since z last read it
    const C: number[] = [];
    at.fill(-1);
    for (let i = 0; i < N; i++) {
      if (!moved[i]) continue;
      if (to[i] < 0) {
        for (let k = 0; k < d; k++) z[i * d + k] = W.sb[k];
        matAdd(W.self, h, i * d, z, i * d, d, d);
        pv.set(h.subarray(i * d, i * d + d), i * d);
        continue; // every link of a new point is in `dirty`
      }
      let far = false;
      for (let k = i * d; k < i * d + d && !far; k++) far = Math.abs(h[k] - pv[k]) > TOL;
      if (far) {
        at[i] = C.length;
        C.push(i);
      }
    }
    const D = new Float64Array(C.length * d);
    for (let c = 0; c < C.length; c++) {
      const io = C[c] * d;
      for (let k = 0; k < d; k++) {
        D[c * d + k] = h[io + k] - pv[io + k];
        pv[io + k] = h[io + k];
      }
      matAdd(W.self, D, c * d, z, io, d, d);
      if (pace.due()) await pace.rest();
    }
    // unchanged links from changed points
    if (C.length)
      for (let r = 0; r < 2 * me.nRel; r++) {
        const p0 = me.relPair[r];
        const p1 = me.relPair[r + 1];
        if (p0 === p1) continue;
        const t = twin(r, me.nRel);
        const srcs: number[] = [];
        for (let q = me.relPair[t]; q < me.relPair[t + 1]; q++) if (at[me.pairDst[q]] >= 0) srcs.push(q);
        if (!srcs.length) continue;
        const RW = relWeights(w, W, l, r);
        const hit: number[] = [];
        for (let p = p0; p < p1; p++) {
          const n = me.start[p + 1] - me.start[p];
          inv[me.pairDst[p]] = dirtyPair[p] ? 0 : 1 / n;
          if (dirtyPair[p]) continue;
          for (let i = me.start[p]; i < me.start[p + 1]; i++)
            if (at[me.src[i]] >= 0) {
              hit.push(p);
              break;
            }
        }
        if (srcs.length < hit.length) {
          for (const q of srcs) {
            tmp.fill(0);
            matAdd(RW.W, D, at[me.pairDst[q]] * d, tmp, 0, d, d);
            for (let i = me.start[q]; i < me.start[q + 1]; i++) {
              const n = me.src[i];
              if (!inv[n]) continue;
              axpy(inv[n], tmp, 0, z, n * d, d);
              touched[n] = 1;
            }
            if (pace.due()) await pace.rest();
          }
        } else
          for (const p of hit) {
            const n = me.pairDst[p];
            tmp.fill(0);
            for (let i = me.start[p]; i < me.start[p + 1]; i++) if (at[me.src[i]] >= 0) axpy(inv[n], D, at[me.src[i]] * d, tmp, 0, d);
            matAdd(RW.W, tmp, 0, z, n * d, d, d);
            touched[n] = 1;
            if (pace.due()) await pace.rest();
          }
      }
    // changed links: the new mean minus the old one
    const q5 = new Float64Array(nt);
    for (let c = 0; c < dirty.length; c += 4) {
      const p = dirty[c];
      const q = dirty[c + 1];
      const zo = dirty[c + 2] * d;
      const RW = relWeights(w, W, l, dirty[c + 3]);
      tmp.fill(0);
      if (p >= 0) sumRows(1 / (me.start[p + 1] - me.start[p]), pv, me.src, me.start[p], me.start[p + 1], tmp, d);
      if (q >= 0) sumRows(-1 / (om.start[q + 1] - om.start[q]), old.p[l], om.src, om.start[q], om.start[q + 1], tmp, d);
      matAdd(RW.W, tmp, 0, z, zo, d, d);
      if (RW.tc && RW.tm && nt) {
        q5.fill(0);
        if (p >= 0) timeMean(x, me, p, 1, q5);
        if (q >= 0) timeMean(ox, om, q, -1, q5);
        if (p < 0 || q < 0) axpy(p >= 0 ? 1 : -1, RW.tc, 0, z, zo, d);
        for (let k = 0; k < nt; k++) if (q5[k]) axpy(q5[k], RW.tm, k * d, z, zo, d);
      }
      touched[dirty[c + 2]] = 1;
      if (pace.due()) await pace.rest();
    }
    const next = carry(old.h[l + 1], new Float32Array(N * d), to, d);
    moved = new Uint8Array(N);
    for (let i = 0; i < N; i++)
      if (touched[i]) {
        finishRow(h, z, next, i * d, d, W.ng, W.nb);
        moved[i] = 1;
        if (pace.due()) await pace.rest();
      }
    st.z.push(z);
    st.p.push(pv);
    st.h.push(next);
  }
  const rows: number[] = [];
  for (let i = 0; i < N; i++) if (moved[i]) rows.push(i);
  return { state: st, rows };
}
