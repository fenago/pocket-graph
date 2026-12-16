/**
 * A tiny, deterministic field-notes derivation (made-up people, places, plants and notes) for the decisions and
 * history self-tests. It builds a DerivedGraph the way the real derivation does (records → things → edges →
 * passages → mentions → pending suggestions), so `applyDecisions` can be run on it after every "rebuild".
 * Synthetic data only; every name comes from a made-up syllable list.
 */
import { edgeId, nodeId, type DerivedGraph, type GEdge, type GNode, type Mention, type NodeName, type Passage, type Proof, type Suggestion } from '../src/core';
import { contentHash } from '../src/decisions';

export type Rows = {
  people: { id: string; name: string }[];
  places: { id: string; name: string }[];
  sightings: { id: string; plant: string; place: string; by: string | null; day: string; count: number; status?: 'confirmed' | 'rejected' }[];
  notes: { id: string; day: string; text: string; private?: boolean }[];
};

export const SCOPE = 'scope-a';
/** Names only ever found in text (no row of their own). */
export const TEXT_THINGS = [{ key: 'name:oda fenn', kind: 'person', name: 'Oda Fenn' }];

export const baseRows = (): Rows => ({
  people: [
    { id: 'p1', name: 'Ilo Varen' },
    { id: 'p2', name: 'I. Varen' },
  ],
  places: [
    { id: 'pl1', name: 'Brenmoor Ridge' },
    { id: 'pl2', name: 'Tasselwick Ford' },
  ],
  sightings: [
    { id: 's1', plant: 'fernwort', place: 'pl1', by: 'p1', day: '2025-04-02', count: 3 },
    { id: 's2', plant: 'fernwort', place: 'pl1', by: 'p2', day: '2025-06-20', count: 7 },
    { id: 's3', plant: 'fernwort', place: 'pl2', by: null, day: '2025-09-01', count: 12 },
    { id: 's4', plant: 'mossbell', place: 'pl2', by: 'p1', day: '2025-09-02', count: 2 },
  ],
  notes: [
    { id: 'n1', day: '2025-04-02', text: 'Walked to Brenmoor Ridge with Ilo Varen. The fernwort was back near the old wall. Oda Fenn came too.' },
    { id: 'n2', day: '2025-06-20', text: 'I. Varen found fernwort at Brenmoor Ridge again.', private: true },
    { id: 'n3', day: '2025-09-02', text: 'Mossbell and fernwort at Tasselwick Ford.' },
  ],
});

