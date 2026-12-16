/**
 * pocket-graph: group tables (docs/design.md §6b). The same layout as the store's DDL
 * (store/ddl.ts creates them in `ensure`); repeated here so the groups part also works on its own. Idempotent.
 *
 * - pg_groups      one row per group a recipe found (id = nodeId(scope, 'group', '<recipe>:<key>'))
 * - pg_group_text  per group, by kind:
 *     'facts'    the code-written summary (always);
 *     'ai'       the AI summary; empty text = tried for this member_sig and refused by the value check (not
 *                tried again until the members change);
 *     'members'  the member node ids, a JSON array (the design's `in group` edges; kept here so the
 *                derivation's diff save, which owns pg_edges, never sees them, and `dropScope` removes them
 *                with the group).
 */
import type { Sql } from '../core/sql';

export const GROUPS_DDL = `
CREATE TABLE IF NOT EXISTS pg_groups (
  id TEXT PRIMARY KEY NOT NULL, scope TEXT, recipe TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL,
  member_sig TEXT NOT NULL, sensitive INTEGER NOT NULL DEFAULT 0, built_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pg_groups_scope ON pg_groups (scope, recipe);
CREATE TABLE IF NOT EXISTS pg_group_text (
  group_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, model TEXT, member_sig TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (group_id, kind)
);
`;

export async function ensureGroups(sql: Sql): Promise<void> {
  await sql.exec(GROUPS_DDL);
}
