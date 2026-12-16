/**
 * pocket-graph query layer over a `Sql` (docs/design.md §2).
 *
 * A small typed API, no query language. Every call takes `Ask { scope, audience }` with no default; for
 * audience 'cloud' sensitive nodes, edges and passages are removed in the SQL itself (fail closed: a row that
 * is not provably non-sensitive is not returned). Every statement reads through an index of the pg_* tables:
 * nodes by id, by (scope, layer, kind), by code or by name; edges by (scope, a, rel) or (scope, b, rel);
 * passages by id or by node; mentions by node or by passage (scripts/pg-query-selftest.ts checks EXPLAIN).
 *
 * Rows shared by every scope (scope NULL: approved pages) are visible to every scope. Edges between two
 * approved pages are scope NULL too; they are read when the walk starts from an approved page (its id is its
 * key, never 't:', 'r:' or 'g:', model.ts nodeId).
 *
 * Beyond the contract (`PassageQuery`): the plan executor needs a node's passages and the nodes a passage
 * names; GraphQuery has no call for either (reported to the architect for core/query.ts).
 */
import { LAYERS, MAX_BINDS, type GEdge, type GNode, type Layer, type Passage, type Prop } from '../core';
import type { Ask, Binding, EdgeFilter, GraphQuery, NodeFilter, Page, Path, PathOpts, Pattern, Series, Step, When } from '../core/query';
import { MAX_PATTERN_HOPS } from '../core/query';
import type { Why, WhyStep, Run } from '../core/history';
import { parseOrigin, type IsoDay } from '../core/model';
import type { Sql, Bind } from '../core/sql';
import { fold } from '../derive/fold';
import { chunks, cloudSql, cols, EDGE_COLS, list, marks, NODE_COLS, scopeSql, toEdge, toNode, toPassage } from './rows';
import { buildSeries, type RawPoint } from './series';
import { edgeIn, edgeInSql, nodeIn, nodeInSql } from './time';

/** The rel from a record to the thing it is (docs/design.md §1a: kb_records 'own' → `is`). */
export const REL_IS = 'is';
/** Rels that connect almost everything: a path through them costs more (docs/design.md §2 "path"). */
export const DEFAULT_REL_COST: Readonly<Record<string, number>> = { 'mentioned with': 2, about: 2 };
/** `path` stops widening one side past this many nodes. */
export const FRONTIER_MAX = 2000;
/** `match` returns at most this many bindings unless the pattern says less. */
export const MATCH_LIMIT = 1000;
/** Ids per `IN (…)` list, leaving room for the other binds of a statement. */
const IDS = Math.min(400, MAX_BINDS - 50);

/** A passage of a node, and how it belongs to it. */
export type NodePassage = {
  passage: Passage;
  /** The asked node it belongs to. */
  of: string;
  /** own: the node's own text (a thing: its records' own text); mention: a passage that names it. */
  via: 'own' | 'mention';
  /** For own text: the record or source node whose text it is. */
  record: GNode | null;
  /** The passage's day (its own, else its node's). */
  day: IsoDay | null;
};

/** A record of a thing in a few columns (no full node): for rules that read many rows and pin a few. */
export type RecordRow = {
  thing: string;
  record: string;
  key: string;
  kind: string;
  /** The record's day (its link's valid_from, which the store sets to the record's first_on). */
  day: string | null;
  ended: string | null;
  /** The record's own first passage. */
  passage: string;
  text: string;
  /** props[field] as a number, when `field` was asked. */
  value: number | null;
};
export type RecordRowsOpts = {
  /** The link from record to thing ('is' for its own records, or another rel such as 'about'). */
  rel: string;
  kinds?: readonly string[];
  /** Per thing: the newest n and the oldest m by day (index order, LIMIT; dated rows only for the oldest). Neither: all. */
  newest?: number;
  oldest?: number;
  field?: string;
  /** Only records on or before this day (partial ISO): "newest" then means newest up to it. */
  to?: string;
};

export type PassagesOfOpts = {
  /** Own text (default true). */
  own?: boolean;
  /** Passages that name the node (default true). */
  mentions?: boolean;
  /** Only mentions in source documents, not in records' own lines (default true). */
  docOnly?: boolean;
  when?: When;
  /** Most mention passages read per call (newest first; default 200). */
  mentionLimit?: number;
  /** The nodes of `ids` when the caller already has them (from neighbors): not read again. */
  nodes?: readonly GNode[];
};

/** What the plan executor needs beyond GraphQuery. */
export interface PassageQuery {
  passagesOf(ids: string | readonly string[], o: PassagesOfOpts, a: Ask): Promise<NodePassage[]>;
  /** The nodes each passage names (pg_mentions). */
  namedIn(passageIds: readonly string[], f: NodeFilter, a: Ask): Promise<{ passage_id: string; node: GNode }[]>;
  /** Passage ids for an FTS5 match expression, best first. */
  textSearch(match: string, a: Ask, limit?: number): Promise<string[]>;
  /** Records linked to things by `rel`, newest and oldest per thing, in a few columns with their own passage. */
  recordRows(things: readonly string[], o: RecordRowsOpts, a: Ask): Promise<RecordRow[]>;
}

