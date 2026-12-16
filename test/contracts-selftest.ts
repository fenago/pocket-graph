/**
 * pocket-graph WP0: the contracts compile and fit together, and the core stays generic.
 * Run: bun test/contracts-selftest.ts   (also checked by `npx tsc --noEmit`)
 *
 * 1. Boundary: every file under src imports only files under src (no '@/…',
 *    no react-native, no expo, no node built-ins), uses no network, and has no app-domain words.
 * 2. A tiny in-memory example in a made-up field-notes domain (people, places, plants, notes, sightings)
 *    implements GraphPlugin, CompiledSchema, GraphQuery, ExecutePlan and Embedder, and runs them.
 *    Synthetic data only; names are made up.
 */
import {
  edgeId,
  edgeTrueOn,
  hash,
  MAX_PATTERN_HOPS,
  nodeId,
  nodeTrueOn,
  parseOrigin,
  visibleTo,
  type Ask,
  type Binding,
  type CompiledSchema,
  type DecisionBody,
  type DerivedGraph,
  type EdgeIn,
  type Embedder,
  type ExecutePlan,
  type GEdge,
  type GNode,
  type GraphPlugin,
  type GraphQuery,
  type NodeFilter,
  type Passage,
  type Path,
  type Pattern,
  type Pins,
  type Plan,
  type Schema,
  type Series,
  type Sql,
  type Step,
  type Violation,
  type Why,
} from '../src/core';
import { bunSql } from '../adapters/bun-sqlite';

declare const process: { exit(code: number): never; cwd(): string };
// Bun runs this; node modules are required so the app's tsconfig (no Node types) still checks it.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { readdirSync, readFileSync, statSync } = require('node:fs') as {
  readdirSync: (d: string) => string[];
  readFileSync: (f: string, enc: 'utf8') => string;
  statSync: (f: string) => { isDirectory: () => boolean };
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { dirname, join, relative, resolve } = require('node:path') as {
  dirname: (p: string) => string;
  join: (...p: string[]) => string;
  relative: (from: string, to: string) => string;
  resolve: (...p: string[]) => string;
};
let pass = 0;
let fail = 0;
const ok = (c: boolean, name: string) => (c ? pass++ : (fail++, console.log('✗', name)));

// ---------- 1. boundary ----------

const ROOT = resolve(process.cwd(), 'src'); // run from the repo root
const files: string[] = [];
const walkDir = (d: string) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walkDir(p);
    else if (/\.(ts|tsx|js)$/.test(f)) files.push(p);
  }
};
walkDir(ROOT);
ok(files.length >= 10, `pocket-graph has its contract files (${files.length})`);

