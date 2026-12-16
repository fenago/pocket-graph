/**
 * pocket-graph schema (docs/design.md §3). Synthetic data only. Checks:
 *  1. defineSchema: refuses contradictory schemas; the generic rules (layers, codes, props, kinds at the ends,
 *     origins, same family, self links, proof, cardinality with whileCurrent, symmetric rels, aiRels), on a
 *     made-up field-notes schema.
 *  2. checkDerived: 'throw' throws with every violation; 'quarantine' moves misfits (and edges to them) into
 *     DerivedGraph.quarantine with stable ids, and leaves the rest untouched.
 *  3. The rules about who may make a link, on a small field-guide schema: the AI only suggests, with its quote;
 *     a rel only an approved source makes is refused to everyone else and never offered to the AI.
 *  4. Everything `derive` makes from the garden fixture (garden.ts, 1x and 10x) fits the garden schema; a schema
 *     that lacks a rel sets those edges aside instead of losing them.
 * Run: bun test/schema-selftest.ts
 */
import { defineSchema, checkDerived, relFits, SchemaDefinitionError, SchemaViolationError, violationText } from '../src/schema';
import { edgeId, nodeId, type DerivedGraph, type GEdge, type GNode, type Origin } from '../src/core/model';
import type { Schema, Violation } from '../src/core/schema';
import { derive } from '../src/derive';
import { gardenPlugin, gardenRows, gardenSchema } from './garden';

declare const process: { exit(code: number): never };
const T0 = performance.now();
let pass = 0;
const fails: string[] = [];
const ok = (c: unknown, m: string) => (c ? pass++ : fails.push(m));
const throws = (f: () => unknown, test: (e: unknown) => boolean = () => true) => {
  try {
    f();
    return false;
  } catch (e) {
    return test(e);
  }
};

// ---------- helpers: v3 nodes and edges ----------

let tick = 1;
const node = (scope: string | null, layer: GNode['layer'], kind: string, key: string, o: Partial<GNode> = {}): GNode => ({
  id: nodeId(scope, layer, key),
  scope,
  layer,
  kind,
  key,
  name: key,
  code_system: null,
  code: null,
  state: 'current',
  first_on: null,
  last_on: null,
  ended: null,
  sensitive: false,
  suggested: false,
  props: {},
  origin: `record:${key}` as Origin,
  run_id: null,
  h: String(tick++),
  updated_at: 0,
  ...o,
});
const edge = (scope: string | null, a: string, rel: string, b: string, origin: Origin, o: Partial<GEdge> = {}): GEdge => ({
  id: edgeId(a, rel, b),
  scope,
  a,
  rel,
  b,
  confidence: 1,
  weight: 1,
  suggested: false,
  valid_from: null,
  valid_until: null,
  last_seen: null,
  sensitive: false,
  origin,
  run_id: null,
  h: String(tick++),
  updated_at: 0,
  ...o,
});
const graph = (scope: string | null, nodes: GNode[], edges: GEdge[], proofs: DerivedGraph['proofs'] = []): DerivedGraph => ({
  scope,
  nodes,
  names: nodes.map((n) => ({ node_id: n.id, scope, name: n.name })),
  edges,
  proofs,
  passages: [],
  mentions: [],
  quarantine: [],
});

// ---------- 1. defineSchema, generic (a made-up field-notes app) ----------

