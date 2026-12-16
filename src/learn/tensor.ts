/**
 * @pocket-graph/learn: the few dense ops the model needs, on Float32Array, row-major:
 * clear and small, so the parity test can trust it. PyTorch conventions: Linear(x) = x @ W.T + b, W [out, in].
 */
import type { Weights } from './types';

export const sigmoid = (x: number) => (x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x)));
export const logit = (p: number) => {
  const q = Math.min(1 - 1e-7, Math.max(1e-7, p));
  return Math.log(q / (1 - q));
};

/**
 * A matrix as one plain array per input: W[in][out]. In Hermes a plain array reads faster than a typed one, and a
 * column of its own needs no index arithmetic (about 250M multiply-adds a second on an M-series Mac, against 100M for
 * the usual double loop over one Float32Array).
 */
export type Mat = number[][];
export const mat = (at: (o: number, i: number) => number, out: number, inn: number): Mat => Array.from({ length: inn }, (_, i) => Array.from({ length: out }, (_v, o) => at(o, i)));

/** y[yo..] += W x[xo..], 24 inputs at a time, then 8, then one. */
export function matAdd(W: Mat, x: Float32Array | Float64Array, xo: number, y: Float64Array, yo: number, out: number, inn: number): void {
  let i = 0;
  for (; i + 24 <= inn; i += 24) {
    const x0 = x[xo + i], x1 = x[xo + i + 1], x2 = x[xo + i + 2], x3 = x[xo + i + 3], x4 = x[xo + i + 4], x5 = x[xo + i + 5], x6 = x[xo + i + 6], x7 = x[xo + i + 7], x8 = x[xo + i + 8], x9 = x[xo + i + 9], x10 = x[xo + i + 10], x11 = x[xo + i + 11], x12 = x[xo + i + 12], x13 = x[xo + i + 13], x14 = x[xo + i + 14], x15 = x[xo + i + 15], x16 = x[xo + i + 16], x17 = x[xo + i + 17], x18 = x[xo + i + 18], x19 = x[xo + i + 19], x20 = x[xo + i + 20], x21 = x[xo + i + 21], x22 = x[xo + i + 22], x23 = x[xo + i + 23];
    const w0 = W[i], w1 = W[i + 1], w2 = W[i + 2], w3 = W[i + 3], w4 = W[i + 4], w5 = W[i + 5], w6 = W[i + 6], w7 = W[i + 7], w8 = W[i + 8], w9 = W[i + 9], w10 = W[i + 10], w11 = W[i + 11], w12 = W[i + 12], w13 = W[i + 13], w14 = W[i + 14], w15 = W[i + 15], w16 = W[i + 16], w17 = W[i + 17], w18 = W[i + 18], w19 = W[i + 19], w20 = W[i + 20], w21 = W[i + 21], w22 = W[i + 22], w23 = W[i + 23];
    for (let o = 0; o < out; o++)
      y[yo + o] +=
        x0 * w0[o] + x1 * w1[o] + x2 * w2[o] + x3 * w3[o] + x4 * w4[o] + x5 * w5[o] + x6 * w6[o] + x7 * w7[o] +
        x8 * w8[o] + x9 * w9[o] + x10 * w10[o] + x11 * w11[o] + x12 * w12[o] + x13 * w13[o] + x14 * w14[o] + x15 * w15[o] +
        x16 * w16[o] + x17 * w17[o] + x18 * w18[o] + x19 * w19[o] + x20 * w20[o] + x21 * w21[o] + x22 * w22[o] + x23 * w23[o];
  }
  for (; i + 8 <= inn; i += 8) {
    const x0 = x[xo + i], x1 = x[xo + i + 1], x2 = x[xo + i + 2], x3 = x[xo + i + 3], x4 = x[xo + i + 4], x5 = x[xo + i + 5], x6 = x[xo + i + 6], x7 = x[xo + i + 7];
    const w0 = W[i], w1 = W[i + 1], w2 = W[i + 2], w3 = W[i + 3], w4 = W[i + 4], w5 = W[i + 5], w6 = W[i + 6], w7 = W[i + 7];
    for (let o = 0; o < out; o++)
      y[yo + o] +=
        x0 * w0[o] + x1 * w1[o] + x2 * w2[o] + x3 * w3[o] + x4 * w4[o] + x5 * w5[o] + x6 * w6[o] + x7 * w7[o];
  }
  for (; i < inn; i++) {
    const a = x[xo + i];
    const w = W[i];
    for (let o = 0; o < out; o++) y[yo + o] += a * w[o];
  }
}