const fold = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Derive a field-notes graph from rows (+ pending AI suggestions). No decisions here: apply them after. */
export function deriveFieldNotes(rows: Rows, suggestions: readonly Suggestion[] = [], scope = SCOPE): DerivedGraph {
  const nodes = new Map<string, GNode>();
  const edges = new Map<string, GEdge>();
  const names: NodeName[] = [];
  const passages: Passage[] = [];
  const mentions: Mention[] = [];
  const proofs: Proof[] = [];
  const mk = (layer: GNode['layer'], key: string, kind: string, name: string, extra: Partial<GNode> = {}): GNode => {
    const n: GNode = {
      id: nodeId(scope, layer, key),
      scope,
      layer,
      kind,
      key,
      name,
      code_system: null,
      code: null,
      state: 'current',
      first_on: null,
      last_on: null,
      ended: null,
      sensitive: false,
      suggested: false,
      props: {},
      origin: layer === 'thing' ? 'rule:things' : `record:${key}`,
      run_id: null,
      h: '',
      updated_at: 1,
      ...extra,
    };
    const old = nodes.get(n.id);
    if (old) {
      old.first_on = !old.first_on || (n.first_on && n.first_on < old.first_on) ? n.first_on : old.first_on;
      old.last_on = !old.last_on || (n.last_on && n.last_on > old.last_on) ? n.last_on : old.last_on;
      return old;
    }
    nodes.set(n.id, n);
    if (layer === 'thing') names.push({ node_id: n.id, scope, name: fold(name) });
    return n;
  };
  const link = (a: string, rel: string, b: string, origin: GEdge['origin'], extra: Partial<GEdge> = {}, proof?: { passage_id: string; quote: string }) => {
    if (rel === 'mentioned with' && a > b) [a, b] = [b, a];
    const id = edgeId(a, rel, b);
    const e: GEdge = edges.get(id) ?? { id, scope, a, rel, b, confidence: 1, weight: 0, suggested: false, valid_from: null, valid_until: null, last_seen: null, sensitive: false, origin, run_id: null, h: '', updated_at: 1, ...extra };
    e.weight++;
    edges.set(id, e);
    if (proof && !proofs.some((p) => p.edge_id === id && p.passage_id === proof.passage_id)) proofs.push({ edge_id: id, ...proof });
  };
  const own = (n: GNode, text: string) => {
    passages.push({ id: `s:${n.key}#0`, source_id: n.id, scope, n: 0, page: null, start: 0, end: text.length, on_date: n.first_on, text, heading: null, sensitive: n.sensitive, h: contentHash({ ...n, name: text } as GNode) });
    return `s:${n.key}#0`;
  };

  for (const p of rows.people) {
    const r = mk('record', `people:${p.id}`, 'contact', p.name);
    const t = mk('thing', `name:${fold(p.name)}`, 'person', p.name);
    own(r, p.name);
    link(r.id, 'is', t.id, `record:people:${p.id}`);
  }
  for (const p of rows.places) {
    const r = mk('record', `places:${p.id}`, 'spot', p.name);
    const t = mk('thing', `name:${fold(p.name)}`, 'place', p.name);
    own(r, p.name);
    link(r.id, 'is', t.id, `record:places:${p.id}`);
  }
  for (const s of rows.sightings) {
    if (s.status === 'rejected') continue; // the app's own row says it is not theirs
    const r = mk('record', `sightings:${s.id}`, 'sighting', `${s.plant} × ${s.count}`, { first_on: s.day, last_on: s.day, props: { value: s.count, unit: 'stems', observed_on: s.day } });
    const t = mk('thing', `species:${s.plant}`, 'plant', s.plant[0].toUpperCase() + s.plant.slice(1), { code_system: 'species', code: s.plant, first_on: s.day, last_on: s.day });
    own(r, `${s.plant} ${s.count} stems`);
    link(r.id, 'is', t.id, `record:sightings:${s.id}`);
    link(r.id, 'seen at', nodeId(scope, 'record', `places:${s.place}`), `record:sightings:${s.id}`, { valid_from: s.day });
    if (s.by) link(r.id, 'seen by', nodeId(scope, 'record', `people:${s.by}`), `record:sightings:${s.id}`);
    const place = rows.places.find((p) => p.id === s.place)!;
    link(t.id, 'grows at', nodeId(scope, 'thing', `name:${fold(place.name)}`), 'rule:sightings-place', { valid_from: s.day });
  }
  for (const t of TEXT_THINGS) if (rows.notes.some((n) => fold(n.text).includes(fold(t.name)))) mk('thing', t.key, t.kind, t.name, { state: 'mentioned' });
  const things = [...nodes.values()].filter((n) => n.layer === 'thing');
  for (const n of rows.notes) {
    const src = mk('source', `notes:${n.id}`, 'note', `Note ${n.day}`, { first_on: n.day, last_on: n.day, sensitive: !!n.private });
    const pid = own(src, n.text);
    const found = things.filter((t) => fold(n.text).includes(fold(t.name)) || names.some((x) => x.node_id === t.id && fold(n.text).includes(x.name)));
    found.forEach((t, i) => {
      mentions.push({ node_id: t.id, passage_id: pid, scope, quote: t.name, n: i, day: n.day, doc: true });
      link(src.id, 'mentions', t.id, 'rule:mentions', {}, { passage_id: pid, quote: t.name });
    });
    for (let i = 0; i < found.length; i++) for (let j = i + 1; j < found.length; j++) link(found[i].id, 'mentioned with', found[j].id, 'rule:co-mention', { confidence: 0.4 }, { passage_id: pid, quote: n.text.slice(0, 40) });
  }
  // Pending AI suggestions (by keys), as suggested edges with their proof.
  const byKey = (k: string) => [...nodes.values()].find((n) => n.key === k);
  for (const s of suggestions) {
    const a = byKey(s.a_key);
    const b = byKey(s.b_key);
    if (a && b) link(a.id, s.rel, b.id, s.origin, { suggested: true, confidence: 0.5, run_id: s.run_id }, { passage_id: s.passage_id, quote: s.quote });
  }
  const all = [...nodes.values()];
  for (const e of edges.values()) e.sensitive = !!(nodes.get(e.a)?.sensitive || nodes.get(e.b)?.sensitive);
  for (const n of all) n.h = contentHash(n);
  const es = [...edges.values()].map((e) => ({ ...e, h: contentHash(e) }));
  return { scope, nodes: all, names, edges: es, proofs, passages, mentions, quarantine: [] };
}

/** A graph as sorted (id, h) lines, to compare two builds row for row. */
export const fingerprint = (g: DerivedGraph) =>
  JSON.stringify([
    g.nodes.map((n) => `${n.id}:${n.h}`).sort(),
    g.edges.map((e) => `${e.id}:${e.h}`).sort(),
    g.names.map((n) => `${n.node_id}:${n.name}`).sort(),
    g.mentions.map((m) => `${m.node_id}:${m.passage_id}`).sort(),
    g.passages.map((p) => p.id).sort(),
    g.proofs.map((p) => `${p.edge_id}:${p.passage_id}`).sort(),
  ]);