const FIELD: Schema = {
  name: 'field-notes',
  rev: '1',
  kinds: {
    person: { layer: ['thing', 'record'] },
    place: { layer: 'thing', props: { region: { type: 'string', indexed: true, enum: ['north', 'south'] } } },
    plant: { layer: 'thing', codes: ['species'] },
    note: { layer: ['record', 'source'], props: { day: { type: 'day' }, stars: { type: 'number' }, done: { type: 'boolean' } } },
    trip: { layer: 'record', props: { km: { type: 'number' } }, required: ['km'] },
    hut: { layer: 'thing' },
  },
  rels: {
    is: { from: '*', to: ['person', 'place', 'plant'], card: { out: 'one' }, madeBy: ['record', 'rule'] },
    mentions: { from: ['note'], to: '*', madeBy: ['rule'], proof: 'required' },
    'lives at': { from: ['person'], to: ['place', 'hut'], temporal: true, card: { out: 'one', whileCurrent: true }, madeBy: ['record', 'decision'] },
    'grows at': { from: ['plant'], to: ['place'], madeBy: ['rule', 'decision', 'ai'], aiMay: 'suggest' },
    'seen near': { from: ['plant'], to: ['place', 'hut'], madeBy: ['rule', 'ai'], aiMay: 'suggest' },
    'same as': { from: '*', to: '*', symmetric: true, sameFamily: [['place', 'hut']], madeBy: ['rule', 'decision'] },
    'walked with': { from: ['person'], to: ['person'], symmetric: true, madeBy: ['record'] },
    'surveyed by': { from: ['place'], to: ['person'], madeBy: ['approved'] },
  },
};
const fc = defineSchema(FIELD);
ok(fc.onViolation === 'throw', 'default onViolation is throw');
ok(defineSchema(FIELD, { onViolation: 'quarantine' }).onViolation === 'quarantine', 'onViolation option is kept');
ok(fc.kind('plant')?.codes?.[0] === 'species' && fc.rel('mentions')?.proof === 'required' && !fc.kind('nope'), 'kind() and rel() read the schema');

const bad = (patch: (s: Schema) => void, word: RegExp, name: string) => {
  const s = JSON.parse(JSON.stringify(FIELD)) as Schema;
  patch(s);
  ok(
    throws(
      () => defineSchema(s),
      (e) => e instanceof SchemaDefinitionError && e.problems.some((p) => word.test(p)),
    ),
    `defineSchema refuses: ${name}`,
  );
};
bad((s) => ((s.rels.mentions as unknown as { to: string[] }).to = ['ghost']), /unknown kind "ghost"/, 'a rel naming an unknown kind');
bad((s) => ((s.rels['grows at'] as unknown as { madeBy: string[] }).madeBy = ['rule']), /aiMay is set but 'ai'/, "aiMay without 'ai' in madeBy");
bad((s) => delete (s.rels['lives at'] as { temporal?: boolean }).temporal, /whileCurrent needs temporal/, 'whileCurrent without temporal');
bad((s) => ((s.kinds.trip as unknown as { required: string[] }).required = ['miles']), /required prop "miles"/, 'a required prop not declared');
bad((s) => ((s.kinds.hut as { layer: string }).layer = 'cloud'), /unknown layer/, 'an unknown layer');
bad((s) => ((s.rels.is as unknown as { madeBy: string[] }).madeBy = []), /madeBy is empty/, 'empty madeBy');
bad((s) => ((s.rels['walked with'] as unknown as { to: string[] }).to = ['place']), /symmetric needs the same kinds/, 'symmetric with different ends');
bad((s) => ((s.rels['same as'] as unknown as { sameFamily: string[][] }).sameFamily = [['place', 'cave']]), /sameFamily names unknown kind "cave"/, 'a family naming an unknown kind');
bad((s) => ((s.kinds.note as { props: Record<string, { type: string }> }).props.day.type = 'date'), /unknown type "date"/, 'an unknown prop type');
bad((s) => (s.rev = ''), /rev is empty/, 'an empty rev');

const S = 'p1';
const ada = node(S, 'thing', 'person', 'person:ada');
const ben = node(S, 'thing', 'person', 'person:ben');
const ridge = node(S, 'thing', 'place', 'place:ridge', { props: { region: 'north' } });
const hut = node(S, 'thing', 'hut', 'hut:red');
const fern = node(S, 'thing', 'plant', 'plant:fern', { code_system: 'species', code: 'f-1' });
const note = node(S, 'source', 'note', 'notes:n1', { props: { day: '2025-04', stars: 3, done: true } });
const trip = node(S, 'record', 'trip', 'trips:t1', { props: { km: 12 } });
const kindsF = new Map([ada, ben, ridge, hut, fern, note, trip].map((n) => [n.id, n.kind]));
const kf = (id: string) => kindsF.get(id);
const rule = (v: Violation | null) => v?.rule ?? null;

