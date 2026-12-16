/** The app's rows and its plug-in (the same shape as examples/garden-plugin.ts, with more rows). All made up. */
import type { DeriveCtxX, PluginX, Schema } from 'pocket-graph';

const beds = ['North Bed', 'Pond Edge', 'Herb Spiral', 'South Wall'];
const helpers = ['Ilse', 'Marek', 'Tova'];
// name, bed, helper, day planted
const plants: [string, number, number, string][] = [
  ['Fernwort', 0, 0, '2024-04-02'], ['Ashbell', 0, 1, '2025-03-11'], ['Ash bell', 1, 1, '2025-05-20'],
  ['Moonrue', 0, 0, '2024-05-14'], ['Silverdock', 1, 2, '2024-06-01'], ['Reedmint', 1, 2, '2025-04-09'],
  ['Pale sedge', 1, 0, '2025-04-30'], ['Lemon thrift', 2, 1, '2024-03-22'], ['Stonebasil', 2, 1, '2025-05-02'],
  ['Wild dillon', 2, 2, '2025-05-02'], ['Tansy oak', 2, 0, '2026-04-18'], ['Emberfig', 3, 0, '2023-10-05'],
  ['Wall quince', 3, 2, '2024-10-12'], ['Trailing hop', 3, 1, '2025-09-28'],
];

export const rows = {
  beds: beds.map((name, i) => ({ id: `b${i}`, name })),
  helpers: helpers.map((name, i) => ({ id: `h${i}`, name })),
  plants: plants.map(([name, bed, helper, since], i) => ({ id: `p${i}`, name, bed: `b${bed}`, helper: `h${helper}`, since })),
};
type Rows = typeof rows;

export const schema: Schema = {
  name: 'garden-app',
  rev: '1',
  kinds: { plant: { layer: ['record', 'thing'] }, bed: { layer: ['record', 'thing'] }, helper: { layer: ['record', 'thing'] } },
  rels: {
    is: { from: '*', to: '*', madeBy: ['record', 'rule', 'decision'] },
    'grows in': { from: ['plant'], to: ['bed'], temporal: true, madeBy: ['record', 'decision'], proof: 'required' },
    'planted by': { from: ['plant'], to: ['helper'], madeBy: ['record', 'decision'], proof: 'required' },
    'mentioned with': { from: '*', to: '*', symmetric: true, madeBy: ['rule'] },
  },
};

const row = (table: string, kind: string, id: string, name: string, text: string, date: string | null) => ({ ref: `${table}:${id}`, layer: 'record' as const, kind, name, text, date, ended: null, sensitive: false, suggested: false, props: {}, origin: `record:${table}:${id}` as const });

export const plugin: PluginX<Rows> = {
  schema,
  // One record for every row.
  records: (r) => [
    ...r.beds.map((b) => row('beds', 'bed', b.id, b.name, b.name, null)),
    ...r.helpers.map((h) => row('helpers', 'helper', h.id, h.name, h.name, null)),
    ...r.plants.map((p) => {
      const bed = r.beds.find((b) => b.id === p.bed)!.name;
      const who = r.helpers.find((h) => h.id === p.helper)!.name;
      return row('plants', 'plant', p.id, p.name, `${p.name} grows in ${bed}, planted by ${who}`, p.since);
    }),
  ],
  thingKey: (r) => ({ key: `${r.kind}:${r.name.toLowerCase()}`, kind: r.kind, name: r.name, code: null, names: [r.name] }),
  textThings: () => [],
  edges: ({ rows: r, thingOf, ownPassage }: DeriveCtxX<Rows>) =>
    r.plants.flatMap((p) => {
      const ref = `plants:${p.id}`;
      const bed = r.beds.find((b) => b.id === p.bed)!.name;
      const who = r.helpers.find((h) => h.id === p.helper)!.name;
      const link = (rel: string, to: string, quote: string) => ({ a: thingOf(ref)!, rel, b: thingOf(to)!, origin: `record:${ref}` as const, valid_from: p.since, proof: { passage_id: ownPassage(ref)!, quote } });
      return [link('grows in', `beds:${p.bed}`, `grows in ${bed}`), link('planted by', `helpers:${p.helper}`, `planted by ${who}`)];
    }),
};
