/**
 * @pocket-graph/learn: the personal layer (gnn-build-50.md §6; docs/learn.md §5).
 *
 * Per head and relation: a calibration (alpha, beta) and a logistic layer w over the head's frozen inputs z
 * (h_a * h_b for pairs, h for a node), on top of the shipped score:
 *
 *   logit' = logit0 * (1 + alpha) + beta + w . z      p' = min(sigmoid(logit'), p0 + cap)
 *
 * fitted by weighted, L2-penalized logistic regression pulled hard toward zero (the shipped model), so a few
 * answers nudge and never overturn. It starts after `minAnswers` weighted answers for that (head, rel); it may
 * lower a score freely and raise it by at most `cap`. Gates run after it, so it can never switch anything on.
 *
 * Labels come from the scope's decisions (the truth); pg_learn is a cache refitted from them. Each decision
 * counts with weight 1.0 for a single answer, and `bulkWeight` (0.3) when it came from a bulk answer such as
 * "Accept all" (pg_decisions.payload `{"via":"bulk"}`). Undone decisions give no label.
 */
import type { Sql } from '../core/sql';
import { ensureLearn } from './ddl';
import { logit, sigmoid } from './tensor';

export type PersonalOpts = {
  /** Weighted answers needed before the layer applies (default 8). */
  minAnswers?: number;
  /** Most a personal layer may raise a probability (default 0.1). */
  cap?: number;
  /** L2 pull toward the shipped model (default 4). */
  lambda?: number;
  /** Weight of a decision made in bulk ("Accept all"); a single tap is 1.0 (default 0.3). */
  bulkWeight?: number;
};
export const PERSONAL_DEFAULTS: Required<PersonalOpts> = { minAnswers: 8, cap: 0.1, lambda: 4, bulkWeight: 0.3 };

/** One answer turned into a label for a head (keys are the decision's stable keys). */
export type Label = { head: string; rel: string; a_key: string; b_key: string | null; y: 0 | 1; w: number; seq: number };

/** A fitted personal layer for one (head, rel). */
export type PersonalLayer = { head: string; rel: string; wsum: number; alpha: number; beta: number; w: Float32Array; n_pos: number; n_neg: number; active: boolean };

type DecisionRow = { id: string; seq: number; kind: string; target: string; payload: string | null; undone_at: number | null };
type EdgeKey = { a: string; rel: string; b: string };

/** How a decision was made: 'bulk' when the payload says so, else 'single'. */
export function viaOf(payload: string | null | undefined): 'single' | 'bulk' {
  if (!payload) return 'single';
  try {
    return (JSON.parse(payload) as { via?: string }).via === 'bulk' ? 'bulk' : 'single';
  } catch {
    return 'single';
  }
}

/**
 * Labels from a scope's decisions in force (§6 table). `linkRels`: the rels the link head scores. `suggestedBy`:
 * pg_suggestions rows of this learner (for not_mine: a negative for each one touching the record).
 */
export function labelsOf(rows: readonly DecisionRow[], o: { linkRels: readonly string[]; bulkWeight?: number; suggestedBy?: { a_key: string; rel: string; b_key: string }[] }): Label[] {
  const bw = o.bulkWeight ?? PERSONAL_DEFAULTS.bulkWeight;
  const isLink = (rel: string) => o.linkRels.includes(rel);
  const out: Label[] = [];
  for (const r of rows) {
    if (r.undone_at != null) continue;
    let t: Record<string, unknown>;
    try {
      t = JSON.parse(r.target) as Record<string, unknown>;
    } catch {
      continue;
    }
    const w = viaOf(r.payload) === 'bulk' ? bw : 1;
    const edge = (e: unknown): EdgeKey | null => (e && typeof e === 'object' && 'a' in e && 'rel' in e && 'b' in e ? (e as EdgeKey) : null);
    const L = (head: string, e: EdgeKey, y: 0 | 1) => out.push({ head, rel: e.rel, a_key: e.a, b_key: e.b, y, w, seq: r.seq });
    switch (r.kind) {
      case 'confirm': {
        const e = edge((t.target as { edge?: unknown })?.edge);
        if (e && isLink(e.rel)) {
          L('link', e, 1);
          L('odd', e, 0); // "Keep" on a link: it is plausible
        }
        break;
      }
      case 'reject': {
        const e = edge((t.target as { edge?: unknown })?.edge);
        if (e && isLink(e.rel)) L('link', e, 0);
        break;
      }
      case 'edge_add': {
        const e = edge(t.edge);
        if (e && isLink(e.rel)) L('link', e, 1);
        break;
      }
      case 'edge_remove': {
        const e = edge(t.edge);
        if (e && isLink(e.rel)) {
          L('odd', e, 1);
          L('link', e, 0);
        }
        break;
      }
      case 'edge_fix': {
        const f = edge(t.from);
        const to = edge(t.to);
        if (f && isLink(f.rel)) {
          L('link', f, 0);
          L('odd', f, 1);
        }
        if (to && isLink(to.rel)) L('link', to, 1);
        break;
      }
      case 'merge':
        if (typeof t.into === 'string' && typeof t.from === 'string') out.push({ head: 'same', rel: '', a_key: t.into, b_key: t.from, y: 1, w, seq: r.seq });
        break;
      case 'split':
        if (typeof t.thing === 'string' && Array.isArray(t.records))
          for (const rec of t.records) if (typeof rec === 'string') out.push({ head: 'same', rel: '', a_key: t.thing, b_key: rec, y: 0, w, seq: r.seq });
        break;
      case 'not_mine': {
        const tg = t.target as { record?: string; thing?: string } | undefined;
        const k = tg?.record ?? tg?.thing;
        if (k) for (const s of o.suggestedBy ?? []) if (s.a_key === k || s.b_key === k) out.push({ head: 'link', rel: s.rel, a_key: s.a_key, b_key: s.b_key, y: 0, w, seq: r.seq });
        break;
      }
    }
  }
  return out;
}