for (const n of [ada, ridge, hut, fern, note, trip]) ok(fc.checkNode(n) === null, `node fits: ${n.key}`);
ok(rule(fc.checkNode({ ...ada, kind: 'ghost' })) === 'unknown_kind', 'unknown kind');
ok(rule(fc.checkNode({ ...trip, layer: 'thing' })) === 'wrong_layer', 'wrong layer');
ok(rule(fc.checkNode({ ...ridge, code_system: 'species', code: 'x' })) === 'bad_code_system', 'a code system the kind may not carry');
ok(rule(fc.checkNode({ ...fern, code_system: 'genus' })) === 'bad_code_system', 'an unknown code system');
ok(rule(fc.checkNode({ ...fern, code_system: null })) === 'bad_code_system', 'a code without a system');
ok(rule(fc.checkNode({ ...trip, props: {} })) === 'missing_prop', 'missing required prop');
ok(rule(fc.checkNode({ ...trip, props: { km: null } })) === 'missing_prop', 'required prop null');
ok(rule(fc.checkNode({ ...ridge, props: { region: 'east' } })) === 'bad_prop', 'a value outside a closed list');
ok(rule(fc.checkNode({ ...note, props: { day: '15/06/2024' } })) === 'bad_prop', 'a day that is not ISO');
ok(rule(fc.checkNode({ ...note, props: { day: '2024-13-01' } })) === 'bad_prop', 'a day with month 13');
ok(rule(fc.checkNode({ ...note, props: { stars: '3' } })) === 'bad_prop', 'a number given as text');
ok(rule(fc.checkNode({ ...note, props: { stars: Number.NaN } })) === 'bad_prop', 'NaN is not a number');
ok(rule(fc.checkNode({ ...note, props: { done: 1 } })) === 'bad_prop', 'a boolean given as 1');
ok(fc.checkNode({ ...note, props: { other: 'x' } }) === null, 'undeclared props are allowed (plug-ins add display props)');
ok(rule(fc.checkNode({ ...ada, origin: 'nonsense' as Origin })) === 'origin_not_allowed', 'a node with no parseable origin');

const ce = (e: GEdge, proof = false) => rule(fc.checkEdge(e, kf(e.a) ?? '?', kf(e.b) ?? '?', proof));
ok(ce(edge(S, trip.id, 'is', ada.id, 'record:trips:t1')) === null, 'edge fits');
ok(ce(edge(S, ada.id, 'flies to', ridge.id, 'rule:x')) === 'unknown_rel', 'unknown rel');
ok(ce(edge(S, ada.id, 'walked with', ada.id, 'record:x')) === 'self_link', 'self link');
ok(ce(edge(S, fern.id, 'grows at', ridge.id, 'record:x')) === 'origin_not_allowed', 'an origin type the rel does not allow');
ok(ce(edge(S, ada.id, 'lives at', ridge.id, 'ai:some-model@1')) === 'origin_not_allowed', 'the AI may not make a rel without ai in madeBy');
ok(ce(edge(S, ridge.id, 'surveyed by', ada.id, 'rule:x')) === 'origin_not_allowed', 'an approved-only rel made by a rule');
ok(ce(edge(S, ridge.id, 'surveyed by', ada.id, 'bogus' as Origin)) === 'origin_not_allowed', 'an edge with no parseable origin');
ok(ce(edge(S, ridge.id, 'lives at', hut.id, 'record:x')) === 'wrong_kind_from', 'wrong kind at the start');
ok(ce(edge(S, ada.id, 'lives at', fern.id, 'record:x')) === 'wrong_kind_to', 'wrong kind at the end');
ok(ce(edge(S, ridge.id, 'same as', hut.id, 'rule:x')) === null, 'same as within a family');
ok(ce(edge(S, ada.id, 'same as', ben.id, 'rule:x')) === null, 'same as: the same kind is always one family');
ok(ce(edge(S, ridge.id, 'same as', fern.id, 'rule:x')) === 'same_family', 'same as across families');
ok(ce(edge(S, note.id, 'mentions', fern.id, 'rule:x')) === 'proof_required', 'proof required and missing');
ok(ce(edge(S, note.id, 'mentions', fern.id, 'rule:x'), true) === null, 'proof required and present');
ok(ce(edge(S, ben.id, 'walked with', ada.id, 'record:x')) === null, 'a symmetric rel fits either way');
ok(rule(fc.checkEdge(edge(S, ada.id, 'walked with', ridge.id, 'record:x'), 'person', 'place', false)) === 'wrong_kind_to', 'a symmetric rel still checks kinds');

