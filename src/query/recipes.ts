/**
 * Fixed questions a graph answers by itself (docs/recipes.md). The graph works out the answer, complete and in order;
 * a language model only has to say it. A small model asked to walk a graph gets it wrong; asked to word a result, it
 * doesn't.
 *
 *   const web = await loadWeb(sql, { rels: ['needs_first', 'related'] }, ask);
 *   between(web, a, b)                how two things are connected, or that they aren't
 *   under(web, [a], 'needs_first')    everything a stands on
 *   onTop(web, [a], 'needs_first')    everything that stands on a
 *   inOrder(web, ids, 'needs_first')  what comes before what, with circles reported
 *   rank(web, seeds)                  what else matters here (personalized PageRank)
 *
 * The links are read into memory once (a few thousand take milliseconds) and the questions are plain code over them:
 * no recursion in SQL, so a circle in the data can't run away. Each answer says whether the thing itself was found, so
 * "nothing is linked" is never mistaken for "it isn't there".
 */
import type { Ask } from '../core/query';
import type { Sql } from '../core/sql';
import { cloudSql, scopeSql } from './rows';

export type WebLink = { id: string; a: string; rel: string; b: string; trust: number; suggested: boolean };
/** The links of some relations, ready to walk in both directions. */
export type Web = { out: ReadonlyMap<string, readonly WebLink[]>; in: ReadonlyMap<string, readonly WebLink[]> };
export type WebOpts = {
  rels: readonly string[];
  /** How much a link nobody confirmed counts beside a confirmed one. Default 0.6. 0 leaves them out. */
  suggested?: number;
};

const byTrust = (x: WebLink, y: WebLink) => y.trust - x.trust || (x.id < y.id ? -1 : 1);

/** From a list of links; what loadWeb does with the ones in the database. */
export function webOf(links: readonly WebLink[]): Web {
  const out = new Map<string, WebLink[]>();
  const into = new Map<string, WebLink[]>();
  const put = (m: Map<string, WebLink[]>, k: string, l: WebLink) => {
    const xs = m.get(k);
    if (xs) xs.push(l);
    else m.set(k, [l]);
  };
  for (const l of [...links].sort(byTrust)) {
    if (l.a === l.b || l.trust <= 0) continue;
    put(out, l.a, l);
    put(into, l.b, l);
  }
  return { out, in: into };
}

/** The links that are true now, between points this reader may see. */
export async function loadWeb(sql: Sql, o: WebOpts, a: Ask): Promise<Web> {
  const [scope, bind] = scopeSql('e', a);
  const rows = await sql.all<{ id: string; a: string; rel: string; b: string; confidence: number; suggested: number }>(
    `SELECT e.id, e.a, e.rel, e.b, e.confidence, e.suggested FROM pg_edges e JOIN pg_nodes x ON x.id = e.a JOIN pg_nodes y ON y.id = e.b
      WHERE ${scope} AND e.rel IN (SELECT value FROM json_each(?)) AND e.valid_until IS NULL AND x.state <> 'past' AND y.state <> 'past'${cloudSql('e', a)}${cloudSql('x', a)}${cloudSql('y', a)}`,
    ...bind, JSON.stringify(o.rels),
  );
  const half = o.suggested ?? 0.6;
  return webOf(rows.map((r) => ({ id: r.id, a: r.a, rel: r.rel, b: r.b, trust: r.confidence * (r.suggested ? half : 1), suggested: !!r.suggested })));
}

const linksAt = (w: Web, id: string) => [...(w.out.get(id) ?? []), ...(w.in.get(id) ?? [])];

/* ---------- How are these two connected? ---------- */
export type Between =
  /** The links in order from a to b. Each can be walked against its direction: read it from the link, not the path. */
  | { found: 'path'; points: string[]; links: WebLink[]; cost: number }
  /** Both may be in the graph, but nothing joins them within the hops allowed. */
  | { found: 'none' };
export type BetweenOpts = {
  /** Default 4. */
  maxHops?: number;
  /** What a step over a relation costs. Default 1. A less trusted link costs more. */
  cost?: Readonly<Record<string, number>>;
  /** Points no path may go through (it may start or end there): hubs that join everything and explain nothing. */
  avoid?: ReadonlySet<string>;
};

