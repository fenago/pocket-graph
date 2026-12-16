/**
 * @pocket-graph/learn: its two tables (docs/learn.md §3d). Both are caches: deleting them loses nothing that can't
 * be rebuilt (the personal layer is refitted from pg_decisions, node vectors from the graph). The store's `ensure`
 * creates them and `dropScope` empties them.
 *
 * - pg_learn: the personal layer per (scope, learner, head, rel). params = Float32 bytes [wsum, alpha, beta, w...].
 * - pg_learn_vec: node vectors per (scope, learner, node), with the node's input signature in `h`.
 * - pg_learn_log: what each model showed and how the person answered suggestions that are not graph decisions
 *   (score.ts: the on-phone scoreboard). kind 'shown' | 'yes' | 'no'; one row per (head, key, kind), latest time.
 *   Never leaves the phone; dropScope empties it with the rest.
 */
import type { Sql } from '../core/sql';

export const LEARN_DDL = `
CREATE TABLE IF NOT EXISTS pg_learn (
  scope TEXT NOT NULL, learner TEXT NOT NULL, head TEXT NOT NULL, rel TEXT NOT NULL DEFAULT '',
  params BLOB NOT NULL, n_pos INTEGER NOT NULL, n_neg INTEGER NOT NULL,
  decisions_seq INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, learner, head, rel)
);
CREATE TABLE IF NOT EXISTS pg_learn_log (
  scope TEXT NOT NULL, model TEXT NOT NULL, head TEXT NOT NULL, item TEXT NOT NULL DEFAULT '', key TEXT NOT NULL,
  kind TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (scope, head, key, kind)
);
CREATE TABLE IF NOT EXISTS pg_learn_vec (
  scope TEXT NOT NULL, learner TEXT NOT NULL, node_id TEXT NOT NULL, h TEXT NOT NULL, v BLOB NOT NULL,
  PRIMARY KEY (scope, learner, node_id)
);
`;

export const LEARN_TABLES = ['pg_learn', 'pg_learn_vec', 'pg_learn_log'] as const;

export async function ensureLearn(sql: Sql): Promise<void> {
  await sql.exec(LEARN_DDL);
}

/** Forget one scope's personal layer and cached vectors (decisions stay: they are the person's fixes). */
export async function dropLearn(sql: Sql, scope: string, o: { vectors?: boolean; learner?: string } = {}): Promise<void> {
  await ensureLearn(sql);
  const lw = o.learner ? ' AND learner = ?' : '';
  const args = o.learner ? [scope, o.learner] : [scope];
  await sql.run(`DELETE FROM pg_learn WHERE scope = ?${lw}`, ...args);
  if (o.vectors !== false) await sql.run(`DELETE FROM pg_learn_vec WHERE scope = ?${lw}`, ...args);
}
