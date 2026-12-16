/**
 * A made-up garden log: the generic fixture for the store, schema, query, plan and groups tests. Two people
 * ('una', 'bram') keep plants, take readings, go on outings and write notes; some rows are private. The rows go
 * through the real `derive`, so the tests run on what an app's plug-in would make. `gardenRows(scale)` adds
 * filler rows (more plants, readings, outings and notes of the same shape) for the timing checks.
 * Synthetic data only; every name is invented.
 */
import type { EdgeIn, GraphPlugin, RecordIn, Schema, ThingKeyOut } from '../src/core';
import { nodeId } from '../src/core';
import { QUERY_INDEXES, propIndexes } from '../src/query';
import { graphStore, syncGraph } from '../src/store';
import { bunSql } from '../adapters/bun-sqlite';

export const TODAY = '2026-12-15';
export const GARDEN_INDEXED_PROPS = ['flag'];

type Row = { id: string; scope: string; private?: boolean };
export type GardenRows = {
  people: (Row & { name: string; left?: string })[];
  places: (Row & { name: string; closed?: string })[];
  habitats: (Row & { name: string })[];
  plants: (Row & { name: string; also?: string[]; code?: string; from: string; until?: string; keeper: string; place: string; habitat: string })[];
  gauges: (Row & { name: string; also?: string[]; unit: string; place: string })[];
  readings: (Row & { gauge: string; day: string; value: number; high?: boolean })[];
  outings: (Row & { day: string; text: string; with: string })[];
  notes: (Row & { day: string; title: string; text: string })[];
};

const MOISTURE: [string, number][] = [
  ['2022-01-11', 38.9], ['2022-04-12', 38.1], ['2022-07-12', 37.4], ['2022-10-11', 37.0], ['2023-01-10', 36.1], ['2023-04-11', 35.8],
  ['2023-07-11', 36.4], ['2023-10-10', 35.2], ['2023-12-05', 34.9], ['2024-01-09', 34.6], ['2024-03-12', 34.0], ['2024-05-14', 33.1],
  ['2024-07-09', 33.5], ['2024-09-10', 32.2], ['2024-11-12', 31.7], ['2025-01-14', 31.0], ['2025-03-11', 30.4], ['2025-05-13', 30.2],
  ['2025-07-08', 29.5], ['2025-09-09', 28.8], ['2025-11-11', 28.4], ['2026-01-13', 28.0], ['2026-03-10', 27.9], ['2026-05-12', 27.5],
  ['2026-07-14', 27.1], ['2026-11-03', 26.8],
];

