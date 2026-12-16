/**
 * @pocket-graph/learn: the on-phone scoreboard. How often each head's suggestions were right for THIS person, from
 * their own answers: shown, accepted (Yes), rejected (No), undone, and accuracy = Yes / (Yes + No), over a window
 * (90 days by default). Per head and per item. Nothing here leaves the phone.
 *
 * Two inputs:
 *   - pg_learn_log rows the app writes when it shows a suggestion ('shown') and when the person answers one that is
 *     not a graph decision ('yes' / 'no' / 'undo', e.g. a nudge card);
 *   - pg_decisions rows whose payload names the suggestion's source (`{ model, head, item }`, decisions/api.ts):
 *     the Yes / No taps on the app's review lists. An undone decision counts as undone, not as an answer.
 */
import type { Sql } from '../core/sql';
import { ensureLearn } from './ddl';

export type LogKind = 'shown' | 'yes' | 'no' | 'undo';
export type LogRow = { model: string; head: string; item: string | null; key: string; kind: LogKind; at: number };
export type DecisionLike = { kind: string; payload: string | null; made_at: number; undone_at: number | null };

export type Score = { shown: number; accepted: number; rejected: number; undone: number; accuracy: number | null };
export type HeadScore = Score & { head: string; models: string[]; items: (Score & { item: string })[] };

const DAY = 86_400_000;
const empty = (): Score => ({ shown: 0, accepted: 0, rejected: 0, undone: 0, accuracy: null });

/**
 * Was a graph decision a Yes to the suggestion? For 'odd' (a link that looks wrong) removing the link is the Yes and
 * keeping it (confirm) is the No; for the other heads adding, merging or confirming is the Yes and reject is the No.
 */
export function answerOf(head: string, kind: string): 'yes' | 'no' | null {
  if (head === 'odd') return kind === 'edge_remove' ? 'yes' : kind === 'confirm' || kind === 'reject' ? 'no' : null;
  if (kind === 'edge_add' || kind === 'merge' || kind === 'confirm') return 'yes';
  if (kind === 'reject' || kind === 'edge_remove') return 'no';
  return null;
}

const sourceOf = (payload: string | null): { model?: string; head?: string; item?: string } | null => {
  if (!payload) return null;
  try {
    const p = JSON.parse(payload) as Record<string, unknown>;
    return typeof p.head === 'string' ? { head: p.head, model: typeof p.model === 'string' ? p.model : undefined, item: typeof p.item === 'string' ? p.item : undefined } : null;
  } catch {
    return null;
  }
};

/** The scoreboard (pure). `now` and `days` set the window; heads with nothing in the window are left out. */
export function scoreboard(log: readonly LogRow[], decisions: readonly DecisionLike[], o: { now?: number; days?: number } = {}): HeadScore[] {
  const now = o.now ?? Date.now();
  const since = now - (o.days ?? 90) * DAY;
  const heads = new Map<string, { s: Score; models: Set<string>; items: Map<string, Score> }>();
  const bump = (head: string, item: string | null, model: string | undefined, f: keyof Omit<Score, 'accuracy'>) => {
    let h = heads.get(head);
    if (!h) heads.set(head, (h = { s: empty(), models: new Set(), items: new Map() }));
    if (model) h.models.add(model);
    h.s[f]++;
    if (item) {
      let it = h.items.get(item);
      if (!it) h.items.set(item, (it = empty()));
      it[f]++;
    }
  };
  for (const r of log) {
    if (r.at < since || r.at > now + DAY) continue;
    bump(r.head, r.item || null, r.model, r.kind === 'shown' ? 'shown' : r.kind === 'yes' ? 'accepted' : r.kind === 'no' ? 'rejected' : 'undone');
  }
  for (const d of decisions) {
    if (d.made_at < since) continue;
    const src = sourceOf(d.payload);
    if (!src?.head) continue;
    if (d.undone_at != null) {
      bump(src.head, src.item ?? null, src.model, 'undone');
      continue;
    }
    const a = answerOf(src.head, d.kind);
    if (a) bump(src.head, src.item ?? null, src.model, a === 'yes' ? 'accepted' : 'rejected');
  }
  const acc = (s: Score): Score => ({ ...s, accuracy: s.accepted + s.rejected > 0 ? s.accepted / (s.accepted + s.rejected) : null });
  return [...heads]
    .map(([head, h]) => ({ ...acc(h.s), head, models: [...h.models].sort(), items: [...h.items].map(([item, s]) => ({ ...acc(s), item })).sort((a, b) => b.shown + b.accepted + b.rejected - (a.shown + a.accepted + a.rejected)) }))
    .sort((a, b) => b.shown + b.accepted + b.rejected - (a.shown + a.accepted + a.rejected));
}

/** Note suggestions shown (or answers to ones that are not graph decisions). One row per (head, key, kind), latest time. */
export async function noteLog(sql: Sql, scope: string, rows: readonly Omit<LogRow, 'at'>[], at = Date.now()): Promise<void> {
  if (!rows.length) return;
  await ensureLearn(sql);
  for (const r of rows) {
    if (r.kind === 'undo') await sql.run("DELETE FROM pg_learn_log WHERE scope = ? AND head = ? AND key = ? AND kind IN ('yes', 'no')", scope, r.head, r.key);
    else if (r.kind !== 'shown') await sql.run("DELETE FROM pg_learn_log WHERE scope = ? AND head = ? AND key = ? AND kind IN ('yes', 'no', 'undo')", scope, r.head, r.key);
    await sql.run(
      'INSERT INTO pg_learn_log (scope, model, head, item, key, kind, at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(scope, head, key, kind) DO UPDATE SET at = excluded.at, model = excluded.model, item = excluded.item',
      scope,
      r.model,
      r.head,
      r.item ?? '',
      r.key,
      r.kind,
      at,
    );
  }
}

/** The scoreboard for one scope from the database (the log plus the decisions that name a head). */
export async function readScoreboard(sql: Sql, scope: string, o: { now?: number; days?: number } = {}): Promise<HeadScore[]> {
  await ensureLearn(sql);
  const now = o.now ?? Date.now();
  const since = now - (o.days ?? 90) * DAY;
  const log = await sql.all<LogRow>('SELECT model, head, item, key, kind, at FROM pg_learn_log WHERE scope = ? AND at >= ?', scope, since);
  const ds = await sql.all<DecisionLike>(`SELECT kind, payload, made_at, undone_at FROM pg_decisions WHERE scope = ? AND made_at >= ? AND payload LIKE '%"head"%'`, scope, since).catch(() => [] as DecisionLike[]);
  return scoreboard(log, ds, { now, days: o.days });
}
