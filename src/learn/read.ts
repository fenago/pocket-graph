/**
 * @pocket-graph/learn: one scope's graph from the store's tables, as the model's input (pg_nodes, pg_edges,
 * pg_passages, pg_mentions). Only the columns the features use; sensitive rows are read with their flag so
 * features.ts leaves them out (they never reach the model).
 *
 * v2 negative evidence: the person's own "No" / "Different" answers (pg_decisions rows of kind 'reject' that are
 * not undone) become typed edges a -> b: 'rejected_same' for a rejected "same as", else 'rejected_link'. features.ts
 * drops them for a model whose vocabulary lacks those rels, so older models see the same input as before.
 */
import type { Sql } from '../core/sql';
import type { LearnGraph } from './features';

export async function readGraph(sql: Sql, scope: string): Promise<LearnGraph> {
  const nodes = await sql.all<Record<string, unknown>>('SELECT id, layer, kind, key, name, code_system, code, first_on, last_on, ended, sensitive, suggested, props, h FROM pg_nodes WHERE scope = ?', scope);
  const edges = await sql.all<Record<string, unknown>>('SELECT id, a, rel, b, origin, sensitive, h, suggested, valid_from FROM pg_edges WHERE scope = ?', scope);
  const rejects = await sql
    .all<{ id: string; target: string }>("SELECT id, target FROM pg_decisions WHERE scope = ? AND kind = 'reject' AND undone_at IS NULL ORDER BY seq", scope)
    .catch(() => [] as { id: string; target: string }[]);
  const passages = await sql.all<Record<string, unknown>>('SELECT id, source_node, sensitive, text, on_date FROM pg_passages WHERE scope = ?', scope);
  const mentions = await sql.all<Record<string, unknown>>('SELECT node_id, passage_id, quote FROM pg_mentions WHERE scope = ?', scope);
  const s = (v: unknown) => (v == null ? null : String(v));
  const props = (v: unknown) => {
    if (!v) return null;
    try {
      return JSON.parse(String(v)) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  const byKey = new Map<string, string>();
  for (const n of nodes) if (!byKey.has(String(n.key))) byKey.set(String(n.key), String(n.id));
  const answers: LearnGraph['edges'] = [];
  for (const r of rejects) {
    try {
      // pg_decisions.target holds the body without its kind: { target: { edge: { a, rel, b } } } (keys)
      type E = { a?: string; rel?: string; b?: string };
      const t = JSON.parse(r.target) as { target?: { edge?: E }; edge?: E };
      const edge = t.target?.edge ?? t.edge;
      const a = edge?.a != null ? byKey.get(edge.a) : undefined;
      const b = edge?.b != null ? byKey.get(edge.b) : undefined;
      if (edge && a && b && a !== b) answers.push({ id: `neg:${r.id}`, a, rel: edge.rel === 'same as' ? 'rejected_same' : 'rejected_link', b, origin: 'decision:person', sensitive: false, h: r.id });
    } catch {
      /* not an edge answer */
    }
  }
  return {
    nodes: nodes.map((n) => ({
      id: String(n.id),
      layer: String(n.layer),
      kind: String(n.kind),
      key: String(n.key),
      name: String(n.name ?? ''),
      code_system: s(n.code_system),
      code: s(n.code),
      first_on: s(n.first_on),
      last_on: s(n.last_on),
      ended: s(n.ended),
      sensitive: !!Number(n.sensitive),
      suggested: !!Number(n.suggested),
      props: props(n.props),
      h: String(n.h ?? ''),
    })),
    // Suggested edges stay in, as in training (data.py reads every edge the derive made).
    edges: [...edges.map((e) => ({ id: String(e.id), a: String(e.a), rel: String(e.rel), b: String(e.b), origin: String(e.origin), sensitive: !!Number(e.sensitive), h: String(e.h ?? ''), valid_from: s(e.valid_from) })), ...answers],
    passages: passages.map((p) => ({ id: String(p.id), source_id: String(p.source_node), sensitive: !!Number(p.sensitive), text: String(p.text ?? ''), on_date: s(p.on_date) })),
    mentions: mentions.map((m) => ({ node_id: String(m.node_id), passage_id: String(m.passage_id), quote: String(m.quote ?? '') })),
  };
}
