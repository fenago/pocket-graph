/**
 * @pocket-graph/learn: the .pgw weights file (the trainer's train/export.py writes it).
 *
 *   'PGW1' | uint32 LE header_bytes | header JSON (UTF-8, space-padded so the payload starts on 8 bytes)
 *   | payload: the tensors in header order, row-major, float16 LE (or float32 when header.dtype says so)
 *
 * Data-driven: whatever tensors and heads the header declares are loaded. The four graph heads are found by
 * their tensor names (link_diag/link_mlp, same_mlp, rr_node/rr_mlp; odd reuses link); any other head is read
 * from `header.heads[]` (HeadSpec). The app reads the file; this module never touches files or the network.
 */
import { modelName, modelVersion, type HeadSpec, type PgwHeader, type TensorInfo, type Weights } from './types';

const MAGIC = 0x31574750; // 'PGW1' little-endian

/** float16 bits → float32 (exact for every half value). */
const F16 = (() => {
  const t = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const s = h & 0x8000 ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const m = h & 0x3ff;
    t[h] = e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
  }
  return t;
})();

/** float32 → float16 bits, round to nearest even (as numpy's astype('<f2')). For fixtures and tests. */
export function toHalf(v: number): number {
  const f = new Float32Array(1);
  const u = new Uint32Array(f.buffer);
  f[0] = v;
  const x = u[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  let e = exp - 127 + 15;
  if (e >= 31) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    mant |= 0x800000;
    const shift = 14 - e;
    let h = mant >> shift;
    const rem = mant & ((1 << shift) - 1);
    const half = 1 << (shift - 1);
    if (rem > half || (rem === half && h & 1)) h++;
    return sign | h;
  }
  let h = (e << 10) | (mant >> 13);
  const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && h & 1)) h++;
  void e;
  return sign | h;
}

const utf8 = (b: Uint8Array): string => {
  if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(b);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return decodeURIComponent(escape(s));
};
const toUtf8 = (s: string): Uint8Array => {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s);
  const e = unescape(encodeURIComponent(s));
  const b = new Uint8Array(e.length);
  for (let i = 0; i < e.length; i++) b[i] = e.charCodeAt(i);
  return b;
};

/** SHA-256 hex (the header's payload_sha256). Small and pure; runs once per model load. */
export function sha256(b: Uint8Array): string {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const len = b.length;
  const total = Math.ceil((len + 9) / 64) * 64;
  const m = new Uint8Array(total);
  m.set(b);
  m[len] = 0x80;
  const bits = len * 8;
  const dv = new DataView(m.buffer);
  dv.setUint32(total - 4, bits >>> 0);
  dv.setUint32(total - 8, Math.floor(bits / 2 ** 32));
  const W = new Uint32Array(64);
  const r = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let o = 0; o < total; o += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(o + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = r(W[i - 15], 7) ^ r(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = r(W[i - 2], 17) ^ r(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, bb, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) >>> 0;
      const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & bb) ^ (a & c) ^ (bb & c))) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = bb;
      bb = a;
      a = (t1 + t2) >>> 0;
    }
    H[0] += a;
    H[1] += bb;
    H[2] += c;
    H[3] += d;
    H[4] += e;
    H[5] += f;
    H[6] += g;
    H[7] += h;
  }
  return [...H].map((x) => x.toString(16).padStart(8, '0')).join('');
}