/** The shortest way from any of `from` to any of `to`, surest links first. */
export function between(w: Web, from: readonly string[], to: readonly string[], o: BetweenOpts = {}): Between {
  const goal = new Set(to);
  const maxHops = o.maxHops ?? 4;
  type At = { id: string; cost: number; hops: number; via: WebLink | null; from: At | null };
  let edge: At[] = [...new Set(from)].map((id) => ({ id, cost: 0, hops: 0, via: null, from: null }));
  // The cheapest way to a point for each number of hops: a longer but surer way may still be the one that fits.
  const best = new Map<string, number>();
  while (edge.length) {
    let k = 0;
    for (let i = 1; i < edge.length; i++) if (edge[i].cost < edge[k].cost || (edge[i].cost === edge[k].cost && edge[i].id < edge[k].id)) k = i;
    const x = edge[k];
    edge = edge.filter((_, i) => i !== k);
    if (goal.has(x.id)) {
      const points: string[] = [];
      const links: WebLink[] = [];
      for (let p: At | null = x; p; p = p.from) {
        points.unshift(p.id);
        if (p.via) links.unshift(p.via);
      }
      return { found: 'path', points, links, cost: x.cost };
    }
    if (x.hops >= maxHops || (x.from && o.avoid?.has(x.id))) continue;
    for (const l of linksAt(w, x.id)) {
      const id = l.a === x.id ? l.b : l.a;
      const cost = x.cost + (o.cost?.[l.rel] ?? 1) / Math.max(0.2, l.trust);
      const key = `${id}|${x.hops + 1}`;
      if (cost >= (best.get(key) ?? Infinity)) continue;
      best.set(key, cost);
      edge.push({ id, cost, hops: x.hops + 1, via: l, from: x });
    }
  }
  return { found: 'none' };
}

/* ---------- What does it stand on, and what stands on it? ---------- */
export type Reached = { id: string; /** Steps away. */ hops: number; via: WebLink; /** The trust of every link on the way, multiplied. */ trust: number };

function reach(w: Web, ids: readonly string[], rel: string, depth: number, dir: 'out' | 'in'): Reached[] {
  const seen = new Map<string, Reached>();
  let edge = new Map(ids.map((id) => [id, 1]));
  const start = new Set(ids);
  for (let hops = 1; hops <= depth && edge.size; hops++) {
    const next = new Map<string, number>();
    for (const [id, trust] of edge)
      for (const l of w[dir].get(id) ?? []) {
        if (l.rel !== rel) continue;
        const to = dir === 'out' ? l.b : l.a;
        if (start.has(to)) continue;
        const t = trust * l.trust;
        const was = seen.get(to);
        if (was && (was.hops < hops || was.trust >= t)) continue;
        seen.set(to, { id: to, hops, via: l, trust: t });
        next.set(to, Math.max(t, next.get(to) ?? 0));
      }
    edge = next;
  }
  return [...seen.values()].sort((x, y) => x.hops - y.hops || y.trust - x.trust || (x.id < y.id ? -1 : 1));
}
/** Everything these stand on: what `rel` leads to, and what that leads to. Nearest first. */
export const under = (w: Web, ids: readonly string[], rel: string, depth = 4) => reach(w, ids, rel, depth, 'out');
/** Everything that stands on these. Nearest first. */
export const onTop = (w: Web, ids: readonly string[], rel: string, depth = 4) => reach(w, ids, rel, depth, 'in');

/* ---------- What comes before what? ---------- */
export type Order = {
  /** Every id, each after all those it needs (through the ids given, not only directly). */
  order: string[];
  /** The same in layers: those in one layer don't need each other. */
  layers: string[][];
  /** Links left out because they closed a circle: the least trusted one of each. Worth showing to whoever keeps the data. */
  aside: WebLink[];
};

/**
 * "a rel b" means b comes first. Other points on the way between two ids count, so leaving out a middle step doesn't
 * lose the order. `first` breaks ties: smaller first (a date, a place in a book).
 */
