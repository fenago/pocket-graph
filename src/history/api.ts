/**
 * pocket-graph: the history API (docs/design.md §5): runs, the change log, undo of a whole
 * run, and the retention purge.
 *
 * `undoRun(runId)`:
 * - graph-only items the run made (AI-suggested edges and things, its pending suggestions) get `reject`
 *   decisions, one per item, so they stay gone after every rebuild;
 * - app rows the run created are removed by the plug-in (`removeRunRecords`) only if the person never changed
 *   them; the ones they changed are kept and listed.
 */
import type { DecisionBody } from '../core/decisions';
import { RETENTION, type Change, type ChangeCause, type HistoryApi, type Run } from '../core/history';
import { parseOrigin, type Scope } from '../core/model';
import type { Sql } from '../core/sql';
import type { Decisions } from '../decisions/api';
import { ensureHistory } from './ddl';
import { loadRun, runOf } from './why';

export type HistoryOptions = {
  sql: Sql;
  /** Used by undoRun for the reject decisions (one rebuild for the whole run). */
  decisions?: Decisions;
  /**
   * The app's rows a run created: remove those still as the run left them. `kept` = changed by the person.
   * `shared` = also saved from another source (kept, not listed as changed).
   */
  removeRunRecords?: (run: Run) => Promise<{ removed: string[]; kept: string[]; shared?: string[] }>;
  /** Rebuild a scope when undoRun removed rows but made no decision. */
  rebuild?: (scope: string) => Promise<unknown>;
  now?: () => number;
  newId?: () => string;
  log?: (msg: string) => void;
};

export type History = HistoryApi & {
  run(id: string): Promise<Run | null>;
  runs(scope: Scope, o?: { kind?: Run['kind']; limit?: number }): Promise<Run[]>;
};

type ChangeRow = {
  seq: number;
  scope: string | null;
  at: number;
  op: string;
  target: string;
  id: string;
  cause: string;
  before: string | null;
  after: string | null;
};

let counter = 0;
const defaultId = () =>
  `run:${Date.now().toString(36)}${(counter++ % 1296).toString(36).padStart(2, '0')}${Math.floor(Math.random() * 46656)
    .toString(36)
    .padStart(3, '0')}`;
const DAY = 86_400_000;
const parse = <T>(s: string | null): T | null => {
  if (!s) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
};

