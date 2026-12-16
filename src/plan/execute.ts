/**
 * pocket-graph: runs a plan on the query layer (docs/design.md §6a).
 *
 * A plan is a list of typed steps; each step reads earlier steps' nodes. `executePlan` returns `Pins`: one
 * group of passage ids per pinned step (a pinned series gives one group per key point: newest, oldest,
 * highest, lowest, then two from the middle), the same shape the app's search uses for slot reservation.
 * `runPlan` returns the same groups with their passages and nodes, for an app that orders them by its own rules.
 *
 * Step meanings (generic):
 * - thing: nodes of layer 'thing' a name points at (exact name first, then folded).
 * - neighbors: one hop from the earlier step's nodes. Order: the earlier step's first node's neighbors first,
 *   then confirmed before suggested, still true before ended, surest, newest. pick 'all' keeps them all;
 *   'current' keeps the ones still true (edge and node), else the one that ended last; 'first' keeps the
 *   earliest by day (the edge's valid_from, else the node's first day).
 * - nearest: the node of a kind whose day is nearest the day of an earlier step's first node, among nodes
 *   linked to the `of` step's nodes or whose own text names them, within NEAREST_MAX_DAYS. Named beats linked.
 * - series: the numbers over time of the earlier step's first node.
 * - passages: own text first, then passages that name the nodes (newest first), at most `max`.
 * A pinned node step's group is its nodes' own text: records still true first, newest first.
 */
import type { GNode, IsoDay } from '../core/model';
import type { Ask, GraphQuery, Series, When } from '../core/query';
import type { ExecutePlan, Plan, PlanStep, Pins } from '../core/plan';
import type { NodePassage, PassageQuery } from '../query/sql-query';
import { dayMs } from '../query/time';

/** `nearest` looks this many days either side. */
export const NEAREST_MAX_DAYS = 21;
/** A pinned group keeps at most this many passage ids. */
export const GROUP_MAX = 40;

export type PlanGroup = { step: number; part: 'nodes' | 'passages' | 'last' | 'first' | 'max' | 'min' | 'middle'; items: NodePassage[] };
export type PlanRun = {
  /** Nodes each step found (series and passages steps: their source step's first node / the passages' nodes). */
  nodes: GNode[][];
  /** The Steps found by neighbors steps, for the app's ordering rules: edge per node id. */
  via: (Map<string, { rel: string; valid_until: string | null; valid_from: string | null; confidence: number; from: string }> | null)[];
  series: (Series | null)[];
  /** Passages of `passages` steps. */
  passages: (NodePassage[] | null)[];
  groups: PlanGroup[];
  ms: number;
};

const hasPassages = (q: GraphQuery): q is GraphQuery & PassageQuery => typeof (q as Partial<PassageQuery>).passagesOf === 'function';

const isoOf = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Own text of nodes, records still true first, each newest first. */
async function ownText(q: GraphQuery, ids: readonly string[], a: Ask, when?: When): Promise<NodePassage[]> {
  if (!ids.length || !hasPassages(q)) return [];
  const ps = await q.passagesOf(ids, { mentions: false, when }, a);
  const at = new Map(ids.map((id, i) => [id, i]));
  return ps
    .map((p, i) => ({ p, i }))
    .sort((x, y) => at.get(x.p.of)! - at.get(y.p.of)! || Number(!live(x.p.record)) - Number(!live(y.p.record)) || x.i - y.i)
    .map((x) => x.p);
}
const live = (n: GNode | null) => !!n && n.ended == null;

