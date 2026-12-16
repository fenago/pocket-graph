/**
 * pocket-graph: the database contract (docs/design.md §1a, §7a).
 *
 * The library never opens a database. The app hands it a `Sql`: a few async calls over one SQLite
 * connection (expo-sqlite with SQLCipher on the phone, bun:sqlite in tests, op-sqlite elsewhere). The app
 * owns the file, its encryption key and its lifetime.
 *
 * Shape-compatible with the knowledge base's `Sql` (src/lib/kb/store.ts), so the same adapter object can
 * be passed to both during the move.
 *
 * Boundary: files under src import only each other (test/contracts-selftest.ts).
 */

/** A value bound to a `?` placeholder. Blobs are Uint8Array (vectors are Float32 bytes). */
export type Bind = string | number | null | Uint8Array;

/** The small database interface every adapter implements. */
export interface Sql {
  /** Rows of a SELECT, as plain objects keyed by column name. */
  all<T = Record<string, unknown>>(sql: string, ...params: Bind[]): Promise<T[]>;
  /** One statement that returns no rows (INSERT, UPDATE, DELETE, CREATE). */
  run(sql: string, ...params: Bind[]): Promise<void>;
  /** Several statements separated by `;`, no parameters (DDL). */
  exec(sql: string): Promise<void>;
  /**
   * Run `f` as one transaction: all of its writes land, or none do. Nested calls join the outer
   * transaction (adapters must not open a second one).
   */
  tx(f: () => Promise<void>): Promise<void>;
}

/** Most `?` parameters one statement may bind (SQLite's default limit is 32,766; stay far below it). */
export const MAX_BINDS = 500;

/** The pocket-graph table layout version. Bumped when a `pg_*` table changes shape (store/ensure rebuilds). */
export const PG_VERSION = 1;
