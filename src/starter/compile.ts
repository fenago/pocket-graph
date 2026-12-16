/**
 * pocket-graph schema starter: spec JSON → a working schema, sample data and a test set, on day one.
 *
 *   compileSpec(spec)            pure and deterministic: Schema (checked by defineSchema) + standard metadata
 *                                + synthetic sample graph (passes the schema) + test questions (real sample ids)
 *   startSchema({ description, ask })   the whole loop with any model: interview → spec → repair → compile
 *
 * No network: `ask(prompt)` is the caller's model call. Sample names come from a fixed made-up syllable list
 * (or the spec's own example names), days are fixed, and a seeded generator picks everything else, so the
 * same spec always gives the same sample and questions.
 */
import { edgeId, hash, nodeId, type DerivedGraph, type GEdge, type GNode, type IsoDay, type Layer, type Mention, type NodeName, type OriginType, type Passage, type Proof, type Prop, type Props, type Scope } from '../core/model';
import type { Audience } from '../core/query';
import type { CompiledSchema, KindDef, OnViolation, PropDef, RelDef, Schema, Violation } from '../core/schema';
import { defineSchema, SchemaDefinitionError } from '../schema/define';
import { checkDerived } from '../schema/check';
import { interviewPrompt, parseAnswers, repairPrompt, specPrompt, STARTER_PROMPT_REV } from './prompt';
import { normalizeSpec, parseSpec, specProblems, StarterSpecError, type QuestionShape, type SpecKind, type SpecRel, type StarterSpec } from './spec';
import { codeProp, defaultMeta, layersOfKind, META_GROUPS, MetaMergeError, metaProblems, negatedRel, withStandardMeta, type MetaGroup } from './standard-meta';

/** The scope sample data is written in. */
export const SAMPLE_SCOPE = 'sample';

/**
 * One test question, with the query that answers it and the expected answer, in terms of the `GraphQuery`
 * contract (core/query.ts) so a test can run it against any implementation.
 */
export type TestQuestion = {
  id: string;
  text: string;
  shape: QuestionShape;
  audience: Audience;
  /** Kind and rel names it needs. */
  uses: string[];
  call:
    | { op: 'neighbors'; ids: string[]; rel: string; dir: 'out' | 'in' | 'both'; suggested?: boolean; ended?: 'include' | 'exclude'; asOf?: IsoDay }
    | { op: 'nodes'; kind: string }
    | { op: 'path'; from: string; to: string; maxHops: number }
    | { op: 'anchors' };
  /** ids: the node ids the answer must hold (exactly, for neighbors and nodes); count: how many. */
  expect: { ids: string[]; count?: number };
};

export type StarterReport = {
  /** Standard metadata groups added, and the props each kind got. */
  metaGroups: MetaGroup[];
  metaProps: Record<string, string[]>;
  /** Twin rels made for negatable rels. */
  negatedRels: string[];
  warnings: string[];
  /** Must be empty: the sample breaks no schema rule. */
  sampleViolations: Violation[];
  /** Must be empty: standard props agree with the core columns on every sample node. */
  metaProblems: string[];
};

export type Starter = {
  spec: StarterSpec;
  /** The app's schema before standard metadata (what the spec says). */
  appSchema: Schema;
  /** With standard metadata: hand this to the app's plug-in. */
  schema: Schema;
  compiled: CompiledSchema;
  sample: DerivedGraph;
  questions: TestQuestion[];
  report: StarterReport;
  /** Code an app can paste: `export const schema: Schema = …`. */
  code: string;
};

export type CompileOpts = {
  onViolation?: OnViolation;
  /** Nodes per kind in the sample (default 3; measurement kinds get one more, for a trend). */
  perKind?: number;
};

// ---------- spec → Schema ----------

const firstLayer = (k: SpecKind): Layer => (typeof k.layer === 'string' ? k.layer : k.layer[0]);