export async function runPlan(q: GraphQuery, plan: Plan, a: Ask): Promise<PlanRun> {
  const t0 = Date.now();
  const nodes: GNode[][] = [];
  const via: PlanRun['via'] = [];
  const series: PlanRun['series'] = [];
  const passages: PlanRun['passages'] = [];
  const ref = (i: number) => {
    if (i < 0 || i >= nodes.length) throw new Error(`pocket-graph plan: step ${nodes.length} refers to step ${i}, which has not run`);
    return nodes[i];
  };
  for (const s of plan.steps as PlanStep[]) {
    let out: GNode[] = [];
    let v: PlanRun['via'][number] = null;
    let se: Series | null = null;
    let ps: NodePassage[] | null = null;
    if (s.op === 'thing') {
      out = await q.findByName(s.name, { layer: 'thing', kind: s.kind }, a);
    } else if (s.op === 'neighbors') {
      const from = ref(s.of).map((n) => n.id);
      const steps = from.length ? await q.neighbors(from, { rel: s.rel, dir: s.dir ?? 'out', kind: s.kind, when: s.when }, a) : [];
      v = new Map();
      const seen = new Set<string>();
      let picked = steps.filter((x) => !seen.has(x.node.id) && seen.add(x.node.id));
      if (s.pick === 'current') {
        const now = picked.filter((x) => x.edge.valid_until == null && x.node.ended == null);
        picked = now.length ? now : [...picked].sort((x, y) => endKey(y) - endKey(x)).slice(0, 1);
      } else if (s.pick === 'first') {
        const day = (x: (typeof picked)[number]) => dayMs(x.edge.valid_from ?? x.node.first_on);
        picked = [...picked].sort((x, y) => (day(x) || Infinity) - (day(y) || Infinity) || Number(x.edge.valid_until == null) - Number(y.edge.valid_until == null)).slice(0, 1);
      }
      for (const x of picked) v.set(x.node.id, { rel: x.edge.rel, valid_until: x.edge.valid_until, valid_from: x.edge.valid_from, confidence: x.edge.confidence, from: x.from });
      out = picked.map((x) => x.node);
    } else if (s.op === 'nearest') {
      const of = ref(s.of);
      // The day: the first node of the day step that has one (its start, or its end for which 'ended').
      const d = ref(s.day).map((n) => (s.which === 'ended' ? n.ended : n.first_on)).find((x) => !!x) ?? null;
      const at = dayMs(d);
      if (of.length && Number.isFinite(at)) {
        const win: When = { from: isoOf(at - NEAREST_MAX_DAYS * 864e5), to: isoOf(at + NEAREST_MAX_DAYS * 864e5) };
        const named = new Set<string>();
        if (hasPassages(q)) {
          const ms = await q.passagesOf(of.map((n) => n.id), { own: false, docOnly: false, when: win, mentionLimit: 500 }, a);
          for (const m of ms) named.add(m.passage.source_id);
        }
        const linked = await q.neighbors(of.map((n) => n.id), { dir: 'both', kind: s.kind, when: win }, a);
        const cands = new Map<string, GNode>();
        for (const n of await nodesOf(q, [...named], s.kind, a)) cands.set(n.id, n);
        for (const x of linked) if (!cands.has(x.node.id)) cands.set(x.node.id, x.node);
        const dist = (n: GNode) => Math.abs(dayMs(n.first_on) - at);
        const best = [...cands.values()]
          .filter((n) => dist(n) <= NEAREST_MAX_DAYS * 864e5)
          .sort((x, y) => Number(named.has(y.id)) - Number(named.has(x.id)) || dist(x) - dist(y) || (x.id < y.id ? -1 : 1))[0];
        out = best ? [best] : [];
      }
    } else if (s.op === 'series') {
      const t = ref(s.of)[0];
      if (t) {
        const w = s.when;
        se = await q.series(t.id, { from: w && 'from' in w ? w.from : undefined, to: w ? ('asOf' in w ? w.asOf : w.to) : undefined }, a);
        out = [t];
      }
    } else if (s.op === 'passages') {
      const of = ref(s.of);
      ps = hasPassages(q) ? (await q.passagesOf(of.map((n) => n.id), {}, a)).slice(0, s.max) : [];
      out = of;
    }
    nodes.push(out);
    via.push(v);
    series.push(se);
    passages.push(ps);
  }
  const groups: PlanGroup[] = [];
  for (const i of plan.pins) {
    const s = plan.steps[i];
    if (!s) throw new Error(`pocket-graph plan: pin ${i} is not a step`);
    if (s.op === 'passages') groups.push({ step: i, part: 'passages', items: passages[i] ?? [] });
    else if (s.op === 'series') {
      const se = series[i];
      if (!se || se.n < 1) continue;
      const pts = se.points;
      const keys: [PlanGroup['part'], string | undefined][] = [
        ['last', se.last?.record],
        ['first', se.first?.record],
        ['max', se.max?.record],
        ['min', se.min?.record],
        ['middle', pts[Math.round((pts.length - 1) / 3)]?.record],
        ['middle', pts[Math.round((2 * (pts.length - 1)) / 3)]?.record],
      ];
      const own = await ownText(q, [...new Set(keys.map(([, r]) => r).filter((r): r is string => !!r))], a);
      for (const [part, r] of keys) if (r) groups.push({ step: i, part, items: own.filter((p) => p.of === r) });
    } else groups.push({ step: i, part: 'nodes', items: (await ownText(q, nodes[i].map((n) => n.id), a)).slice(0, GROUP_MAX) });
  }
  return { nodes, via, series, passages, groups, ms: Date.now() - t0 };
}

async function nodesOf(q: GraphQuery, ids: string[], kind: readonly string[], a: Ask): Promise<GNode[]> {
  if (!ids.length) return [];
  const byId = (q as Partial<{ nodesById: (ids: readonly string[], f: { kind?: readonly string[] }, a: Ask) => Promise<GNode[]> }>).nodesById;
  if (byId) return byId.call(q, ids, { kind }, a);
  const out: GNode[] = [];
  for (const id of ids) {
    const n = await q.node(id, a);
    if (n && kind.includes(n.kind)) out.push(n);
  }
  return out;
}

/** For pick 'current' with nothing still true: the edge (or node) that ended last. */
function endKey(x: { edge: { valid_until: string | null }; node: GNode }): number {
  const d = x.edge.valid_until && x.edge.valid_until !== 'ended' ? x.edge.valid_until : x.node.ended || x.node.last_on;
  const t = dayMs(d as IsoDay | null);
  return Number.isFinite(t) ? t : 0;
}

/** The contract: a plan → groups of passage ids. */
export const executePlan: ExecutePlan = async (q, plan, a): Promise<Pins> =>
  (await runPlan(q, plan, a)).groups.map((g) => g.items.map((p) => p.passage.id)).filter((g) => g.length > 0);