/** Read a .pgw file's bytes into float32 tensors. Throws with a plain reason on a bad file. */
export function loadPgw(buf: ArrayBuffer | Uint8Array, o: { verify?: boolean } = {}): Weights {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.length < 8) throw new Error('pgw: file too short');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error('pgw: not a PGW1 file');
  const hn = dv.getUint32(4, true);
  if (8 + hn > bytes.length) throw new Error('pgw: header longer than the file');
  const header = JSON.parse(utf8(bytes.subarray(8, 8 + hn))) as PgwHeader;
  if (!header.format?.startsWith('pgw/')) throw new Error(`pgw: unknown format ${header.format}`);
  const half = (header.dtype ?? 'float16') === 'float16';
  const p0 = 8 + hn;
  const payload = bytes.subarray(p0);
  if (o.verify !== false && header.payload_sha256 && sha256(payload) !== header.payload_sha256) throw new Error('pgw: payload checksum does not match');
  const size = half ? 2 : 4;
  const t = new Map<string, { shape: number[]; data: Float32Array }>();
  for (const ti of header.tensors) {
    const n = ti.n ?? ti.shape.reduce((a, b) => a * b, 1);
    if ((ti.offset + n) * size > payload.length) throw new Error(`pgw: tensor ${ti.name} runs past the payload`);
    const data = new Float32Array(n);
    const base = p0 + ti.offset * size;
    if (half) for (let i = 0; i < n; i++) data[i] = F16[dv.getUint16(base + i * 2, true)];
    else for (let i = 0; i < n; i++) data[i] = dv.getFloat32(base + i * 4, true);
    t.set(ti.name, { shape: ti.shape, data });
  }
  const graphHeads = {
    link: t.has('link_diag'),
    same: t.has('same_mlp.0.weight'),
    odd: t.has('link_diag'),
    rerank: t.has('rr_node.weight') && header.heads_trained?.rerank !== false,
  };
  const heads: HeadSpec[] = (header.heads ?? []).filter((h) => h && typeof h.name === 'string' && typeof h.mlp === 'string' && t.has(`${h.mlp}.0.weight`));
  return { header, t, id: `${modelName(header)}@${modelVersion(header)}`, heads, graphHeads };
}

/** Write a .pgw (fixtures, tests, and the TrainingKit's TypeScript side). Tensors in the given order. */
export function writePgw(header: Omit<PgwHeader, 'tensors' | 'payload_sha256'>, tensors: { name: string; shape: number[]; data: ArrayLike<number> }[], dtype: 'float16' | 'float32' = 'float16'): Uint8Array {
  const size = dtype === 'float16' ? 2 : 4;
  let off = 0;
  const infos: TensorInfo[] = tensors.map((x) => {
    const n = x.shape.reduce((a, b) => a * b, 1);
    if (n !== x.data.length) throw new Error(`pgw: ${x.name} has ${x.data.length} numbers, shape says ${n}`);
    const ti = { name: x.name, shape: x.shape, offset: off, n };
    off += n;
    return ti;
  });
  const payload = new Uint8Array(off * size);
  const dv = new DataView(payload.buffer);
  let k = 0;
  for (const x of tensors)
    for (let i = 0; i < x.data.length; i++, k++) {
      if (size === 2) dv.setUint16(k * 2, toHalf(x.data[i]), true);
      else dv.setFloat32(k * 4, x.data[i], true);
    }
  const head = { ...header, dtype, tensors: infos, payload_sha256: sha256(payload) };
  let hb = toUtf8(JSON.stringify(head));
  const pad = (8 - ((8 + hb.length) % 8)) % 8;
  if (pad) {
    const p = new Uint8Array(hb.length + pad).fill(0x20);
    p.set(hb);
    hb = p;
  }
  const out = new Uint8Array(8 + hb.length + payload.length);
  const o = new DataView(out.buffer);
  o.setUint32(0, MAGIC, true);
  o.setUint32(4, hb.length, true);
  out.set(hb, 8);
  out.set(payload, 8 + hb.length);
  return out;
}

/** A tensor by name, or a plain error naming what the file lacks. */
export function tensor(w: Weights, name: string): { shape: number[]; data: Float32Array } {
  const x = w.t.get(name);
  if (!x) throw new Error(`pgw: no tensor ${name}`);
  return x;
}

/** The threshold the header sets for a key (a link rel, 'same', 'odd', or a head/item), else `dflt`. */
export function thresholdOf(w: Weights, key: string, dflt: number): number {
  const th = w.header.thresholds as Record<string, unknown> | null | undefined;
  const v = th?.[key];
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object' && typeof (v as { threshold?: unknown }).threshold === 'number') return (v as { threshold: number }).threshold;
  return dflt;
}