function kindDef(k: SpecKind): KindDef {
  const props: Record<string, PropDef> = {};
  for (const p of k.props ?? []) props[p.name] = { type: p.type, ...(p.enum ? { enum: p.enum } : {}), ...(p.indexed ? { indexed: true } : {}) };
  const required = (k.props ?? []).filter((p) => p.required).map((p) => p.name);
  return {
    layer: k.layer,
    ...(Object.keys(props).length ? { props } : {}),
    ...(required.length ? { required } : {}),
    ...(k.codes?.length ? { codes: k.codes } : {}),
    label: k.label ?? k.name.replace(/_/g, ' '),
  };
}

function relDef(r: SpecRel): RelDef {
  return {
    from: r.from,
    to: r.to,
    ...(r.card && (r.card.out || r.card.in) ? { card: { ...r.card } } : {}),
    ...(r.symmetric ? { symmetric: true } : {}),
    ...(r.sameFamily?.length ? { sameFamily: r.sameFamily } : {}),
    ...(r.temporal ? { temporal: true } : {}),
    madeBy: r.madeBy,
    ...(r.aiMay === 'suggest' ? { aiMay: 'suggest' as const } : {}),
    ...(r.proof === 'required' || r.proof === 'optional' ? { proof: r.proof } : {}),
    label: r.label ?? r.name,
  };
}

/** The denied twin: same ends and makers, no cardinality (many things can be denied). */
function negDef(r: SpecRel): RelDef {
  const d = relDef(r);
  const { card: _card, ...rest } = d;
  void _card;
  return { ...rest, label: `not ${d.label ?? r.name}` };
}