export function gardenRows(scale = 1): GardenRows {
  const s = 'una';
  const r: GardenRows = {
    people: [
      { id: 'ilo', scope: s, name: 'Ilo Varen', left: '2024-12-31' },
      { id: 'oda', scope: s, name: 'Oda Fenn' },
      { id: 'mira', scope: s, name: 'Mira Tolven' },
      { id: 'bea', scope: 'bram', name: 'Bea Corwick' },
    ],
    places: [
      { id: 'ford', scope: s, name: 'Tasselwick Ford', closed: '2024-12-31' },
      { id: 'glass', scope: s, name: 'Old Glasshouse' },
      { id: 'ridge', scope: s, name: 'Brenmoor Ridge' },
      { id: 'yard', scope: 'bram', name: 'Corwick Yard' },
    ],
    habitats: [
      { id: 'bank', scope: s, name: 'Shaded Bank' },
      { id: 'wet', scope: s, name: 'Wet Meadow' },
      { id: 'wall', scope: s, name: 'Dry Wall' },
      { id: 'bwet', scope: 'bram', name: 'Wet Meadow' },
    ],
    plants: [
      { id: 'fern', scope: s, name: 'Royal Fernwort', also: ['king fern'], code: 'fernwort', from: '2025-05-06', keeper: 'oda', place: 'glass', habitat: 'bank' },
      { id: 'moss', scope: s, name: 'Mossbell', code: 'mossbell', from: '2019-03-01', until: '2022-01-18', keeper: 'ilo', place: 'ford', habitat: 'wet' },
      { id: 'star', scope: s, name: 'Marsh Starleaf', code: 'starleaf', from: '2022-01-18', keeper: 'oda', place: 'glass', habitat: 'wet' },
      { id: 'pepper', scope: s, name: 'Wallpepper', code: 'wallpepper', from: '2018-04-10', until: '2024-12-31', keeper: 'ilo', place: 'ford', habitat: 'wall' },
      { id: 'reed', scope: s, name: 'Silver Reed', code: 'reed', from: '2022-01-20', keeper: 'mira', place: 'ridge', habitat: 'wet' },
      { id: 'sage', scope: s, name: 'Copper Sage', code: 'sage', from: '2023-06-01', keeper: 'mira', place: 'ridge', habitat: 'bank' },
      { id: 'orchid', scope: s, name: 'Ghost Orchid', code: 'orchid', from: '2023-06-01', keeper: 'oda', place: 'glass', habitat: 'bank', private: true },
      { id: 'bmoss', scope: 'bram', name: 'Mossbell', code: 'mossbell', from: '2021-02-02', keeper: 'bea', place: 'yard', habitat: 'bwet' },
    ],
    gauges: [
      { id: 'moisture', scope: s, name: 'Soil Moisture', also: ['moisture'], unit: '%', place: 'glass' },
      { id: 'pond', scope: s, name: 'Pond Level', unit: 'cm', place: 'ridge' },
      { id: 'count', scope: s, name: 'Bloom Count', unit: 'blooms', place: 'glass', private: true },
      { id: 'bpond', scope: 'bram', name: 'Pond Level', unit: 'cm', place: 'yard' },
    ],
    readings: [
      ...MOISTURE.map(([day, value], i) => ({ id: `m${i}`, scope: s, gauge: 'moisture', day, value, high: value > 30 })),
      ...['2024-02-01', '2025-02-01', '2026-02-01'].map((day, i) => ({ id: `w${i}`, scope: s, gauge: 'pond', day, value: 40 + i })),
      ...['2023-08-01', '2024-08-01', '2025-08-01'].map((day, i) => ({ id: `c${i}`, scope: s, gauge: 'count', day, value: 3 + i, private: true })),
      { id: 'bw0', scope: 'bram', gauge: 'bpond', day: '2025-02-01', value: 12 },
    ],
    outings: [
      { id: 'planting-2025-05-06', scope: s, day: '2025-05-06', text: 'Planted the king fern at the Old Glasshouse with Oda Fenn.', with: 'oda' },
      { id: 'ridge-2025-04-22', scope: s, day: '2025-04-22', text: 'Walked Brenmoor Ridge and looked at the Silver Reed.', with: 'mira' },
      { id: 'glass-2025-10-07', scope: s, day: '2025-10-07', text: 'Royal Fernwort has new fronds. Marsh Starleaf cut back.', with: 'oda' },
      { id: 'glass-2026-03-03', scope: s, day: '2026-03-03', text: 'Moved the Marsh Starleaf to the far bench.', with: 'oda' },
      { id: 'glass-2022-01-18', scope: s, day: '2022-01-18', text: 'The Mossbell is gone; Marsh Starleaf took its place.', with: 'oda' },
      { id: 'yard-2025-03-03', scope: 'bram', day: '2025-03-03', text: 'Mossbell doing well in the yard.', with: 'bea' },
    ],
    notes: [
      { id: 'n1', scope: s, day: '2022-01-18', title: 'Winter page', text: 'Ilo Varen dug out the Mossbell at Tasselwick Ford. We put Marsh Starleaf in the Wet Meadow corner instead.' },
      { id: 'n2', scope: s, day: '2025-05-07', title: 'Spring page', text: 'King fern settled in on the Shaded Bank. Oda Fenn waters it. Soil Moisture is still falling.' },
      { id: 'n3', scope: s, day: '2025-08-02', title: 'Locked page', text: 'The Ghost Orchid opened. Bloom Count five. Told nobody but Oda Fenn.', private: true },
      { id: 'bn1', scope: 'bram', day: '2025-03-03', title: 'Yard page', text: 'Bea Corwick split the Mossbell.' },
    ],
  };
  // Filler: the same shapes, many more rows (nothing random, so every run has the same graph).
  const at = (k: number) => new Date(Date.UTC(2016, 0, 1) + ((k * 37) % 3980) * 864e5).toISOString().slice(0, 10);
  const A = ['Amber', 'Brindle', 'Cinder', 'Dusk', 'Ember', 'Frost', 'Gale', 'Hollow', 'Ivory', 'Juniper'];
  const B = ['thistle', 'wort', 'cress', 'vetch', 'sedge'];
  for (let u = 1; u < scale; u++) {
    r.people.push({ id: `fp${u}`, scope: s, name: `${A[u % 10]} Keeper${u}` });
    r.places.push({ id: `fl${u}`, scope: s, name: `${A[u % 10]} Plot${u}` });
    r.habitats.push({ id: `fh${u}`, scope: s, name: `${A[u % 10]} Slope${u}` });
    r.gauges.push({ id: `fg${u}`, scope: s, name: `${A[u % 10]} Gauge${u}`, unit: 'mm', place: `fl${u}` });
    const plants = B.map((b, i) => ({ id: `f${u}-${i}`, scope: s, name: `${A[u % 10]} ${b}${u}`, from: at(u * 31 + i), keeper: i ? `fp${u}` : 'oda', place: i % 4 ? `fl${u}` : 'glass', habitat: i % 3 ? `fh${u}` : 'wet' }));
    r.plants.push(...plants);
    for (let i = 0; i < 250; i++) r.readings.push({ id: `f${u}-${i}`, scope: s, gauge: i % 10 ? `fg${u}` : 'moisture', day: at(u * 53 + i), value: 20 + ((i * 7) % 30), high: i % 9 === 0 });
    for (let i = 0; i < 150; i++) r.outings.push({ id: `f${u}-${i}`, scope: s, day: at(u * 71 + i), text: `Saw ${plants[i % 5].name} and ${plants[(i + 3) % 5].name}.`, with: i % 6 ? `fp${u}` : 'oda' });
    for (let i = 0; i < 250; i++) r.notes.push({ id: `f${u}-${i}`, scope: s, day: at(u * 91 + i), title: `Page ${u}.${i}`, text: `${plants[i % 5].name} next to ${plants[(i + 2) % 5].name} at ${A[u % 10]} Plot${u}. ${i % 8 ? '' : 'Marsh Starleaf too.'}` });
  }
  return r;
}

