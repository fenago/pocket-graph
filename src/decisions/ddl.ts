/**
 * pocket-graph: the table of the person's decisions (docs/design.md §4).
 *
 * Idempotent: `ensureDecisions` may run on every open. The store's `ensure` (lane WP1) calls it too, so the
 * table exists whichever part opens the database first.
 *
 * Columns, as the design names them:
 * - target   JSON of the decision's body without `kind` (stable keys, names, days). Never node ids.
 * - payload  JSON of what the decision API knows about it: `{ routed: true }` when the app's own rows took it.
 */
import type { Sql } from '../core/sql';

export const DECISIONS_DDL = `
CREATE TABLE IF NOT EXISTS pg_decisions (
  id TEXT PRIMARY KEY NOT NULL,
  scope TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  payload TEXT,
  made_by TEXT NOT NULL,
  made_at INTEGER NOT NULL,
  undone_at INTEGER,
  undoes TEXT,
  dormant_since INTEGER
);
CREATE INDEX IF NOT EXISTS pg_decisions_scope ON pg_decisions (scope, seq) WHERE undone_at IS NULL;
CREATE INDEX IF NOT EXISTS pg_decisions_all ON pg_decisions (scope, seq);
`;

export async function ensureDecisions(sql: Sql): Promise<void> {
  await sql.exec(DECISIONS_DDL);
}
