/**
 * pocket-graph: the decisions API (docs/design.md §4) over a `Sql`.
 *
 * - decide: check the decision (shape, and the schema when one is given), let the app's rows take it when they
 *   can (`onRecordDecision`), save it with the next `seq`, then rebuild the scope.
 * - undo: set `undone_at` (and let the app put its row back), then rebuild. The next build no longer applies it.
 * - redo: a new decision with the same body, `undoes` = the one it re-applies.
 * - lastSeq: changes whenever the set of decisions in force changes (a new one, an undo, a redo), so it can sit
 *   in the build signature.
 *
 * The rebuild itself is the derivation's (lane WP3): pass it as `rebuild`. It calls `applyDecisions` with
 * `active(scope)` and then `noteResults` so dormant decisions are marked.
 */
import { DECISION_KINDS, type DecideOptions, type Decision, type DecisionSource, type DecisionBody, type DecisionBy, type DecisionsApi, type EdgeKey, type RecordDecisionHook } from '../core/decisions';
import type { GEdge, Scope } from '../core/model';
import type { CompiledSchema } from '../core/schema';
import type { Sql } from '../core/sql';
import type { ApplyResult } from './apply';
import { ensureDecisions } from './ddl';

export type DecisionsOptions = {
  sql: Sql;
  /** Checks rels (and, with `kindOf`, the kinds at both ends) before a decision is saved. */
  schema?: CompiledSchema;
  /** The kind of the node a key names in this scope, for the schema check of added edges. */
  kindOf?: (scope: string, key: string) => Promise<string | undefined>;
  /** The app's rows take the decision when they can (docs/design.md §4, "if the records can hold it"). */
  onRecordDecision?: RecordDecisionHook;
  /** Put the app's row back when a decision its rows took is undone. */
  onUndoRecordDecision?: (scope: string, d: DecisionBody) => Promise<void>;
  /**
   * Rebuild one scope (the derivation). Not given: decisions are saved and apply at the next build. `cause` is
   * the decision that asked for it: pass it to the store's save so the change log keeps before/after.
   */
  rebuild?: (scope: string, cause: `decision:${string}`) => Promise<unknown>;
  now?: () => number;
  newId?: () => string;
  /** Development logs: counts and kinds only, never names. */
  log?: (msg: string) => void;
};

type Row = {
  id: string;
  scope: string;
  seq: number;
  kind: string;
  target: string;
  payload: string | null;
  made_by: string;
  made_at: number;
  undone_at: number | null;
  undoes: string | null;
  dormant_since: number | null;
};

/** The decisions API, plus what the derivation, the graph check and History need. */
export type Decisions = DecisionsApi & {
  /** Save several decisions with one rebuild (undo of a whole run, the migration of old links). */
  decideMany(scope: string, ds: readonly DecisionBody[], by?: DecisionBy, o?: DecideOptions): Promise<{ ids: string[]; rebuilt: boolean }>;
  /** The decisions in force for a build, in seq order. */
  active(scope: string): Promise<Decision[]>;
  get(id: string): Promise<Decision | null>;
  /** After a build: mark decisions that found no target dormant, and clear the mark on those that applied. */
  noteResults(scope: string, results: readonly ApplyResult[]): Promise<void>;
  /**
   * The same from a derivation that reports only the dormant ids (derive's `DeriveOut.dormant`): those are
   * marked, every other decision in force is cleared.
   */
  markDormant(scope: string, dormantIds: readonly string[]): Promise<void>;
  /** Decisions dormant for longer than `days` (the graph check lists them; design: 180). */
  dormant(scope: string, days: number): Promise<Decision[]>;
  /** Was this decision taken by the app's own rows? */
  routed(id: string): Promise<boolean>;
};

let counter = 0;
const defaultId = () => `d:${Date.now().toString(36)}${(counter++ % 1296).toString(36).padStart(2, '0')}${Math.floor(Math.random() * 46656).toString(36).padStart(3, '0')}`;

const str = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
const edgeOk = (e: unknown): e is EdgeKey => !!e && typeof e === 'object' && str((e as EdgeKey).a) && str((e as EdgeKey).rel) && str((e as EdgeKey).b);
const dayOk = (v: unknown) => v == null || (typeof v === 'string' && /^(\d{4}(-\d{2}(-\d{2})?)?|ended)$/.test(v));