export const gardenSchema: Schema = {
  name: 'garden',
  rev: '1',
  kinds: {
    person: { layer: ['record', 'thing'] },
    place: { layer: ['record', 'thing'] },
    habitat: { layer: ['record', 'thing'] },
    plant: { layer: ['record', 'thing'], codes: ['species'] },
    gauge: { layer: ['record', 'thing'] },
    reading: { layer: 'record', props: { value: { type: 'number' }, unit: { type: 'string' }, flag: { type: 'string', indexed: true } }, required: ['value'] },
    outing: { layer: 'record' },
    note: { layer: 'source' },
  },
  rels: {
    is: { from: '*', to: '*', madeBy: ['record', 'rule', 'decision'] },
    'kept by': { from: ['plant'], to: ['person'], temporal: true, madeBy: ['record', 'decision'] },
    'grown at': { from: ['plant'], to: ['place'], temporal: true, madeBy: ['record', 'decision'] },
    likes: { from: ['plant'], to: ['habitat'], madeBy: ['record', 'decision', 'ai'], aiMay: 'suggest', proof: 'optional' },
    'read at': { from: ['gauge'], to: ['place'], madeBy: ['record', 'decision'] },
    about: { from: ['outing'], to: ['person'], madeBy: ['record', 'decision'] },
    'mentioned with': { from: '*', to: '*', symmetric: true, madeBy: ['rule'] },
  },
};

const fold = (x: string) => x.toLowerCase();
const key = (kind: string, name: string) => `${kind}:${fold(name)}`;