// Cardinality: one current home; an ended one or a suggested one is fine; the kept one is the person's fix.
const home1 = edge(S, ada.id, 'lives at', ridge.id, 'record:people:ada', { last_seen: '2024-01' });
const home2 = edge(S, ada.id, 'lives at', hut.id, 'decision:d1', { last_seen: '2023-01' });
const cv = fc.checkCardinality([home1, home2], kf);
ok(cv.length === 1 && cv[0].rule === 'cardinality' && cv[0].id === home1.id, `two current homes: one violation, the person's own fix kept (${cv.map((v) => v.id)})`);
ok(fc.checkCardinality([home1, { ...home2, valid_until: '2023-06' }], kf).length === 0, 'an ended second home is history, not a violation');
ok(fc.checkCardinality([home1, { ...home2, valid_until: 'ended' }], kf).length === 0, "ended on an unknown day ('ended') counts as ended");
ok(fc.checkCardinality([home1, { ...home2, suggested: true }], kf).length === 0, 'a suggested edge never breaks a cardinality');
const is1 = edge(S, trip.id, 'is', ada.id, 'record:x', { valid_until: '2020' });
const is2 = edge(S, trip.id, 'is', ben.id, 'record:x');
ok(fc.checkCardinality([is1, is2], kf).length === 1, 'without whileCurrent, ended edges count too');
const third = edge(S, ada.id, 'lives at', node(S, 'thing', 'place', 'place:vale').id, 'record:x', { last_seen: '2022' });
ok(fc.checkCardinality([home1, home2, third], kf).length === 2, 'three current homes: two violations');

ok(JSON.stringify(fc.aiRels('plant', 'place')) === JSON.stringify(['grows at', 'seen near']), `aiRels(plant, place) (${fc.aiRels('plant', 'place')})`);
ok(JSON.stringify(fc.aiRels('plant', 'hut')) === JSON.stringify(['seen near']), 'aiRels(plant, hut)');
ok(fc.aiRels('place', 'plant').length === 0 && fc.aiRels('person', 'place').length === 0, 'aiRels: direction matters, non-AI rels never offered');
ok(relFits(fc, 'same as', 'hut', 'place') && !relFits(fc, 'same as', 'hut', 'plant') && relFits(fc, 'walked with', 'person', 'person'), 'relFits');

// ---------- 2. checkDerived ----------