export function inOrder(w: Web, ids: readonly string[], rel: string, first: (id: string) => number | string = () => 0): Order {
  const want = new Set(ids);
  const inside = new Set(ids);
  for (const r of under(w, ids, rel, 12)) inside.add(r.id);
  let links: WebLink[] = [];
  for (const id of inside) for (const l of w.out.get(id) ?? []) if (l.rel === rel && inside.has(l.b)) links.push(l);
  const aside: WebLink[] = [];
  const before = (x: string, y: string) => {
    const [p, q] = [first(x), first(y)];
    return p < q ? -1 : p > q ? 1 : x < y ? -1 : 1;
  };
  for (;;) {
    const needs = new Map<string, number>([...inside].map((id) => [id, 0]));
    for (const l of links) needs.set(l.a, needs.get(l.a)! + 1);
    const users = new Map<string, WebLink[]>();
    for (const l of links) users.set(l.b, [...(users.get(l.b) ?? []), l]);
    const depth = new Map<string, number>();
    const ready = [...inside].filter((id) => !needs.get(id));
    ready.forEach((id) => depth.set(id, 0));
    const done = new Set<string>();
    while (ready.length) {
      const id = ready.pop()!;
      done.add(id);
      // A point that wasn't asked for holds no layer of its own.
      const d = depth.get(id)! + (want.has(id) ? 1 : 0);
      for (const l of users.get(id) ?? []) {
        depth.set(l.a, Math.max(depth.get(l.a) ?? 0, d));
        needs.set(l.a, needs.get(l.a)! - 1);
        if (!needs.get(l.a)) ready.push(l.a);
      }
    }
    if (done.size === inside.size) {
      const layers: string[][] = [];
      for (const id of want) (layers[depth.get(id)!] ??= []).push(id);
      const full = layers.filter(Boolean).map((x) => x.sort(before));
      return { order: full.flat(), layers: full, aside };
    }
    // What is left has a circle. Only links inside a circle can be at fault, not those that merely lead out of one.
    const left = links.filter((l) => !done.has(l.a) && !done.has(l.b));
    const loop = left.filter((l) => leads(left, l.b, l.a));
    const worst = [...loop].sort(byTrust).pop()!;
    aside.push(worst);
    links = links.filter((l) => l !== worst);
  }
}
function leads(links: readonly WebLink[], from: string, to: string): boolean {
  const seen = new Set([from]);
  for (const id of seen) {
    if (id === to) return true;
    for (const l of links) if (l.a === id) seen.add(l.b);
  }
  return false;
}

/* ---------- What else matters here? ---------- */
export type RankOpts = {
  /** The chance of walking on instead of going back to a seed. Default 0.5: stay close. */
  damping?: number;
  rounds?: number;
  /** How much a relation carries, beside the link's own trust. Default 1. */
  weight?: Readonly<Record<string, number>>;
};

/**
 * Personalized PageRank: start at the seeds (with their weights), keep walking links both ways, and see where one ends
 * up most. Seed it with the passages search found as well as with the things the question names: a question's own words
 * alone are a poor start. A point with many links spreads itself thin, so a hub doesn't win by being a hub.
 */
export function rank(w: Web, seeds: ReadonlyMap<string, number>, o: RankOpts = {}): Map<string, number> {
  const damping = o.damping ?? 0.5;
  let total = 0;
  for (const s of seeds.values()) total += Math.max(0, s);
  const score = new Map<string, number>();
  if (!total) return score;
  const start = new Map([...seeds].filter((s) => s[1] > 0).map(([id, s]) => [id, s / total]));
  const near = new Map<string, { to: string; share: number }[]>();
  const around = (id: string) => {
    let xs = near.get(id);
    if (!xs) {
      const all = linksAt(w, id).map((l) => ({ to: l.a === id ? l.b : l.a, share: l.trust * (o.weight?.[l.rel] ?? 1) })).filter((x) => x.share > 0);
      const sum = all.reduce((n, x) => n + x.share, 0);
      near.set(id, (xs = all.map((x) => ({ to: x.to, share: x.share / sum }))));
    }
    return xs;
  };
  let now = new Map(start);
  for (let i = 0; i < (o.rounds ?? 20); i++) {
    const next = new Map([...start].map(([id, s]) => [id, s * (1 - damping)]));
    const add = (id: string, s: number) => next.set(id, (next.get(id) ?? 0) + s);
    for (const [id, s] of now) {
      const xs = around(id);
      // Nowhere to go: back to the start, so nothing leaks away.
      if (!xs.length) for (const [k, v] of start) add(k, damping * s * v);
      else for (const x of xs) add(x.to, damping * s * x.share);
    }
    now = next;
  }
  return now;
}
