/**
 * A small in-memory GraphQuery over a DerivedGraph, for the decisions, history and groups self-tests (lane WP4 /
 * WP7b). It follows the contract (src/core/query.ts): scope + audience on every call, 'cloud'
 * drops sensitive nodes and edges. path/paths/match are not needed by these tests and return nothing.
 * Synthetic data only.
 */
import { edgeTrueOn, nodeTrueOn, visibleTo, type Ask, type DerivedGraph, type EdgeFilter, type GEdge, type GNode, type GraphQuery, type NodeFilter, type Series, type SeriesPoint, type Step, type When } from '../src/core';

const arr = <T>(v: T | readonly T[] | undefined): readonly T[] | undefined => (v === undefined ? undefined : Array.isArray(v) ? v : [v as T]);

export class MemoryQuery implements GraphQuery {
  private byId = new Map<string, GNode>();
  private out = new Map<string, GEdge[]>();
  private inn = new Map<string, GEdge[]>();
  constructor(public g: DerivedGraph) {
    for (const n of g.nodes) this.byId.set(n.id, n);
    for (const e of g.edges) {
      (this.out.get(e.a) ?? this.out.set(e.a, []).get(e.a)!).push(e);
      (this.inn.get(e.b) ?? this.inn.set(e.b, []).get(e.b)!).push(e);
    }
  }
  private see = (x: { sensitive: boolean; scope: string | null }, a: Ask) => (x.scope === a.scope || x.scope === null) && visibleTo(x, a.audience);
  private fits(n: GNode, f: NodeFilter) {
    const has = <T>(v: T | readonly T[] | undefined, x: T) => v === undefined || (arr(v) as readonly T[]).includes(x);
    return (
      has(f.layer, n.layer) &&
      has(f.kind, n.kind) &&
      (!f.state || f.state.includes(n.state)) &&
      (!f.code || (n.code_system === f.code.system && n.code === f.code.code)) &&
      (!f.name || n.name.toLowerCase() === f.name.toLowerCase()) &&
      Object.entries(f.where ?? {}).every(([k, v]) => n.props[k] === v)
    );
  }
  private nodeWhen(n: GNode, w?: When) {
    if (!w) return true;
    if ('asOf' in w) return nodeTrueOn(n, w.asOf);
    const start = n.first_on ?? '';
    const end = n.ended || n.last_on || n.first_on || '9999';
    return (!w.to || !start || start <= `${w.to}￿`) && (!w.from || end >= w.from);
  }
  private edgeWhen(e: GEdge, w?: When) {
    if (!w) return true;
    if ('asOf' in w) return edgeTrueOn(e, w.asOf);
    const end = e.valid_until === 'ended' ? (e.last_seen ?? '') : (e.valid_until ?? '9999');
    return (!w.to || !e.valid_from || e.valid_from <= `${w.to}￿`) && (!w.from || end >= w.from);
  }
  async node(id: string, a: Ask) {
    const n = this.byId.get(id);
    return n && this.see(n, a) ? n : null;
  }
  async nodes(f: NodeFilter & { when?: When; limit?: number; offset?: number }, a: Ask) {
    const xs = this.g.nodes.filter((n) => this.see(n, a) && this.fits(n, f) && this.nodeWhen(n, f.when)).sort((x, y) => x.id.localeCompare(y.id));
    return xs.slice(f.offset ?? 0, (f.offset ?? 0) + (f.limit ?? 1e9));
  }
  async findByName(text: string, f: NodeFilter, a: Ask) {
    const t = text.toLowerCase();
    const ids = new Set(this.g.names.filter((x) => x.name.toLowerCase() === t).map((x) => x.node_id));
    return this.g.nodes.filter((n) => (ids.has(n.id) || n.name.toLowerCase() === t) && this.see(n, a) && this.fits(n, f));
  }
  async neighbors(ids: string | readonly string[], f: EdgeFilter & NodeFilter & { when?: When; limit?: number; offset?: number }, a: Ask): Promise<Step[]> {
    const rels = arr(f.rel);
    const dir = f.dir ?? 'out';
    const steps: Step[] = [];
    for (const id of arr(ids)!) {
      const es: [GEdge, string][] = [];
      if (dir !== 'in') for (const e of this.out.get(id) ?? []) es.push([e, e.b]);
      if (dir !== 'out') for (const e of this.inn.get(id) ?? []) es.push([e, e.a]);
      let picked = es.filter(([e]) => (!rels || rels.includes(e.rel)) && this.see(e, a) && (f.suggested === undefined || e.suggested === f.suggested) && (f.minConfidence === undefined || e.confidence >= f.minConfidence) && this.edgeWhen(e, f.when));
      if (f.ended === 'exclude') picked = picked.filter(([e]) => e.valid_until == null);
      if (f.ended === 'last') {
        const cur = picked.filter(([e]) => e.valid_until == null);
        if (cur.length) picked = cur;
        else {
          const newest = picked.sort(([x], [y]) => String(y.valid_until === 'ended' ? (y.last_seen ?? '') : y.valid_until).localeCompare(String(x.valid_until === 'ended' ? (x.last_seen ?? '') : x.valid_until)))[0];
          picked = newest ? [newest] : [];
        }
      }
      for (const [e, other] of picked) {
        const n = this.byId.get(other);
        if (n && this.see(n, a) && this.fits(n, f)) steps.push({ from: id, edge: e, node: n });
      }
    }
    steps.sort((x, y) => x.node.id.localeCompare(y.node.id) || x.edge.id.localeCompare(y.edge.id));
    return steps.slice(f.offset ?? 0, (f.offset ?? 0) + (f.limit ?? 1e9));
  }
  async path() {
    return null;
  }
  async paths() {
    return [];
  }
  async match() {
    return [];
  }
  async series(thing: string, o: { field?: string; from?: string; to?: string }, a: Ask): Promise<Series> {
    const field = o.field ?? 'value';
    const recs = (await this.neighbors(thing, { rel: 'is', dir: 'in', layer: 'record' }, a)).map((s) => s.node);
    const pts: SeriesPoint[] = [];
    for (const r of recs) {
      const v = r.props[field];
      const day = (r.props.observed_on as string | undefined) ?? r.first_on;
      if (typeof v !== 'number' || !day) continue;
      if ((o.from && day < o.from) || (o.to && day > `${o.to}￿`)) continue;
      const flag = String(r.props.flag ?? '').toUpperCase();
      pts.push({ day, value: v, unit: (r.props.unit as string | null) ?? null, record: r.id, outOfRange: flag ? flag !== 'N' : null });
    }
    pts.sort((x, y) => x.day.localeCompare(y.day) || x.record.localeCompare(y.record));
    const units = [...new Set(pts.map((p) => p.unit))];
    const count = (u: string | null) => pts.filter((p) => p.unit === u).length;
    units.sort((x, y) => count(y) - count(x));
    const one = (unit: string | null, ps: SeriesPoint[]): Series => {
      const ms = (d: string) => Date.parse(d.length === 4 ? `${d}-07-01` : d.length === 7 ? `${d}-15` : d);
      let perYear: number | null = null;
      if (ps.length >= 2) {
        const xs = ps.map((p) => ms(p.day) / (365 * 86_400_000));
        const mx = xs.reduce((s, x) => s + x, 0) / xs.length;
        const my = ps.reduce((s, p) => s + p.value, 0) / ps.length;
        const den = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
        perYear = den ? xs.reduce((s, x, i) => s + (x - mx) * (ps[i].value - my), 0) / den : null;
      }
      const by = (f: (a: number, b: number) => boolean) => ps.reduce<SeriesPoint | null>((m, p) => (!m || f(p.value, m.value) ? p : m), null);
      const keep = ps.length <= 24 ? ps : Array.from({ length: 24 }, (_, i) => ps[Math.round((i * (ps.length - 1)) / 23)]);
      return {
        thing,
        field,
        unit,
        n: ps.length,
        first: ps[0] ?? null,
        last: ps[ps.length - 1] ?? null,
        min: by((x, y) => x < y),
        max: by((x, y) => x > y),
        change: ps.length >= 2 ? Math.round((ps[ps.length - 1].value - ps[0].value) * 1000) / 1000 : null,
        perYear,
        outOfRange: ps.filter((p) => p.outOfRange).length,
        points: keep,
        others: [],
      };
    };
    const main = one(units[0] ?? null, pts.filter((p) => p.unit === (units[0] ?? null)));
    main.others = units.slice(1).map((u) => one(u, pts.filter((p) => p.unit === u)));
    return main;
  }
  async proofOf(edgeId: string, a: Ask) {
    const ps = new Map(this.g.passages.map((p) => [p.id, p]));
    return this.g.proofs.filter((p) => p.edge_id === edgeId && ps.get(p.passage_id) && this.see(ps.get(p.passage_id)!, a)).map((p) => ({ passage: ps.get(p.passage_id)!, quote: p.quote }));
  }
  async passage(id: string, a: Ask) {
    const p = this.g.passages.find((x) => x.id === id);
    return p && this.see(p, a) ? p : null;
  }
  async why(id: string) {
    return { id, steps: [] };
  }
}