export const gardenPlugin: GraphPlugin<GardenRows> = {
  schema: gardenSchema,
  records(r, scope) {
    const mine = <T extends Row>(xs: T[]) => xs.filter((x) => x.scope === scope);
    const nameOf = (xs: (Row & { name: string })[], id: string) => xs.find((x) => x.id === id)!.name;
    const rec = (table: string, x: Row, o: Partial<RecordIn> & Pick<RecordIn, 'kind' | 'name' | 'text'>): RecordIn => ({
      ref: `${table}:${x.id}`, layer: 'record', date: null, ended: null, sensitive: !!x.private, suggested: false, props: {}, origin: `record:${table}:${x.id}`, ...o,
    });
    const gauges = new Map(r.gauges.map((g) => [g.id, g]));
    return [
      ...mine(r.people).map((p) => rec('people', p, { kind: 'person', name: p.name, text: p.name, ended: p.left ?? null })),
      ...mine(r.places).map((p) => rec('places', p, { kind: 'place', name: p.name, text: p.name, ended: p.closed ?? null })),
      ...mine(r.habitats).map((h) => rec('habitats', h, { kind: 'habitat', name: h.name, text: h.name })),
      ...mine(r.gauges).map((g) => rec('gauges', g, { kind: 'gauge', name: g.name, text: `${g.name} at ${nameOf(r.places, g.place)}`, props: { unit: g.unit } })),
      ...mine(r.plants).map((p) =>
        rec('plants', p, { kind: 'plant', name: p.name, text: `${p.name} kept by ${nameOf(r.people, p.keeper)} at ${nameOf(r.places, p.place)}, likes ${nameOf(r.habitats, p.habitat)}`, date: p.from, ended: p.until ?? null, props: { code: p.code ?? '' } }),
      ),
      ...mine(r.readings).map((x) => {
        const g = gauges.get(x.gauge)!;
        return rec('readings', x, { kind: 'reading', name: `${g.name}: ${x.value} ${g.unit}`, text: `${g.name} ${x.value} ${g.unit} on ${x.day}`, date: x.day, props: { value: x.value, unit: g.unit, observed_on: x.day, flag: x.high ? 'H' : '', gauge: g.name } });
      }),
      ...mine(r.outings).map((o) => rec('outings', o, { kind: 'outing', name: `Outing ${o.day}`, text: o.text, date: o.day })),
      ...mine(r.notes).map((n) => rec('notes', n, { layer: 'source', kind: 'note', name: n.title, text: n.text, date: n.day })),
    ];
  },
  thingKey(r): ThingKeyOut | null {
    if (r.kind === 'reading') {
      const g = String(r.props.gauge);
      return { key: key('gauge', g), kind: 'gauge', name: g, code: null, names: [g] };
    }
    if (r.kind === 'outing' || r.kind === 'note') return null;
    const also = r.kind === 'plant' && r.name === 'Royal Fernwort' ? ['king fern'] : r.kind === 'gauge' && r.name === 'Soil Moisture' ? ['moisture'] : [];
    const code = r.kind === 'plant' && r.props.code ? { system: 'species', code: String(r.props.code) } : null;
    return { key: key(r.kind, r.name), kind: r.kind, name: r.name, code, names: [r.name, ...also] };
  },
  textThings: () => [],
  edges({ rows, scope, byKey, ownPassage }) {
    const out: EdgeIn[] = [];
    const names = { people: new Map(rows.people.map((p) => [p.id, p.name])), places: new Map(rows.places.map((p) => [p.id, p.name])), habitats: new Map(rows.habitats.map((h) => [h.id, h.name])) };
    const thing = (kind: string, name: string) => byKey('thing', key(kind, name))!.id;
    for (const p of rows.plants.filter((x) => x.scope === scope)) {
      const ref = `plants:${p.id}`;
      const link = (rel: string, b: string, quote: string, dated = true): EdgeIn => ({ a: thing('plant', p.name), rel, b, origin: `record:${ref}`, ...(dated ? { valid_from: p.from, valid_until: p.until ?? null } : {}), proof: { passage_id: ownPassage(ref)!, quote } });
      out.push(link('kept by', thing('person', names.people.get(p.keeper)!), `kept by ${names.people.get(p.keeper)}`));
      out.push(link('grown at', thing('place', names.places.get(p.place)!), `at ${names.places.get(p.place)}`));
      out.push(link('likes', thing('habitat', names.habitats.get(p.habitat)!), `likes ${names.habitats.get(p.habitat)}`, false));
    }
    for (const g of rows.gauges.filter((x) => x.scope === scope)) out.push({ a: thing('gauge', g.name), rel: 'read at', b: thing('place', names.places.get(g.place)!), origin: `record:gauges:${g.id}`, proof: { passage_id: ownPassage(`gauges:${g.id}`)!, quote: `at ${names.places.get(g.place)}` } });
    for (const o of rows.outings.filter((x) => x.scope === scope)) out.push({ a: nodeId(scope, 'record', `outings:${o.id}`), rel: 'about', b: thing('person', names.people.get(o.with)!), origin: `record:outings:${o.id}`, valid_from: o.day });
    return out;
  },
};

/** The garden in pg_* tables, built by the real store, with the query layer's indexes. */
export async function gardenDb(rows: GardenRows, scopes: string[]) {
  const db = bunSql();
  const t0 = performance.now();
  const store = graphStore(db);
  for (const s of scopes) await syncGraph(store, gardenPlugin, rows, s);
  const buildMs = performance.now() - t0;
  for (const s of [...QUERY_INDEXES, ...propIndexes(GARDEN_INDEXED_PROPS)]) await db.exec(s);
  return Object.assign(db, { buildMs });
}
