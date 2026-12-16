/**
 * A whole PocketGraph plug-in: the rows, the schema, and what the rows mean. Copy this file to start your own.
 * All data here is made up.
 */
import { type DeriveCtxX, type PluginX, type Schema } from '../src';

// 1. Your app's rows. These stay the source of truth; the graph is worked out from them.
export const rows = {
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
export type Rows = typeof rows;

// 2. The schema: which things exist, and which links are allowed. Every write is checked against it.
export const schema: Schema = {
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
export const plugin: PluginX<Rows> = {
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