export type QueryOptions = {
  /** Props marked `indexed` in the schema: the only ones `where` may use (each has an expression index, rows.ts propIndexes). */
  indexedProps?: readonly string[];
  /** Extra cost per rel for path (merged over DEFAULT_REL_COST). */
  cost?: Record<string, number>;
  /** The history lane's `why` walk (WP4). Without it, a short walk over origin, record, proof, run and decision. */
  why?: (id: string, a: Ask) => Promise<Why>;
};

/** The edge carries its own days (when it started or stopped being true). */
const timed = (e: { valid_from: string | null; valid_until: string | null }) => e.valid_from != null || e.valid_until != null;

const isApprovedId = (id: string) => !/^[trg]:/.test(id);

type Row = Record<string, unknown>;

export class SqlGraphQuery implements GraphQuery, PassageQuery {
  private indexed: Set<string>;
  private tables: Promise<Set<string>> | null = null;
  constructor(
    readonly sql: Sql,
    private o: QueryOptions = {},
  ) {
    this.indexed = new Set(o.indexedProps ?? []);
  }

  // ---------- nodes ----------

  /** WHERE parts for a node filter on alias `n`. */
  private nodeWhere(n: string, f: NodeFilter, a: Ask): [string[], Bind[]] {
    const w: string[] = [];
    const b: Bind[] = [];
    const layers = list(f.layer);
    if (layers) {
      w.push(`${n}.layer IN (${marks(layers.length)})`);
      b.push(...layers);
    }
    const kinds = list(f.kind);
    if (kinds) {
      w.push(`${n}.kind IN (${marks(kinds.length)})`);
      b.push(...kinds);
    }
    if (f.state) {
      w.push(`${n}.state IN (${marks(f.state.length)})`);
      b.push(...f.state);
    }
    if (f.code) {
      w.push(`${n}.code_system = ? AND ${n}.code = ?`);
      b.push(f.code.system, f.code.code);
    }
    if (f.name != null) {
      const [sc, sb] = scopeSql('nm', a, true);
      w.push(`${n}.id IN (SELECT nm.node_id FROM pg_names nm WHERE nm.name = ? AND ${sc})`);
      b.push(fold(f.name), ...sb);
    }
    for (const [k, v] of Object.entries(f.where ?? {})) {
      if (!this.indexed.has(k)) throw new Error(`pocket-graph: '${k}' is not an indexed prop; only indexed props may be used in where (schema PropDef.indexed)`);
      if (v === null) w.push(`json_extract(${n}.props, '$.${k}') IS NULL`);
      else {
        w.push(`json_extract(${n}.props, '$.${k}') = ?`);
        b.push(propBind(v));
      }
    }
    return [w, b];
  }

  async node(id: string, a: Ask): Promise<GNode | null> {
    const [sc, sb] = scopeSql('n', a);
    const r = await this.sql.all<Row>(`SELECT * FROM pg_nodes n WHERE n.id = ? AND ${sc}${cloudSql('n', a)}`, id, ...sb);
    return r[0] ? toNode(r[0]) : null;
  }

  /** Nodes by id (visible ones only), in the order asked. */
  async nodesById(ids: readonly string[], f: NodeFilter, a: Ask): Promise<GNode[]> {
    const uniq = [...new Set(ids)];
    const found = new Map<string, GNode>();
    const [w, wb] = this.nodeWhere('n', f, a);
    const [sc, sb] = scopeSql('n', a);
    for (const part of chunks(uniq, IDS)) {
      const rows = await this.sql.all<Row>(`SELECT * FROM pg_nodes n WHERE n.id IN (${marks(part.length)}) AND ${sc}${cloudSql('n', a)}${w.map((x) => ` AND ${x}`).join('')}`, ...part, ...sb, ...wb);
      for (const r of rows) found.set(String(r.id), toNode(r));
    }
    return uniq.map((id) => found.get(id)).filter((x): x is GNode => !!x);
  }

  async nodes(f: NodeFilter & { when?: When } & Page, a: Ask): Promise<GNode[]> {
    const layers = (list(f.layer) ?? LAYERS) as readonly Layer[];
    const [w, wb] = this.nodeWhere('n', { ...f, layer: undefined }, a);
    const out: GNode[] = [];
    const run = async (scopeCond: string, sb: Bind[], ls: readonly Layer[]) => {
      if (!ls.length) return;
      // Layer and kind lead the (scope, layer, kind) index; with no kind, the layer list alone.
      const rows = await this.sql.all<Row>(
        `SELECT * FROM pg_nodes n WHERE ${scopeCond} AND n.layer IN (${marks(ls.length)})${cloudSql('n', a)}${w.map((x) => ` AND ${x}`).join('')}`,
        ...sb,
        ...ls,
        ...wb,
      );
      for (const r of rows) out.push(toNode(r));
    };
    if (a.scope !== null) await run('n.scope = ?', [a.scope], layers.filter((l) => l !== 'approved'));
    await run('n.scope IS NULL', [], a.scope === null ? layers : layers.filter((l) => l === 'approved'));
    const kept = out.filter((n) => nodeIn(n, f.when));
    kept.sort(byNewest);
    return page(kept, f);
  }