const SPEC = /(?:\bimport\s[^'"]*?from\s*|\bexport\s[^'"]*?from\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
const NETWORK = /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bnavigator\.sendBeacon\b/;
// Words of the app's domain that must never be in the generic core (docs/design.md §7d keeps the full list).
const DOMAIN =
  /\b(patients?|diagnos\w*|medic\w*|medicines?|prescri\w*|pharmac\w*|doses?|loinc|rxnorm|npi|icd|snomed|fhir|hipaa|clinics?|doctors?|physicians?|hospitals?|insulin|metformin|a1c|glucose|cholesterol|blood|hiv|pregnan\w*|symptoms?|allerg\w*|vaccines?|diabet\w*|health)\b/i;
for (const f of files) {
  const src = readFileSync(f, 'utf8');
  const rel = relative(ROOT, f);
  for (const m of src.matchAll(SPEC)) {
    const spec = m[1];
    const inside = (spec.startsWith('./') || spec.startsWith('../')) && resolve(dirname(f), spec).startsWith(ROOT);
    ok(inside, `${rel}: imports only inside pocket-graph (found '${spec}')`);
  }
  ok(!NETWORK.test(src), `${rel}: no network calls`);
  const word = src.match(DOMAIN);
  ok(!word, `${rel}: no app-domain words (found '${word?.[0]}')`);
}

// ---------- 2. the contracts, in a made-up field-notes domain ----------

// The knowledge base's bun:sqlite adapter is already a pocket-graph Sql (same shape).
const sql: Sql = bunSql();
void sql;

const schema: Schema = {
  name: 'field-notes',
  rev: '1',
  kinds: {
    person: { layer: 'thing' },
    place: { layer: 'thing', props: { region: { type: 'string', indexed: true } } },
    plant: { layer: 'thing', codes: ['species'] },
    note: { layer: ['record', 'source'] },
    sighting: { layer: 'record', props: { value: { type: 'number' }, unit: { type: 'string' } }, required: ['value'] },
  },
  rels: {
    is: { from: '*', to: '*', card: { out: 'one' }, madeBy: ['record', 'rule'] },
    mentions: { from: ['note'], to: '*', madeBy: ['rule'], proof: 'required' },
    'seen at': { from: ['sighting'], to: ['place'], card: { out: 'one' }, madeBy: ['record', 'rule', 'decision'] },
    'grows at': { from: ['plant'], to: ['place'], temporal: true, madeBy: ['rule', 'decision', 'ai'], aiMay: 'suggest' },
    'same as': { from: '*', to: '*', symmetric: true, madeBy: ['rule', 'decision'] },
  },
};

/** A toy compiled schema: enough to show the contract (lane WP2 writes the real `defineSchema`). */
const compiled: CompiledSchema = {
  schema,
  onViolation: 'throw',
  kind: (k) => schema.kinds[k],
  rel: (r) => schema.rels[r],
  checkNode(n) {
    const k = schema.kinds[n.kind];
    if (!k) return { rule: 'unknown_kind', target: 'node', id: n.id, message: n.kind };
    const layers: readonly string[] = typeof k.layer === 'string' ? [k.layer] : k.layer;
    if (!layers.includes(n.layer)) return { rule: 'wrong_layer', target: 'node', id: n.id, message: n.layer };
    const miss = (k.required ?? []).find((p) => n.props[p] == null);
    return miss ? { rule: 'missing_prop', target: 'node', id: n.id, message: miss } : null;
  },
  checkEdge(e, aKind, bKind, hasProof) {
    const r = schema.rels[e.rel];
    const v = (rule: Violation['rule']): Violation => ({ rule, target: 'edge', id: e.id, message: `${aKind} ${e.rel} ${bKind}` });
    if (!r) return v('unknown_rel');
    if (r.from !== '*' && !r.from.includes(aKind)) return v('wrong_kind_from');
    if (r.to !== '*' && !r.to.includes(bKind)) return v('wrong_kind_to');
    if (!r.madeBy.includes(parseOrigin(e.origin)!.type)) return v('origin_not_allowed');
    if (r.proof === 'required' && !hasProof) return v('proof_required');
    return e.a === e.b ? v('self_link') : null;
  },
  checkCardinality(edges, kindOf) {
    const out: Violation[] = [];
    const seen = new Map<string, number>();
    for (const e of edges) {
      if (schema.rels[e.rel]?.card?.out !== 'one' || !kindOf(e.a)) continue;
      const k = `${e.a}|${e.rel}`;
      seen.set(k, (seen.get(k) ?? 0) + 1);
      if (seen.get(k)! > 1) out.push({ rule: 'cardinality', target: 'edge', id: e.id, message: k });
    }
    return out;
  },
  aiRels: (a, b) => Object.entries(schema.rels).filter(([, r]) => r.aiMay && (r.from === '*' || r.from.includes(a)) && (r.to === '*' || r.to.includes(b))).map(([k]) => k),
};

type Rows = {
  notes: { id: string; text: string; day: string; private?: boolean }[];
  sightings: { id: string; plant: string; place: string; day: string; count: number }[];
};
const rows: Rows = {
  notes: [
    { id: 'n1', day: '2025-04-02', text: 'Walked to Brenmoor Ridge with Ilo Varen. The fernwort was back near the old wall.' },
    { id: 'n2', day: '2025-06-20', text: 'Ilo Varen found fernwort at Brenmoor Ridge again.', private: true },
  ],
  sightings: [
    { id: 's1', plant: 'fernwort', place: 'Brenmoor Ridge', day: '2025-04-02', count: 3 },
    { id: 's2', plant: 'fernwort', place: 'Brenmoor Ridge', day: '2025-06-20', count: 7 },
    { id: 's3', plant: 'fernwort', place: 'Brenmoor Ridge', day: '2025-09-01', count: 12 },
  ],
};
const SCOPE = 'scope-a';

const plugin: GraphPlugin<Rows> = {
  schema,
  records: (r) => [
    ...r.notes.map((n) => ({ ref: `notes:${n.id}`, layer: 'source' as const, kind: 'note', name: `Note ${n.day}`, text: n.text, date: n.day, ended: null, sensitive: !!n.private, suggested: false, props: {}, origin: `record:notes:${n.id}` as const })),
    ...r.sightings.map((s) => ({ ref: `sightings:${s.id}`, layer: 'record' as const, kind: 'sighting', name: `${s.plant} × ${s.count}`, text: `${s.plant} ${s.count} at ${s.place}`, date: s.day, ended: null, sensitive: false, suggested: false, props: { value: s.count, unit: 'stems', plant: s.plant, place: s.place }, origin: `record:sightings:${s.id}` as const })),
  ],
  thingKey: () => null,
  textThings: () => [
    { key: 'name:ilo varen', kind: 'person', name: 'Ilo Varen', names: ['ilo varen'] },
    { key: 'name:brenmoor ridge', kind: 'place', name: 'Brenmoor Ridge', names: ['brenmoor ridge'] },
    { key: 'species:fernwort', kind: 'plant', name: 'Fernwort', names: ['fernwort'] },
  ],
  edges(ctx) {
    const out: EdgeIn[] = [];
    const place = ctx.byKey('thing', 'name:brenmoor ridge')!;
    const plant = ctx.byKey('thing', 'species:fernwort')!;
    for (const r of ctx.records.filter((x) => x.kind === 'sighting')) {
      out.push({ a: r.id, rel: 'is', b: plant.id, origin: `record:${r.key}` });
      out.push({ a: r.id, rel: 'seen at', b: place.id, origin: `record:${r.key}`, valid_from: r.first_on });
    }
    out.push({ a: plant.id, rel: 'grows at', b: place.id, origin: 'rule:sightings-place', valid_from: '2025-04-02' });
    for (const r of ctx.records.filter((x) => x.kind === 'note'))
      for (const t of ctx.things) if (r.name && String(r.props.text ?? '').toLowerCase().includes(t.name.toLowerCase())) out.push({ a: r.id, rel: 'mentions', b: t.id, origin: 'rule:mentions', proof: { passage_id: ctx.ownPassage(r.key)!, quote: t.name } });
    return out;
  },
  dayOf: (_text, c) => c.sourceDay,
};

// A toy derivation (lane WP3 writes the real one): records → things → passages → edges → schema check.
function derive(r: Rows, scope: string, decisions: DecisionBody[]): DerivedGraph {
  const t = 1;
  const mk = (layer: GNode['layer'], key: string, kind: string, name: string, extra: Partial<GNode> = {}): GNode => ({
    id: nodeId(scope, layer, key), scope, layer, kind, key, name, code_system: null, code: null, state: 'current', first_on: null, last_on: null, ended: null,
    sensitive: false, suggested: false, props: {}, origin: `rule:toy`, run_id: 'run-1', h: '', updated_at: t, ...extra,
  });
  const records = plugin.records(r, scope).map((x) => mk(x.layer, x.ref, x.kind, x.name, { first_on: x.date, sensitive: x.sensitive, props: { ...x.props, text: x.text }, origin: x.origin }));
  const things = plugin.textThings().map((x) => mk('thing', x.key, x.kind, x.name, x.key.startsWith('species:') ? { code_system: 'species', code: x.key.slice(8) } : {}));
  const passages: Passage[] = records.map((n) => ({ id: `p:${n.id}#0`, source_id: n.id, scope, n: 0, page: null, start: 0, end: String(n.props.text).length, on_date: n.first_on, text: String(n.props.text), heading: null, sensitive: n.sensitive, h: hash(String(n.props.text)) }));
  const all = [...records, ...things];
  const byKey = (layer: GNode['layer'], key: string) => all.find((n) => n.key === key && (n.layer === layer || (layer === 'record' && n.layer === 'source')));
  const ins = plugin.edges({ scope, rows: r, records, things, byKey, ownPassage: (ref) => `p:${nodeId(scope, 'record', ref)}#0`, today: '2025-12-31' });
  const kindOf = (id: string) => all.find((n) => n.id === id)?.kind;
  let edges: GEdge[] = ins.map((e) => ({
    id: edgeId(e.a, e.rel, e.b), scope, a: e.a, rel: e.rel, b: e.b, confidence: e.confidence ?? 1, weight: e.weight ?? 1, suggested: e.suggested ?? false,
    valid_from: e.valid_from ?? null, valid_until: e.valid_until ?? null, last_seen: e.last_seen ?? null,
    sensitive: !!(all.find((n) => n.id === e.a)?.sensitive || all.find((n) => n.id === e.b)?.sensitive), origin: e.origin, run_id: 'run-1', h: '', updated_at: t,
  }));
  // Edge decisions by keys (docs/design.md §4): reject drops the edge and keeps it dropped.
  for (const d of decisions)
    if (d.kind === 'reject' && 'edge' in d.target) {
      const k = d.target.edge;
      edges = edges.filter((e) => !(all.find((n) => n.id === e.a)?.key === k.a && e.rel === k.rel && all.find((n) => n.id === e.b)?.key === k.b));
    }
  const proofs = ins.filter((e) => e.proof).map((e) => ({ edge_id: edgeId(e.a, e.rel, e.b), passage_id: e.proof!.passage_id, quote: e.proof!.quote }));
  for (const n of all) if (compiled.checkNode(n)) throw new Error(`node ${n.key}: ${compiled.checkNode(n)!.rule}`);
  for (const e of edges) {
    const v = compiled.checkEdge(e, kindOf(e.a)!, kindOf(e.b)!, proofs.some((p) => p.edge_id === e.id));
    if (v) throw new Error(`edge ${e.rel}: ${v.rule}`);
  }
  return { scope, nodes: all, names: things.map((n) => ({ node_id: n.id, scope, name: n.name.toLowerCase() })), edges, proofs, passages, mentions: [], quarantine: [] };
}

/** The query contract over arrays (lane WP5 writes the SQL one). */
class MemoryQuery implements GraphQuery {
  constructor(private g: DerivedGraph) {}
  private see = <T extends { sensitive: boolean; scope: string | null }>(x: T, a: Ask) => (x.scope === a.scope || x.scope === null) && visibleTo(x, a.audience);
  private fits(n: GNode, f: NodeFilter) {
    const has = <T>(v: T | readonly T[] | undefined, x: T) => v === undefined || (Array.isArray(v) ? v.includes(x) : v === x);
    return has(f.layer, n.layer) && has(f.kind, n.kind) && (!f.state || f.state.includes(n.state)) && (!f.name || n.name.toLowerCase() === f.name.toLowerCase()) && Object.entries(f.where ?? {}).every(([k, v]) => n.props[k] === v);
  }
  async node(id: string, a: Ask) {
    const n = this.g.nodes.find((x) => x.id === id);
    return n && this.see(n, a) ? n : null;
  }
  async nodes(f: Parameters<GraphQuery['nodes']>[0], a: Ask) {
    const day = f.when && 'asOf' in f.when ? f.when.asOf : null;
    return this.g.nodes.filter((n) => this.see(n, a) && this.fits(n, f) && (!day || nodeTrueOn(n, day))).slice(f.offset ?? 0, (f.offset ?? 0) + (f.limit ?? 1e9));
  }
  async findByName(text: string, f: NodeFilter, a: Ask) {
    const ids = new Set(this.g.names.filter((x) => x.name === text.toLowerCase()).map((x) => x.node_id));
    return this.g.nodes.filter((n) => ids.has(n.id) && this.see(n, a) && this.fits(n, f));
  }
  async neighbors(ids: string | readonly string[], f: Parameters<GraphQuery['neighbors']>[1], a: Ask): Promise<Step[]> {
    const from = new Set(typeof ids === 'string' ? [ids] : ids);
    const dir = f.dir ?? 'out';
    const rels = f.rel === undefined ? null : typeof f.rel === 'string' ? [f.rel] : f.rel;
    const day = f.when && 'asOf' in f.when ? f.when.asOf : null;
    const out: Step[] = [];
    for (const e of this.g.edges) {
      if (!this.see(e, a) || (rels && !rels.includes(e.rel)) || (day && !edgeTrueOn(e, day))) continue;
      const ways: [string, string][] = [];
      if (dir !== 'in') ways.push([e.a, e.b]);
      if (dir !== 'out') ways.push([e.b, e.a]);
      for (const [x, y] of ways) {
        if (!from.has(x)) continue;
        const node = await this.node(y, a);
        if (node && this.fits(node, f)) out.push({ from: x, edge: e, node });
      }
    }
    return out.slice(0, f.limit ?? 1e9);
  }
  async path(from: string, to: string, o: Parameters<GraphQuery['path']>[2], a: Ask): Promise<Path | null> {
    const prev = new Map<string, Step | null>([[from, null]]);
    let frontier = [from];
    for (let hop = 0; hop < (o.maxHops ?? 3) && frontier.length && !prev.has(to); hop++) {
      const next: string[] = [];
      for (const s of await this.neighbors(frontier, { dir: 'both', rel: o.rels, when: o.when }, a))
        if (!prev.has(s.node.id) && !(o.avoid ?? []).includes(s.node.id)) {
          prev.set(s.node.id, s);
          next.push(s.node.id);
        }
      frontier = next;
    }
    if (!prev.has(to)) return null;
    const steps: Step[] = [];
    for (let s = prev.get(to); s; s = prev.get(s.from)) steps.unshift(s);
    const start = await this.node(from, a);
    return start ? { nodes: [start, ...steps.map((s) => s.node)], edges: steps.map((s) => s.edge), cost: steps.length } : null;
  }
  async paths(from: string, to: string, o: Parameters<GraphQuery['paths']>[2], a: Ask) {
    const p = await this.path(from, to, o, a);
    return p ? [p] : [];
  }
  async match(p: Pattern, a: Ask): Promise<Binding[]> {
    if (p.hops.length > MAX_PATTERN_HOPS) throw new Error('too many hops');
    let out: Binding[] = (await this.nodes({ ...p.start, when: p.when }, a)).map((n) => ({ nodes: [n], edges: [] }));
    for (const h of p.hops) {
      const next: Binding[] = [];
      for (const b of out) for (const s of await this.neighbors(b.nodes[b.nodes.length - 1].id, { dir: h.dir, rel: h.rel, when: p.when, ...h.to }, a)) next.push({ nodes: [...b.nodes, s.node], edges: [...b.edges, s.edge] });
      out = next;
    }
    return out.slice(0, p.limit ?? 1e9);
  }
  async series(thing: string, o: Parameters<GraphQuery['series']>[1], a: Ask): Promise<Series> {
    const field = o.field ?? 'value';
    const pts = (await this.neighbors(thing, { dir: 'in', rel: 'is' }, a))
      .map((s) => ({ day: s.node.first_on ?? '', value: Number(s.node.props[field]), unit: (s.node.props.unit as string) ?? null, record: s.node.key, outOfRange: null }))
      .filter((p) => p.day && (!o.from || p.day >= o.from) && (!o.to || p.day <= o.to))
      .sort((x, y) => (x.day < y.day ? -1 : 1));
    const by = (f: (x: number, y: number) => boolean) => pts.reduce<(typeof pts)[number] | null>((m, p) => (!m || f(p.value, m.value) ? p : m), null);
    const first = pts[0] ?? null;
    const last = pts[pts.length - 1] ?? null;
    return { thing, field, unit: first?.unit ?? null, n: pts.length, first, last, min: by((x, y) => x < y), max: by((x, y) => x > y), change: first && last ? last.value - first.value : null, perYear: null, outOfRange: 0, points: pts.slice(0, 24), others: [] };
  }
  async proofOf(id: string, a: Ask) {
    const out: { passage: Passage; quote: string }[] = [];
    for (const p of this.g.proofs.filter((x) => x.edge_id === id)) {
      const passage = await this.passage(p.passage_id, a);
      if (passage) out.push({ passage, quote: p.quote });
    }
    return out;
  }
  async passage(id: string, a: Ask) {
    const p = this.g.passages.find((x) => x.id === id);
    return p && this.see(p, a) ? p : null;
  }
  async why(id: string, a: Ask): Promise<Why> {
    const x = (await this.node(id, a)) ?? this.g.edges.find((e) => e.id === id && this.see(e, a));
    return { id, steps: x ? [{ type: 'origin', origin: x.origin, at: x.updated_at }] : [] };
  }
}

const execute: ExecutePlan = async (q, plan, a) => {
  const res: GNode[][] = [];
  for (const s of plan.steps) {
    if (s.op === 'thing') res.push(await q.findByName(s.name, { kind: s.kind }, a));
    else if (s.op === 'neighbors') res.push((await q.neighbors(res[s.of].map((n) => n.id), { rel: s.rel, dir: s.dir ?? 'out', kind: s.kind, when: s.when }, a)).map((x) => x.node));
    else res.push([]);
  }
  const passageIds = (ns: GNode[]) => ns.map((n) => `p:${n.id}#0`);
  return plan.pins.map((i) => passageIds(res[i]));
};

const embedder: Embedder = {
  model: 'toy-3',
  dim: 3,
  embedDocs: async (ts) => ts.map((t) => new Float32Array([t.length % 3, 1, 0])),
  embedQuery: async () => new Float32Array([1, 0, 0]),
};

async function main() {
  // Stable ids.
  ok(nodeId('s', 'thing', 'k') === nodeId('s', 'thing', 'k') && nodeId('s', 'thing', 'k') !== nodeId('t', 'thing', 'k'), 'thing ids are stable and scoped');
  ok(nodeId('s', 'record', 'notes:n1') === 'r:notes:n1' && nodeId(null, 'approved', 'page:x') === 'page:x', 'record and approved ids stay readable');
  ok(edgeId('a', 'r', 'b') === edgeId('a', 'r', 'b') && edgeId('a', 'r', 'b') !== edgeId('b', 'r', 'a'), 'edge ids are stable and directed');
  ok(parseOrigin('ai:toy@1')?.type === 'ai' && parseOrigin('nope:1') === null && parseOrigin('rule:') === null, 'origins parse');
  ok(edgeTrueOn({ valid_from: '2025-01', valid_until: '2025-06-01' }, '2025-03-10') && !edgeTrueOn({ valid_from: null, valid_until: 'ended' }, '2025-03-10'), 'edge asOf');
  ok(nodeTrueOn({ first_on: '2024', ended: null }, '2025-01-01') && !nodeTrueOn({ first_on: '2026', ended: null }, '2025-01-01'), 'node asOf');

  // Schema rules.
  const g = derive(rows, SCOPE, []);
  const plant = g.nodes.find((n) => n.key === 'species:fernwort')!;
  const place = g.nodes.find((n) => n.key === 'name:brenmoor ridge')!;
  const person = g.nodes.find((n) => n.key === 'name:ilo varen')!;
  const bad: GEdge = { ...g.edges[0], id: 'x', a: plant.id, rel: 'mentions', b: place.id, origin: 'ai:toy@1' };
  ok(compiled.checkEdge(bad, 'plant', 'place', true)?.rule === 'wrong_kind_from', 'a plant cannot "mention"');
  ok(compiled.checkEdge({ ...bad, rel: 'seen at', a: g.nodes.find((n) => n.kind === 'sighting')!.id }, 'sighting', 'place', false)?.rule === 'origin_not_allowed', 'the AI may not make a rel without "ai"');
  ok(compiled.aiRels('plant', 'place').join() === 'grows at', 'only "grows at" may be suggested by the AI');
  ok(compiled.checkCardinality([...g.edges, { ...g.edges.find((e) => e.rel === 'seen at')!, id: 'dup', b: person.id }], (id) => g.nodes.find((n) => n.id === id)?.kind).length === 1, 'cardinality: one "seen at" per sighting');

  // Query layer.
  const q: GraphQuery = new MemoryQuery(g);
  const dev: Ask = { scope: SCOPE, audience: 'device' };
  const cloud: Ask = { scope: SCOPE, audience: 'cloud' };
  const at = await q.neighbors(plant.id, { rel: 'grows at' }, dev);
  ok(at.length === 1 && at[0].node.id === place.id, 'neighbors: fernwort grows at Brenmoor Ridge');
  const notesDev = await q.neighbors(person.id, { rel: 'mentions', dir: 'in' }, dev);
  const notesCloud = await q.neighbors(person.id, { rel: 'mentions', dir: 'in' }, cloud);
  ok(notesDev.length === 2 && notesCloud.length === 1, 'audience cloud drops the private note');
  ok((await q.passage(`p:r:notes:n2#0`, cloud)) === null && (await q.passage(`p:r:notes:n2#0`, dev)) !== null, 'audience cloud drops the private passage');
  ok((await q.neighbors(plant.id, { rel: 'is', dir: 'in' }, { scope: 'scope-b', audience: 'device' })).length === 0, 'another scope sees nothing');
  const p = await q.path(person.id, plant.id, { maxHops: 3 }, dev);
  ok(!!p && p.nodes[0].id === person.id && p.nodes[p.nodes.length - 1].id === plant.id && p.edges.length === p.nodes.length - 1, 'path: person → note → plant');
  const m = await q.match({ start: { kind: 'sighting' }, hops: [{ dir: 'out', rel: 'seen at', to: { kind: 'place' } }] }, dev);
  ok(m.length === 3 && m.every((b) => b.nodes.length === 2 && b.edges.length === 1), 'match: sightings seen at a place');
  ok((await q.match({ start: { kind: 'sighting' }, hops: [{ dir: 'out', rel: 'seen at', to: { kind: 'place' } }], when: { asOf: '2025-05-01' } }, dev)).length === 1, 'match asOf May: one sighting so far');
  const s = await q.series(plant.id, {}, dev);
  ok(s.n === 3 && s.first?.value === 3 && s.last?.value === 12 && s.change === 9 && s.max?.value === 12, 'series: 3 → 12 stems');
  const proofEdge = g.edges.find((e) => e.rel === 'mentions' && e.b === person.id)!;
  ok((await q.proofOf(proofEdge.id, dev)).length === 1, 'proofOf: the passage that proves a mention');
  ok((await q.why(plant.id, dev)).steps[0]?.type === 'origin', 'why: starts at the origin');

  // Decisions survive a rebuild (by keys).
  const reject: DecisionBody = { kind: 'reject', target: { edge: { a: 'species:fernwort', rel: 'grows at', b: 'name:brenmoor ridge' } } };
  const g2 = derive(rows, SCOPE, [reject]);
  ok(!g2.edges.some((e) => e.rel === 'grows at') && g2.edges.length === g.edges.length - 1, 'a reject decision drops the edge on rebuild');
  ok(derive(rows, SCOPE, [reject]).edges.map((e) => e.id).join() === g2.edges.map((e) => e.id).join(), 'rebuilding twice gives the same edges');

  // Planned steps give search's pins shape.
  const plan: Plan = { steps: [{ op: 'thing', name: 'fernwort' }, { op: 'neighbors', of: 0, rel: ['is'], dir: 'in', kind: ['sighting'] }], pins: [1] };
  const pins: Pins = await execute(q, plan, dev);
  const searchPins: string[][] = pins;
  ok(searchPins.length === 1 && searchPins[0].length === 3, 'a plan returns pins: one group of three passages');

  // Embedder.
  ok((await embedder.embedQuery('x')).length === embedder.dim && (await embedder.embedDocs(['a', 'bb'])).length === 2, 'embedder contract');

  console.log(`${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
  console.log('✓ pocket-graph contracts hold');
}
void main();
