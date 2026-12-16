/**
 * @pocket-graph/learn: node features and pair facts (gnn-build-50.md §4c, §5).
 *
 * The SAME numbers the trainer builds (the trainer's train/data.py `node_features`, `build_person`): any
 * change here must change there, and the parity file (`<model>.ref.json`) proves they agree. Vocabularies (kinds,
 * rels, relation families) come from the weights header, never from this file.
 *
 * Input is a plain graph (`LearnGraph`): from the store (read.ts) on the phone, or from the converter's compact
 * rows (`fromCompact`) in tests.
 */
import type { PgwHeader } from './types';

export type LNode = {
  id: string;
  layer: string;
  kind: string;
  key: string;
  name: string;
  code_system: string | null;
  code: string | null;
  first_on: string | null;
  last_on: string | null;
  ended: string | null;
  sensitive: boolean;
  suggested: boolean;
  props: Record<string, unknown> | null;
  /** Content key (GNode.h); the incremental refresh compares it. */
  h?: string;
};
export type LEdge = { id: string; a: string; rel: string; b: string; origin: string; sensitive: boolean; h?: string; valid_from?: string | null };
export type LPassage = { id: string; source_id: string; sensitive: boolean; text?: string; on_date?: string | null };
export type LMention = { node_id: string; passage_id: string; quote?: string };
export type LearnGraph = { nodes: LNode[]; edges: LEdge[]; passages: LPassage[]; mentions: LMention[] };

/** The model's input for one graph, built once per refresh. */
export type ModelInput = {
  n: number;
  ids: string[];
  idx: Map<string, number>;
  nodes: LNode[];
  kind: Int32Array;
  /** [n, nFeat] */
  feat: Float32Array;
  nFeat: number;
  src: Int32Array;
  dst: Int32Array;
  rel: Int32Array;
  /** [n, vecDim] name vectors, or null (zeros). */
  vec: Float32Array | null;
  vecDim: number;
  embedder: number;
  /** Pair-fact helpers. */
  tid: Int32Array;
  adj: Set<number>[];
  passagesOf: Map<string, Set<string>>;
  /** Node ids of each passage (for reasons). */
  edgesUsed: LEdge[];
  /** v2 code-hash buckets per node (header.cfg.code_hash), else null. */
  hk: Int32Array | null;
  /** v2 time on links: [E, 5] per stored edge (header.cfg.edge_time), else null. */
  tf: Float32Array | null;
};

export const HASH_BUCKETS = 4096;

/** FNV-1a 32-bit over UTF-16 code units (data.py h32). */
export function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h >>> 0;
}

/**
 * '<system>:<code>' from the node's own code, else its thing's (data.py hash_key); null without a code in one of
 * `systems` (the header's v2_inputs.code_hash.code_systems: the standard ones, never plain names).
 */
export function hashKey(n: LNode, thing: LNode | null | undefined, systems: readonly string[]): string | null {
  for (const t of [n, thing]) {
    if (!t) continue;
    const cs = (t.code_system ?? '').trim().toLowerCase();
    const code = t.code != null ? String(t.code).trim() : '';
    if (systems.includes(cs) && code) return `${cs}:${code}`;
  }
  return null;
}
/** 0 without a key, else 1 + fnv1a32(key) mod (buckets - 1). */
export const hashBucket = (key: string | null, buckets = HASH_BUCKETS): number => (key == null ? 0 : 1 + (fnv1a32(key) % (buckets - 1)));

/** The 5 time numbers of a stored edge a -> b (data.py edge_time). */
export function edgeTime(a: LNode, b: LNode, e: LEdge, today: number): number[] {
  const da = dayNum(a.last_on) ?? dayNum(a.first_on);
  const db = dayNum(b.last_on) ?? dayNum(b.first_on);
  const both = da != null && db != null;
  const te0 = dayNum(e.valid_from ?? null);
  const known = [da, db].filter((x): x is number => x != null);
  const te = te0 != null ? te0 : known.length ? Math.max(...known) : null;
  return [both ? 1 : 0, both ? lg(Math.abs(db! - da!)) : 0, both ? Math.sign(db! - da!) : 0, te0 != null ? 1 : 0, te != null ? lg(Math.max(0, today - te)) : 0];
}

// ---------- small pure helpers (mirror data.py) ----------

