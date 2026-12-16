/**
 * pocket-graph query layer: table columns and row mapping (docs/design.md §1a).
 *
 * The query layer reads the pg_* tables the store (WP1) creates. It never creates the main tables. It does
 * need a few indexes for its own lookups (`QUERY_INDEXES`); the store runs them in `ensure()`, and they are
 * all `IF NOT EXISTS`, so running them twice is harmless.
 */
import type { GEdge, GNode, Passage, Props, Scope } from '../core/model';
import type { Ask } from '../core/query';

export const NODE_COLS = ['id', 'scope', 'layer', 'kind', 'key', 'name', 'code_system', 'code', 'state', 'first_on', 'last_on', 'ended', 'sensitive', 'suggested', 'props', 'origin', 'run_id', 'h', 'updated_at'] as const;
export const EDGE_COLS = ['id', 'scope', 'a', 'rel', 'b', 'confidence', 'weight', 'suggested', 'valid_from', 'valid_until', 'last_seen', 'sensitive', 'origin', 'run_id', 'h', 'updated_at'] as const;

/** `n.id AS n_id, n.scope AS n_scope, …` */
export const cols = (alias: string, list: readonly string[]) => list.map((c) => `${alias}.${c} AS ${alias}_${c}`).join(', ');

/**
 * Indexes the query layer needs beyond the store's (§1a lists pg_nodes_kind, pg_nodes_code, pg_nodes_key,
 * pg_names_scope, pg_edges_a, pg_edges_b, pg_edges_rel). Passages are read by their node, and mentions by node
 * and by passage.
 */
export const QUERY_INDEXES = [
  // Same names and columns as store/ddl.ts (so these are no-ops there); listed so the query layer states what it needs.
  'CREATE INDEX IF NOT EXISTS pg_passages_source ON pg_passages (source_node, n)',
  'CREATE INDEX IF NOT EXISTS pg_mentions_doc ON pg_mentions (node_id, doc, day, passage_id, scope)',
  'CREATE INDEX IF NOT EXISTS pg_mentions_passage ON pg_mentions (passage_id)',
  // Records of a thing by day (recordRows: newest / oldest N without reading the rest). Not in store/ddl.ts yet.
  'CREATE INDEX IF NOT EXISTS pg_edges_b_day ON pg_edges (scope, b, rel, valid_from)',
];

/** An expression index for each prop a schema marks `indexed` (only those may be used in `where`). */
export function propIndexes(props: readonly string[]): string[] {
  return props.map((p) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) throw new Error(`pocket-graph: prop name not allowed in an index: ${p}`);
    return `CREATE INDEX IF NOT EXISTS pg_nodes_p_${p} ON pg_nodes (scope, kind, json_extract(props, '$.${p}'))`;
  });
}

type RowOf = Record<string, unknown>;
const str = (v: unknown) => (v == null ? null : String(v));

function parseProps(v: unknown): Props {
  if (!v) return {};
  if (typeof v === 'object') return v as Props;
  try {
    const p = JSON.parse(String(v));
    return p && typeof p === 'object' ? (p as Props) : {};
  } catch {
    return {};
  }
}

export function toNode(r: RowOf, p = ''): GNode {
  const g = (c: string) => r[p + c];
  return {
    id: String(g('id')),
    scope: str(g('scope')) as Scope,
    layer: g('layer') as GNode['layer'],
    kind: String(g('kind')),
    key: String(g('key')),
    name: String(g('name') ?? ''),
    code_system: str(g('code_system')),
    code: str(g('code')),
    state: (g('state') ?? 'current') as GNode['state'],
    first_on: str(g('first_on')),
    last_on: str(g('last_on')),
    ended: str(g('ended')),
    sensitive: !!g('sensitive'),
    suggested: !!g('suggested'),
    props: parseProps(g('props')),
    origin: String(g('origin')) as GNode['origin'],
    run_id: str(g('run_id')),
    h: String(g('h') ?? ''),
    updated_at: Number(g('updated_at') ?? 0),
  };
}

export function toEdge(r: RowOf, p = ''): GEdge {
  const g = (c: string) => r[p + c];
  return {
    id: String(g('id')),
    scope: str(g('scope')) as Scope,
    a: String(g('a')),
    rel: String(g('rel')),
    b: String(g('b')),
    confidence: Number(g('confidence') ?? 1),
    weight: Number(g('weight') ?? 1),
    suggested: !!g('suggested'),
    valid_from: str(g('valid_from')),
    valid_until: str(g('valid_until')) as GEdge['valid_until'],
    last_seen: str(g('last_seen')),
    sensitive: !!g('sensitive'),
    origin: String(g('origin')) as GEdge['origin'],
    run_id: str(g('run_id')),
    h: String(g('h') ?? ''),
    updated_at: Number(g('updated_at') ?? 0),
  };
}

/**
 * A pg_passages row (the kb_passages columns, renamed, plus `source_node`). Tolerant of either name for the
 * scope and offsets, so it reads the store's table whichever way WP1 names them.
 */
export function toPassage(r: RowOf): Passage {
  return {
    id: String(r.id),
    source_id: String(r.source_node ?? r.source_id),
    scope: str(r.scope ?? r.person_id) as Scope,
    n: Number(r.n ?? 0),
    page: r.page == null ? null : Number(r.page),
    start: Number(r.pos_start ?? r.start ?? 0),
    end: Number(r.pos_end ?? r.end ?? 0),
    on_date: str(r.on_date),
    text: String(r.text ?? ''),
    heading: str(r.heading),
    sensitive: !!r.sensitive,
    h: String(r.h ?? ''),
  };
}

/**
 * Scope test for a table alias: the asked scope, plus rows shared by every scope (scope NULL: approved pages).
 * Each branch uses the table's (scope, …) index.
 */
/**
 * The reader's scope (and approved rows, scope NULL) on alias `alias`. By default the scope is a filter only
 * (`+x.scope`: SQLite may not pick a scope index for it), because these rows are found by id, source or node
 * first; without table statistics (none on the phone) SQLite would otherwise walk every row of the person by
 * the scope index instead of the few ids asked (measured: 30 passages by source took 7 ms at 30x, 0.1 ms
 * after). `index: true` where the scope leads the index used (pg_names by name).
 */
export function scopeSql(alias: string, a: Ask, index = false): [string, string[]] {
  const c = `${index ? '' : '+'}${alias}.scope`;
  return a.scope === null ? [`${c} IS NULL`, []] : [`(${c} = ? OR ${c} IS NULL)`, [a.scope]];
}

/** `AND x.sensitive = 0` for a cloud reader. */
export const cloudSql = (alias: string, a: Ask) => (a.audience === 'cloud' ? ` AND ${alias}.sensitive = 0` : '');

/** Split a list into pieces of at most n (for `IN (…)` lists under MAX_BINDS). */
export function chunks<T>(xs: readonly T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

export const marks = (n: number) => Array(n).fill('?').join(',');
export const list = <T>(v: T | readonly T[] | undefined): readonly T[] | null => (v === undefined ? null : Array.isArray(v) ? (v as readonly T[]) : [v as T]);
