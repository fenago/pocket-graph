/**
 * `supersedes` (src/core/schema.ts RelDef, src/derive/derive.ts). SYNTHETIC DATA ONLY.
 *
 * A rel that may hold several at once but moves over time: a gauge read at the Old Shed from 2020 to 2022, then
 * every reading at the New Shed from 2023. Without `supersedes` both links stay open forever (the rows never say
 * the old one ended). With it:
 *  - the old link ends on the last day it was seen (2022-11-01), the new one stays open;
 *  - the old place, with no link to it still open, is in the past; the new place is current;
 *  - two places used side by side (readings alternate) both stay open: only a link last seen before another began
 *    is replaced;
 *  - defineSchema refuses `supersedes` without `temporal`.
 * Run: bun test/supersedes-selftest.ts
 */
import type { EdgeIn, GraphPlugin, RecordIn, Schema, ThingKeyOut } from '../src/core';
import { derive } from '../src/derive';
import { defineSchema, SchemaDefinitionError } from '../src/schema';

declare const process: { exit(code: number): never };
let pass = 0;
const fails: string[] = [];
const ok = (c: unknown, m: string) => (c ? pass++ : fails.push(m));

type Rows = { places: { id: string; name: string }[]; readings: { id: string; gauge: string; place: string; day: string }[] };
const schema = (supersedes: boolean): Schema => ({
  name: 'sheds',
  rev: '1',
  kinds: { place: { layer: ['record', 'thing'] }, gauge: { layer: 'thing' }, reading: { layer: 'record' } },
  rels: {
    is: { from: '*', to: '*', madeBy: ['record', 'rule', 'decision'] },
    'read at': { from: ['gauge'], to: ['place'], temporal: true, supersedes, madeBy: ['record', 'decision'] },
    'mentioned with': { from: '*', to: '*', symmetric: true, madeBy: ['rule'] },
  },
});
const key = (kind: string, name: string) => `${kind}:${name.toLowerCase()}`;
const plugin = (s: Schema): GraphPlugin<Rows> => ({
  schema: s,
  records: (r) => [
    ...r.places.map((p): RecordIn => ({ ref: `places:${p.id}`, layer: 'record', kind: 'place', name: p.name, text: p.name, date: null, ended: null, sensitive: false, suggested: false, props: {}, origin: `record:places:${p.id}` })),
    ...r.readings.map((x): RecordIn => ({ ref: `readings:${x.id}`, layer: 'record', kind: 'reading', name: `${x.gauge} ${x.day}`, text: `${x.gauge} read on ${x.day}`, date: x.day, ended: null, sensitive: false, suggested: false, props: { gauge: x.gauge }, origin: `record:readings:${x.id}` })),
  ],
  thingKey(r): ThingKeyOut | null {
    if (r.kind === 'reading') return { key: key('gauge', String(r.props.gauge)), kind: 'gauge', name: String(r.props.gauge), code: null, names: [String(r.props.gauge)] };
    return { key: key(r.kind, r.name), kind: r.kind, name: r.name, code: null, names: [r.name] };
  },
  textThings: () => [],
  edges({ rows, byKey }) {
    const name = new Map(rows.places.map((p) => [p.id, p.name]));
    // One link per reading; derive folds them into one per gauge and place (from = first day, last seen = last day).
    return rows.readings.map((x): EdgeIn => ({ a: byKey('thing', key('gauge', x.gauge))!.id, rel: 'read at', b: byKey('thing', key('place', name.get(x.place)!))!.id, origin: `record:readings:${x.id}`, valid_from: x.day }));
  },
});

const places = [
  { id: 'old', name: 'Old Shed' },
  { id: 'new', name: 'New Shed' },
  { id: 'east', name: 'East Bed' },
  { id: 'west', name: 'West Bed' },
];
const readings = [
  // Rain gauge: moved from the Old Shed to the New Shed.
  ...['2020-03-01', '2021-06-01', '2022-11-01'].map((day, i) => ({ id: `r-old-${i}`, gauge: 'Rain', place: 'old', day })),
  ...['2023-02-01', '2024-05-01', '2026-10-01'].map((day, i) => ({ id: `r-new-${i}`, gauge: 'Rain', place: 'new', day })),
  // Frost gauge: read at both beds, turn about, the whole time.
  ...['2021-01-01', '2022-01-01', '2023-01-01', '2024-01-01', '2025-01-01', '2026-01-01'].map((day, i) => ({ id: `f-${i}`, gauge: 'Frost', place: i % 2 ? 'west' : 'east', day })),
];
const rows: Rows = { places, readings };

const graphOf = (sup: boolean) => derive(plugin(schema(sup)), rows, 'x', { schema: defineSchema(schema(sup)) }).graph;
const linkOf = (g: ReturnType<typeof graphOf>, gauge: string, place: string) => {
  const a = g.nodes.find((n) => n.layer === 'thing' && n.name === gauge)!.id;
  const b = g.nodes.find((n) => n.layer === 'thing' && n.name === place)!.id;
  return g.edges.find((e) => e.a === a && e.rel === 'read at' && e.b === b);
};
const stateOf = (g: ReturnType<typeof graphOf>, name: string) => g.nodes.find((n) => n.layer === 'thing' && n.name === name)?.state;

// Without supersedes: nothing in the rows ends the old link.
const g0 = graphOf(false);
ok(linkOf(g0, 'Rain', 'Old Shed')?.valid_until == null, 'without supersedes the old link stays open (the rows never end it)');

// With supersedes.
const g = graphOf(true);
const oldL = linkOf(g, 'Rain', 'Old Shed');
const newL = linkOf(g, 'Rain', 'New Shed');
ok(oldL?.valid_from === '2020-03-01' && oldL?.valid_until === '2022-11-01', `old link: 2020-03-01 to its last day, 2022-11-01 (${oldL?.valid_from}..${oldL?.valid_until})`);
ok(newL?.valid_from === '2023-02-01' && newL?.valid_until == null, `new link: from 2023-02-01, still open (${newL?.valid_from}..${newL?.valid_until})`);
ok(stateOf(g, 'Old Shed') === 'past', `the old place is in the past (${stateOf(g, 'Old Shed')})`);
ok(stateOf(g, 'New Shed') === 'current', `the new place is current (${stateOf(g, 'New Shed')})`);
// Side by side: each bed's link began before the other's was last seen, so neither replaced the other.
ok(linkOf(g, 'Frost', 'East Bed')?.valid_until == null && linkOf(g, 'Frost', 'West Bed')?.valid_until == null, 'two places used side by side both stay open');
ok(stateOf(g, 'East Bed') === 'current' && stateOf(g, 'West Bed') === 'current', 'and both stay current');

// The schema refuses supersedes without temporal: only an edge with valid_until can end.
let refused = false;
try {
  defineSchema({ ...schema(true), rels: { ...schema(true).rels, 'read at': { from: ['gauge'], to: ['place'], supersedes: true, madeBy: ['record'] } } });
} catch (e) {
  refused = e instanceof SchemaDefinitionError && /supersedes needs temporal/.test(String((e as Error).message ?? e) + JSON.stringify((e as { problems?: string[] }).problems ?? []));
}
ok(refused, 'defineSchema refuses supersedes without temporal');

console.log(`supersedes-selftest: ${pass} passed, ${fails.length} failed`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);
