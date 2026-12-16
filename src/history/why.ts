/**
 * pocket-graph: "why is this here?" (docs/design.md §5). The query layer's `why` (lane WP5)
 * calls `whyOf`; History and the "Why is this here?" sheet use the same steps.
 *
 * Walks back from a node or an edge: its origin → the app row it came from → the app's evidence for that row
 * (a source, a page, the words, the reader; from the plug-in) → the passages that prove an edge → the run that
 * wrote it → the decisions that made, changed or confirmed it.
 *
 * Privacy: with audience 'cloud' a sensitive node or edge has no steps at all, and proofs from sensitive
 * passages and evidence of sensitive rows are left out (fail closed).
 */
import type { Ask } from '../core/query';
import type { Run, Why, WhyStep } from '../core/history';
import { parseOrigin, type Origin } from '../core/model';
import type { Sql } from '../core/sql';

export type WhyOptions = {
  /** The app's evidence for one of its rows (`<table>:<id>`), oldest first. */
  evidence?: (scope: string, ref: string, a: Ask) => Promise<WhyStep[]>;
  /** Rels from a record to the thing it is (default ['is']): a thing's records are part of why it exists. */
  recordRels?: readonly string[];
  /** Most records to walk back from for one thing (default 5). */
  maxRecords?: number;
};

type NodeRow = { id: string; scope: string | null; layer: string; key: string; origin: string; run_id: string | null; sensitive: number; updated_at: number };
type EdgeRow = { id: string; scope: string | null; a: string; rel: string; b: string; origin: string; run_id: string | null; sensitive: number; updated_at: number };
type RunRow = { id: string; scope: string | null; kind: string; name: string; version: string | null; model: string | null; started_at: number; finished_at: number | null; stats: string | null };
type DecRow = { id: string; kind: string; made_at: number; undone_at: number | null; target: string };

export const runOf = (r: RunRow): Run => ({
  id: r.id,
  scope: r.scope,
  kind: r.kind as Run['kind'],
  name: r.name,
  version: r.version,
  model: r.model,
  started_at: r.started_at,
  finished_at: r.finished_at,
  stats: r.stats ? (JSON.parse(r.stats) as Record<string, number>) : null,
});

/** The run row, or null (also when the table is not there yet). */
export async function loadRun(sql: Sql, id: string): Promise<Run | null> {
  try {
    const [r] = await sql.all<RunRow>('SELECT * FROM pg_runs WHERE id = ?', id);
    return r ? runOf(r) : null;
  } catch {
    return null;
  }
}

const safe = async <T>(f: () => Promise<T[]>): Promise<T[]> => {
  try {
    return await f();
  } catch {
    return [];
  }
};

export async function whyOf(sql: Sql, id: string, a: Ask, o: WhyOptions = {}): Promise<Why> {
  const steps: WhyStep[] = [];
  const cloud = a.audience === 'cloud';
  const scope = a.scope;
  const inScope = '(scope = ? OR scope IS NULL)';
  const sc = scope ?? '';
  const [node] = await safe(() => sql.all<NodeRow>(`SELECT id, scope, layer, key, origin, run_id, sensitive, updated_at FROM pg_nodes WHERE id = ? AND ${inScope}`, id, sc));
  const [edge] = node ? [] : await safe(() => sql.all<EdgeRow>(`SELECT id, scope, a, rel, b, origin, run_id, sensitive, updated_at FROM pg_edges WHERE id = ? AND ${inScope}`, id, sc));
  const row = node ?? edge;
  if (!row || (cloud && row.sensitive)) return { id, steps };

  const origin = parseOrigin(row.origin);
  steps.push({ type: 'origin', origin: row.origin as Origin, at: row.updated_at });

  // The app rows it came from: its own origin record, a record node's own row, a thing's records.
  const refs: string[] = [];
  if (origin?.type === 'record') refs.push(origin.id);
  if (node && (node.layer === 'record' || node.layer === 'source') && !refs.includes(node.key)) refs.push(node.key);
  if (node && node.layer === 'thing') {
    const rels = o.recordRels ?? ['is'];
    const recs = await safe(() =>
      sql.all<{ key: string; sensitive: number }>(
        `SELECT n.key, n.sensitive FROM pg_edges e JOIN pg_nodes n ON n.id = e.a WHERE e.b = ? AND e.rel IN (${rels.map(() => '?').join(',')}) AND n.layer IN ('record', 'source') ORDER BY n.first_on, n.key LIMIT ?`,
        node.id,
        ...rels,
        o.maxRecords ?? 5,
      ),
    );
    for (const r of recs) if (!(cloud && r.sensitive) && !refs.includes(r.key)) refs.push(r.key);
  }
  for (const ref of refs) {
    steps.push({ type: 'record', ref });
    if (o.evidence && scope) steps.push(...(await o.evidence(scope, ref, a)));
  }

  // The words that prove an edge.
  if (edge) {
    const proofs = await safe(() =>
      sql.all<{ passage_id: string; quote: string }>(
        cloud
          ? 'SELECT p.passage_id, p.quote FROM pg_proof p JOIN pg_passages s ON s.id = p.passage_id WHERE p.edge_id = ? AND s.sensitive = 0 ORDER BY p.passage_id'
          : 'SELECT passage_id, quote FROM pg_proof WHERE edge_id = ? ORDER BY passage_id',
        edge.id,
      ),
    );
    for (const p of proofs) steps.push({ type: 'proof', passage_id: p.passage_id, quote: p.quote });
  }

  // The run that wrote it.
  if (row.run_id) {
    const run = await loadRun(sql, row.run_id);
    if (run && !steps.some((s) => s.type === 'run' && s.run.id === run.id)) steps.push({ type: 'run', run });
  }

  // Decisions that made, changed or confirmed it (by its keys, never by ids).
  if (scope) {
    const decs = new Map<string, DecRow>();
    if (origin?.type === 'decision') for (const d of await safe(() => sql.all<DecRow>('SELECT id, kind, made_at, undone_at, target FROM pg_decisions WHERE id = ?', origin.id))) decs.set(d.id, d);
    if (node)
      for (const d of await safe(() => sql.all<DecRow>('SELECT id, kind, made_at, undone_at, target FROM pg_decisions WHERE scope = ? AND undone_at IS NULL AND instr(target, ?) > 0 ORDER BY seq', scope, JSON.stringify(node.key))))
        decs.set(d.id, d);
    if (edge) {
      const ends = await safe(() => sql.all<{ id: string; key: string }>('SELECT id, key FROM pg_nodes WHERE id IN (?, ?)', edge.a, edge.b));
      const ka = ends.find((e) => e.id === edge.a)?.key;
      const kb = ends.find((e) => e.id === edge.b)?.key;
      if (ka && kb)
        for (const d of await safe(() =>
          sql.all<DecRow>(
            'SELECT id, kind, made_at, undone_at, target FROM pg_decisions WHERE scope = ? AND undone_at IS NULL AND instr(target, ?) > 0 AND instr(target, ?) > 0 AND instr(target, ?) > 0 ORDER BY seq',
            scope,
            JSON.stringify(ka),
            JSON.stringify(kb),
            JSON.stringify(edge.rel),
          ),
        ))
          decs.set(d.id, d);
    }
    for (const d of decs.values()) steps.push({ type: 'decision', decision_id: d.id, kind: d.kind, made_at: d.made_at, undoable: d.undone_at == null });
  }
  return { id, steps };
}
