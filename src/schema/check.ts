/**
 * pocket-graph: checking a derived graph against its schema before it is saved (docs/design.md
 * §1b step 7, §3). Lane WP2.
 *
 * - `onViolation: 'throw'` (development and tests): throws `SchemaViolationError` listing every broken rule.
 * - `onViolation: 'quarantine'` (production): the items that don't fit are taken out of the graph and put in
 *   `DerivedGraph.quarantine`, which the store saves to pg_quarantine (store contract). The build goes on;
 *   the graph check lists them. An edge whose end was set aside is set aside too (it would point at nothing).
 *
 * The app's rows are never touched: a quarantined item comes back by itself once it stops breaking a rule.
 */
import { hash, type DerivedGraph, type GEdge, type GNode, type Quarantined } from '../core/model';
import type { CompiledSchema, OnViolation, Violation } from '../core/schema';

/** A graph broke the schema in 'throw' mode. `violations` lists them all. */
export class SchemaViolationError extends Error {
  readonly violations: Violation[];
  constructor(violations: Violation[]) {
    const head = violations.slice(0, 8).map((v) => `${v.rule} ${v.target} ${v.id}: ${v.message}`);
    super(`${violations.length} item(s) break the schema:\n- ${head.join('\n- ')}${violations.length > 8 ? `\n- … ${violations.length - 8} more` : ''}`);
    this.name = 'SchemaViolationError';
    this.violations = violations;
  }
}

export type CheckOpts = {
  /** Overrides the compiled schema's own setting. */
  onViolation?: OnViolation;
  /** The kind of a node that is not in this graph (an approved page shared by every scope). */
  kindOf?: (id: string) => string | undefined;
  run_id?: string | null;
  now?: () => number;
};

export type CheckResult = { graph: DerivedGraph; violations: Violation[] };

/** A quarantine row's id: the same item breaking the same rule keeps the same id across rebuilds. */
export const quarantineId = (target: 'node' | 'edge', id: string, rule: string) => `q:${hash(`${target}|${id}|${rule}`)}`;

/**
 * Check every node and edge of a derived graph (and cardinality over all of its edges). Returns the graph
 * with the misfits moved to `quarantine`, or throws in 'throw' mode.
 */
export function checkDerived(c: CompiledSchema, g: DerivedGraph, o: CheckOpts = {}): CheckResult {
  const mode = o.onViolation ?? c.onViolation;
  const violations: Violation[] = [];
  const badNodes = new Map<string, Violation>();
  const kinds = new Map<string, string>();
  for (const n of g.nodes) {
    const v = c.checkNode(n);
    if (v) {
      violations.push(v);
      badNodes.set(n.id, v);
    } else kinds.set(n.id, n.kind);
  }
  const kindOf = (id: string) => kinds.get(id) ?? (badNodes.has(id) ? undefined : o.kindOf?.(id));
  const proved = new Set(g.proofs.map((p) => p.edge_id));
  const badEdges = new Map<string, Violation>();
  const okEdges: GEdge[] = [];
  for (const e of g.edges) {
    const ak = kindOf(e.a);
    const bk = kindOf(e.b);
    let v: Violation | null = null;
    if (!ak || !bk) {
      const end = !ak ? e.a : e.b;
      v = { rule: 'unknown_kind', target: 'edge', id: e.id, message: `"${e.rel}": its end ${end} ${badNodes.has(end) ? 'was set aside' : 'is not in the graph'}` };
    } else v = c.checkEdge(e, ak, bk, proved.has(e.id));
    if (v) {
      violations.push(v);
      badEdges.set(e.id, v);
    } else okEdges.push(e);
  }
  for (const v of c.checkCardinality(okEdges, kindOf)) {
    violations.push(v);
    badEdges.set(v.id, v);
  }
  if (!violations.length) return { graph: g, violations };
  if (mode === 'throw') throw new SchemaViolationError(violations);

  const at = (o.now ?? Date.now)();
  const run_id = o.run_id ?? null;
  const q = (item: GNode | GEdge, target: 'node' | 'edge', v: Violation): Quarantined => ({
    id: quarantineId(target, item.id, v.rule),
    scope: g.scope,
    target,
    item,
    rule: v.rule,
    message: v.message,
    origin: item.origin,
    run_id,
    at,
  });
  const quarantine: Quarantined[] = [...g.quarantine];
  const nodes = g.nodes.filter((n) => {
    const v = badNodes.get(n.id);
    if (v) quarantine.push(q(n, 'node', v));
    return !v;
  });
  const edges = g.edges.filter((e) => {
    const v = badEdges.get(e.id);
    if (v) quarantine.push(q(e, 'edge', v));
    return !v;
  });
  return {
    graph: {
      ...g,
      nodes,
      edges,
      names: g.names.filter((x) => !badNodes.has(x.node_id)),
      mentions: g.mentions.filter((x) => !badNodes.has(x.node_id)),
      proofs: g.proofs.filter((x) => !badEdges.has(x.edge_id)),
      quarantine,
    },
    violations,
  };
}

/**
 * One item checked on its own (a decision's new edge, a suggestion before it is saved). `kindOf` gives the
 * kinds at an edge's ends. Cardinality needs the whole scope, so it is not checked here.
 */
export function checkOne(c: CompiledSchema, item: { node: GNode } | { edge: GEdge; hasProof?: boolean }, kindOf: (id: string) => string | undefined): Violation | null {
  if ('node' in item) return c.checkNode(item.node);
  const e = item.edge;
  const ak = kindOf(e.a);
  const bk = kindOf(e.b);
  if (!ak || !bk) return { rule: 'unknown_kind', target: 'edge', id: e.id, message: `"${e.rel}": an end is not in the graph` };
  return c.checkEdge(e, ak, bk, !!item.hasProof);
}

/** A broken rule in plain words, from the kinds' and rels' labels ("A place was saved as …"). */
export function violationText(c: CompiledSchema, v: Violation, item?: { aKind?: string; bKind?: string; rel?: string; kind?: string }): string {
  const label = (k?: string) => (k ? (c.kind(k)?.label ?? k.replace(/_/g, ' ')) : 'item');
  const verb = (r?: string) => (r ? (c.rel(r)?.label ?? r) : 'link');
  switch (v.rule) {
    case 'wrong_kind_from':
    case 'wrong_kind_to':
      return `A link "${verb(item?.rel)}" from a ${label(item?.aKind)} to a ${label(item?.bKind)} doesn't fit the rules.`;
    case 'cardinality':
      return `A ${label(item?.aKind)} has more than one "${verb(item?.rel)}".`;
    case 'origin_not_allowed':
      return `A link "${verb(item?.rel)}" was made by something that may not make it.`;
    case 'same_family':
      return `A ${label(item?.aKind)} and a ${label(item?.bKind)} were marked as the same.`;
    case 'proof_required':
      return `A link "${verb(item?.rel)}" has no words that prove it.`;
    case 'unknown_rel':
      return `A link of an unknown type was found.`;
    case 'self_link':
      return `Something was linked to itself.`;
    default:
      return `A ${label(item?.kind)} doesn't fit the rules (${v.message}).`;
  }
}
