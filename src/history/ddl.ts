/**
 * pocket-graph: runs and the change log (docs/design.md §5). Idempotent; the store's
 * `ensure` (lane WP1) calls `ensureHistory` too.
 */
import type { Sql } from '../core/sql';

export const HISTORY_DDL = `
CREATE TABLE IF NOT EXISTS pg_runs (
  id TEXT PRIMARY KEY NOT NULL, scope TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL, version TEXT, model TEXT,
  started_at INTEGER NOT NULL, finished_at INTEGER, stats TEXT
);
CREATE INDEX IF NOT EXISTS pg_runs_scope ON pg_runs (scope, started_at);
CREATE TABLE IF NOT EXISTS pg_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT,
  at INTEGER NOT NULL,
  op TEXT NOT NULL,
  target TEXT NOT NULL,
  id TEXT NOT NULL,
  cause TEXT NOT NULL,
  before TEXT, after TEXT
);
CREATE INDEX IF NOT EXISTS pg_changes_id ON pg_changes (id, seq);
CREATE INDEX IF NOT EXISTS pg_changes_scope ON pg_changes (scope, at);
CREATE INDEX IF NOT EXISTS pg_changes_cause ON pg_changes (cause, seq);
`;

export async function ensureHistory(sql: Sql): Promise<void> {
  await sql.exec(HISTORY_DDL);
}
