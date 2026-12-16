/**
 * pocket-graph: the query layer contract (docs/design.md §2). implements it
 * over a `Sql`; the contracts self-test implements it in memory.
 *
 * Privacy: every call that returns names or text takes `audience`, and it has no default. 'cloud' drops
 * sensitive nodes, edges and passages in the query itself (fail closed).
 */
import type { GEdge, GNode, IsoDay, Layer, Passage, Prop, Scope } from './model';
import type { Why } from './history';

/** Who will read the result: only this device, or a cloud AI (sensitive rows are removed). */
export type Audience = 'device' | 'cloud';
/** Required on every call. */
export type Ask = { scope: Scope; audience: Audience };

/** A point in time ("what was true on that day") or a span (overlapping it). Days are partial ISO. */
export type When = { asOf: IsoDay } | { from?: IsoDay; to?: IsoDay };

export type Page = { limit?: number; offset?: number };

export type Dir = 'out' | 'in' | 'both';

export type EdgeFilter = {
  rel?: string | readonly string[];
  dir?: Dir;
  /** true: only suggested; false: only confirmed; missing: both. */
  suggested?: boolean;
  /** Ended edges: include them, leave them out, or keep the newest ended one when none is still true. Default 'include'. */
  ended?: 'include' | 'exclude' | 'last';
  minConfidence?: number;
};

export type NodeFilter = {
  layer?: Layer | readonly Layer[];
  kind?: string | readonly string[];
  state?: readonly GNode['state'][];
  code?: { system: string; code: string };
  /** Exact match on a name the node goes by (folded: case and accents ignored). */
  name?: string;
  /** Indexed props only (PropDef.indexed). */
  where?: Record<string, Prop>;
};

/** One step out from a node: the edge taken and the node reached. */
export type Step = { from: string; edge: GEdge; node: GNode };

/** A path: nodes in order, and the edges between them (edges.length === nodes.length - 1). */
export type Path = { nodes: GNode[]; edges: GEdge[]; cost: number };

/** One hop of a match pattern. */
export type PatternHop = { dir: 'out' | 'in'; rel: string | readonly string[]; to: NodeFilter };
/**
 * A chain of at most 4 hops, compiled to one SQL statement: start nodes, then each hop.
 * Example (generic): notes that mention a place in a region:
 * `{ start: { kind: 'note' }, hops: [{ dir: 'out', rel: 'mentions', to: { kind: 'place', where: { region: 'north' } } }] }`
 */
export type Pattern = { start: NodeFilter; hops: readonly PatternHop[]; when?: When; limit?: number };
export const MAX_PATTERN_HOPS = 4;
/** One answer to a pattern: the node bound at the start and after each hop, and the edges taken. */
export type Binding = { nodes: GNode[]; edges: GEdge[] };

/** A series of numbers over time, for one thing (its records' numeric prop). Worked out in code. */
export type SeriesPoint = { day: IsoDay; value: number; unit: string | null; record: string; outOfRange: boolean | null };
export type Series = {
  thing: string;
  field: string;
  /** Points are split by unit; values with different units are never mixed. */
  unit: string | null;
  n: number;
  first: SeriesPoint | null;
  last: SeriesPoint | null;
  min: SeriesPoint | null;
  max: SeriesPoint | null;
  /** last − first. */
  change: number | null;
  /** Least-squares slope, per 365 days. */
  perYear: number | null;
  outOfRange: number;
  /** At most 24 points, both ends kept, for a chart. */
  points: SeriesPoint[];
  /** Other units found, each its own series. */
  others: Series[];
};

export type PathOpts = {
  /** Default 3. */
  maxHops?: number;
  rels?: readonly string[];
  when?: When;
  /** Node ids the path may not pass through. */
  avoid?: readonly string[];
  /** Extra cost per rel (default: 1; co-mention and topic rels cost 2). */
  cost?: Record<string, number>;
};

/** The query API. Every lane that reads the graph codes against this, never against the tables. */
export interface GraphQuery {
  node(id: string, a: Ask): Promise<GNode | null>;
  nodes(f: NodeFilter & { when?: When } & Page, a: Ask): Promise<GNode[]>;
  /** Nodes a name points at: exact names first, then folded. */
  findByName(text: string, f: NodeFilter, a: Ask): Promise<GNode[]>;
  /** One hop out (or in) from one or more nodes. */
  neighbors(ids: string | readonly string[], f: EdgeFilter & NodeFilter & { when?: When } & Page, a: Ask): Promise<Step[]>;
  /** The cheapest path from a to b, or null. */
  path(from: string, to: string, o: PathOpts, a: Ask): Promise<Path | null>;
  /** Up to k cheapest paths. */
  paths(from: string, to: string, o: PathOpts & { k: number }, a: Ask): Promise<Path[]>;
  match(p: Pattern, a: Ask): Promise<Binding[]>;
  /** The numbers over time of one thing's records (`field` default 'value'). */
  series(thing: string, o: { field?: string; from?: IsoDay; to?: IsoDay }, a: Ask): Promise<Series>;
  /** The passages that prove an edge. */
  proofOf(edgeId: string, a: Ask): Promise<{ passage: Passage; quote: string }[]>;
  passage(id: string, a: Ask): Promise<Passage | null>;
  why(id: string, a: Ask): Promise<Why>;
}

/** Is an edge true on a day? valid_from <= day (or none), and no valid_until or valid_until > day. */
export function edgeTrueOn(e: Pick<GEdge, 'valid_from' | 'valid_until'>, day: IsoDay): boolean {
  if (e.valid_from && e.valid_from > day) return false;
  if (e.valid_until === 'ended') return false;
  return !e.valid_until || e.valid_until > day;
}

/** Is a node true on a day? first_on <= day (or none), and not ended by then. */
export function nodeTrueOn(n: Pick<GNode, 'first_on' | 'ended'>, day: IsoDay): boolean {
  if (n.first_on && n.first_on > day) return false;
  if (n.ended === '') return false;
  return !n.ended || n.ended > day;
}

/** May this row go to this audience? */
export const visibleTo = (row: { sensitive: boolean }, audience: Audience): boolean => audience === 'device' || !row.sensitive;