export function createHistory(o: HistoryOptions): History {
  const { sql } = o;
  const now = o.now ?? Date.now;
  const newId = o.newId ?? defaultId;
  let ready: Promise<void> | null = null;
  const ensure = () => (ready ??= ensureHistory(sql));

  const api: History = {
    async startRun(r) {
      await ensure();
      const run: Run = {
        id: newId(),
        scope: r.scope,
        kind: r.kind,
        name: r.name,
        version: r.version ?? null,
        model: r.model ?? null,
        started_at: now(),
        finished_at: null,
        stats: null,
      };
      await sql.run(
        'INSERT INTO pg_runs (id, scope, kind, name, version, model, started_at, finished_at, stats) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)',
        run.id,
        run.scope,
        run.kind,
        run.name,
        run.version,
        run.model,
        run.started_at,
      );
      return run;
    },

    async finishRun(id, stats) {
      await ensure();
      await sql.run('UPDATE pg_runs SET finished_at = ?, stats = ? WHERE id = ?', now(), stats ? JSON.stringify(stats) : null, id);
    },

    async run(id) {
      await ensure();
      return loadRun(sql, id);
    },

    async runs(scope, q = {}) {
      await ensure();
      const where = ['scope IS ?'];
      const p: (string | number | null)[] = [scope];
      if (q.kind) {
        where.push('kind = ?');
        p.push(q.kind);
      }
      const rows = await sql.all<Parameters<typeof runOf>[0]>(`SELECT * FROM pg_runs WHERE ${where.join(' AND ')} ORDER BY started_at DESC, id LIMIT ?`, ...p, q.limit ?? 100);
      return rows.map(runOf);
    },

    async changes(scope, q = {}) {
      await ensure();
      const where = ['scope IS ?'];
      const p: (string | number | null)[] = [scope];
      if (q.since != null) {
        where.push('at >= ?');
        p.push(q.since);
      }
      if (q.id) {
        where.push('id = ?');
        p.push(q.id);
      }
      if (q.cause) {
        where.push('cause = ?');
        p.push(q.cause);
      }
      const rows = await sql.all<ChangeRow>(`SELECT * FROM pg_changes WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`, ...p, q.limit ?? 500);
      return rows.map((r): Change => ({
        seq: r.seq,
        scope: r.scope,
        at: r.at,
        op: r.op as Change['op'],
        target: r.target as Change['target'],
        id: r.id,
        cause: r.cause as ChangeCause,
        before: parse(r.before),
        after: parse(r.after),
      }));
    },

    async undoRun(runId) {
      await ensure();
      const run = await loadRun(sql, runId);
      if (!run) throw new Error('no such run');
      const scope = run.scope;
      const rejects: DecisionBody[] = [];
      const seen = new Set<string>();
      const rejectEdge = (a: string, rel: string, b: string) => {
        const k = `${a}\u0000${rel}\u0000${b}`;
        if (!seen.has(k)) {
          seen.add(k);
          rejects.push({ kind: 'reject', target: { edge: { a, rel, b } } });
        }
      };

      // 1. Its pending suggestions (relation extraction keeps them by keys).
      try {
        for (const s of await sql.all<{
          a_key: string;
          rel: string;
          b_key: string;
        }>('SELECT a_key, rel, b_key FROM pg_suggestions WHERE run_id = ?', runId))
          rejectEdge(s.a_key, s.rel, s.b_key);
      } catch {
        // no suggestions table yet
      }

      // 2. Graph-only items it added that are still there: AI-made edges and things.
      const added = await sql.all<{ id: string; target: string }>("SELECT DISTINCT id, target FROM pg_changes WHERE cause = ? AND op = 'add'", `run:${runId}`);
      const edgeIds = added.filter((c) => c.target === 'edge').map((c) => c.id);
      const nodeIds = added.filter((c) => c.target === 'node').map((c) => c.id);
      try {
        for (let i = 0; i < edgeIds.length; i += 400) {
          const ids = edgeIds.slice(i, i + 400);
          const rows = await sql.all<{
            rel: string;
            origin: string;
            ak: string | null;
            bk: string | null;
          }>(
            `SELECT e.rel, e.origin, na.key AS ak, nb.key AS bk FROM pg_edges e LEFT JOIN pg_nodes na ON na.id = e.a LEFT JOIN pg_nodes nb ON nb.id = e.b WHERE e.id IN (${ids.map(() => '?').join(',')})`,
            ...ids,
          );
          for (const r of rows) if (parseOrigin(r.origin)?.type === 'ai' && r.ak && r.bk) rejectEdge(r.ak, r.rel, r.bk);
        }
        for (let i = 0; i < nodeIds.length; i += 400) {
          const ids = nodeIds.slice(i, i + 400);
          const rows = await sql.all<{
            key: string;
            layer: string;
            origin: string;
          }>(`SELECT key, layer, origin FROM pg_nodes WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
          for (const r of rows)
            if (r.layer === 'thing' && parseOrigin(r.origin)?.type === 'ai' && !seen.has(r.key)) {
              seen.add(r.key);
              rejects.push({ kind: 'reject', target: { thing: r.key } });
            }
        }
      } catch {
        // graph tables not there yet: nothing graph-only to undo
      }

      // 3. App rows it created, unless the person changed them.
      const rows = o.removeRunRecords ? await o.removeRunRecords(run) : { removed: [], kept: [] };

      let rebuilt = false;
      if (rejects.length && scope && o.decisions) rebuilt = (await o.decisions.decideMany(scope, rejects, 'person')).rebuilt;
      if (!rebuilt && rows.removed.length && scope && o.rebuild) await o.rebuild(scope);
      o.log?.(`history: undo run ${run.kind}: ${rejects.length} rejected, ${rows.removed.length} removed, ${rows.kept.length} kept`);
      return {
        undone: (scope && o.decisions ? rejects.length : 0) + rows.removed.length,
        keptBecauseChanged: rows.kept,
      };
    },

    async purge(at) {
      await ensure();
      const count = async () => (await sql.all<{ n: number }>('SELECT count(*) AS n FROM pg_changes'))[0]?.n ?? 0;
      const before = await count();
      // A plain rebuild row: caused by a 'build' run (or a run no longer known), with no bodies kept.
      const REBUILD = "cause LIKE 'run:%' AND before IS NULL AND after IS NULL AND NOT EXISTS (SELECT 1 FROM pg_runs r WHERE pg_changes.cause = 'run:' || r.id AND r.kind != 'build')";
      await sql.tx(async () => {
        await sql.run(`DELETE FROM pg_changes WHERE ${REBUILD} AND at < ?`, at - RETENTION.rebuildDays * DAY);
        await sql.run('DELETE FROM pg_changes WHERE at < ?', at - RETENTION.otherDays * DAY);
        const over = await sql.all<{ scope: string | null; n: number }>('SELECT scope, count(*) AS n FROM pg_changes GROUP BY scope HAVING count(*) > ?', RETENTION.maxRowsPerScope);
        for (const s of over) {
          let extra = s.n - RETENTION.maxRowsPerScope;
          const rb = (await sql.all<{ n: number }>(`SELECT count(*) AS n FROM pg_changes WHERE scope IS ? AND ${REBUILD}`, s.scope))[0]?.n ?? 0;
          const first = Math.min(extra, rb);
          if (first > 0) await sql.run(`DELETE FROM pg_changes WHERE seq IN (SELECT seq FROM pg_changes WHERE scope IS ? AND ${REBUILD} ORDER BY seq LIMIT ?)`, s.scope, first);
          extra -= first;
          if (extra > 0) await sql.run('DELETE FROM pg_changes WHERE seq IN (SELECT seq FROM pg_changes WHERE scope IS ? ORDER BY seq LIMIT ?)', s.scope, extra);
        }
        // Finished build runs nothing points at any more (other runs stay: provenance rows may name them).
        await sql.run(
          "DELETE FROM pg_runs WHERE kind = 'build' AND finished_at IS NOT NULL AND finished_at < ? AND NOT EXISTS (SELECT 1 FROM pg_changes c WHERE c.cause = 'run:' || pg_runs.id)",
          at - RETENTION.rebuildDays * DAY,
        );
      });
      return before - (await count());
    },
  };
  return api;
}