  async findByName(text: string, f: NodeFilter, a: Ask): Promise<GNode[]> {
    const tries = [...new Set([text, fold(text)].filter(Boolean))];
    const ids: string[] = [];
    const [sc, sb] = scopeSql('nm', a, true);
    for (const t of tries) for (const r of await this.sql.all<{ node_id: string }>(`SELECT nm.node_id FROM pg_names nm WHERE nm.name = ? AND ${sc}`, t, ...sb)) ids.push(r.node_id);
    return this.nodesById(ids, f, a);
  }

  // ---------- edges ----------

  /** Edges and the nodes at their other end, one direction, from `ids`. */
  private async hop(ids: readonly string[], side: 'out' | 'in', f: EdgeFilter & NodeFilter, a: Ask, withNodes: boolean): Promise<{ edge: GEdge; node: GNode | null; from: string }[]> {
    const [near, far] = side === 'out' ? ['a', 'b'] : ['b', 'a'];
    const rels = list(f.rel);
    const extra: string[] = [];
    const xb: Bind[] = [];
    if (rels) {
      extra.push(`e.rel IN (${marks(rels.length)})`);
      xb.push(...rels);
    }
    if (f.suggested !== undefined) {
      extra.push('e.suggested = ?');
      xb.push(f.suggested ? 1 : 0);
    }
    if (f.minConfidence !== undefined) {
      extra.push('e.confidence >= ?');
      xb.push(f.minConfidence);
    }
    if (f.ended === 'exclude') extra.push('e.valid_until IS NULL');
    if (a.audience === 'cloud') extra.push('e.sensitive = 0');
    let nodeJoin = '';
    const nb: Bind[] = [];
    if (withNodes) {
      const [w, wb] = this.nodeWhere('n', f, a);
      const [sc, sb] = scopeSql('n', a);
      nodeJoin = ` JOIN pg_nodes n ON n.id = e.${far} AND ${sc}${cloudSql('n', a)}${w.map((x) => ` AND ${x}`).join('')}`;
      nb.push(...sb, ...wb);
    }
    const out: { edge: GEdge; node: GNode | null; from: string }[] = [];
    const scopes: (string | null)[] = a.scope === null ? [null] : [a.scope];
    if (a.scope !== null && ids.some(isApprovedId)) scopes.push(null);
    for (const s of scopes) {
      const part0 = s === null && a.scope !== null ? ids.filter(isApprovedId) : ids;
      for (const part of chunks(part0, IDS)) {
        const sql = `SELECT ${cols('e', EDGE_COLS)}${withNodes ? `, ${cols('n', NODE_COLS)}` : ''} FROM pg_edges e${nodeJoin}
          WHERE e.scope ${s === null ? 'IS NULL' : '= ?'} AND e.${near} IN (${marks(part.length)})${extra.map((x) => ` AND ${x}`).join('')}`;
        const rows = await this.sql.all<Row>(sql, ...nb, ...(s === null ? [] : [s]), ...part, ...xb);
        for (const r of rows) {
          const edge = toEdge(r, 'e_');
          out.push({ edge, node: withNodes ? toNode(r, 'n_') : null, from: side === 'out' ? edge.a : edge.b });
        }
      }
    }
    return out;
  }

  async neighbors(ids: string | readonly string[], f: EdgeFilter & NodeFilter & { when?: When } & Page, a: Ask): Promise<Step[]> {
    const from = typeof ids === 'string' ? [ids] : [...new Set(ids)];
    if (!from.length) return [];
    const dir = f.dir ?? 'out';
    const got = [...(dir !== 'in' ? await this.hop(from, 'out', f, a, true) : []), ...(dir !== 'out' ? await this.hop(from, 'in', f, a, true) : [])];
    let steps: Step[] = [];
    const seen = new Set<string>();
    for (const g of got) {
      const k = `${g.from}|${g.edge.id}|${g.node!.id}`;
      // A node reached by an edge with its own days is in time when the edge is (a place first seen in a 2022
      // row was still where a 2019 visit went); without days on the edge, the node's own days decide.
      if (seen.has(k) || !edgeIn(g.edge, f.when) || (!timed(g.edge) && !nodeIn(g.node!, f.when))) continue;
      seen.add(k);
      steps.push({ from: g.from, edge: g.edge, node: g.node! });
    }
    if (f.ended === 'last') {
      const groups = new Map<string, Step[]>();
      for (const s of steps) groups.set(`${s.from}|${s.edge.rel}`, [...(groups.get(`${s.from}|${s.edge.rel}`) ?? []), s]);
      const keep = new Set<Step>();
      for (const g of groups.values()) {
        const live = g.filter((s) => s.edge.valid_until == null);
        if (live.length) live.forEach((s) => keep.add(s));
        else keep.add([...g].sort((x, y) => untilKey(y.edge) - untilKey(x.edge) || (x.edge.id < y.edge.id ? -1 : 1))[0]);
      }
      steps = steps.filter((s) => keep.has(s));
    }
    const at = new Map(from.map((id, i) => [id, i]));
    steps.sort(
      (x, y) =>
        at.get(x.from)! - at.get(y.from)! ||
        Number(x.edge.suggested) - Number(y.edge.suggested) ||
        Number(x.edge.valid_until != null) - Number(y.edge.valid_until != null) ||
        y.edge.confidence - x.edge.confidence ||
        byNewest(x.node, y.node) ||
        (x.edge.id < y.edge.id ? -1 : x.edge.id > y.edge.id ? 1 : 0),
    );
    return page(steps, f);
  }