/** y[rows, out] = x[rows, in] @ W.T + b. */
export function linear(x: Float32Array, rows: number, W: Float32Array, b: Float32Array | null, out: number, inn: number, y = new Float32Array(rows * out)): Float32Array {
  for (let r = 0; r < rows; r++) {
    const xo = r * inn;
    const yo = r * out;
    for (let o = 0; o < out; o++) {
      let s = b ? b[o] : 0;
      const wo = o * inn;
      for (let i = 0; i < inn; i++) s += x[xo + i] * W[wo + i];
      y[yo + o] = s;
    }
  }
  return y;
}

export function relu(x: Float32Array): Float32Array {
  for (let i = 0; i < x.length; i++) if (x[i] < 0) x[i] = 0;
  return x;
}

/** Layer norm over the last dimension (PyTorch default eps 1e-5, biased variance). In place. */
export function layerNorm(x: Float32Array, rows: number, d: number, g: Float32Array, b: Float32Array, eps = 1e-5): Float32Array {
  for (let r = 0; r < rows; r++) {
    const o = r * d;
    let m = 0;
    for (let i = 0; i < d; i++) m += x[o + i];
    m /= d;
    let v = 0;
    for (let i = 0; i < d; i++) v += (x[o + i] - m) ** 2;
    const s = 1 / Math.sqrt(v / d + eps);
    for (let i = 0; i < d; i++) x[o + i] = (x[o + i] - m) * s * g[i] + b[i];
  }
  return x;
}

type Layer = { kind: 'linear'; W: Mat; b: Float32Array | null; out: number; inn: number } | { kind: 'norm'; g: Float32Array; b: Float32Array; d: number };

/** An nn.Sequential read from tensor names `<prefix>.<i>.weight`: 2-D = Linear, 1-D = LayerNorm; ReLU between Linear layers. */
export type Mlp = { layers: Layer[]; inn: number; out: number };

export function mlpOf(w: Weights, prefix: string): Mlp {
  const idx = [...w.t.keys()]
    .map((k) => (k.startsWith(`${prefix}.`) && k.endsWith('.weight') ? k.slice(prefix.length + 1, -'.weight'.length) : null))
    .filter((s): s is string => s != null && /^\d+$/.test(s))
    .map(Number)
    .sort((a, b) => a - b);
  if (!idx.length) throw new Error(`pgw: no layers under ${prefix}`);
  const layers: Layer[] = idx.map((i) => {
    const W = w.t.get(`${prefix}.${i}.weight`)!;
    const b = w.t.get(`${prefix}.${i}.bias`)?.data ?? null;
    if (W.shape.length === 2) {
      const [out, inn] = W.shape;
      return { kind: 'linear', W: mat((o, k) => W.data[o * inn + k], out, inn), b, out, inn };
    }
    return { kind: 'norm', g: W.data, b: b ?? new Float32Array(W.shape[0]), d: W.shape[0] };
  });
  const lin = layers.filter((l): l is Extract<Layer, { kind: 'linear' }> => l.kind === 'linear');
  return { layers, inn: lin[0].inn, out: lin[lin.length - 1].out };
}

/** Run an MLP over `rows` input rows. */
export function runMlp(m: Mlp, x: Float32Array, rows: number): Float32Array {
  let cur = x;
  const nLin = m.layers.filter((l) => l.kind === 'linear').length;
  let seen = 0;
  for (const l of m.layers) {
    if (l.kind === 'linear') {
      const y = new Float32Array(rows * l.out);
      const row = new Float64Array(l.out);
      for (let r = 0; r < rows; r++) {
        if (l.b) row.set(l.b);
        else row.fill(0);
        matAdd(l.W, cur, r * l.inn, row, 0, l.out, l.inn);
        y.set(row, r * l.out);
      }
      cur = y;
      seen++;
      if (seen < nLin) relu(cur);
    } else layerNorm(cur, rows, l.d, l.g, l.b);
  }
  return cur;
}

export const dot = (a: Float32Array, ao: number, b: Float32Array, bo: number, n: number) => {
  let s = 0;
  for (let i = 0; i < n; i++) s += a[ao + i] * b[bo + i];
  return s;
};