const g = graph(
  S,
  [ada, ben, ridge, hut, fern, note, trip, { ...node(S, 'thing', 'ghost', 'ghost:1') }],
  [
    edge(S, trip.id, 'is', ada.id, 'record:trips:t1'),
    home1,
    home2,
    edge(S, note.id, 'mentions', fern.id, 'rule:mentions'),
    edge(S, note.id, 'mentions', ridge.id, 'rule:mentions'),
    edge(S, fern.id, 'grows at', ridge.id, 'ai:some-model@1', { suggested: true }),
    edge(S, ridge.id, 'same as', fern.id, 'rule:x'),
    edge(S, note.id, 'mentions', nodeId(S, 'thing', 'ghost:1'), 'rule:mentions'),
    edge(S, ada.id, 'walked with', 'a:shared-page', 'record:x'),
  ],
  [{ edge_id: edgeId(note.id, 'mentions', fern.id), passage_id: 'p1', quote: 'fern' }],
);
const thrown = (() => {
  try {
    checkDerived(fc, g);
    return null;
  } catch (e) {
    return e;
  }
})();
ok(thrown instanceof SchemaViolationError && thrown.violations.length === 6, `throw mode throws with every violation (${(thrown as SchemaViolationError)?.violations?.map((v) => v.rule)})`);
const qd = checkDerived(fc, g, { onViolation: 'quarantine', run_id: 'run-1', now: () => 42, kindOf: (id) => (id === 'a:shared-page' ? 'place' : undefined) });
const qRules = qd.graph.quarantine.map((q) => `${q.target}:${q.rule}`).sort();
ok(
  JSON.stringify(qRules) === JSON.stringify(['edge:cardinality', 'edge:proof_required', 'edge:same_family', 'edge:unknown_kind', 'edge:wrong_kind_to', 'node:unknown_kind']),
  `quarantine mode sets aside each misfit (${qRules})`,
);
ok(qd.graph.nodes.length === 7 && !qd.graph.nodes.some((n) => n.kind === 'ghost'), 'the misfit node is out of nodes');
ok(!qd.graph.names.some((x) => x.node_id === nodeId(S, 'thing', 'ghost:1')), 'its names are out too');
ok(qd.graph.edges.length === 4, `the fitting edges stay (${qd.graph.edges.length})`);
ok(qd.graph.quarantine.every((q) => q.run_id === 'run-1' && q.at === 42 && q.scope === S && q.origin === q.item.origin), 'quarantine rows carry run, time, scope, origin');
const again = checkDerived(fc, g, { onViolation: 'quarantine', kindOf: (id) => (id === 'a:shared-page' ? 'place' : undefined) });
ok(JSON.stringify(again.graph.quarantine.map((q) => q.id)) === JSON.stringify(qd.graph.quarantine.map((q) => q.id)), 'quarantine ids are stable across rebuilds');
ok(qd.graph.proofs.length === 1, 'proofs of kept edges stay');
const clean = graph(S, [ada, ridge], [edge(S, ada.id, 'lives at', ridge.id, 'record:x')]);
ok(checkDerived(fc, clean).graph === clean, 'a clean graph comes back as it is');
ok(/doesn't fit/.test(violationText(fc, { rule: 'wrong_kind_to', target: 'edge', id: 'x', message: '' }, { aKind: 'person', bKind: 'plant', rel: 'lives at' })), 'violationText says it in plain words');

// ---------- 3. who may make a link ----------

const guide = defineSchema(
  {
    name: 'field-guide',
    rev: 'g1',
    kinds: { plant: { layer: ['thing', 'approved'] }, habitat: { layer: ['thing', 'approved'] }, person: { layer: 'thing' } },
    rels: {
      likes: { from: ['plant'], to: ['habitat'], madeBy: ['record', 'ai', 'decision'], aiMay: 'suggest', proof: 'required' },
      'kept by': { from: ['plant'], to: ['person'], card: { out: 'one', whileCurrent: true }, temporal: true, madeBy: ['record', 'rule', 'decision'] },
      'comes before': { from: ['plant'], to: ['plant'], madeBy: ['approved'], proof: 'required' },
    },
  } satisfies Schema,
  { onViolation: 'throw' },
);
const moss = node(S, 'thing', 'plant', 'plant:moss');
const pageA = node(null, 'approved', 'plant', 'plant:page-a');
const pageB = node(null, 'approved', 'plant', 'plant:page-b');
const bank = node(S, 'thing', 'habitat', 'habitat:bank');
const oda = node(S, 'thing', 'person', 'person:oda');
const ilo = node(S, 'thing', 'person', 'person:ilo');
const gk = new Map([moss, pageA, pageB, bank, oda, ilo].map((n) => [n.id, n.kind]));
const ge = (e: GEdge, proof = false) => rule(guide.checkEdge(e, gk.get(e.a)!, gk.get(e.b)!, proof));
ok(ge(edge(S, moss.id, 'likes', bank.id, 'ai:some-model@1', { suggested: true }), true) === null, 'an AI suggestion with its quote fits');
ok(ge(edge(S, moss.id, 'likes', bank.id, 'ai:some-model@1', { suggested: true })) === 'proof_required', 'an AI suggestion without its quote is caught');
ok(ge(edge(S, moss.id, 'likes', bank.id, 'ai:some-model@1'), true) === 'origin_not_allowed', 'a confirmed (not suggested) ai: edge is refused');
ok(ge(edge(S, moss.id, 'kept by', oda.id, 'ai:some-model@1', { suggested: true })) === 'origin_not_allowed', 'the AI may not make a rel it is not listed for');
for (const o of ['ai:some-model@1', 'rule:x', 'record:x', 'decision:d1'] as Origin[]) ok(ge(edge(null, pageA.id, 'comes before', pageB.id, o), true) === 'origin_not_allowed', `${o} may not make an approved-only rel`);
ok(ge(edge(null, pageA.id, 'comes before', pageB.id, 'approved:2026-12'), true) === null, 'approved content makes it, with its source');
ok(ge(edge(null, pageA.id, 'comes before', pageB.id, 'approved:2026-12')) === 'proof_required', 'an approved link without its source is caught');
const offered = new Set(['plant', 'habitat', 'person'].flatMap((x) => ['plant', 'habitat', 'person'].flatMap((y) => guide.aiRels(x, y))));
ok(JSON.stringify([...offered]) === '["likes"]' && guide.aiRels('plant', 'habitat').includes('likes') && !guide.aiRels('habitat', 'plant').length, `the AI is offered only what it may suggest, in its direction (${[...offered]})`);
const keepers = [edge(S, moss.id, 'kept by', oda.id, 'record:x', { last_seen: '2026-01' }), edge(S, moss.id, 'kept by', ilo.id, 'rule:text', { last_seen: '2025-01' })];
ok(guide.checkCardinality(keepers, (id) => gk.get(id)).length === 1, 'two current keepers: a finding');
ok(guide.checkCardinality([keepers[0], { ...keepers[1], valid_until: '2025-06' }], (id) => gk.get(id)).length === 0, 'a former keeper is history');

// ---------- 4. what derive makes fits its schema ----------

const garden = defineSchema(gardenSchema, { onViolation: 'throw' });
for (const scale of [1, 10]) {
  const rows = gardenRows(scale);
  for (const scope of ['una', 'bram']) {
    const made = derive(gardenPlugin, rows, scope).graph;
    const res = checkDerived(garden, made, { onViolation: 'quarantine' });
    for (const v of res.violations.slice(0, 3)) console.log(`  ${scope} ${scale}x: ${v.rule} ${v.message}`);
    ok(made.edges.length > 0 && !res.violations.length, `${scope} ${scale}x: everything derive makes fits (${made.nodes.length} nodes, ${made.edges.length} edges, ${res.violations.length} misfits)`);
  }
}
{
  const { likes: _likes, ...rels } = gardenSchema.rels;
  void _likes;
  const narrow = defineSchema({ ...gardenSchema, rev: '1-narrow', rels }, { onViolation: 'quarantine' });
  const whole = derive(gardenPlugin, gardenRows(), 'una').graph;
  const out = derive(gardenPlugin, gardenRows(), 'una', { schema: narrow }).graph;
  const n = whole.edges.filter((e) => e.rel === 'likes').length;
  ok(n > 0 && out.quarantine.length === n && out.quarantine.every((q) => q.rule === 'unknown_rel') && out.edges.length === whole.edges.length - n, `derive with a schema sets misfits aside (${out.quarantine.length} of ${n})`);
  ok(throws(() => derive(gardenPlugin, gardenRows(), 'una', { schema: narrow, onViolation: 'throw' }), (e) => e instanceof SchemaViolationError), "derive in 'throw' mode throws on a misfit");
}

const ms = Math.round(performance.now() - T0);
console.log(`schema: ${pass} passed, ${fails.length} failed (${ms} ms)`);
for (const f of fails) console.log('✗', f);
process.exit(fails.length ? 1 : 0);