/** 'YYYY-MM-DD' | 'YYYY-MM' (the 15th) | 'YYYY' (July 1) → a day number, or null. Only differences are used. */
export function dayNum(s: unknown): number | null {
  if (!s || typeof s !== 'string' || s.length < 4) return null;
  // the same dates come back on every pass: each is worked out once
  let n = days.get(s);
  if (n === undefined) {
    if (days.size > 20_000) days.clear();
    days.set(s, (n = readDay(s)));
  }
  return n;
}
const days = new Map<string, number | null>();
function readDay(s: string): number | null {
  if (!/^\d{4}/.test(s)) return null;
  const y = Number(s.slice(0, 4));
  // Python int(): optional spaces and sign around digits, else ValueError (→ None).
  const pyInt = (t: string) => (/^\s*[+-]?\d+\s*$/.test(t) ? parseInt(t, 10) : NaN);
  let m = 7;
  let d = 1;
  if (s.length >= 7) {
    m = pyInt(s.slice(5, 7));
    d = 15;
  }
  if (s.length >= 10) d = pyInt(s.slice(8, 10));
  if (!(y >= 1) || !(m >= 1 && m <= 12) || !(d >= 1)) return null;
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  if (back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return null;
  // A positive number for any real year (Python's ordinals are positive too; only "truthy" and differences matter).
  return Math.round(t / 86_400_000) + 719_163;
}

export const lg = (days: number) => Math.log1p(Math.max(0, days)) / 10;

/** NFKD, drop non-ASCII, lower case, non-alphanumerics to spaces, collapsed (data.py `fold`). */
export function fold(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFKD')
    .replace(/[^\x00-\x7f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
export function trigrams(f: string): Set<string> {
  const p = ` ${f} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
  return out;
}
export function jacc(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
}
/** 1 - Levenshtein distance / longer length (rapidfuzz normalized_similarity; 1 for two empty strings). */
export function editSim(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m && !n) return 1;
  let prev = new Array<number>(n + 1);
  let cur = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    [prev, cur] = [cur, prev];
  }
  return 1 - prev[n] / Math.max(m, n);
}

const PAST_STATUS = new Set(['resolved', 'inactive', 'stopped']);
/** The v2 answer rels (data.py NEG_RELS): dropped from the input unless the model's vocab has them. */
export const NEG_RELS = ['rejected_same', 'rejected_link'];
const NEG_ALL = new Set(NEG_RELS);
const truthy = (v: unknown) => v !== null && v !== undefined && v !== '' && v !== false && v !== 0;

/** One node's numbers, in header.features.node order (data.py `node_features`). */
export function nodeFeatures(n: LNode, incOrigin: Set<string>, deg: ArrayLike<number>, today: number, out: Float32Array, o: number, none: readonly string[] = []): void {
  const layer = n.layer;
  const props = n.props ?? {};
  const past = truthy(n.ended) || PAST_STATUS.has(String(props.clinical_status ?? ''));
  const mentioned = layer === 'thing' && incOrigin.size === 0;
  let other = false;
  for (const x of incOrigin) if (x !== 'record' && x !== 'rule') other = true;
  const f = [
    layer === 'record',
    layer === 'thing',
    layer === 'source',
    layer !== 'record' && layer !== 'thing' && layer !== 'source',
    !past && !mentioned,
    past,
    mentioned && !past,
    incOrigin.has('record'),
    incOrigin.has('rule'),
    other,
    !!n.suggested,
    n.code !== null && n.code !== undefined,
  ];
  let k = o;
  for (const x of f) out[k++] = x ? 1 : 0;
  for (let i = 0; i < deg.length; i++) out[k++] = Math.log1p(deg[i]);
  const first = dayNum(n.first_on);
  const last = dayNum(n.last_on);
  const ended = dayNum(n.ended);
  out[k++] = first ? lg(today - first) : 0;
  out[k++] = last ? lg(today - last) : 0;
  out[k++] = first && last ? lg(last - first) : 0;
  out[k++] = ended || truthy(n.ended) ? 1 : 0;
  // v2 negative evidence: 'none:<what>' = the person node's props.none holds <what> (they said they have none)
  if (none.length) {
    // a list, or the same list as comma text (stored props are plain values)
    const list = typeof props.none === 'string' ? props.none.split(',') : Array.isArray(props.none) ? (props.none as unknown[]).map(String) : null;
    const said = n.kind === 'person' && list ? new Set(list) : null;
    for (const w of none) out[k++] = said?.has(w) ? 1 : 0;
  }
}

export type BuildOpts = {
  /** Leave these nodes out of the input entirely (the app's sensitive things), on top of `sensitive`. */
  hide?: (n: LNode) => boolean;
  /** Leave edges of these rels out (oddity: every why-link). */
  dropRels?: ReadonlySet<string>;
  /** Name vectors by node id (any length-vecDim Float32Array); missing = zeros. */
  vectors?: Map<string, Float32Array> | null;
  embedder?: number;
  /** The day the times count from; default header.features.today, else now. */
  today?: string;
};

export function todayOf(h: PgwHeader, o: BuildOpts): number {
  const s = o.today ?? (typeof h.features?.today === 'string' ? h.features.today : new Date().toISOString().slice(0, 10));
  return dayNum(s) ?? dayNum(new Date().toISOString().slice(0, 10))!;
}

/**
 * The person node the heads read: the person's own record, as in every training graph (there it always came first; a
 * database returns rows in any order, and reading the thing point instead gives wild numbers).
 */
export function personIndex(nodes: readonly LNode[]): number {
  const own = nodes.findIndex((n) => n.kind === 'person' && n.layer === 'record');
  return own >= 0 ? own : nodes.findIndex((n) => n.kind === 'person');
}

/** Build the model input for one graph (data.py `build_person`, eval mode, without the labels). */
export function buildInput(g: LearnGraph, h: PgwHeader, o: BuildOpts = {}): ModelInput {
  const hide = o.hide;
  const nodes = g.nodes.filter((n) => !n.sensitive && !(hide && hide(n)));
  const idx = new Map<string, number>();
  nodes.forEach((n, i) => idx.set(n.id, i));
  const N = nodes.length;
  const relId = new Map(h.vocab.rels.map((r, i) => [r, i]));
  const relOther = h.vocab.rel_other ?? h.vocab.n_rel - 1;
  const famOther = h.vocab.family_other ?? 7;
  const nFam = Math.max(famOther, ...Object.values(h.vocab.families)) + 1;
  const kindId = new Map(h.vocab.kinds.map((k, i) => [k, i + 1]));
  const nFeat = h.features.node.length;
  // v2 answers as typed edges: only when the model knows their rels (an older model never sees them)
  const neg = new Set((h.vocab.neg_rels ?? []).filter((r) => relId.has(r)));
  const edges = g.edges.filter((e) => !e.sensitive && idx.has(e.a) && idx.has(e.b) && (!NEG_ALL.has(e.rel) || neg.has(e.rel)));
  const inp = o.dropRels ? edges.filter((e) => !o.dropRels!.has(e.rel)) : edges;

  const deg = new Float32Array(N * nFam);
  const origins: Set<string>[] = nodes.map(() => new Set());
  const adj: Set<number>[] = nodes.map(() => new Set());
  const src = new Int32Array(inp.length);
  const dst = new Int32Array(inp.length);
  const rel = new Int32Array(inp.length);
  inp.forEach((e, k) => {
    const a = idx.get(e.a)!;
    const b = idx.get(e.b)!;
    src[k] = a;
    dst[k] = b;
    rel[k] = relId.get(e.rel) ?? relOther;
    if (neg.has(e.rel)) return; // answers: message edges only (no degree, origin or adjacency)
    const f = h.vocab.families[e.rel] ?? famOther;
    deg[a * nFam + f] += 1;
    deg[b * nFam + f] += 1;
    const o1 = String(e.origin);
    const colon = o1.indexOf(':');
    origins[b].add(colon < 0 ? o1 : o1.slice(0, colon));
    if (e.rel !== 'is') {
      adj[a].add(b);
      adj[b].add(a);
    }
  });
  const today = todayOf(h, o);
  const feat = new Float32Array(N * nFeat);
  const noneFacts = h.features.node.filter((f) => f.startsWith('none:')).map((f) => f.slice(5));
  for (let i = 0; i < N; i++) nodeFeatures(nodes[i], origins[i], deg.subarray(i * nFam, (i + 1) * nFam), today, feat, i * nFeat, noneFacts);
  const kind = new Int32Array(N);
  for (let i = 0; i < N; i++) kind[i] = kindId.get(nodes[i].kind) ?? 0;

  const vecDim = h.vocab.vec_dim ?? 256;
  let vec: Float32Array | null = null;
  if (o.vectors && o.vectors.size) {
    vec = new Float32Array(N * vecDim);
    for (let i = 0; i < N; i++) {
      const v = o.vectors.get(nodes[i].id);
      if (v && v.length === vecDim) vec.set(v, i * vecDim);
    }
  }

  // pair-fact helpers: the thing each record is, and the passages that name each node
  const thingOf = new Map<string, string>();
  for (const e of edges) if (e.rel === 'is') thingOf.set(e.a, e.b);
  const tid = new Int32Array(N);
  for (let i = 0; i < N; i++) tid[i] = idx.get(thingOf.get(nodes[i].id) ?? '') ?? i;

  // v2: code-hash buckets (the node's own standard code, else its thing's) and time on links
  let hk: Int32Array | null = null;
  if (h.cfg.code_hash) {
    const v2 = (h.v2_inputs as { code_hash?: { code_systems?: string[]; buckets?: number } } | undefined)?.code_hash;
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    hk = new Int32Array(N);
    const systems = v2?.code_systems ?? [];
    for (let i = 0; i < N; i++) hk[i] = hashBucket(hashKey(nodes[i], byId.get(thingOf.get(nodes[i].id) ?? ''), systems), v2?.buckets ?? HASH_BUCKETS);
  }
  let tf: Float32Array | null = null;
  if (h.cfg.edge_time) {
    tf = new Float32Array(inp.length * 5);
    inp.forEach((e, k) => tf!.set(edgeTime(nodes[idx.get(e.a)!], nodes[idx.get(e.b)!], e, today), k * 5));
  }
  const passagesOf = new Map<string, Set<string>>();
  const add = (k: string, p: string) => {
    let s = passagesOf.get(k);
    if (!s) passagesOf.set(k, (s = new Set()));
    s.add(p);
  };
  const sensP = new Set(g.passages.filter((p) => p.sensitive).map((p) => p.id));
  for (const p of g.passages) if (!p.sensitive) add(p.source_id, p.id);
  for (const m of g.mentions) if (!sensP.has(m.passage_id)) add(m.node_id, m.passage_id);

  return { n: N, ids: nodes.map((n) => n.id), idx, nodes, kind, feat, nFeat, src, dst, rel, vec, vecDim, embedder: o.embedder ?? 0, tid, adj, passagesOf, edgesUsed: inp, hk, tf };
}

// ---------- pair facts ----------

const EMPTY = new Set<string>();
// the passages and shared neighbors of a node, worked out once per input (every pair it is in asks for them)
type SetCache = { pass: (Set<string> | undefined)[]; shared: Map<ReadonlySet<string>, { near: (number[] | undefined)[]; both: (Set<number> | undefined)[] }> };
const setCache = new WeakMap<ModelInput, SetCache>();
const setsOf = (x: ModelInput): SetCache => {
  let c = setCache.get(x);
  if (!c) setCache.set(x, (c = { pass: [], shared: new Map() }));
  return c;
};
export function passageSet(x: ModelInput, i: number): Set<string> {
  const c = setsOf(x).pass;
  return (c[i] ??= passagesNear(x, i));
}
function passagesNear(x: ModelInput, i: number): Set<string> {
  const a = x.passagesOf.get(x.ids[i]) ?? EMPTY;
  const b = x.passagesOf.get(x.ids[x.tid[i]]) ?? EMPTY;
  if (!b.size || a === b) return a;
  const s = new Set(a);
  for (const p of b) s.add(p);
  return s;
}
export function sharedSet(x: ModelInput, i: number, sharedKinds: ReadonlySet<string>): ReadonlySet<number> {
  const all = setsOf(x).shared;
  let c = all.get(sharedKinds);
  if (!c) all.set(sharedKinds, (c = { near: [], both: [] }));
  const near = c.near;
  // a point's own shared-kind neighbors; a thing's are asked for by every record of it, so each is kept
  const own = (k: number) => {
    let l = near[k];
    if (!l) {
      l = near[k] = [];
      for (const j of x.adj[k]) if (sharedKinds.has(x.nodes[j].kind)) l.push(x.tid[j]);
    }
    return l;
  };
  return (c.both[i] ??= new Set([...own(i), ...own(x.tid[i])]));
}
export function nameCos(x: ModelInput, i: number, j: number): [number, number] {
  const v = x.vec;
  if (!v) return [0, 0];
  const d = x.vecDim;
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let k = 0; k < d; k++) {
    const p = v[i * d + k];
    const q = v[j * d + k];
    ab += p * q;
    aa += p * p;
    bb += q * q;
  }
  if (!aa || !bb) return [0, 0];
  return [ab / (Math.sqrt(aa) * Math.sqrt(bb) + 1e-9), 1];
}

/** The 6 link pair facts (header.features.link_pair order): comention, days_apart, days_missing, shared, name_cos, has_name_cos. */
export function linkFacts(x: ModelInput, a: number, b: number, sharedKinds: ReadonlySet<string>): number[] {
  const pa = passageSet(x, a);
  const pb = passageSet(x, b);
  let co = 0;
  for (const p of pa)
    if (pb.has(p)) {
      co = 1;
      break;
    }
  const sa = sharedSet(x, a, sharedKinds);
  const sb = sharedSet(x, b, sharedKinds);
  let sh = 0;
  for (const s of sa) if (sb.has(s)) sh++;
  const da = dayNum(x.nodes[a].first_on);
  const db = dayNum(x.nodes[b].first_on);
  const [c, hc] = nameCos(x, a, b);
  return [co, da && db ? lg(Math.abs(da - db)) : 0, da && db ? 0 : 1, Math.log1p(sh), c, hc];
}

/**
 * The 8 same-thing facts: folded_equal, edit_sim, token_jaccard, same_code, same_id, same_address, name_cos, has_name_cos.
 * `idSystem`: the code system that names one real-world thing (same_id = both carry it with the same code).
 */
export function sameFacts(x: ModelInput, i: number, j: number, idSystem?: string | null): number[] {
  const ni = x.nodes[i];
  const nj = x.nodes[j];
  const fi = fold(ni.name);
  const fj = fold(nj.name);
  const ti = new Set(fi.split(' ').filter(Boolean));
  const tj = new Set(fj.split(' ').filter(Boolean));
  const sameCode = ni.code != null && ni.code === nj.code && ni.code_system === nj.code_system;
  const [c, hc] = nameCos(x, i, j);
  return [fi === fj ? 1 : 0, editSim(fi.slice(0, 64), fj.slice(0, 64)), jacc(ti, tj), sameCode ? 1 : 0, idSystem && ni.code_system === idSystem && nj.code_system === idSystem && ni.code === nj.code ? 1 : 0, 0, c, hc];
}

// ---------- the converter's compact rows (tests, parity) ----------

type Row = unknown[];
/** A converter shard line / ref.json graph (the converter's COMPACT_COLUMNS) as a LearnGraph. */
export function fromCompact(g: { nodes: Row[]; edges: Row[]; passages?: Row[]; mentions?: Row[] }): LearnGraph {
  const s = (v: unknown) => (v == null ? null : String(v));
  return {
    nodes: g.nodes.map((n) => ({
      id: String(n[0]),
      layer: String(n[1]),
      kind: String(n[2]),
      key: String(n[3]),
      name: String(n[4] ?? ''),
      code_system: s(n[5]),
      code: s(n[6]),
      first_on: s(n[7]),
      last_on: s(n[8]),
      ended: n[9] == null ? null : String(n[9]),
      sensitive: !!n[10],
      suggested: !!n[11],
      props: (n[12] as Record<string, unknown> | null) ?? null,
    })),
    edges: g.edges.map((e) => ({ id: String(e[0]), a: String(e[1]), rel: String(e[2]), b: String(e[3]), valid_from: s(e[7]), origin: String(e[10] ?? ''), sensitive: !!e[9] })),
    passages: (g.passages ?? []).map((p) => ({ id: String(p[0]), source_id: String(p[1]), on_date: s(p[3]), text: String(p[4] ?? ''), sensitive: !!p[5] })),
    mentions: (g.mentions ?? []).map((m) => ({ node_id: String(m[0]), passage_id: String(m[1]), quote: String(m[2] ?? '') })),
  };
}