  // ---------- paths ----------

  private cost(rel: string, o: PathOpts) {
    return o.cost?.[rel] ?? this.o.cost?.[rel] ?? DEFAULT_REL_COST[rel] ?? 1;
  }

  async paths(from: string, to: string, o: PathOpts & { k: number }, a: Ask): Promise<Path[]> {
    const maxHops = Math.max(0, Math.min(o.maxHops ?? 3, 6));
    const [start, end] = await Promise.all([this.node(from, a), this.node(to, a)]);
    if (!start || !end) return [];
    if (from === to) return [{ nodes: [start], edges: [], cost: 0 }];
    const avoid = new Set(o.avoid ?? []);
    type Cell = { cost: number; prev: string | null; edge: GEdge | null };
    type Side = { root: string; layers: Map<string, Cell>[]; dead: boolean };
    // Two-sided search: each side's layers[h] is the cheapest way to each node in exactly h hops from its root.
    // The side with the smaller frontier grows by one hop (one batched query per direction); after each hop the
    // new layer is met with the other side's layers. It stops when no path not yet found can be cheaper than the
    // k-th found (every hop costs at least the cheapest rel cost), so a near path never pays for a far search.
    const A: Side = { root: from, layers: [new Map([[from, { cost: 0, prev: null, edge: null }]])], dead: false };
    const B: Side = { root: to, layers: [new Map([[to, { cost: 0, prev: null, edge: null }]])], dead: false };
    const minCost = Math.min(1, ...Object.values({ ...DEFAULT_REL_COST, ...this.o.cost, ...o.cost }));
    const grow = async (S: Side) => {
      const prev = S.layers[S.layers.length - 1];
      const next = new Map<string, Cell>();
      if (prev.size && prev.size <= FRONTIER_MAX) {
        const ids = [...prev.keys()];
        const got = [...(await this.hop(ids, 'out', { rel: o.rels }, a, false)), ...(await this.hop(ids, 'in', { rel: o.rels }, a, false))];
        for (const g of got) {
          if (!edgeIn(g.edge, o.when)) continue;
          const u = g.from;
          const v = g.edge.a === u ? g.edge.b : g.edge.a;
          if (v === u || (avoid.has(v) && v !== from && v !== to)) continue;
          const c = prev.get(u)!.cost + this.cost(g.edge.rel, o);
          const was = next.get(v);
          if (!was || c < was.cost || (c === was.cost && g.edge.id < was.edge!.id)) next.set(v, { cost: c, prev: u, edge: g.edge });
        }
      }
      S.layers.push(next);
      if (!next.size || next.size > FRONTIER_MAX) S.dead = true;
    };
    const back = (layers: Map<string, Cell>[], h: number, v: string) => {
      const ns = [v];
      const es: GEdge[] = [];
      for (let i = h; i > 0; i--) {
        const c = layers[i].get(ns[0])!;
        es.unshift(c.edge!);
        ns.unshift(c.prev!);
      }
      return { ns, es };
    };
    const cands: { cost: number; hops: number; ns: string[]; es: GEdge[] }[] = [];
    const meet = (i: number, j: number) => {
      for (const [v, ca] of A.layers[i]) {
        const cb = B.layers[j].get(v);
        if (!cb) continue;
        const l = back(A.layers, i, v);
        const r = back(B.layers, j, v);
        const ns = [...l.ns, ...r.ns.slice(0, -1).reverse()];
        if (new Set(ns).size !== ns.length) continue;
        cands.push({ cost: ca.cost + cb.cost, hops: i + j, ns, es: [...l.es, ...[...r.es].reverse()] });
      }
    };
    let hops = 0;
    while (hops < maxHops && !(A.dead && B.dead)) {
      const S = B.dead || (!A.dead && A.layers[A.layers.length - 1].size <= B.layers[B.layers.length - 1].size) ? A : B;
      await grow(S);
      hops++;
      const h = S.layers.length - 1;
      const other = S === A ? B : A;
      for (let j = 0; j < other.layers.length && h + j <= maxHops; j++) {
        if (S === A) meet(h, j);
        else meet(j, h);
      }
      if (cands.length >= o.k) {
        const kth = cands.map((c) => c.cost).sort((x, y) => x - y)[o.k - 1];
        if ((hops + 1) * minCost >= kth) break;
      }
    }
    cands.sort((x, y) => x.cost - y.cost || x.hops - y.hops || (x.ns.join('|') < y.ns.join('|') ? -1 : 1));
    const out: Path[] = [];
    const seen = new Set<string>();
    for (const c of cands) {
      const key = c.es.map((e) => e.id).join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const nodes = await this.nodesById(c.ns, {}, a);
      // A node this reader may not see breaks the path (cloud: a sensitive one in the middle).
      if (nodes.length !== c.ns.length) continue;
      out.push({ nodes, edges: c.es, cost: c.cost });
      if (out.length >= o.k) break;
    }
    return out;
  }

