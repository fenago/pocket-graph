/**
 * THE FILE YOU CHANGE. The vocabulary of your graph, and made-up data with known right answers.
 *
 * Example: a garden log. Problems (wilting, spots) are linked to what caused them (frost, watering). The planted
 * truth: each problem has causes that fit its kind, in the same bed, a few days to three weeks earlier. The second
 * job is spotting one plant written two ways. Replace both with your own subject; nothing else needs to change.
 */
import type { LearnGraph, LEdge, LNode, PgwHeader } from '../src/learn';

export const LINK = 'caused by';
const CAUSES: Record<string, string[]> = { wilting: ['frost', 'drought'], spots: ['overwatering'], yellowing: ['overwatering', 'feeding'] };
const PROBLEMS = Object.keys(CAUSES);
const EVENTS = ['frost', 'drought', 'overwatering', 'feeding', 'pruning'];

type Vocabulary = { [K in 'format' | 'dtype' | 'model' | 'version' | 'cfg' | 'vocab' | 'features']: PgwHeader[K] };
export const header: Vocabulary = {
  format: 'pgw/1',
  dtype: 'float16',
  model: 'garden-gnn',
  version: '1',
  cfg: { d: 32, bases: 4, layers: 2 },
  vocab: {
    kinds: ['bed', 'plant', ...PROBLEMS, ...EVENTS],
    rels: ['is', 'in bed', LINK],
    n_rel: 4,
    rel_other: 3,
    families: { is: 0, 'in bed': 1, [LINK]: 2 },
    family_other: 7,
    // What may be suggested, between which kinds, and which shared neighbor makes a pair worth scoring.
    link_rels: [LINK],
    link_src: { [LINK]: PROBLEMS },
    link_dst: EVENTS,
    shared_kinds: ['bed'],
    same_kinds: ['plant'],
    embedders: ['none'],
    vec_dim: 8,
  },
  features: {
    node: ['layer:record', 'layer:thing', 'layer:source', 'layer:other', 'state:current', 'state:past', 'state:mentioned', 'origin:record', 'origin:rule', 'origin:other', 'suggested', 'has_code', ...Array.from({ length: 8 }, (_, i) => `deg:${i}`), 't:first', 't:last', 't:span', 't:ended'],
    link_pair: ['comention', 'days_apart', 'days_missing', 'shared_neighbors', 'name_cos', 'has_name_cos'],
    same_pair: ['folded_equal', 'edit_sim', 'token_jaccard', 'same_code', 'same_id', 'same_address', 'name_cos', 'has_name_cos'],
    today: '2026-12-15',
  },
};

export type Rng = () => number;
/** One made-up garden. `links` and `same` are the right answers: pairs of node ids the model should find. */
export type Sample = { graph: LearnGraph; links: Set<string>; same: Set<string> };
export const pair = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

export function makeSample(r: Rng): Sample {
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
  const day = (n: number) => new Date(Date.UTC(2025, 0, 1) + n * 864e5).toISOString().slice(0, 10);
  const nodes: LNode[] = [];
  const edges: LEdge[] = [];
  const links = new Set<string>();
  const same = new Set<string>();
  const node = (id: string, layer: string, kind: string, name: string, on: string | null) => (nodes.push({ id, layer, kind, key: `${kind}:${id}`, name, code_system: null, code: null, first_on: on, last_on: on, ended: null, sensitive: false, suggested: false, props: null }), id);
  const edge = (a: string, rel: string, b: string, origin = 'record:x') => edges.push({ id: `e${edges.length}`, a, rel, b, origin, sensitive: false });
  const beds = Array.from({ length: 2 + Math.floor(r() * 3) }, (_, i) => node(`b${i}`, 'thing', 'bed', `Bed ${i + 1}`, null));

  // Events and problems. Most problems have a true cause; some have none, and unrelated events sit nearby as traps.
  let k = 0;
  const event = (kind: string, bed: string, at: number) => {
    const id = node(`v${k++}`, 'record', kind, kind, day(at));
    edge(id, 'in bed', bed);
    return id;
  };
  for (let i = 0; i < 5 + r() * 5; i++) {
    const bed = pick(beds);
    const kind = pick(PROBLEMS);
    const at = 40 + Math.floor(r() * 600);
    const p = node(`p${i}`, 'record', kind, kind, day(at));
    edge(p, 'in bed', bed);
    if (r() < 0.75) {
      const c = event(pick(CAUSES[kind]), bed, at - 2 - Math.floor(r() * 18));
      if (r() < 0.3) edge(p, LINK, c, 'user:x'); // already confirmed by the person: the model can learn from it
      else links.add(`${p}|${c}`);
    }
    if (r() < 0.8) event(pick(EVENTS.filter((e) => !CAUSES[kind].includes(e))), bed, at - Math.floor(r() * 12)); // wrong kind, close in time
    if (r() < 0.4) event(pick(CAUSES[kind]), bed, at - 60 - Math.floor(r() * 200)); // right kind, long ago
  }

  // Plants: some are written twice with a slip; others only look alike.
  const part = () => pick(['fern', 'ash', 'moon', 'silver', 'reed', 'stone', 'amber', 'wild', 'pale', 'marsh']) + pick(['wort', 'bell', 'rue', 'dock', 'mint', 'sedge', 'thrift', 'basil', 'hop', 'fig']);
  const slip = (s: string) => {
    const i = 1 + Math.floor(r() * (s.length - 2));
    return pick([s.slice(0, i) + s.slice(i + 1), s.slice(0, i) + s[i] + s.slice(i), `${s.slice(0, 4)} ${s.slice(4)}`, s.slice(0, i) + s[i + 1] + s[i] + s.slice(i + 2)]);
  };
  const names = new Set<string>();
  while (names.size < 6) names.add(part());
  [...names].forEach((name, i) => {
    const bed = pick(beds);
    const a = node(`t${i}`, 'thing', 'plant', name, null);
    edge(a, 'in bed', bed);
    if (r() < 0.4) {
      const b = node(`u${i}`, 'thing', 'plant', slip(name), null);
      edge(b, 'in bed', r() < 0.9 ? bed : pick(beds));
      same.add(pair(a, b));
    } else if (r() < 0.5) {
      // A different plant with a look-alike name, in another bed: the name alone can't tell.
      const others = beds.filter((x) => x !== bed);
      edge(node(`l${i}`, 'thing', 'plant', slip(name), null), 'in bed', pick(others));
    }
  });
  return { graph: { nodes, edges, passages: [], mentions: [] }, links, same };
}

/** The plain rule the model must beat, or it is not worth shipping. Higher = more likely. */
export const linkRule = (a: LNode, b: LNode): number => -Math.abs(Date.parse(a.first_on ?? '') - Date.parse(b.first_on ?? ''));
