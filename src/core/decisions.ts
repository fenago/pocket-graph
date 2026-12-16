/**
 * pocket-graph: the person's decisions (docs/design.md §4).
 *
 * A decision is a fix the person made that the app's own rows can't hold. It is saved by stable keys, never
 * by node ids, and applied inside every rebuild (identity decisions while grouping rows into things, edge
 * decisions after the edges are made), so it survives a rebuild from nothing. Every decision can be undone.
 *
 * Rule: if the app's rows can hold the fix, the plug-in changes the row instead (`RecordDecisionHook`), and
 * the decision is kept only as a record of what was done.
 */
import type { Scope } from './model';

/** A thing's stable key (GNode.key of a thing). */
export type ThingKey = string;
/** A record's ref `<table>:<id>` (GNode.key of a record). */
export type RecordRef = string;
/** An edge by its ends' keys. */
export type EdgeKey = { a: string; rel: string; b: string };

/** What each kind of decision is about, and what it carries. */
export type DecisionBody =
  /** These things are one: `from` becomes an alias of `into`. */
  | { kind: 'merge'; into: ThingKey; from: ThingKey }
  /** These records are not that thing: they move to a new thing, named `name`. */
  | { kind: 'split'; thing: ThingKey; records: RecordRef[]; name: string }
  /** Not this person's: a record (routed to the app) or a thing only named in text. */
  | { kind: 'not_mine'; target: { record: RecordRef } | { thing: ThingKey } }
  /** Show this thing under another name (old names stay searchable). */
  | { kind: 'rename'; thing: ThingKey; name: string }
  /** Add an edge the rows don't hold. */
  | { kind: 'edge_add'; edge: EdgeKey; valid_from?: string | null; valid_until?: string | null }
  /** Drop an edge and keep it dropped. */
  | { kind: 'edge_remove'; edge: EdgeKey }
  /** Replace one edge with another (a wrong rel or a wrong end). */
  | { kind: 'edge_fix'; from: EdgeKey; to: EdgeKey }
  /** A suggested edge or thing is right. */
  | { kind: 'confirm'; target: { edge: EdgeKey } | { thing: ThingKey } }
  /** A suggested edge or thing is wrong: drop it and don't suggest it again. */
  | { kind: 'reject'; target: { edge: EdgeKey } | { thing: ThingKey } };

export type DecisionKind = DecisionBody['kind'];
export const DECISION_KINDS: readonly DecisionKind[] = ['merge', 'split', 'not_mine', 'rename', 'edge_add', 'edge_remove', 'edge_fix', 'confirm', 'reject'];

/** Who made it: the person, a safe fix made by the graph check (the app may call it anything), or a move from the old graph. */
export type DecisionBy = 'person' | 'check' | 'migrated';

/**
 * How the person gave the answer: one tap on one item ('single', the default), or one tap that answered many
 * ('bulk', e.g. "Accept all"). Kept in pg_decisions.payload; a learner weighs bulk answers less (learn/personal.ts).
 */
export type DecisionVia = 'single' | 'bulk';
/**
 * Where a suggestion came from, kept with the answer: the model file's id (`model@version`), the head and the item.
 * A learner uses it for per-head scores and to drop answers to a model version that was rolled back.
 */
export type DecisionSource = { model?: string; head?: string; item?: string };
export type DecideOptions = { via?: DecisionVia } & DecisionSource;

/** One row of pg_decisions. */
export type Decision = DecisionBody & {
  id: string;
  scope: string;
  /** Order of application within the scope (increasing). */
  seq: number;
  made_by: DecisionBy;
  made_at: number;
  /** Set by undo: the next rebuild no longer applies it. */
  undone_at: number | null;
  /** For redo: the decision this one re-applies. */
  undoes: string | null;
  /** Its target is gone; kept (it applies again if the target comes back). */
  dormant_since: number | null;
  /** 'bulk' when it came from one tap that answered many; absent = 'single'. */
  via?: DecisionVia;
  /** The suggestion's source (a model id, head, item), when the answer was to a model suggestion. */
  source?: DecisionSource;
};

/** What the plug-in did with a decision that rows can hold. 'graph': rows can't hold it, keep it as a graph decision. */
export type RecordDecisionOutcome = 'handled' | 'graph';
/** The plug-in's hook: change the app's own row (with its own history) when the decision fits a row. */
export type RecordDecisionHook = (scope: string, d: DecisionBody) => Promise<RecordDecisionOutcome>;

/** The decisions API (lane WP4 implements it). */
export interface DecisionsApi {
  /** Check against the schema, route to the app's rows if they can hold it, save, and rebuild the scope. */
  decide(scope: string, d: DecisionBody, by?: DecisionBy, o?: DecideOptions): Promise<{ id: string; rebuilt: boolean; handledByRecords: boolean }>;
  undo(id: string): Promise<void>;
  redo(id: string): Promise<{ id: string }>;
  list(scope: Scope, o?: { includeUndone?: boolean; about?: ThingKey | RecordRef }): Promise<Decision[]>;
  /** The highest seq applied, for the build signature. */
  lastSeq(scope: string): Promise<number>;
}