  async path(from: string, to: string, o: PathOpts, a: Ask): Promise<Path | null> {
    return (await this.paths(from, to, { ...o, k: 1 }, a))[0] ?? null;
  }

  // ---------- match ----------

  /** The SQL a pattern compiles to (exported for the EXPLAIN check). One statement per start scope. */
  compile(p: Pattern, a: Ask): { sql: string; binds: Bind[] }[] {
    if (p.hops.length > MAX_PATTERN_HOPS) throw new Error(`pocket-graph: a pattern has at most ${MAX_PATTERN_HOPS} hops (got ${p.hops.length})`);
    const layers = (list(p.start.layer) ?? LAYERS) as readonly Layer[];
    const variants: [string, Bind[], readonly Layer[]][] = [];
    if (a.scope !== null && layers.some((l) => l !== 'approved')) variants.push(['n0.scope = ?', [a.scope], layers.filter((l) => l !== 'approved')]);
    if (a.scope === null || layers.includes('approved')) variants.push(['n0.scope IS NULL', [], a.scope === null ? layers : ['approved']]);
    return variants.map(([sc0, sb0, ls]) => {
      const sel = [cols('n0', NODE_COLS)];
      const joins: string[] = [];
      const jb: Bind[] = [];
      p.hops.forEach((h, i) => {
        const k = i + 1;
        const e = `e${k}`;
        const n = `n${k}`;
        const [near, far] = h.dir === 'out' ? ['a', 'b'] : ['b', 'a'];
        const rels = list(h.rel)!;
        const [ew, eb] = edgeInSql(e, p.when);
        joins.push(
          `JOIN pg_edges ${e} ON ${e}.scope ${a.scope === null ? 'IS NULL' : '= ?'} AND ${e}.${near} = n${i}.id AND ${e}.rel IN (${marks(rels.length)})${a.audience === 'cloud' ? ` AND ${e}.sensitive = 0` : ''}${ew ? ` AND ${ew}` : ''}`,
        );
        jb.push(...(a.scope === null ? [] : [a.scope]), ...rels, ...eb);
        const [nw, nb] = this.nodeWhere(n, h.to, a);
        const [tw, tb] = nodeInSql(n, p.when);
        const [sc, sb] = scopeSql(n, a);
        // As in neighbors: the edge's own days decide when it has them, else the node's.
        const tt = tw ? ` AND (${e}.valid_from IS NOT NULL OR ${e}.valid_until IS NOT NULL OR (${tw}))` : '';
        joins.push(`JOIN pg_nodes ${n} ON ${n}.id = ${e}.${far} AND ${sc}${cloudSql(n, a)}${nw.map((x) => ` AND ${x}`).join('')}${tt}`);
        jb.push(...sb, ...nb, ...tb);
        sel.push(cols(e, EDGE_COLS), cols(n, NODE_COLS));
      });
      const [w0, b0] = this.nodeWhere('n0', { ...p.start, layer: undefined }, a);
      const [t0, tb0] = nodeInSql('n0', p.when);
      const where = [sc0, `n0.layer IN (${marks(ls.length)})`, ...w0, ...(t0 ? [t0] : []), ...(a.audience === 'cloud' ? ['n0.sensitive = 0'] : [])];
      return {
        sql: `SELECT ${sel.join(', ')} FROM pg_nodes n0 ${joins.join(' ')} WHERE ${where.join(' AND ')} LIMIT ?`,
        binds: [...jb, ...sb0, ...ls, ...b0, ...tb0, p.limit ?? MATCH_LIMIT],
      };
    });
  }

