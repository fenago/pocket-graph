/**
 * A small app side for the decisions and history tests: made-up rows (sightings, people, notes) with their own
 * change history (`row_history`) and where they came from (`provenance`). It stands in for what a real app's
 * plug-in gives PocketGraph:
 * - `recordHooks`: a decision the rows can hold changes the row (status, or the `by_id` foreign key), and undo
 *   puts it back;
 * - `rowEvidence`: the evidence steps of one row, for "why is this here?";
 * - `runRecords`: the rows one run saved, removed only when nobody changed them since.
 */
import type { DecisionBody, EdgeKey, RecordDecisionOutcome } from '../src/core/decisions';
import type { Run, WhyStep } from '../src/core/history';
import type { Ask } from '../src/core/query';
import type { Sql } from '../src/core/sql';
import { loadRun } from '../src/history/why';

export const provenanceDdl = `
  CREATE TABLE provenance (id TEXT PRIMARY KEY, scope TEXT, tbl TEXT, row_id TEXT, source_id TEXT, page INTEGER, quote TEXT, reader TEXT, decision TEXT DEFAULT 'pending', created_at INTEGER, run_id TEXT);
  CREATE TABLE row_history (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT, tbl TEXT, row_id TEXT, field TEXT, old_value TEXT, new_value TEXT, changed_by TEXT, changed_at INTEGER);
`;

const ref = (r: string) => {
  const i = r.indexOf(':');
  return { table: r.slice(0, i), id: r.slice(i + 1) };
};

export function recordHooks(o: { sql: Sql; now?: () => number }) {
  const { sql } = o;
  const now = o.now ?? Date.now;
  const set = async (scope: string, id: string, field: 'status' | 'by_id', value: string | null, by: 'user' | 'undo') => {
    const [row] = await sql.all<Record<string, string | null>>('SELECT * FROM sightings WHERE id = ? AND scope = ?', id, scope);
    if (!row) return false;
    await sql.run(`UPDATE sightings SET ${field} = ?, updated_at = ? WHERE id = ? AND scope = ?`, value, now(), id, scope);
    await sql.run("INSERT INTO row_history (scope, tbl, row_id, field, old_value, new_value, changed_by, changed_at) VALUES (?, 'sightings', ?, ?, ?, ?, ?, ?)", scope, id, field, row[field], value, by, now());
    return true;
  };
  /** The sighting an edge starts at, when the edge is its `by_id` column. */
  const fk = async (scope: string, e: EdgeKey) => {
    const [a, b] = [ref(e.a), ref(e.b)];
    if (a.table !== 'sightings' || b.table !== 'people' || e.rel !== 'seen by') return null;
    const [row] = await sql.all<{ id: string; by_id: string | null }>('SELECT id, by_id FROM sightings WHERE id = ? AND scope = ?', a.id, scope);
    return row ? { ...row, to: b.id } : null;
  };
  return {
    async onRecordDecision(scope: string, d: DecisionBody): Promise<RecordDecisionOutcome> {
      if (d.kind === 'not_mine' && 'record' in d.target) {
        const r = ref(d.target.record);
        if (r.table !== 'sightings' || !(await set(scope, r.id, 'status', 'rejected', 'user'))) return 'graph';
        await sql.run("UPDATE provenance SET decision = 'declined' WHERE scope = ? AND tbl = 'sightings' AND row_id = ?", scope, r.id);
        return 'handled';
      }
      if (d.kind === 'edge_add') {
        const x = await fk(scope, d.edge);
        return x && x.by_id === null && (await set(scope, x.id, 'by_id', x.to, 'user')) ? 'handled' : 'graph';
      }
      if (d.kind === 'edge_remove') {
        const x = await fk(scope, d.edge);
        return x && x.by_id === x.to && (await set(scope, x.id, 'by_id', null, 'user')) ? 'handled' : 'graph';
      }
      if (d.kind === 'edge_fix' && d.from.a === d.to.a) {
        const [x, y] = [await fk(scope, d.from), await fk(scope, d.to)];
        return x && y && x.by_id === x.to && (await set(scope, x.id, 'by_id', y.to, 'user')) ? 'handled' : 'graph';
      }
      return 'graph';
    },
    async onUndoRecordDecision(scope: string, d: DecisionBody): Promise<void> {
      const key = d.kind === 'not_mine' && 'record' in d.target ? d.target.record : d.kind === 'edge_fix' ? d.from.a : d.kind === 'edge_add' || d.kind === 'edge_remove' ? d.edge.a : null;
      if (!key) return;
      const field = d.kind === 'not_mine' ? 'status' : 'by_id';
      const id = ref(key).id;
      const [h] = await sql.all<{ old_value: string | null }>("SELECT old_value FROM row_history WHERE scope = ? AND row_id = ? AND field = ? AND changed_by = 'user' ORDER BY id DESC LIMIT 1", scope, id, field);
      if (h) await set(scope, id, field, h.old_value, 'undo');
    },
  };
}

/** Where one row came from, oldest first; the run that saved it only for this device. */
export function rowEvidence(sql: Sql) {
  return async (scope: string, r: string, a: Ask): Promise<WhyStep[]> => {
    const { table, id } = ref(r);
    const rows = await sql.all<{ source_id: string | null; page: number | null; quote: string | null; reader: string | null; created_at: number | null; run_id: string | null }>(
      'SELECT * FROM provenance WHERE scope = ? AND tbl = ? AND row_id = ? ORDER BY created_at, id',
      scope,
      table,
      id,
    );
    const out: WhyStep[] = [];
    for (const p of rows) {
      out.push({ type: 'evidence', source_id: p.source_id, page: p.page, quote: p.quote, reader: p.reader, at: p.created_at });
      const run = p.run_id && a.audience === 'device' ? await loadRun(sql, p.run_id) : null;
      if (run) out.push({ type: 'run', run });
    }
    return out;
  };
}

/** Soft-delete the sightings one run saved, unless the person changed them or another source also saved them. */
export function runRecords(sql: Sql, o: { now?: () => number } = {}) {
  return async (run: Run) => {
    const out = { removed: [] as string[], kept: [] as string[], shared: [] as string[] };
    for (const { row_id: id } of await sql.all<{ row_id: string }>("SELECT DISTINCT row_id FROM provenance WHERE run_id = ? AND scope = ? AND tbl = 'sightings' ORDER BY row_id", run.id, run.scope)) {
      if (!(await sql.all('SELECT 1 FROM sightings WHERE id = ? AND scope = ? AND deleted_at IS NULL', id, run.scope)).length) continue;
      const edited = await sql.all("SELECT 1 FROM row_history WHERE scope = ? AND tbl = 'sightings' AND row_id = ? AND changed_by = 'user'", run.scope, id);
      const other = await sql.all("SELECT 1 FROM provenance WHERE tbl = 'sightings' AND row_id = ? AND (run_id IS NULL OR run_id != ?)", id, run.id);
      if (edited.length) out.kept.push(`sightings:${id}`);
      else if (other.length) out.shared.push(`sightings:${id}`);
      else {
        await sql.run('UPDATE sightings SET deleted_at = ? WHERE id = ? AND scope = ?', (o.now ?? Date.now)(), id, run.scope);
        out.removed.push(`sightings:${id}`);
      }
    }
    return out;
  };
}
