/**
 * pocket-graph: the store contract (docs/design.md §1a, §1b step 8). implements it
 * over a `Sql` (core/store/*), with the DDL of §1a.
 *
 * The store saves a derived graph by difference: rows whose `h` did not change are not written, so adding ten
 * files to a big graph writes about ten files' rows. Every row it adds, changes or removes gets a change-log row.
 */
import type { DerivedGraph, Passage, Quarantined, Scope } from './model';
import type { ChangeCause } from './history';
import type { Sql } from './sql';

/** What the last build of a scope was made from (pg_meta). A new signature means rebuild. */
export type BuildMeta = {
  scope: Scope;
  /** The app's rows signature (row counts and newest changes per table). */
  sig: string;
  /** The highest decision seq applied. */
  decisions_seq: number;
  /** Schema.rev it was checked against. */
  schema_rev: string;
  /** Names looked for in passages (cache key for reusing the names found). */
  name_sig: string | null;
  built_at: number;
  /** 'writing' while a save runs; a save cut short is redone in full. */
  state: 'ok' | 'writing';
};

export type SaveResult = { full: boolean; inserted: number; updated: number; deleted: number; passages: number; ms: number };

/** The store (lane WP1). Tables are created by `ensure`; nothing else creates or drops them. */
export interface GraphStore {
  readonly sql: Sql;
  /** Create or upgrade the pg_* tables (PG_VERSION). Vectors are kept across layout changes. */
  ensure(): Promise<void>;
  meta(scope: Scope): Promise<BuildMeta | null>;
  /**
   * Save one scope's derived graph by difference, in batched transactions, and log each change with `cause`.
   * `full` forces a rewrite (after a cut-short save).
   */
  save(g: DerivedGraph, o: { meta: Omit<BuildMeta, 'built_at' | 'state'>; cause: ChangeCause; full?: boolean; tick?: () => Promise<void> }): Promise<SaveResult>;
  passage(id: string): Promise<Passage | null>;
  quarantine(scope: Scope): Promise<Quarantined[]>;
  /** Forget a scope everywhere: nodes, edges, passages, full text, vectors, decisions, changes, runs, suggestions, groups. */
  dropScope(scope: string): Promise<void>;
}