  async match(p: Pattern, a: Ask): Promise<Binding[]> {
    const out: Binding[] = [];
    const limit = p.limit ?? MATCH_LIMIT;
    for (const { sql, binds } of this.compile(p, a)) {
      for (const r of await this.sql.all<Row>(sql, ...binds)) {
        const nodes = [toNode(r, 'n0_')];
        const edges: GEdge[] = [];
        for (let k = 1; k <= p.hops.length; k++) {
          edges.push(toEdge(r, `e${k}_`));
          nodes.push(toNode(r, `n${k}_`));
        }
        out.push({ nodes, edges });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  // ---------- series, proof, passages ----------

  async series(thing: string, o: { field?: string; from?: IsoDay; to?: IsoDay }, a: Ask): Promise<Series> {
    const field = o.field ?? 'value';
    const t = await this.node(thing, a);
    if (!t) return buildSeries(thing, field, []);
    const recs = await this.hop([thing], 'in', { rel: REL_IS }, a, true);
    const raw: RawPoint[] = [];
    for (const { node } of recs) {
      const n = node!;
      const v = n.props[field];
      const value = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
      const day = typeof n.props.observed_on === 'string' && n.props.observed_on ? n.props.observed_on : n.first_on;
      if (!Number.isFinite(value) || !day) continue;
      if (o.from && day.slice(0, o.from.length) < o.from) continue;
      if (o.to && day.slice(0, o.to.length) > o.to) continue;
      raw.push({ day, value, unit: typeof n.props.unit === 'string' && n.props.unit ? n.props.unit : null, record: n.id, props: n.props });
    }
    raw.sort((x, y) => (x.record < y.record ? -1 : 1));
    return buildSeries(thing, field, raw);
  }

  async proofOf(edgeId: string, a: Ask): Promise<{ passage: Passage; quote: string }[]> {
    const [sc, sb] = scopeSql('e', a);
    const e = await this.sql.all<Row>(`SELECT e.id FROM pg_edges e WHERE e.id = ? AND ${sc}${cloudSql('e', a)}`, edgeId, ...sb);
    if (!e.length) return [];
    const [ps, pb] = scopeSql('p', a);
    const rows = await this.sql.all<Row>(
      `SELECT p.*, pr.quote AS pr_quote FROM pg_proof pr JOIN pg_passages p ON p.id = pr.passage_id AND ${ps}${cloudSql('p', a)} WHERE pr.edge_id = ? ORDER BY p.on_date DESC, p.id`,
      ...pb,
      edgeId,
    );
    return rows.map((r) => ({ passage: toPassage(r), quote: String(r.pr_quote ?? '') }));
  }

  async passage(id: string, a: Ask): Promise<Passage | null> {
    const [sc, sb] = scopeSql('p', a);
    const r = await this.sql.all<Row>(`SELECT * FROM pg_passages p WHERE p.id = ? AND ${sc}${cloudSql('p', a)}`, id, ...sb);
    return r[0] ? toPassage(r[0]) : null;
  }

  async passagesOf(ids0: string | readonly string[], o: PassagesOfOpts, a: Ask): Promise<NodePassage[]> {
    const ids = typeof ids0 === 'string' ? [ids0] : [...new Set(ids0)];
    if (!ids.length) return [];
    const given = new Map((o.nodes ?? []).map((n) => [n.id, n]));
    const nodes = [...ids.flatMap((id) => (given.has(id) ? [given.get(id)!] : [])), ...(await this.nodesById(ids.filter((id) => !given.has(id)), {}, a))];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const out = new Map<string, NodePassage[]>(ids.map((id) => [id, []]));
    const [ps, pb] = scopeSql('p', a);
    const passageIn = (day: IsoDay | null) => !o.when || (day != null && ('asOf' in o.when ? day.slice(0, o.when.asOf.length) <= o.when.asOf : (!o.when.from || day.slice(0, o.when.from.length) >= o.when.from) && (!o.when.to || day.slice(0, o.when.to.length) <= o.when.to)));
    if (o.own !== false) {
      // Records and sources: their own passages. Things: the own passages of the records that are them.
      const holders = nodes.filter((n) => n.layer === 'record' || n.layer === 'source' || n.layer === 'group');
      for (const part of chunks(holders.map((n) => n.id), IDS)) {
        const rows = await this.sql.all<Row>(`SELECT p.* FROM pg_passages p WHERE p.source_node IN (${marks(part.length)}) AND ${ps}${cloudSql('p', a)} ORDER BY p.source_node, p.n`, ...part, ...pb);
        for (const r of rows) {
          const p = toPassage(r);
          const rec = byId.get(p.source_id)!;
          if (o.when && !nodeIn(rec, o.when)) continue;
          out.get(rec.id)!.push({ passage: p, of: rec.id, via: 'own', record: rec, day: p.on_date ?? rec.first_on });
        }
      }
      const things = nodes.filter((n) => n.layer === 'thing' || n.layer === 'approved');
      if (things.length) {
        const recs = await this.hop(things.map((n) => n.id), 'in', { rel: REL_IS }, a, true);
        const recById = new Map(recs.map((r) => [r.node!.id, r]));
        for (const part of chunks([...recById.keys()], IDS)) {
          const rows = await this.sql.all<Row>(`SELECT p.* FROM pg_passages p WHERE p.source_node IN (${marks(part.length)}) AND ${ps}${cloudSql('p', a)} ORDER BY p.source_node, p.n`, ...part, ...pb);
          for (const r of rows) {
            const p = toPassage(r);
            const rec = recById.get(p.source_id)!;
            if (o.when && !nodeIn(rec.node!, o.when)) continue;
            out.get(rec.from)!.push({ passage: p, of: rec.from, via: 'own', record: rec.node, day: p.on_date ?? rec.node!.first_on });
          }
        }
      }
      // Newest record first; a source's passages in order.
      for (const xs of out.values())
        xs.sort((x, y) => (x.record!.id === y.record!.id ? x.passage.n - y.passage.n : byNewest(x.record!, y.record!) || (x.record!.id < y.record!.id ? -1 : 1)));
    }
    if (o.mentions !== false) {
      const limit = o.mentionLimit ?? 200;
      const docOnly = o.docOnly !== false;
      const [ms, mb] = scopeSql('m', a);
      // A span is read in the SQL (the mentions index is node, doc, day), so the limit counts only days in it.
      const dw: string[] = [];
      const db: Bind[] = [];
      if (o.when && !('asOf' in o.when)) {
        if (o.when.from) {
          dw.push('m.day >= ?');
          db.push(o.when.from);
        }
        if (o.when.to) {
          dw.push('m.day <= ?');
          db.push(`${o.when.to}~`);
        }
      } else if (o.when && 'asOf' in o.when) {
        dw.push('m.day <= ?');
        db.push(`${o.when.asOf}~`);
      }
      for (const part of chunks(ids, IDS)) {
        const rows = await this.sql.all<Row>(
          `SELECT x.node_id AS m_node, x.day AS m_day, p.* FROM (
             SELECT m.node_id, m.passage_id, m.day FROM pg_mentions m WHERE m.node_id IN (${marks(part.length)}) AND m.doc IN (${docOnly ? '1' : '0, 1'})${dw.map((x) => ` AND ${x}`).join('')} AND ${ms} ORDER BY m.day DESC, m.node_id, m.passage_id LIMIT ?
           ) x JOIN pg_passages p ON p.id = x.passage_id AND ${ps}${cloudSql('p', a)} ORDER BY x.day DESC, x.node_id, x.passage_id`,
          ...part,
          ...db,
          ...mb,
          limit,
          ...pb,
        );
        for (const r of rows) {
          const p = toPassage(r);
          const day = (r.m_day as string | null) ?? p.on_date;
          if (!passageIn(day)) continue;
          out.get(String(r.m_node))!.push({ passage: p, of: String(r.m_node), via: 'mention', record: null, day });
        }
      }
    }
    return ids.flatMap((id) => out.get(id) ?? []);
  }

  async namedIn(passageIds: readonly string[], f: NodeFilter, a: Ask): Promise<{ passage_id: string; node: GNode }[]> {
    const out: { passage_id: string; node: GNode }[] = [];
    const [w, wb] = this.nodeWhere('n', f, a);
    const [ms, mb] = scopeSql('m', a);
    const [sc, sb] = scopeSql('n', a);
    for (const part of chunks([...new Set(passageIds)], IDS)) {
      const rows = await this.sql.all<Row>(
        `SELECT m.passage_id AS m_passage, m.n AS m_n, n.* FROM pg_mentions m JOIN pg_nodes n ON n.id = m.node_id AND ${sc}${cloudSql('n', a)}${w.map((x) => ` AND ${x}`).join('')}
          WHERE m.passage_id IN (${marks(part.length)}) AND ${ms} ORDER BY m.passage_id, m.n`,
        ...sb,
        ...wb,
        ...part,
        ...mb,
      );
      for (const r of rows) out.push({ passage_id: String(r.m_passage), node: toNode(r) });
    }
    return out;
  }

  async recordRows(things: readonly string[], o: RecordRowsOpts, a: Ask): Promise<RecordRow[]> {
    const field = o.field;
    if (field != null && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) throw new Error(`pocket-graph: field name not allowed: ${field}`);
    const kinds = o.kinds ? [...o.kinds] : null;
    if (kinds && !kinds.length) return [];
    const [ns, nb] = scopeSql('n', a);
    const [ps, pb] = scopeSql('p', a);
    const cloud = a.audience === 'cloud';
    // One indexed range per thing and order (pg_edges_b_day: scope, b, rel, valid_from), so LIMIT stops the walk.
    const sql = (order: 'DESC' | 'ASC', limit: boolean) =>
      `SELECT e.b AS thing, n.id AS record, n.key AS key, n.kind AS kind, e.valid_from AS day, n.ended AS ended, p.id AS passage, p.text AS text${field ? `, json_extract(n.props, '$.${field}') AS value` : ''}
       FROM pg_edges e
       JOIN pg_nodes n ON n.id = e.a AND ${ns} AND n.layer = 'record'${kinds ? ` AND n.kind IN (${marks(kinds.length)})` : ''}${cloud ? ' AND n.sensitive = 0' : ''}
       JOIN pg_passages p ON p.source_node = n.id AND p.n = 0 AND ${ps}${cloud ? ' AND p.sensitive = 0' : ''}
       WHERE e.scope ${a.scope === null ? 'IS NULL' : '= ?'} AND e.b = ? AND e.rel = ?${order === 'ASC' ? ' AND e.valid_from IS NOT NULL' : ''}${o.to ? ' AND e.valid_from <= ?' : ''}${cloud ? ' AND e.sensitive = 0' : ''}
       ORDER BY e.valid_from ${order}${limit ? ' LIMIT ?' : ''}`;
    const out = new Map<string, RecordRow>();
    const take = async (thing: string, order: 'DESC' | 'ASC', n: number | null) => {
      const rows = await this.sql.all<Row>(sql(order, n != null), ...nb, ...(kinds ?? []), ...pb, ...(a.scope === null ? [] : [a.scope]), thing, o.rel, ...(o.to ? [`${o.to}~`] : []), ...(n != null ? [n] : []));
      for (const r of rows) {
        const k = `${r.thing}|${r.record}`;
        if (out.has(k)) continue;
        const v = r.value == null ? null : Number(r.value);
        out.set(k, { thing: String(r.thing), record: String(r.record), key: String(r.key), kind: String(r.kind), day: (r.day as string | null) ?? null, ended: (r.ended as string | null) ?? null, passage: String(r.passage), text: String(r.text), value: v != null && Number.isFinite(v) ? v : null });
      }
    };
    for (const t of new Set(things)) {
      if (o.newest == null && o.oldest == null) await take(t, 'DESC', null);
      else {
        if (o.newest) await take(t, 'DESC', o.newest);
        if (o.oldest) await take(t, 'ASC', o.oldest);
      }
    }
    return [...out.values()];
  }

  async textSearch(match: string, a: Ask, limit = 60): Promise<string[]> {
    const [ps, pb] = scopeSql('p', a);
    const rows = await this.sql.all<{ ref: string }>(
      `SELECT f.ref AS ref FROM pg_fts f JOIN pg_passages p ON p.id = f.ref AND ${ps}${cloudSql('p', a)} WHERE pg_fts MATCH ? AND f.scope ${a.scope === null ? 'IS NULL' : '= ?'} ORDER BY bm25(pg_fts) LIMIT ?`,
      ...pb,
      match,
      ...(a.scope === null ? [] : [a.scope]),
      limit,
    );
    return rows.map((r) => r.ref);
  }

  // ---------- why ----------

  private async hasTable(t: string) {
    this.tables ??= this.sql.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pg_%'").then((rs) => new Set(rs.map((r) => r.name)));
    return (await this.tables).has(t);
  }

  async why(id: string, a: Ask): Promise<Why> {
    if (this.o.why) return this.o.why(id, a);
    const steps: WhyStep[] = [];
    const node = await this.node(id, a);
    let x: GNode | GEdge | null = node;
    if (!x) {
      const [sc, sb] = scopeSql('e', a);
      const r = await this.sql.all<Row>(`SELECT * FROM pg_edges e WHERE e.id = ? AND ${sc}${cloudSql('e', a)}`, id, ...sb);
      x = r[0] ? toEdge(r[0]) : null;
    }
    if (!x) return { id, steps };
    steps.push({ type: 'origin', origin: x.origin, at: x.updated_at });
    const o = parseOrigin(x.origin);
    if (o?.type === 'record') steps.push({ type: 'record', ref: o.id });
    else if (node && node.layer === 'record') steps.push({ type: 'record', ref: node.key });
    if (!node) for (const p of (await this.proofOf(id, a)).slice(0, 3)) steps.push({ type: 'proof', passage_id: p.passage.id, quote: p.quote });
    if (x.run_id && (await this.hasTable('pg_runs'))) {
      const r = await this.sql.all<Row>('SELECT * FROM pg_runs WHERE id = ?', x.run_id);
      if (r[0]) steps.push({ type: 'run', run: toRun(r[0]) });
    }
    if (o?.type === 'decision' && (await this.hasTable('pg_decisions'))) {
      const d = await this.sql.all<Row>('SELECT id, kind, made_at, undone_at FROM pg_decisions WHERE id = ?', o.id);
      if (d[0]) steps.push({ type: 'decision', decision_id: String(d[0].id), kind: String(d[0].kind), made_at: Number(d[0].made_at), undoable: d[0].undone_at == null });
    }
    return { id, steps };
  }
}

function toRun(r: Row): Run {
  let stats: Record<string, number> | null = null;
  try {
    stats = r.stats ? (JSON.parse(String(r.stats)) as Record<string, number>) : null;
  } catch {
    stats = null;
  }
  return {
    id: String(r.id),
    scope: (r.scope as string | null) ?? null,
    kind: r.kind as Run['kind'],
    name: String(r.name),
    version: (r.version as string | null) ?? null,
    model: (r.model as string | null) ?? null,
    started_at: Number(r.started_at),
    finished_at: r.finished_at == null ? null : Number(r.finished_at),
    stats,
  };
}

const propBind = (v: Prop): Bind => (typeof v === 'boolean' ? (v ? 1 : 0) : (v as Bind));

/** Newest first: last day seen, else first day; nodes with no day last. */
function byNewest(x: GNode, y: GNode): number {
  const dx = x.last_on ?? x.first_on ?? '';
  const dy = y.last_on ?? y.first_on ?? '';
  return dx === dy ? 0 : dx > dy ? -1 : 1;
}

/** For 'last': a known end day sorts after an unknown one. */
const untilKey = (e: GEdge) => (e.valid_until && e.valid_until !== 'ended' ? Date.parse(e.valid_until.length === 4 ? `${e.valid_until}-07-01` : e.valid_until.length === 7 ? `${e.valid_until}-15` : e.valid_until) : 0);

function page<T>(xs: T[], p: Page): T[] {
  const off = p.offset ?? 0;
  return p.limit === undefined ? xs.slice(off) : xs.slice(off, off + p.limit);
}

/** A GraphQuery (plus passages) over the app's database. */
export const createGraphQuery = (sql: Sql, o?: QueryOptions) => new SqlGraphQuery(sql, o);
