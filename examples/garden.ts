/**
 * PocketGraph in one file. Run: bun run example
 *
 * A garden log: rows in, a graph out. Asks questions, says why a link exists, then makes a correction that
 * survives a rebuild, and undoes it. All data here is made up.
 */
import { bunSql } from '../adapters/bun-sqlite';
import { createDecisions, createGraphQuery, defineSchema, graphStore, nodeId, syncGraph, type DeriveCtxX, type PluginX, type Schema } from '../src';

// 1. Your app's rows. These stay the source of truth; the graph is worked out from them.
const rows = {
  plants: [
    { id: 'p1', name: 'Fernwort', bed: 'b1', since: '2024-04-02' },
    { id: 'p2', name: 'Ashbell', bed: 'b1', since: '2025-03-11' },
    { id: 'p3', name: 'Ash bell', bed: 'b2', since: '2025-05-20' }, // the same plant, spelled another way
  ],
  beds: [{ id: 'b1', name: 'North Bed' }, { id: 'b2', name: 'Pond Edge' }],
  readings: [
    { id: 'r1', bed: 'North Bed', day: '2026-01-10', value: 38 },
    { id: 'r2', bed: 'North Bed', day: '2026-04-10', value: 33 },
    { id: 'r3', bed: 'North Bed', day: '2026-07-10', value: 27 },
  ],
};
type Rows = typeof rows;

// 2. The schema: which things exist, and which links are allowed. Every write is checked against it.
const schema: Schema = {
  name: 'garden',
  rev: '1',
  kinds: {
    plant: { layer: ['record', 'thing'] },
    bed: { layer: ['record', 'thing'] },
    moisture: { layer: 'record', props: { value: { type: 'number' }, unit: { type: 'string' }, observed_on: { type: 'day' }, bed: { type: 'string' } } },
  },
  rels: {
    is: { from: '*', to: '*', madeBy: ['record', 'rule', 'decision'] },
    'grows in': { from: ['plant'], to: ['bed'], temporal: true, madeBy: ['record', 'decision'], proof: 'required' },
    'mentioned with': { from: '*', to: '*', symmetric: true, madeBy: ['rule'] },
  },
};

// 3. The plug-in: what your rows mean. This is the only part you write for a new app.
const key = (kind: string, name: string) => `${kind}:${name.toLowerCase()}`;
const plugin: PluginX<Rows> = {
  schema,
  records: (r) => [
    ...r.plants.map((p) => {
      const bed = r.beds.find((b) => b.id === p.bed)!.name;
      return { ref: `plants:${p.id}`, layer: 'record' as const, kind: 'plant', name: p.name, text: `${p.name} grows in ${bed}`, date: p.since, ended: null, sensitive: false, suggested: false, props: {}, origin: `record:plants:${p.id}` as const };
    }),
    ...r.beds.map((b) => ({ ref: `beds:${b.id}`, layer: 'record' as const, kind: 'bed', name: b.name, text: b.name, date: null, ended: null, sensitive: false, suggested: false, props: {}, origin: `record:beds:${b.id}` as const })),
    ...r.readings.map((x) => ({ ref: `readings:${x.id}`, layer: 'record' as const, kind: 'moisture', name: `Moisture ${x.value}%`, text: `Moisture ${x.value}% in ${x.bed}`, date: x.day, ended: null, sensitive: false, suggested: false, props: { value: x.value, unit: '%', observed_on: x.day, bed: x.bed }, origin: `record:readings:${x.id}` as const })),
  ],
  thingKey: (r) => {
    const [kind, name] = r.kind === 'moisture' ? ['bed', String(r.props.bed)] : [r.kind, r.name];
    return { key: key(kind, name), kind, name, code: null, names: [name] };
  },
  textThings: () => [],
  // `thingOf(ref)` is the thing a row turned out to be, after the person's merges and splits. Use it, not a name.
  edges: ({ rows: r, thingOf, ownPassage }: DeriveCtxX<Rows>) =>
    r.plants.map((p) => {
      const bed = r.beds.find((b) => b.id === p.bed)!.name;
      const ref = `plants:${p.id}`;
      return { a: thingOf(ref)!, rel: 'grows in', b: thingOf(`beds:${p.bed}`)!, origin: `record:${ref}` as const, valid_from: p.since, valid_until: null, proof: { passage_id: ownPassage(ref)!, quote: `grows in ${bed}` } };
    }),
};

// 4. Build it. On a phone, swap bunSql() for expoSql(db). Nothing else changes.
const sql = bunSql();
const store = graphStore(sql);
const compiled = defineSchema(schema);
const scope = 'me';
const build = async () => {
  const r = await syncGraph(store, plugin, rows, scope, { schema: compiled, decisions: await decisions.active(scope) });
  return r.graph;
};
const decisions = createDecisions({ sql, schema: compiled, rebuild: build });
await store.ensure();
const g = await build();
console.log(`Built ${g.nodes.length} points and ${g.edges.length} links.\n`);

// 5. Ask. Every call says whose graph, and who will read the answer ('cloud' drops private rows).
const q = createGraphQuery(sql);
const me = { scope, audience: 'device' as const };
const bed = nodeId(scope, 'thing', 'bed:north bed');
const growing = async () => (await q.neighbors(bed, { rel: 'grows in', dir: 'in' }, me)).map((s) => s.node.name);

console.log('What grows in the North Bed?   ', (await growing()).join(', '));
console.log('What grew there in June 2024?  ', (await q.neighbors(bed, { rel: 'grows in', dir: 'in', when: { asOf: '2024-06-01' } }, me)).map((s) => s.node.name).join(', '));
const s = await q.series(bed, {}, me);
console.log(`How is its moisture changing?   ${s.first?.value}${s.unit} to ${s.last?.value}${s.unit} over ${s.n} readings`);
const [step] = await q.neighbors(bed, { rel: 'grows in', dir: 'in' }, me);
console.log(`How do we know?                 "${(await q.proofOf(step.edge.id, me))[0].quote}"\n`);

// 6. Correct it. "Ashbell" and "Ash bell" are one plant. The fix is applied on every rebuild until it is undone.
const plants = async () => (await q.nodes({ layer: 'thing', kind: 'plant' }, me)).map((n) => n.name).sort().join(', ');
console.log('Plants before the fix:', await plants());
const { id } = await decisions.decide(scope, { kind: 'merge', into: 'plant:ashbell', from: 'plant:ash bell' });
console.log('After "same plant":   ', await plants());
await build();
console.log('After a rebuild:      ', await plants());
await decisions.undo(id);
console.log('After undo:           ', await plants());
