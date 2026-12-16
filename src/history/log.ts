/**
 * pocket-graph: writing the change log (docs/design.md §5, "What is logged").
 *
 * The store's diff save (lane WP1) knows which rows it added, changed and removed; it hands them here with the
 * cause. A plain rebuild keeps only op, target, id and cause. A reader, an AI run, an import, a migration or a
 * decision keeps the row before and after too, so History can show it and `undoRun` can find what a run made.
 */
import type { ChangeCause } from '../core/history';
import type { GEdge, GNode, Scope } from '../core/model';
import type { Sql } from '../core/sql';

export type ChangeIn = {
  op: 'add' | 'update' | 'remove';
  target: 'node' | 'edge';
  id: string;
  before?: GNode | GEdge | null;
  after?: GNode | GEdge | null;
};

/** Does this cause keep before/after? Everything but a plain rebuild ('build' runs) does. */
export async function keepsBodies(sql: Sql, cause: ChangeCause): Promise<boolean> {
  if (cause.startsWith('decision:')) return true;
  const id = cause.slice('run:'.length);
  const [r] = await sql.all<{ kind: string }>('SELECT kind FROM pg_runs WHERE id = ?', id);
  return !r || r.kind !== 'build';
}

/** Append change rows (in the caller's transaction when there is one). Returns how many were written. */
export async function appendChanges(sql: Sql, scope: Scope, cause: ChangeCause, items: readonly ChangeIn[], o: { now?: number; keepBodies?: boolean } = {}): Promise<number> {
  if (!items.length) return 0;
  const at = o.now ?? Date.now();
  const bodies = o.keepBodies ?? (await keepsBodies(sql, cause));
  const ROWS = 60; // 8 binds per row, well under MAX_BINDS
  await sql.tx(async () => {
    for (let i = 0; i < items.length; i += ROWS) {
      const part = items.slice(i, i + ROWS);
      const binds: (string | number | null)[] = [];
      for (const c of part)
        binds.push(scope, at, c.op, c.target, c.id, cause, bodies && c.before ? JSON.stringify(c.before) : null, bodies && c.after ? JSON.stringify(c.after) : null);
      await sql.run(`INSERT INTO pg_changes (scope, at, op, target, id, cause, before, after) VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`, ...binds);
    }
  });
  return items.length;
}