/** Canonical JSON (sorted keys): the schema rev comes from the spec's content. */
function canon(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canon).join(',')}]`;
  if (x && typeof x === 'object')
    return `{${Object.keys(x as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon((x as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(x);
}

/** The app's own schema from a spec (no standard metadata). Throws `StarterSpecError` on a bad spec. */
export function specToSchema(spec: StarterSpec): Schema {
  const { errors } = specProblems(spec);
  if (errors.length) throw new StarterSpecError(errors);
  const kinds: Record<string, KindDef> = {};
  for (const k of spec.kinds) kinds[k.name] = kindDef(k);
  const rels: Record<string, RelDef> = {};
  for (const r of spec.rels) {
    rels[r.name] = relDef(r);
    if (r.negatable) rels[negatedRel(r.name)] = negDef(r);
  }
  return { name: spec.app, rev: `s${hash(canon({ kinds: spec.kinds, rels: spec.rels, metadata: spec.metadata ?? null })).replace(':', '-')}`, kinds, rels };
}

/** The metadata options a spec asks for. */
function metaOpts(spec: StarterSpec) {
  const skip: Record<string, MetaGroup[]> = {};
  for (const k of spec.kinds) if (k.skipMeta?.length) skip[k.name] = k.skipMeta;
  return { groups: spec.metadata?.groups, measurement: spec.kinds.filter((k) => k.measurement).map((k) => k.name), skip };
}

// ---------- deterministic sample data ----------

/** mulberry32: a small seeded generator. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Made-up syllables: sample names are never real names. */
const SYLLABLES = ['ka', 'lo', 'mi', 'ren', 'tor', 'vel', 'sa', 'du', 'fen', 'ri', 'bo', 'na', 'quil', 'ash', 'wen', 'ta', 'mor', 'eli', 'zan', 'pe'];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const fold = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const pad = (n: number) => String(n).padStart(2, '0');
/** The i-th sample day: spread over 2025, in order. */
const dayOf = (i: number): IsoDay => `2025-${pad(1 + (i % 12))}-${pad(1 + ((i * 7) % 27))}`;

type PickFn = <T>(xs: readonly T[]) => T;

function sampleValue(d: PropDef, r: () => number, pick: PickFn, word: () => string, i: number): Prop {
  if (d.enum) return pick(d.enum);
  switch (d.type) {
    case 'number':
      return Math.round(r() * 100) / 10;
    case 'boolean':
      return r() < 0.5;
    case 'day':
      return dayOf(i + 3);
    default:
      return word();
  }
}

type Ctx = { spec: StarterSpec; c: CompiledSchema; r: () => number; pick: PickFn; word: () => string };

function makeNodes(x: Ctx, perKind: number): GNode[] {
  const nodes: GNode[] = [];
  const sensitiveKinds = new Set([...(x.spec.privacy?.sensitiveKinds ?? []), ...x.spec.kinds.filter((k) => k.sensitive).map((k) => k.name)]);
  let dayN = 0;
  for (const k of x.spec.kinds) {
    const def = x.c.kind(k.name)!;
    const props = def.props ?? {};
    const layer = firstLayer(k);
    const n = perKind + (k.measurement ? 1 : 0);
    const appProps = new Set((k.props ?? []).map((p) => p.name));
    for (let i = 0; i < n; i++) {
      const name = k.examples?.[i]?.trim() || (layer === 'thing' || layer === 'group' ? `${cap(x.word())} ${cap(x.word())}` : `${def.label ?? k.name.replace(/_/g, ' ')} ${i + 1}`);
      const key = layer === 'thing' ? `name:${fold(name)}` : layer === 'group' ? `group:${k.name}:${i + 1}` : layer === 'approved' ? `approved:${k.name}:${i + 1}` : `${k.name}:${i + 1}`;
      const scope: Scope = layer === 'approved' ? null : SAMPLE_SCOPE;
      const day = dayOf(dayN++);
      // The last of three or more ended: history in every kind (status resolved, state past).
      const ended = n >= 3 && i === n - 1 && layer !== 'approved' ? dayOf(dayN + 2) : null;
      const sensitive = sensitiveKinds.has(k.name);
      const p: Props = {};
      for (const [pn, d] of Object.entries(props)) if (appProps.has(pn)) p[pn] = sampleValue(d, x.r, x.pick, x.word, i);
      Object.assign(p, defaultMeta({ props, recordedAt: day, ended, sensitive }));
      if (k.measurement && props.value) {
        const lo = k.measurement.low ?? 0;
        const hi = k.measurement.high ?? lo + 10;
        // A rising trend with the last point above the range, so trend and range questions have an answer.
        const v = i === n - 1 ? hi + Math.max(1, Math.round((hi - lo) / 5)) : Math.round((lo + ((hi - lo) * (i + 1)) / (n + 1)) * 10) / 10;
        p.value = v;
        p.unit = k.measurement.unit;
        if (k.measurement.low != null) p.range_low = k.measurement.low;
        if (k.measurement.high != null) p.range_high = k.measurement.high;
        if (props.range_source) p.range_source = k.measurement.low != null || k.measurement.high != null ? 'own_source' : 'none';
        if (props.range_flag && (k.measurement.low != null || k.measurement.high != null)) p.range_flag = v > hi ? 'above' : v < lo ? 'below' : 'within';
      }
      let code_system: string | null = null;
      let code: string | null = null;
      if (k.codes?.length) {
        code_system = k.codes[0];
        code = `${k.codes[0].slice(0, 3).toUpperCase()}-${101 + i}`;
        for (const sys of k.codes.slice(1)) if (props[codeProp(sys)]) p[codeProp(sys)] = `${sys.slice(0, 3).toUpperCase()}-${201 + i}`;
      }
      for (const req of def.required ?? []) if (p[req] == null) p[req] = sampleValue(props[req], x.r, x.pick, x.word, i);
      const origin: GNode['origin'] = layer === 'approved' ? 'approved:starter' : layer === 'thing' || layer === 'group' ? 'rule:starter-sample' : `record:${key}`;
      const node: GNode = {
        id: nodeId(scope, layer, key),
        scope,
        layer,
        kind: k.name,
        key,
        name,
        code_system,
        code,
        state: ended ? 'past' : 'current',
        first_on: day,
        last_on: ended ?? day,
        ended,
        sensitive,
        suggested: false,
        props: p,
        origin,
        run_id: 'run:starter-sample',
        h: '',
        updated_at: 0,
      };
      node.h = hash(canon({ ...node, h: '' }));
      nodes.push(node);
    }
  }
  return nodes;
}

const ORIGIN_PREF: readonly OriginType[] = ['record', 'rule', 'decision', 'reader', 'approved', 'ai'];
const originFor = (madeBy: readonly OriginType[], aKey: string): { origin: GEdge['origin']; suggested: boolean } => {
  const t = ORIGIN_PREF.find((o) => madeBy.includes(o)) ?? 'rule';
  const id = t === 'record' ? aKey : t === 'decision' ? 'd-sample' : t === 'reader' ? 'sample-reader@1' : t === 'approved' ? 'starter' : t === 'ai' ? `starter@${STARTER_PROMPT_REV}` : 'starter-sample';
  return { origin: `${t}:${id}` as GEdge['origin'], suggested: t === 'ai' };
};

type Out = { edges: GEdge[]; passages: Passage[]; proofs: Proof[]; mentions: Mention[] };

function addEdge(
  out: Out,
  seen: Set<string>,
  e: { a: GNode; rel: string; b: GNode; origin: GEdge['origin']; suggested: boolean; valid_from?: IsoDay | null; valid_until?: IsoDay | null; confidence?: number },
  proof: boolean,
  label: string,
): GEdge | null {
  const id = edgeId(e.a.id, e.rel, e.b.id);
  if (seen.has(id) || e.a.id === e.b.id) return null;
  seen.add(id);
  const edge: GEdge = {
    id,
    scope: SAMPLE_SCOPE,
    a: e.a.id,
    rel: e.rel,
    b: e.b.id,
    confidence: e.confidence ?? (e.suggested ? 0.6 : 1),
    weight: 1,
    suggested: e.suggested,
    valid_from: e.valid_from ?? null,
    valid_until: e.valid_until ?? null,
    last_seen: e.valid_until && e.valid_until !== 'ended' ? e.valid_until : (e.valid_from ?? e.a.last_on),
    sensitive: e.a.sensitive || e.b.sensitive,
    origin: e.origin,
    run_id: 'run:starter-sample',
    h: '',
    updated_at: 0,
  };
  edge.h = hash(canon({ ...edge, h: '' }));
  out.edges.push(edge);
  if (proof) {
    const text = `${e.a.name} ${label} ${e.b.name}.`;
    const pid = `p:sample:${out.passages.length}`;
    out.passages.push({ id: pid, source_id: e.a.id, scope: SAMPLE_SCOPE, n: out.passages.length, page: null, start: 0, end: text.length, on_date: e.valid_from ?? e.a.first_on, text, heading: null, sensitive: edge.sensitive, h: hash(text) });
    out.proofs.push({ edge_id: id, passage_id: pid, quote: text });
    out.mentions.push({ node_id: e.a.id, passage_id: pid, scope: SAMPLE_SCOPE, quote: e.a.name, n: 0, day: e.a.first_on, doc: false });
    out.mentions.push({ node_id: e.b.id, passage_id: pid, scope: SAMPLE_SCOPE, quote: e.b.name, n: 1, day: e.a.first_on, doc: false });
  }
  return edge;
}

function makeEdges(x: Ctx, nodes: GNode[]): Out {
  const out: Out = { edges: [], passages: [], proofs: [], mentions: [] };
  const seen = new Set<string>();
  const byKind = (ks: readonly string[] | '*') => nodes.filter((n) => (ks === '*' ? n.layer !== 'group' && n.layer !== 'approved' : ks.includes(n.kind)));
  for (const r of x.spec.rels) {
    const def = x.c.rel(r.name)!;
    const label = def.label ?? r.name;
    const proof = !!def.proof;
    // '*' at the start: one node of each kind is enough to show the rel.
    let froms = byKind(r.from);
    if (r.from === '*') froms = x.spec.kinds.map((k) => froms.find((n) => n.kind === k.name)).filter((n): n is GNode => !!n);
    const tos = byKind(r.to);
    const famOk = (a: GNode, b: GNode) => !def.sameFamily || a.kind === b.kind || def.sameFamily.some((f) => f.includes(a.kind) && f.includes(b.kind));
    // A directed rel within one kind ("needs", "part of") points forward in sample order, so the sample has no cycle.
    const order = new Map(nodes.map((n, i) => [n.id, i]));
    const forward = (a: GNode, b: GNode) => def.symmetric || a.kind !== b.kind || order.get(b.id)! > order.get(a.id)!;
    const pairOk = (a: GNode, b: GNode) => a.id !== b.id && famOk(a, b) && forward(a, b);
    const usedIn = new Set<string>();
    const outCount = new Map<string, number>();
    const inOne = def.card?.in === 'one';
    const outOne = def.card?.out === 'one';
    const pairs: [GNode, GNode][] = [];
    froms.forEach((a, i) => {
      const cands = tos.filter((b) => pairOk(a, b) && !(inOne && usedIn.has(b.id)));
      if (!cands.length) return;
      const want = outOne ? 1 : i === 0 && cands.length > 1 ? 2 : 1;
      for (let j = 0; j < want; j++) {
        const b = cands[(i + j) % cands.length];
        if (inOne && usedIn.has(b.id)) continue;
        let [ea, eb] = [a, b];
        if (def.symmetric && ea.id > eb.id) [ea, eb] = [eb, ea];
        const o = originFor(def.madeBy, ea.key);
        const valid_from = def.temporal ? (ea.first_on ?? null) : null;
        const e = addEdge(out, seen, { a: ea, rel: r.name, b: eb, ...o, valid_from }, proof, label);
        if (!e) continue;
        pairs.push([ea, eb]);
        if (inOne) usedIn.add(b.id);
        outCount.set(a.id, (outCount.get(a.id) ?? 0) + 1);
      }
    });
    // History: an ended link before the current one ("one current, many past").
    if (def.temporal && pairs.length && (!outOne || def.card?.whileCurrent)) {
      const [a] = pairs[0];
      const old = tos.find((b) => pairOk(a, b) && !pairs.some(([pa, pb]) => pa.id === a.id && pb.id === b.id) && !(inOne && usedIn.has(b.id)));
      if (old) {
        const o = originFor(def.madeBy, a.key);
        const e = addEdge(out, seen, { a, rel: r.name, b: old, ...o, valid_from: '2024-03-01', valid_until: '2024-11-01' }, proof, label);
        if (e && inOne && !def.card?.whileCurrent) usedIn.add(old.id);
      }
    }
    // An AI suggestion waiting for the person (never counts toward cardinality).
    if (def.aiMay === 'suggest') {
      const linked = new Set(out.edges.filter((e) => e.rel === r.name).map((e) => `${e.a}|${e.b}`));
      outer: for (const a of froms)
        for (const b of tos) {
          if (!pairOk(a, b) || linked.has(`${a.id}|${b.id}`) || linked.has(`${b.id}|${a.id}`)) continue;
          const [ea, eb] = def.symmetric && a.id > b.id ? [b, a] : [a, b];
          addEdge(out, seen, { a: ea, rel: r.name, b: eb, origin: `ai:starter@${STARTER_PROMPT_REV}`, suggested: true, valid_from: def.temporal ? ea.first_on : null }, proof, label);
          break outer;
        }
    }
    // A denial: "checked, not true" for a pair not linked.
    if (r.negatable) {
      const neg = negatedRel(r.name);
      const nd = x.c.rel(neg)!;
      const linked = new Set(out.edges.filter((e) => e.rel === r.name).map((e) => `${e.a}|${e.b}`));
      outer2: for (const a of [...froms].reverse())
        for (const b of [...tos].reverse()) {
          if (!pairOk(a, b) || linked.has(`${a.id}|${b.id}`) || linked.has(`${b.id}|${a.id}`)) continue;
          const [ea, eb] = def.symmetric && a.id > b.id ? [b, a] : [a, b];
          const o = originFor(nd.madeBy, ea.key);
          addEdge(out, seen, { a: ea, rel: neg, b: eb, ...o, valid_from: nd.temporal ? ea.first_on : null }, !!nd.proof, nd.label ?? neg);
          break outer2;
        }
    }
  }
  // Corrections: within the first record kind with two or more entries, the newer replaces the older.
  if (x.c.rel('supersedes')) {
    const k = x.spec.kinds.find((kk) => layersOfKind(x.c.kind(kk.name)!).includes('record') && nodes.filter((n) => n.kind === kk.name).length >= 2);
    if (k) {
      const ns = nodes.filter((n) => n.kind === k.name);
      addEdge(out, seen, { a: ns[1], rel: 'supersedes', b: ns[0], origin: `record:${ns[1].key}`, suggested: false }, false, 'replaces');
    }
  }
  return out;
}

export function makeSample(spec: StarterSpec, c: CompiledSchema, o: { perKind?: number } = {}): DerivedGraph {
  const r = rng(parseInt(hash(spec.app).split(':')[0], 36));
  const pick: PickFn = (xs) => xs[Math.floor(r() * xs.length) % xs.length];
  const used = new Set<string>();
  const word = () => {
    for (let t = 0; t < 50; t++) {
      const w = pick(SYLLABLES) + pick(SYLLABLES);
      if (!used.has(w)) return used.add(w), w;
    }
    return pick(SYLLABLES) + pick(SYLLABLES) + used.size;
  };
  const x: Ctx = { spec, c, r, pick, word };
  const nodes = makeNodes(x, Math.max(2, o.perKind ?? 3));
  const out = makeEdges(x, nodes);
  const names: NodeName[] = nodes.map((n) => ({ node_id: n.id, scope: n.scope, name: n.name }));
  return { scope: SAMPLE_SCOPE, nodes, names, edges: out.edges, proofs: out.proofs, passages: out.passages, mentions: out.mentions, quarantine: [] };
}

// ---------- test questions ----------

const plural = (s: string) => (/(s|x|ch|sh)$/.test(s) ? `${s}es` : /[^aeiou]y$/.test(s) ? `${s.slice(0, -1)}ies` : `${s}s`);

export function makeQuestions(spec: StarterSpec, c: CompiledSchema, g: DerivedGraph): TestQuestion[] {
  const qs: TestQuestion[] = [];
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const label = (k: string) => c.kind(k)?.label ?? k.replace(/_/g, ' ');
  const add = (q: Omit<TestQuestion, 'id'>) => qs.push({ id: `q${qs.length + 1}`, ...q });
  const confirmed = (rel: string) => g.edges.filter((e) => e.rel === rel && !e.suggested);

  for (const k of spec.kinds) {
    const ns = g.nodes.filter((n) => n.kind === k.name);
    if (!ns.length) continue;
    add({ text: `How many ${plural(label(k.name))} are there?`, shape: 'count', audience: 'device', uses: [k.name], call: { op: 'nodes', kind: k.name }, expect: { ids: ns.map((n) => n.id), count: ns.length } });
    if (k.measurement) {
      const sorted = [...ns].sort((a, b) => (a.first_on ?? '').localeCompare(b.first_on ?? ''));
      add({ text: `How has the ${label(k.name)} changed over time, and was any outside its range?`, shape: 'measure', audience: 'device', uses: [k.name], call: { op: 'nodes', kind: k.name }, expect: { ids: sorted.map((n) => n.id), count: sorted.length } });
    }
    if (ns.every((n) => n.sensitive))
      add({ text: `(cloud) List the ${plural(label(k.name))}.`, shape: 'private', audience: 'cloud', uses: [k.name], call: { op: 'nodes', kind: k.name }, expect: { ids: [], count: 0 } });
  }

  for (const r of spec.rels) {
    const def = c.rel(r.name)!;
    const verb = def.label ?? r.name;
    const es = confirmed(r.name);
    if (!es.length) continue;
    const current = es.filter((e) => e.valid_until == null);
    const first = current[0] ?? es[0];
    const a = byId.get(first.a)!;
    // A symmetric rel is stored once (a < b); ask both ways.
    const sym = !!def.symmetric;
    const outs = current.filter((e) => e.a === a.id || (sym && e.b === a.id)).map((e) => (e.a === a.id ? e.b : e.a));
    const toKinds = [...new Set(outs.map((id) => byId.get(id)!.kind))];
    add({
      text: `${a.name} ${verb} which ${toKinds.length === 1 ? label(toKinds[0]) : 'things'}?`,
      shape: 'neighbors',
      audience: 'device',
      uses: [r.name],
      call: { op: 'neighbors', ids: [a.id], rel: r.name, dir: sym ? 'both' : 'out', suggested: false, ended: 'exclude' },
      expect: { ids: outs },
    });
    const b = byId.get(first.b)!;
    const ins = current.filter((e) => e.b === b.id || (sym && e.a === b.id)).map((e) => (e.b === b.id ? e.a : e.b));
    if (!sym) add({ text: `What ${verb} ${b.name}?`, shape: 'inverse', audience: 'device', uses: [r.name], call: { op: 'neighbors', ids: [b.id], rel: r.name, dir: 'in', suggested: false, ended: 'exclude' }, expect: { ids: ins } });
    const past = es.find((e) => e.valid_until && e.valid_until !== 'ended');
    if (past && past.valid_from) {
      const day = past.valid_from.slice(0, 7) + '-15';
      const pa = byId.get(past.a)!;
      const then = es.filter((e) => e.a === pa.id && (!e.valid_from || e.valid_from <= day) && (!e.valid_until || (e.valid_until !== 'ended' && e.valid_until > day))).map((e) => e.b);
      add({ text: `On ${day}, ${pa.name} ${verb} which ${label(byId.get(past.b)!.kind)}?`, shape: 'as_of', audience: 'device', uses: [r.name], call: { op: 'neighbors', ids: [pa.id], rel: r.name, dir: 'out', suggested: false, asOf: day }, expect: { ids: then } });
    }
    const sug = g.edges.find((e) => e.rel === r.name && e.suggested);
    if (sug) {
      const sa = byId.get(sug.a)!;
      add({ text: `Which "${verb}" links for ${sa.name} are only suggested so far?`, shape: 'suggested', audience: 'device', uses: [r.name], call: { op: 'neighbors', ids: [sa.id], rel: r.name, dir: 'out', suggested: true }, expect: { ids: g.edges.filter((e) => e.rel === r.name && e.suggested && e.a === sa.id).map((e) => e.b) } });
    }
    if (r.negatable) {
      const neg = g.edges.find((e) => e.rel === negatedRel(r.name));
      if (neg) {
        const na = byId.get(neg.a)!;
        const nb = byId.get(neg.b)!;
        add({ text: `Is it true that ${na.name} ${verb} ${nb.name}?`, shape: 'denied', audience: 'device', uses: [r.name], call: { op: 'neighbors', ids: [na.id], rel: negatedRel(r.name), dir: 'out' }, expect: { ids: [nb.id] } });
      }
    }
  }

  // A two-hop path: a → b → c over confirmed edges.
  const conf = g.edges.filter((e) => !e.suggested && !e.rel.startsWith('not '));
  outer: for (const e1 of conf)
    for (const e2 of conf) {
      if (e2 === e1 || e2.a !== e1.b || e2.b === e1.a) continue;
      const a = byId.get(e1.a);
      const z = byId.get(e2.b);
      if (!a || !z || conf.some((e) => (e.a === a.id && e.b === z.id) || (e.a === z.id && e.b === a.id))) continue;
      add({ text: `How is ${a.name} connected to ${z.name}?`, shape: 'path', audience: 'device', uses: [e1.rel, e2.rel], call: { op: 'path', from: a.id, to: z.id, maxHops: 3 }, expect: { ids: [a.id, e1.b, z.id] } });
      break outer;
    }

  // The author's own questions, tied to the sample nodes they would touch.
  for (const q of spec.questions ?? []) {
    const uses = q.uses ?? [];
    const ids = new Set<string>();
    for (const u of uses) {
      for (const n of g.nodes) if (n.kind === u) ids.add(n.id);
      for (const e of g.edges)
        if (e.rel === u) {
          ids.add(e.a);
          ids.add(e.b);
        }
    }
    add({ text: q.text, shape: 'authored', audience: 'device', uses, call: { op: 'anchors' }, expect: { ids: [...ids] } });
  }
  return qs;
}

// ---------- code ----------

/** TypeScript an app can paste into its plug-in. */
export function schemaCode(s: Schema, importFrom = 'pocket-graph'): string {
  return `import { defineSchema, type Schema } from ${JSON.stringify(importFrom)};\n\n// Made by the pocket-graph schema starter. Standard metadata (rev ${s.rev}) is merged in.\nexport const schema: Schema = ${JSON.stringify(s, null, 2)};\n\nexport const compiled = defineSchema(schema);\n`;
}

// ---------- compile ----------

/**
 * A spec → everything a new app needs on day one. Pure and deterministic. Throws `StarterSpecError` with
 * plain-sentence problems when the spec (or the schema it makes) is not valid.
 */
export function compileSpec(spec: StarterSpec, o: CompileOpts = {}): Starter {
  const { errors, warnings } = specProblems(spec);
  if (errors.length) throw new StarterSpecError(errors);
  const appSchema = specToSchema(spec);
  const mo = metaOpts(spec);
  let schema: Schema;
  let compiled: CompiledSchema;
  try {
    schema = withStandardMeta(appSchema, mo);
    compiled = defineSchema(schema, { onViolation: o.onViolation ?? 'throw' });
  } catch (e) {
    if (e instanceof SchemaDefinitionError || e instanceof MetaMergeError) throw new StarterSpecError(e.problems, 'the spec makes a schema that is not valid');
    throw e;
  }
  const sample = makeSample(spec, compiled, { perKind: o.perKind });
  const checked = checkDerived(compiled, sample, { onViolation: 'quarantine', now: () => 0 });
  const questions = makeQuestions(spec, compiled, sample);
  const metaProps: Record<string, string[]> = {};
  for (const [k, def] of Object.entries(schema.kinds)) {
    const own = new Set(Object.keys(appSchema.kinds[k]?.props ?? {}));
    metaProps[k] = Object.keys(def.props ?? {}).filter((p) => !own.has(p));
  }
  return {
    spec,
    appSchema,
    schema,
    compiled,
    sample,
    questions,
    report: {
      metaGroups: [...(mo.groups ?? META_GROUPS)],
      metaProps,
      negatedRels: spec.rels.filter((r) => r.negatable).map((r) => negatedRel(r.name)),
      warnings,
      sampleViolations: checked.violations,
      metaProblems: sample.nodes.flatMap((n) => metaProblems(n)),
    },
    code: schemaCode(schema),
  };
}

export type Ask = (prompt: string) => Promise<string>;

export type StartOpts = {
  /** The app, in the author's plain words. */
  description: string;
  /** The caller's model call (any model; the library makes no network calls). */
  ask: Ask;
  /** Interview answers from a person. When missing and `interview` is true, the model drafts them. */
  answers?: Record<string, string>;
  /** Ask the model to draft interview answers first (default true when no answers are given). */
  interview?: boolean;
  /** Tries after the first, each sending the problems back (default 2). */
  repairs?: number;
  jsonSchema?: boolean;
  compile?: CompileOpts;
};

export type StartResult = { starter: Starter; answers: Record<string, string>; tries: number; transcript: { prompt: string; answer: string }[] };

/**
 * The whole starter with a model: interview → spec → (repair) → compile. Throws `StarterSpecError` with the last
 * problems when the model can't produce a valid spec within the tries.
 */
export async function startSchema(o: StartOpts): Promise<StartResult> {
  const transcript: { prompt: string; answer: string }[] = [];
  const call = async (prompt: string) => {
    const answer = await o.ask(prompt);
    transcript.push({ prompt, answer });
    return answer;
  };
  let answers = o.answers ?? {};
  if (!o.answers && o.interview !== false) answers = parseAnswers(await call(interviewPrompt(o.description)));
  let text = await call(specPrompt({ description: o.description, answers, jsonSchema: o.jsonSchema }));
  let problems: string[] = [];
  const max = 1 + Math.max(0, o.repairs ?? 2);
  for (let t = 1; t <= max; t++) {
    try {
      const { spec, fixes } = normalizeSpec(parseSpec(text));
      const starter = compileSpec(spec, o.compile);
      starter.report.warnings.unshift(...fixes.map((f) => `fixed: ${f}`));
      return { starter, answers, tries: t, transcript };
    } catch (e) {
      if (!(e instanceof StarterSpecError)) throw e;
      problems = e.problems;
    }
    if (t < max) text = await call(repairPrompt({ previous: text, problems }));
  }
  const err = new StarterSpecError(problems, `no valid spec after ${max} tries`);
  (err as StarterSpecError & { transcript?: typeof transcript }).transcript = transcript;
  throw err;
}