/** Why a decision body is not well formed, or null. */
export function decisionProblem(d: DecisionBody): string | null {
  if (!d || !DECISION_KINDS.includes(d.kind)) return 'unknown kind';
  switch (d.kind) {
    case 'merge':
      return !str(d.into) || !str(d.from) ? 'merge needs two thing keys' : d.into === d.from ? 'merge of a thing with itself' : null;
    case 'split':
      return !str(d.thing) ? 'split needs a thing' : !Array.isArray(d.records) || !d.records.length || !d.records.every(str) ? 'split needs records' : !str(d.name) || d.name.length > 200 ? 'split needs a name' : null;
    case 'not_mine':
      return !d.target || !(('record' in d.target && str(d.target.record)) || ('thing' in d.target && str(d.target.thing))) ? 'not_mine needs a record or a thing' : null;
    case 'rename':
      return !str(d.thing) ? 'rename needs a thing' : !str(d.name) || d.name.length > 200 ? 'rename needs a name' : null;
    case 'edge_add':
      return !edgeOk(d.edge) ? 'edge_add needs an edge' : !dayOk(d.valid_from) || !dayOk(d.valid_until) || d.valid_from === 'ended' ? 'edge_add has a bad day' : null;
    case 'edge_remove':
      return edgeOk(d.edge) ? null : 'edge_remove needs an edge';
    case 'edge_fix':
      return edgeOk(d.from) && edgeOk(d.to) ? null : 'edge_fix needs two edges';
    case 'confirm':
    case 'reject':
      return !d.target || !(('edge' in d.target && edgeOk(d.target.edge)) || ('thing' in d.target && str(d.target.thing))) ? `${d.kind} needs an edge or a thing` : null;
  }
}

/** The keys a body names (for `list({ about })`). */
const bodyOf = (d: DecisionBody) => {
  const { kind: _kind, ...rest } = d as DecisionBody & Record<string, unknown>;
  void _kind;
  return rest;
};

const toDecision = (r: Row): Decision =>
  ({
    ...(JSON.parse(r.target) as object),
    kind: r.kind,
    id: r.id,
    scope: r.scope,
    seq: r.seq,
    made_by: r.made_by,
    made_at: r.made_at,
    undone_at: r.undone_at ?? null,
    undoes: r.undoes ?? null,
    dormant_since: r.dormant_since ?? null,
    ...(viaOf(r.payload) === 'bulk' ? { via: 'bulk' } : {}),
    ...(sourceOf(r.payload) ? { source: sourceOf(r.payload) } : {}),
  }) as Decision;

/** The suggestion's source from the payload (model, head, item), or undefined. */
function sourceOf(payload: string | null): DecisionSource | undefined {
  if (!payload) return undefined;
  try {
    const p = JSON.parse(payload) as DecisionSource;
    const o: DecisionSource = {};
    for (const k of ['model', 'head', 'item'] as const) if (typeof p[k] === 'string') o[k] = p[k];
    return Object.keys(o).length ? o : undefined;
  } catch {
    return undefined;
  }
}

/** 'bulk' when the payload says the answer came from one tap that answered many. */
function viaOf(payload: string | null): 'single' | 'bulk' {
  if (!payload) return 'single';
  try {
    return (JSON.parse(payload) as { via?: string }).via === 'bulk' ? 'bulk' : 'single';
  } catch {
    return 'single';
  }
}
/** The payload column: what the API knows about a decision (rows took it; made in bulk). */
const payloadOf = (routed: boolean, o?: DecideOptions) => {
  const p: Record<string, unknown> = { ...(routed ? { routed: true } : {}), ...(o?.via === 'bulk' ? { via: 'bulk' } : {}) };
  for (const k of ['model', 'head', 'item'] as const) if (typeof o?.[k] === 'string' && o[k]) p[k] = o[k];
  return Object.keys(p).length ? JSON.stringify(p) : null;
};