/** Read the scope's decisions (all, so undone ones are seen and skipped). */
export async function decisionRows(sql: Sql, scope: string): Promise<DecisionRow[]> {
  try {
    return await sql.all<DecisionRow>('SELECT id, seq, kind, target, payload, undone_at FROM pg_decisions WHERE scope = ? ORDER BY seq', scope);
  } catch {
    return [];
  }
}

export type Example = { z: Float32Array; l0: number; y: 0 | 1; w: number };

/** Fit one (head, rel) layer. Deterministic full-batch gradient descent with a safe fixed step. */
export function fitLayer(head: string, rel: string, ex: readonly Example[], o: PersonalOpts = {}): PersonalLayer {
  const it = fitSteps(head, rel, ex, o);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
  }
}

/** The same fit, one step of the descent at a time, so a caller can give the thread back between steps. */
export function* fitSteps(head: string, rel: string, ex: readonly Example[], o: PersonalOpts = {}): Generator<void, PersonalLayer> {
  const op = { ...PERSONAL_DEFAULTS, ...o };
  const d = ex[0]?.z.length ?? 0;
  const w = new Float32Array(d);
  let alpha = 0;
  let beta = 0;
  let wsum = 0;
  let n_pos = 0;
  let n_neg = 0;
  let L = 2 * op.lambda;
  for (const e of ex) {
    wsum += e.w;
    if (e.y) n_pos++;
    else n_neg++;
    let zz = 0;
    for (let k = 0; k < d; k++) zz += e.z[k] * e.z[k];
    L += 0.25 * e.w * (1 + e.l0 * e.l0 + zz);
  }
  const active = wsum >= op.minAnswers;
  if (active && ex.length) {
    const step = 1 / L;
    const gw = new Float32Array(d);
    for (let it = 0; it < 400; it++) {
      if ((it & 3) === 3) yield;
      let ga = 2 * op.lambda * alpha;
      let gb = 2 * op.lambda * beta;
      for (let k = 0; k < d; k++) gw[k] = 2 * op.lambda * w[k];
      for (const e of ex) {
        let s = e.l0 * (1 + alpha) + beta;
        for (let k = 0; k < d; k++) s += w[k] * e.z[k];
        const g = e.w * (sigmoid(s) - e.y);
        ga += g * e.l0;
        gb += g;
        for (let k = 0; k < d; k++) gw[k] += g * e.z[k];
      }
      alpha -= step * ga;
      beta -= step * gb;
      for (let k = 0; k < d; k++) w[k] -= step * gw[k];
    }
  }
  return { head, rel, wsum, alpha, beta, w, n_pos, n_neg, active };
}

/** The personal score for a shipped probability p0 and frozen input z. Unchanged while the layer is not active. */
export function applyLayer(l: PersonalLayer | undefined, p0: number, z: Float32Array | null, o: PersonalOpts = {}): number {
  if (!l || !l.active) return p0;
  const cap = o.cap ?? PERSONAL_DEFAULTS.cap;
  const l0 = logit(p0);
  let s = l0 * (1 + l.alpha) + l.beta;
  if (z && z.length === l.w.length) for (let k = 0; k < z.length; k++) s += l.w[k] * z[k];
  return Math.min(sigmoid(s), p0 + cap);
}

// ---------- storage (pg_learn) ----------

const toBlob = (l: PersonalLayer) => {
  const f = new Float32Array(3 + l.w.length);
  f[0] = l.wsum;
  f[1] = l.alpha;
  f[2] = l.beta;
  f.set(l.w, 3);
  return new Uint8Array(f.buffer);
};
const fromBlob = (b: Uint8Array) => {
  const c = new Uint8Array(b.length);
  c.set(b);
  return new Float32Array(c.buffer);
};

export async function saveLayers(sql: Sql, scope: string, learner: string, layers: readonly PersonalLayer[], decisionsSeq: number, now = Date.now()): Promise<void> {
  await ensureLearn(sql);
  await sql.tx(async () => {
    await sql.run('DELETE FROM pg_learn WHERE scope = ? AND learner = ?', scope, learner);
    for (const l of layers)
      await sql.run('INSERT INTO pg_learn (scope, learner, head, rel, params, n_pos, n_neg, decisions_seq, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', scope, learner, l.head, l.rel, toBlob(l), l.n_pos, l.n_neg, decisionsSeq, now);
  });
}

export async function loadLayers(sql: Sql, scope: string, learner: string, o: PersonalOpts = {}): Promise<{ layers: Map<string, PersonalLayer>; seq: number }> {
  await ensureLearn(sql);
  const min = o.minAnswers ?? PERSONAL_DEFAULTS.minAnswers;
  const rows = await sql.all<{ head: string; rel: string; params: Uint8Array; n_pos: number; n_neg: number; decisions_seq: number }>('SELECT head, rel, params, n_pos, n_neg, decisions_seq FROM pg_learn WHERE scope = ? AND learner = ?', scope, learner);
  const layers = new Map<string, PersonalLayer>();
  let seq = -1;
  for (const r of rows) {
    const f = fromBlob(r.params instanceof Uint8Array ? r.params : new Uint8Array(r.params as ArrayBuffer));
    layers.set(`${r.head}|${r.rel}`, { head: r.head, rel: r.rel, wsum: f[0], alpha: f[1], beta: f[2], w: f.slice(3), n_pos: Number(r.n_pos), n_neg: Number(r.n_neg), active: f[0] >= min });
    seq = Math.max(seq, Number(r.decisions_seq));
  }
  return { layers, seq };
}
