/**
 * pocket-graph: runs, the change log and "why is this here?" (docs/design.md §5).
 *
 * - A run is one job that writes: a rebuild, a reader saving rows, an AI extraction, an import, a migration.
 * - The change log is append-only: one row per node or edge added, changed or removed, with its cause.
 *   Plain rebuild rows keep only ids; reader, AI and decision rows keep before/after too.
 * - `why(id)` walks back from a node or edge to everything that made it, as structured steps. The app's
 *   plug-in turns the steps into plain words in the person's language.
 */
import type { GEdge, GNode, Origin, Scope } from './model';

export type RunKind = 'build' | 'reader' | 'ai_extract' | 'import' | 'migrate';

/** One row of pg_runs. */
export type Run = {
  id: string;
  scope: Scope;
  kind: RunKind;
  /** Which builder, reader or job ('build', 'label-reader', 'relation-extract'). */
  name: string;
  version: string | null;
  /** The AI model, for ai_extract runs. */
  model: string | null;
  started_at: number;
  finished_at: number | null;
  /** Counts for the run: added, changed, removed, dropped by grounding… */
  stats: Record<string, number> | null;
};

/** Why a change happened: a run or a decision. */
export type ChangeCause = `run:${string}` | `decision:${string}`;

/** One row of pg_changes. */
export type Change = {
  seq: number;
  scope: Scope;
  at: number;
  op: 'add' | 'update' | 'remove';
  target: 'node' | 'edge';
  id: string;
  cause: ChangeCause;
  /** Only for reader, AI and decision causes (see RETENTION). */
  before: GNode | GEdge | null;
  after: GNode | GEdge | null;
};

/** How long the change log keeps rows (the weekly purge applies it). Decisions are never purged with it. */
export const RETENTION = {
  /** Rows caused by a plain rebuild. */
  rebuildDays: 30,
  /** Rows caused by a reader, an AI run or a decision. */
  otherDays: 365,
  /** Most rows per scope; the oldest rebuild rows go first. */
  maxRowsPerScope: 50_000,
} as const;

/** One step back in "why is this here?". */
export type WhyStep =
  /** The node or edge's own origin. */
  | { type: 'origin'; origin: Origin; at: number }
  /** The app row it was worked out from. */
  | { type: 'record'; ref: string }
  /** The app's evidence for that row: a source, a page, the exact words, which reader. Filled by the plug-in. */
  | { type: 'evidence'; source_id: string | null; page: number | null; quote: string | null; reader: string | null; at: number | null }
  /** The passage that proves an edge. */
  | { type: 'proof'; passage_id: string; quote: string }
  /** The run that wrote it. */
  | { type: 'run'; run: Run }
  /** A decision that made, changed or confirmed it (with whether it can still be undone). */
  | { type: 'decision'; decision_id: string; kind: string; made_at: number; undoable: boolean };

export type Why = { id: string; steps: WhyStep[] };

/** The history API (lane WP4 implements it; `why` is also on GraphQuery). */
export interface HistoryApi {
  startRun(r: Omit<Run, 'id' | 'started_at' | 'finished_at' | 'stats'>): Promise<Run>;
  finishRun(id: string, stats?: Record<string, number>): Promise<void>;
  changes(scope: Scope, o?: { since?: number; id?: string; cause?: ChangeCause; limit?: number }): Promise<Change[]>;
  /**
   * Undo everything one run added: graph-only items get 'reject' decisions; rows the run created are removed
   * by the plug-in only if the person never changed them. Returns what was undone and what was kept.
   */
  undoRun(runId: string): Promise<{ undone: number; keptBecauseChanged: string[] }>;
  /** Apply RETENTION. */
  purge(now: number): Promise<number>;
}