export function createDecisions(o: DecisionsOptions): Decisions {
  const { sql } = o;
  const now = o.now ?? Date.now;
  const newId = o.newId ?? defaultId;
  let ready: Promise<void> | null = null;
  const ensure = () => (ready ??= ensureDecisions(sql));

  /** Schema check of a decision that adds an edge. Throws with the rule it broke. */
  const check = async (scope: string, d: DecisionBody) => {
    const problem = decisionProblem(d);
    if (problem) throw new Error(`decision refused: ${problem}`);
    const s = o.schema;
    if (!s) return;
    const edges: EdgeKey[] = d.kind === 'edge_add' ? [d.edge] : d.kind === 'edge_fix' ? [d.to] : [];
    const named: EdgeKey[] = d.kind === 'edge_remove' ? [d.edge] : d.kind === 'edge_fix' ? [d.from] : (d.kind === 'confirm' || d.kind === 'reject') && 'edge' in d.target ? [d.target.edge] : [];
    for (const e of named) if (!s.rel(e.rel)) throw new Error(`decision refused: unknown_rel: ${e.rel}`);
    for (const e of edges) {
      const rel = s.rel(e.rel);
      if (!rel) throw new Error(`decision refused: unknown_rel: ${e.rel}`);
      if (!rel.madeBy.includes('decision')) throw new Error(`decision refused: origin_not_allowed: ${e.rel}`);
      if (!o.kindOf) continue;
      const [ak, bk] = await Promise.all([o.kindOf(scope, e.a), o.kindOf(scope, e.b)]);
      if (!ak || !bk) continue; // the target may come later; the build's schema check still runs
      const stub: GEdge = {
        id: 'decision-check',
        scope,
        a: e.a,
        rel: e.rel,
        b: e.b,
        confidence: 1,
        weight: 1,
        suggested: false,
        valid_from: d.kind === 'edge_add' ? (d.valid_from ?? null) : null,
        valid_until: d.kind === 'edge_add' ? ((d.valid_until ?? null) as GEdge['valid_until']) : null,
        last_seen: null,
        sensitive: false,
        origin: 'decision:check',
        run_id: null,
        h: '',
        updated_at: 0,
      };
      const v = s.checkEdge(stub, ak, bk, true);
      if (v) throw new Error(`decision refused: ${v.rule}: ${v.message}`);
    }
  };

  const route = async (scope: string, d: DecisionBody) => {
    if (!o.onRecordDecision) return false;
    return (await o.onRecordDecision(scope, d)) === 'handled';
  };

  const insert = async (scope: string, d: DecisionBody, by: DecisionBy, routed: boolean, undoes: string | null, opts?: DecideOptions) => {
    const id = newId();
    await sql.tx(async () => {
      const [m] = await sql.all<{ s: number | null }>('SELECT max(seq) AS s FROM pg_decisions WHERE scope = ?', scope);
      await sql.run(
        'INSERT INTO pg_decisions (id, scope, seq, kind, target, payload, made_by, made_at, undone_at, undoes, dormant_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)',
        id,
        scope,
        (m?.s ?? 0) + 1,
        d.kind,
        JSON.stringify(bodyOf(d)),
        payloadOf(routed, opts),
        by,
        now(),
        undoes,
      );
    });
    return id;
  };

  const rebuild = async (scope: string, id: string) => {
    if (!o.rebuild) return false;
    try {
      await o.rebuild(scope, `decision:${id}`);
      return true;
    } catch (e) {
      o.log?.(`decisions: rebuild failed (${e instanceof Error ? e.message : 'error'})`);
      return false;
    }
  };

  const getRow = async (id: string) => (await sql.all<Row>('SELECT * FROM pg_decisions WHERE id = ?', id))[0] ?? null;
  const isRouted = (r: Row) => {
    try {
      return !!r.payload && (JSON.parse(r.payload) as { routed?: boolean }).routed === true;
    } catch {
      return false;
    }
  };

  const api: Decisions = {
    async decide(scope, d, by = 'person', opts) {
      await ensure();
      await check(scope, d);
      const handledByRecords = await route(scope, d);
      const id = await insert(scope, d, by, handledByRecords, null, opts);
      o.log?.(`decisions: ${d.kind} saved${handledByRecords ? ' (rows took it)' : ''}`);
      return { id, rebuilt: await rebuild(scope, id), handledByRecords };
    },

    async decideMany(scope, ds, by = 'person', opts) {
      await ensure();
      for (const d of ds) await check(scope, d);
      const ids: string[] = [];
      for (const d of ds) ids.push(await insert(scope, d, by, await route(scope, d), null, opts));
      return { ids, rebuilt: ids.length ? await rebuild(scope, ids[ids.length - 1]) : false };
    },

    async undo(id) {
      await ensure();
      const r = await getRow(id);
      if (!r || r.undone_at != null) return;
      if (isRouted(r) && o.onUndoRecordDecision) await o.onUndoRecordDecision(r.scope, toDecision(r));
      await sql.run('UPDATE pg_decisions SET undone_at = ? WHERE id = ? AND undone_at IS NULL', now(), id);
      await rebuild(r.scope, id);
    },

    async redo(id) {
      await ensure();
      const r = await getRow(id);
      if (!r) throw new Error('no such decision');
      if (r.undone_at == null) return { id };
      const d = toDecision(r);
      const body = { kind: d.kind, ...bodyOf(d as DecisionBody) } as DecisionBody;
      for (const k of ['id', 'scope', 'seq', 'made_by', 'made_at', 'undone_at', 'undoes', 'dormant_since']) delete (body as Record<string, unknown>)[k];
      const nid = await insert(r.scope, body, r.made_by as DecisionBy, await route(r.scope, body), id);
      await rebuild(r.scope, nid);
      return { id: nid };
    },

    async list(scope: Scope, q = {}) {
      if (scope == null) return [];
      await ensure();
      const where = ['scope = ?'];
      const p: (string | number)[] = [scope];
      if (!q.includeUndone) where.push('undone_at IS NULL');
      if (q.about) {
        where.push('instr(target, ?) > 0');
        p.push(JSON.stringify(q.about));
      }
      return (await sql.all<Row>(`SELECT * FROM pg_decisions WHERE ${where.join(' AND ')} ORDER BY seq`, ...p)).map(toDecision);
    },

    async lastSeq(scope) {
      await ensure();
      // max(seq) grows with every new decision (redo included); undone rows add one each, so an undo changes it too.
      const [r] = await sql.all<{ s: number | null; u: number }>('SELECT max(seq) AS s, count(undone_at) AS u FROM pg_decisions WHERE scope = ?', scope);
      return (r?.s ?? 0) + (r?.u ?? 0);
    },

    async active(scope) {
      await ensure();
      return (await sql.all<Row>('SELECT * FROM pg_decisions WHERE scope = ? AND undone_at IS NULL ORDER BY seq', scope)).map(toDecision);
    },

    async get(id) {
      await ensure();
      const r = await getRow(id);
      return r ? toDecision(r) : null;
    },

    async noteResults(scope, results) {
      await ensure();
      const t = now();
      const dormant = results.filter((r) => r.status === 'dormant').map((r) => r.id);
      const live = results.filter((r) => r.status !== 'dormant').map((r) => r.id);
      await sql.tx(async () => {
        for (let i = 0; i < dormant.length; i += 400) {
          const ids = dormant.slice(i, i + 400);
          await sql.run(`UPDATE pg_decisions SET dormant_since = ? WHERE scope = ? AND dormant_since IS NULL AND id IN (${ids.map(() => '?').join(',')})`, t, scope, ...ids);
        }
        for (let i = 0; i < live.length; i += 400) {
          const ids = live.slice(i, i + 400);
          await sql.run(`UPDATE pg_decisions SET dormant_since = NULL WHERE scope = ? AND dormant_since IS NOT NULL AND id IN (${ids.map(() => '?').join(',')})`, scope, ...ids);
        }
      });
    },

    async markDormant(scope, dormantIds) {
      const set = new Set(dormantIds);
      const all = await api.active(scope);
      await api.noteResults(
        scope,
        all.map((d) => ({ id: d.id, seq: d.seq, kind: d.kind, status: set.has(d.id) ? 'dormant' : 'applied' })),
      );
    },

    async dormant(scope, days) {
      await ensure();
      const before = now() - days * 86_400_000;
      return (await sql.all<Row>('SELECT * FROM pg_decisions WHERE scope = ? AND undone_at IS NULL AND dormant_since IS NOT NULL AND dormant_since <= ? ORDER BY seq', scope, before)).map(toDecision);
    },

    async routed(id) {
      await ensure();
      const r = await getRow(id);
      return !!r && isRouted(r);
    },
  };
  return api;
}
