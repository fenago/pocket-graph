/**
 * pocket-graph: the schema contract (docs/design.md §3).
 *
 * The core knows no kinds or rels. The app's plug-in hands it a `Schema`; `defineSchema` (lane WP2)
 * compiles it and refuses contradictions (a rel naming a kind that does not exist). Every node and edge is
 * checked when it is saved:
 * - in development and tests (`onViolation: 'throw'`) a bad item throws, with the rule it broke;
 * - in production (`'quarantine'`) it is kept aside in pg_quarantine and the graph check lists it.
 */
import type { GEdge, GNode, Layer, OriginType } from './model';

export type PropType = 'string' | 'number' | 'boolean' | 'day';
export type PropDef = {
  type: PropType;
  /** Allowed values, for a closed list. */
  enum?: readonly string[];
  /** Usable in `match` filters (gets an expression index). Only indexed props may be filtered on. */
  indexed?: boolean;
};

export type KindDef = {
  /** The layer(s) a node of this kind may be in. */
  layer: Layer | readonly Layer[];
  props?: Record<string, PropDef>;
  /** Props that must be present and not null. */
  required?: readonly string[];
  /** Code systems a node of this kind may carry. Empty or missing: no code allowed. */
  codes?: readonly string[];
  /** Plain-word label for the graph check and screens ("place", "plant"). */
  label?: string;
};

export type Cardinality = 'one' | 'many';

export type RelDef = {
  /** Kinds allowed at the start (a) and the end (b). '*' = any kind. */
  from: readonly string[] | '*';
  to: readonly string[] | '*';
  /**
   * How many of this rel one node may have. `out: 'one'` = at most one per `a`. With `whileCurrent`, only
   * edges still true (valid_until null) count, so history is allowed ("one current home, many past ones").
   */
  card?: { out?: Cardinality; in?: Cardinality; whileCurrent?: boolean };
  /** a rel b means b rel a; stored once with a < b. */
  symmetric?: boolean;
  /** For "same as"-like rels: both ends must be of one family. Default: the same kind. */
  sameFamily?: readonly (readonly string[])[];
  /** May carry valid_from / valid_until. */
  temporal?: boolean;
  /**
   * Replaced by a newer one: when the same `a` has this rel to another `b` that began after this link was last
   * seen, this link ended the last day it was seen. For rels that may hold several at once (two places in the
   * same years) but move over time (everything moved from one place to another). Needs temporal.
   */
  supersedes?: boolean;
  /** Which origins may make it. An origin type not listed is refused (an AI may not make a rel that lacks 'ai'). */
  madeBy: readonly OriginType[];
  /** Relation extraction may offer it, always as a suggestion (docs/design.md §6c). Requires 'ai' in madeBy. */
  aiMay?: 'suggest';
  /** Every edge of this rel must have at least one Proof. */
  proof?: 'required' | 'optional';
  /** Plain-word verb for screens ("mentions", "grows at"). Defaults to the rel. */
  label?: string;
};

export type Schema = {
  /** The plug-in's name, e.g. 'field-notes'. */
  name: string;
  /** Changes whenever kinds or rels change: part of the build signature, so a schema change rebuilds. */
  rev: string;
  kinds: Record<string, KindDef>;
  rels: Record<string, RelDef>;
};

export type OnViolation = 'throw' | 'quarantine';

/** One broken rule. `rule` is a stable code for tests and the graph check. */
export type Violation = {
  rule:
    | 'unknown_kind'
    | 'unknown_rel'
    | 'wrong_layer'
    | 'missing_prop'
    | 'bad_prop'
    | 'bad_code_system'
    | 'wrong_kind_from'
    | 'wrong_kind_to'
    | 'origin_not_allowed'
    | 'same_family'
    | 'self_link'
    | 'proof_required'
    | 'cardinality';
  target: 'node' | 'edge';
  id: string;
  message: string;
};

/** A compiled schema (lane WP2 implements `defineSchema`). */
export interface CompiledSchema {
  readonly schema: Schema;
  readonly onViolation: OnViolation;
  kind(k: string): KindDef | undefined;
  rel(r: string): RelDef | undefined;
  /** Null when the node fits. */
  checkNode(n: GNode): Violation | null;
  /** Null when the edge fits, given the kinds at its two ends. `hasProof` for rels with proof 'required'. */
  checkEdge(e: GEdge, aKind: string, bKind: string, hasProof: boolean): Violation | null;
  /** Cardinality over a whole scope's edges (needs them all at once). One violation per extra edge. */
  checkCardinality(edges: readonly GEdge[], kindOf: (id: string) => string | undefined): Violation[];
  /** Rels relation extraction may offer between these two kinds. */
  aiRels(aKind: string, bKind: string): string[];
}

/** Signature of `defineSchema` (implemented in core/schema/define.ts by WP2). Throws on a contradictory schema. */
export type DefineSchema = (s: Schema, o?: { onViolation?: OnViolation }) => CompiledSchema;
