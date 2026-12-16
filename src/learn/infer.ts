/**
 * @pocket-graph/learn: the Learner (docs/learn.md §3b): node vectors per scope (incremental), suggestions from the
 * graph heads, re-rank, the declared heads, and the personal layer.
 *
 * - refresh: reads the scope's graph and builds the input; after a change only what it reaches is computed (gnn.ts
 *   updateEncode); the rest come from memory, or from pg_learn_vec after a cold start. One pass at a time per scope;
 *   readers keep the last finished vectors until the new ones are done.
 * - suggest: candidates by rules (candidates.ts) → head scores → personal layer → thresholds from the header →
 *   the app's gate (`allow`) → limit. A pair the person already rejected or confirmed is never asked again.
 * - head: evaluate a declared head (header.heads[]) for the person, nodes, pairs or items.
 *
 * Never writes the graph: suggestions are data the app shows; the person's answers are decisions.
 */
import { hash } from '../core/model';
import type { Sql } from '../core/sql';
import { linkCandidates, oddCandidates, sameCandidates, type LinkCand, type SameCand } from './candidates';
import { ensureLearn, dropLearn } from './ddl';
import { buildInput, personIndex, dayNum, fold, jacc, lg, linkFacts, sameFacts, todayOf, type LearnGraph, type LNode, type ModelInput } from './features';
import { encodeAll, lastLayer, updateEncode, type EncState } from './gnn';
import { explainRow, type Credit } from './explain';
import { headThreshold, linkLogits, poolOf, readHead, rerankScores, runHead, sameLogits, type HeadOut, type HeadRow } from './heads';
import { applyLayer, decisionRows, fitSteps, labelsOf, loadLayers, saveLayers, type Example, type PersonalLayer, type PersonalOpts } from './personal';
import { readGraph } from './read';
import { sigmoid, logit } from './tensor';
import type { HeadSpec, LearnedSuggestion, PersonalState, Weights } from './types';

export type LearnerOpts = {
  /** The app's database (personal layer, vector cache, graph and decisions). Optional in tests. */
  sql?: Sql;
  /** Nodes left out of the model's input entirely (on top of `sensitive`). */
  hide?: (n: LNode) => boolean;
  /** Last word on a suggestion: false drops it. Runs after the model and the personal layer. */
  allow?: (s: LearnedSuggestion, x: ModelInput) => boolean;
  /** Link rels the app allows (a subset of header.vocab.link_rels). Default: none (nothing suggested). */
  rels?: readonly string[];
  /** Kinds whose shared neighbor makes two records a candidate pair (the trainer's list); used when the header has none. */
  sharedKinds?: readonly string[];
  /** The code system that names one real-world thing (the same-thing head's same_id fact). */
  idSystem?: string;
  /** Name vectors for nodes (by id), from the app's embedder store. */
  vectors?: (scope: string, nodes: LNode[]) => Promise<Map<string, Float32Array> | null>;
  embedder?: number;
  /** The day the times count from: a fixed day (tests), or a function asked on every run. A running app must pass one: the file's own day is when it was trained. */
  today?: string | (() => string);
  personal?: PersonalOpts;
  /** Gives the thread back during a pass, about every `sliceMs` of work (default 5 ms). */
  tick?: () => Promise<void>;
  sliceMs?: number;
  /** Runs the vector save later (idle), instead of inside the pass. A newer pass replaces a save still waiting. */
  saveLater?: (save: () => Promise<void>) => void;
  /** Used when the header sets no threshold (default 0.95: say nothing rather than guess). */
  defaultThreshold?: number;
};

/** Head rows scored between two looks at the clock. */
const HEAD_SLICE = 64;
export type EvalOpts = {
  /** Drops a row right after scoring (its probability, the personal one when there is one). */
  keep?: (p: number, item: string | null) => boolean;
  /** Only this many rows, the highest first. */
  top?: number;
  /** With `top`: rows of one group count once, by their best. */
  group?: (r: HeadRow) => string;
};

function* slices(rs: readonly HeadRow[]): Generator<HeadRow[]> {
  for (let k = 0; k < rs.length; k += HEAD_SLICE) yield rs.slice(k, k + HEAD_SLICE);
}
/** Every a × b, made as it is asked for. */
function* crossed(A: readonly number[], B: readonly number[]): Generator<HeadRow[]> {
  let rows: HeadRow[] = [];
  for (const a of A)
    for (const b of B) {
      if (a === b) continue;
      rows.push({ a, b });
      if (rows.length < HEAD_SLICE) continue;
      yield rows;
      rows = [];
    }
  if (rows.length) yield rows;
}

type Scored<C> = { cands: C[]; lg: Float32Array };
type ScopeState = {
  x: ModelInput;
  H: Float32Array;
  /** What the next change starts from; null when H came from the table (a cold start). */
  enc: EncState | null;
  /** Content keys of the points; worked out when saving, or to check a cold start. */
  sig: Map<string, string> | null;
  graph: LearnGraph;
  today: number;
  /** The same graph with every why-link left out (the oddity head); `oddFrom` = the one before, to update from. */
  odd: Promise<EncState> | null;
  oddFrom: EncState | null;
  /** Kept with the vectors they were made from, so asking again costs nothing. */
  pool?: Float32Array;
  link?: Scored<LinkCand>;
  same?: Scored<SameCand>;
  oddLinks?: Scored<ReturnType<typeof oddCandidates>[number]>;
};

/** A node's input signature: its own fields and every edge touching it (what its first-layer input reads). */
function signatures(g: LearnGraph, extra = ''): Map<string, string> {
  const inc = new Map<string, string[]>();
  for (const e of g.edges) {
    const s = `${e.id}:${e.rel}:${e.origin}:${e.sensitive ? 1 : 0}:${e.a}:${e.b}:${e.valid_from ?? ''}`;
    (inc.get(e.a) ?? inc.set(e.a, []).get(e.a)!).push(s);
    (inc.get(e.b) ?? inc.set(e.b, []).get(e.b)!).push(s);
  }
  const out = new Map<string, string>();
  for (const n of g.nodes) {
    const own = n.h || JSON.stringify([n.layer, n.kind, n.name, n.code_system, n.code, n.first_on, n.last_on, n.ended, n.sensitive, n.suggested, n.props]);
    out.set(n.id, hash(`${own}|${(inc.get(n.id) ?? []).sort().join(',')}|${extra}`));
  }
  return out;
}

const f32 = (b: Uint8Array) => {
  const c = new Uint8Array(b.length);
  c.set(b);
  return new Float32Array(c.buffer);
};

export class GraphLearner {
  readonly id: string;
  readonly heads: readonly string[];
  private state = new Map<string, ScopeState>();
  private personal = new Map<string, Map<string, PersonalLayer>>();
  /** The pass running (or waiting) per scope. */
  private queue = new Map<string, Promise<unknown>>();
  private kinds: ReadonlySet<string> | null = null;

  constructor(
    readonly w: Weights,
    readonly o: LearnerOpts = {},
  ) {
    this.id = w.id;
    const g = w.graphHeads;
    this.heads = [...(g.link ? ['link'] : []), ...(g.same ? ['same'] : []), ...(g.odd ? ['odd'] : []), ...(g.rerank ? ['rerank'] : []), ...w.heads.map((h) => h.name)];
  }

  private idSystem(): string | undefined {
    return this.w.header.vocab.id_system ?? this.o.idSystem;
  }

  private sharedKinds(): ReadonlySet<string> {
    return (this.kinds ??= new Set(this.w.header.vocab.shared_kinds ?? this.o.sharedKinds ?? []));
  }

  head(name: string): HeadSpec | undefined {
    return this.w.heads.find((h) => h.name === name);
  }

  private day(): string | undefined {
    return typeof this.o.today === 'function' ? this.o.today() : this.o.today;
  }

  /** Node vectors for a scope. `graph` skips the database read (tests, the converter). Passes of one scope never overlap. */
  refresh(scope: string, o: { graph?: LearnGraph; tick?: () => Promise<void> } = {}): Promise<{ computed: number; ms: number }> {
    const run = (this.queue.get(scope) ?? Promise.resolve()).catch(() => {}).then(() => this.pass(scope, o));
    this.queue.set(scope, run);
    const done = () => {
      if (this.queue.get(scope) === run) this.queue.delete(scope);
    };
    run.then(done, done);
    return run;
  }

  private async pass(scope: string, o: { graph?: LearnGraph; tick?: () => Promise<void> }): Promise<{ computed: number; ms: number }> {
    const t0 = Date.now();
    const pace = { tick: o.tick ?? this.o.tick, sliceMs: this.o.sliceMs };
    const g = o.graph ?? (this.o.sql ? await readGraph(this.o.sql, scope) : { nodes: [], edges: [], passages: [], mentions: [] });
    await pace.tick?.();
    const vectors = this.o.vectors ? await this.o.vectors(scope, g.nodes) : null;
    const today = todayOf(this.w.header, { today: this.day() });
    const x = buildInput(g, this.w.header, { hide: this.o.hide, vectors, embedder: this.o.embedder, today: this.day() });
    await pace.tick?.();
    const signed = () => signatures(g, `${this.o.embedder ?? 0}|${vectors?.size ?? 0}|${today}`);
    const d = this.w.header.cfg.d;
    const mem = this.state.get(scope);
    const set = (H: Float32Array, enc: EncState | null, sig: Map<string, string> | null, oddFrom: EncState | null) => this.state.set(scope, { x, H, enc, sig, graph: g, today, odd: null, oddFrom });
    const save = async () => {
      if (!this.o.sql || !x.n) return;
      // only the newest vectors are worth saving
      const run = async () => {
        const s = this.state.get(scope);
        if (s?.x !== x) return;
        // saved later: the person may have been removed meanwhile, and nothing of theirs may come back
        if (this.o.saveLater && !(await this.o.sql!.all('SELECT 1 FROM pg_nodes WHERE scope = ? LIMIT 1', scope)).length) return;
        await this.saveVecs(scope, x, s.H, (s.sig ??= signed()));
      };
      if (this.o.saveLater) this.o.saveLater(run);
      else await run();
    };
    if (mem?.enc && mem.today === today) {
      // a change: only what it reaches
      const { state, rows } = await updateEncode(mem.enc, x, this.w, pace);
      const oddFrom = mem.odd ? await mem.odd.catch(() => null) : mem.oddFrom;
      set(lastLayer(state), state, null, oddFrom);
      await save();
      return { computed: rows.length, ms: Date.now() - t0 };
    }
    if (!mem?.enc && (mem || this.o.sql)) {
      // a cold start: the saved vectors, when nothing changed since
      const cached = mem?.sig ? new Map(mem.x.ids.map((id, i) => [id, { s: mem.sig!.get(id) ?? '', v: mem.H.subarray(i * d, i * d + d) }])) : await this.loadVecs(scope);
      const sig = cached.size ? signed() : null;
      if (sig && x.ids.every((id) => cached.get(id)?.s === sig.get(id) && cached.get(id)!.v.length === d)) {
        const H = new Float32Array(x.n * d);
        x.ids.forEach((id, i) => H.set(cached.get(id)!.v, i * d));
        set(H, null, sig, null);
        return { computed: 0, ms: Date.now() - t0 };
      }
    }
    const enc = await encodeAll(x, this.w, pace);
    set(lastLayer(enc), enc, null, null);
    await save();
    return { computed: x.n, ms: Date.now() - t0 };
  }

  private async loadVecs(scope: string): Promise<Map<string, { s: string; v: Float32Array }>> {
    await ensureLearn(this.o.sql!);
    const rows = await this.o.sql!.all<{ node_id: string; h: string; v: Uint8Array }>('SELECT node_id, h, v FROM pg_learn_vec WHERE scope = ? AND learner = ?', scope, this.id);
    return new Map(rows.map((r) => [r.node_id, { s: r.h, v: f32(r.v) }]));
  }

  private async saveVecs(scope: string, x: ModelInput, H: Float32Array, sig: Map<string, string>): Promise<void> {
    const sql = this.o.sql!;
    await ensureLearn(sql);
    const d = this.w.header.cfg.d;
    const rows = x.ids.map((_, i) => i);
    const MANY = 100; // rows per statement
    await sql.tx(async () => {
      await sql.run('DELETE FROM pg_learn_vec WHERE scope = ? AND learner = ?', scope, this.id);
      for (let k = 0; k < rows.length; k += MANY) {
        const part = rows.slice(k, k + MANY);
        await sql.run(
          `INSERT OR REPLACE INTO pg_learn_vec (scope, learner, node_id, h, v) VALUES ${part.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
          ...part.flatMap((i) => [scope, this.id, x.ids[i], sig.get(x.ids[i]) ?? '', new Uint8Array(H.slice(i * d, i * d + d).buffer)]),
        );
      }
    });
  }

  private async ready(scope: string): Promise<ScopeState> {
    // the last finished vectors, even while a newer pass runs
    if (!this.state.has(scope)) await (this.queue.get(scope) ?? this.refresh(scope));
    return this.state.get(scope)!;
  }

  /** True when this scope has vectors to answer from right now. */
  has(scope: string): boolean {
    return this.state.has(scope);
  }

  /** The node vectors and input of a scope (after refresh). */
  async vectorsOf(scope: string): Promise<{ x: ModelInput; H: Float32Array }> {
    const s = await this.ready(scope);
    return { x: s.x, H: s.H };
  }

  /** Vectors with every why-link left out (the oddity head's input). */
  private oddState(s: ScopeState): Promise<EncState> {
    if (!s.odd) s.odd = this.oddPass(s);
    return s.odd;
  }

  private async oddPass(s: ScopeState): Promise<EncState> {
    try {
      const x = buildInput(s.graph, this.w.header, { hide: this.o.hide, dropRels: new Set(this.w.header.vocab.link_rels ?? []), today: this.day(), embedder: this.o.embedder });
      const pace = { tick: this.o.tick, sliceMs: this.o.sliceMs };
      const from = s.oddFrom ?? (s.x.vec ? null : s.enc);
      await pace.tick?.();
      const enc = from ? (await updateEncode(from, x, this.w, pace)).state : await encodeAll(x, this.w, pace);
      s.oddFrom = null;
      return enc;
    } catch (e) {
      s.odd = null; // the next ask tries again
      throw e;
    }
  }

  private threshold(kind: 'link' | 'same' | 'odd', rel?: string): number {
    const dflt = this.o.defaultThreshold ?? 0.95;
    const th = this.w.header.thresholds as Record<string, unknown> | null | undefined;
    if (!th) return dflt;
    const same = th.same;
    // 'same' may be one number, or one per kind ({kindA: 0.4, kindB: null}); a kind it leaves out is never shown
    if (kind === 'same' && same && typeof same === 'object') {
      const per = same as Record<string, number | null>;
      if (rel !== undefined) return per[rel] ?? Infinity;
      const set = Object.values(per).filter((t): t is number => typeof t === 'number');
      return set.length ? Math.min(...set) : Infinity;
    }
    const v = kind === 'link' ? (th.link as Record<string, unknown> | undefined)?.[rel ?? ''] : th[kind];
    if (typeof v === 'number') return v;
    if (v && typeof v === 'object') {
      const o = v as { gated?: number | null; raw?: number | null };
      // null: the trainer could not reach the precision target for it, so it is never shown
      if ('gated' in o) return o.gated ?? Infinity;
      if ('raw' in o) return o.raw ?? Infinity;
    }
    return v === null ? Infinity : dflt;
  }

  private async layers(scope: string): Promise<Map<string, PersonalLayer>> {
    let l = this.personal.get(scope);
    if (!l) {
      l = this.o.sql ? (await loadLayers(this.o.sql, scope, this.id, this.o.personal)).layers : new Map();
      this.personal.set(scope, l);
    }
    return l;
  }

  /** Frozen head input for the personal layer: h_a * h_b for a pair, h for one node. */
  static z(H: Float32Array, d: number, a: number, b: number | null): Float32Array {
    const z = new Float32Array(d);
    for (let k = 0; k < d; k++) z[k] = b == null ? H[a * d + k] : H[a * d + k] * H[b * d + k];
    return z;
  }

  async suggest(scope: string, o: { limit?: number; heads?: string[] } = {}): Promise<LearnedSuggestion[]> {
    const s = await this.ready(scope);
    const { x, H } = s;
    const d = this.w.header.cfg.d;
    const want = new Set(o.heads ?? ['link', 'same', 'odd']);
    const layers = await this.layers(scope);
    const byId = new Map(s.graph.passages.map((p) => [p.id, p.text]));
    const text = (id: string) => byId.get(id) ?? undefined;
    // answered before: never asked again
    const answered = new Set<string>();
    if (this.o.sql)
      for (const r of await decisionRows(this.o.sql, scope)) {
        if (r.undone_at != null) continue;
        try {
          const t = JSON.parse(r.target) as Record<string, unknown>;
          const e = ((t.target as { edge?: { a: string; rel: string; b: string } })?.edge ?? t.edge) as { a: string; rel: string; b: string } | undefined;
          if (e?.a) answered.add(`${e.a}|${e.rel}|${e.b}`);
          if (typeof t.into === 'string' && typeof t.from === 'string') {
            answered.add(`${t.into}|same|${t.from}`);
            answered.add(`${t.from}|same|${t.into}`);
          }
        } catch {}
      }
    const out: LearnedSuggestion[] = [];
    const push = (sg: LearnedSuggestion) => {
      if (answered.has(`${sg.a_key}|${sg.rel ?? 'same'}|${sg.b_key}`)) return;
      if (this.o.allow && !this.o.allow(sg, x)) return;
      out.push(sg);
    };
    const linkRels = this.w.header.vocab.link_rels ?? [];
    const rels = (this.o.rels ?? []).filter((r) => linkRels.includes(r));
    const sharedKinds = this.sharedKinds();
    // a link whose threshold is "never" is not worth finding or scoring
    const askRels = rels.filter((r) => this.threshold('link', r) < Infinity);
    const rest = this.o.tick;
    if (want.has('link') && this.w.graphHeads.link && askRels.length) {
      if (!s.link) {
        const found = await linkCandidates(this.w, x, text, { rels: askRels, sharedKinds, tick: rest });
        await rest?.();
        s.link = { cands: found, lg: linkLogits(this.w, H, found.map((c) => ({ a: c.a, b: c.b, r: c.r, facts: linkFacts(x, c.a, c.b, sharedKinds) }))) };
        await rest?.();
      }
      const { cands, lg } = s.link;
      cands.forEach((c, i) => {
        const base = sigmoid(lg[i]);
        const score = applyLayer(layers.get(`link|${c.rel}`), base, GraphLearner.z(H, d, c.a, c.b), this.o.personal);
        if (score < this.threshold('link', c.rel)) return;
        push({ what: 'edge', a_key: x.nodes[c.a].key, rel: c.rel, b_key: x.nodes[c.b].key, score, base, reasons: c.reasons, a_id: x.ids[c.a], b_id: x.ids[c.b] });
      });
    }
    if (want.has('same') && this.w.graphHeads.same && this.threshold('same') < Infinity) {
      if (!s.same) {
        const found = sameCandidates(this.w, x);
        s.same = { cands: found, lg: sameLogits(this.w, H, found.map((c) => ({ a: c.a, b: c.b, facts: sameFacts(x, c.a, c.b, this.idSystem()) }))) };
        await rest?.();
      }
      const { cands, lg } = s.same;
      cands.forEach((c, i) => {
        const base = sigmoid(lg[i]);
        const score = applyLayer(layers.get('same|'), base, GraphLearner.z(H, d, c.a, c.b), this.o.personal);
        if (score < this.threshold('same', x.nodes[c.a].kind)) return;
        push({ what: 'same', a_key: x.nodes[c.a].key, rel: null, b_key: x.nodes[c.b].key, score, base, reasons: c.reasons, a_id: x.ids[c.a], b_id: x.ids[c.b] });
      });
    }
    if (want.has('odd') && this.w.graphHeads.odd && rels.length && this.threshold('odd') < Infinity) {
      const enc = await this.oddState(s);
      await rest?.();
      const os = { x: enc.x, H: lastLayer(enc) };
      if (!s.oddLinks) {
        const found = oddCandidates(this.w, os.x, s.graph.edges.filter((e) => !e.sensitive && rels.includes(e.rel)));
        s.oddLinks = { cands: found, lg: linkLogits(this.w, os.H, found.map((c) => ({ a: c.a, b: c.b, r: c.r, facts: linkFacts(os.x, c.a, c.b, sharedKinds) }))) };
      }
      const { cands, lg } = s.oddLinks;
      cands.forEach((c, i) => {
        const base = 1 - sigmoid(lg[i]);
        const score = applyLayer(layers.get(`odd|${c.rel}`), base, GraphLearner.z(os.H, d, c.a, c.b), this.o.personal);
        if (score < this.threshold('odd')) return;
        push({ what: 'odd', a_key: os.x.nodes[c.a].key, rel: c.rel, b_key: os.x.nodes[c.b].key, score, base, reasons: [{ t: 'name', a: os.x.nodes[c.a].name, b: os.x.nodes[c.b].name }], a_id: os.x.ids[c.a], b_id: os.x.ids[c.b] });
      });
    }
    out.sort((p, q) => q.score - p.score);
    return o.limit ? out.slice(0, o.limit) : out;
  }

  /**
   * The re-rank head's five extra inputs (header.features.rerank_recipe) for candidates in today's fused order:
   * fusion = 1 - rank / n; words = token Jaccard of the folded question and the node name; vector = 0 (the head was
   * trained without name vectors); hops = min(hops from the person node, 3) / 3; recency = log1p(days since last_on,
   * else first_on) / 10, 1 when the node has no date or is unknown.
   */
  rerankInputs(x: ModelInput, words: string, idx: number[]): number[][] {
    const me = personIndex(x.nodes);
    const hop = new Map<number, number>();
    if (me >= 0) {
      hop.set(me, 0);
      let front = [me];
      for (let k = 1; k <= 3 && front.length; k++) {
        const next: number[] = [];
        for (const u of front)
          for (const v of x.adj[u])
            if (!hop.has(v)) {
              hop.set(v, k);
              next.push(v);
            }
        front = next;
      }
    }
    const qt = new Set(fold(words).split(' ').filter(Boolean));
    const today = todayOf(this.w.header, { today: this.day() });
    return idx.map((i, r) => {
      if (i < 0) return [1 - r / idx.length, 0, 0, 1, 1];
      const n = x.nodes[i];
      const dd = dayNum(n.last_on) ?? dayNum(n.first_on);
      return [1 - r / idx.length, jacc(qt, new Set(fold(n.name).split(' ').filter(Boolean))), 0, Math.min(hop.get(i) ?? 3, 3) / 3, dd != null ? lg(today - dd) : 1];
    });
  }

  /**
   * Re-order search candidates (node ids, in today's fused order). Unchanged order when the head is untrained.
   * The question-vector term is left at zero, as in training.
   */
  async rerank(scope: string, q: { vector: Float32Array | null; words: string }, ids: string[], extra?: number[][]): Promise<string[]> {
    if (!this.w.graphHeads.rerank || !ids.length) return ids;
    const s = await this.ready(scope);
    const idx = ids.map((id) => s.x.idx.get(id) ?? -1);
    const sc = rerankScores(this.w, s.H, null, idx, extra ?? this.rerankInputs(s.x, q.words, idx));
    return ids
      .map((id, i) => ({ id, s: sc[i], i }))
      .sort((a, b) => b.s - a.s || a.i - b.i)
      .map((r) => r.id);
  }

  /**
   * Evaluate a declared head. Rows default by `on`: person → one row; node → every node of `kinds`; pair → every
   * (a_kinds × b_kinds) record pair. `rows` may also give its rows in small batches (a generator), made as they are
   * scored: for a head over very many pairs. Returns [] when the head does not exist.
   * `o.keep` (its probability, the personal one when there is one) drops a row right after scoring: a head over
   * thousands of pairs then holds only what can be shown. `o.top`: only that many, the highest first (the earlier row
   * on a tie), and with `o.group` only the best row of each group. Rows are scored in slices, giving the thread back between.
   */
  async evalHead(scope: string, name: string, rows?: HeadRow[] | ((x: ModelInput, person: number) => HeadRow[] | Generator<HeadRow[]> | null), o: EvalOpts = {}): Promise<(HeadOut & { node_id: string | null; b_id: string | null; personal: number | null })[]> {
    const { keep, top = Infinity, group } = o;
    const spec = this.head(name);
    if (!spec) return [];
    const s = await this.ready(scope);
    const { x, H } = s;
    const d = this.w.header.cfg.d;
    const person = personIndex(x.nodes);
    let rs = typeof rows === 'function' ? (rows(x, person) ?? undefined) : rows;
    if (!rs) {
      if (spec.on === 'person') rs = [{ node: person }];
      else if (spec.on === 'node') rs = x.nodes.map((n, i) => (!spec.kinds || spec.kinds.includes(n.kind) ? i : -1)).filter((i) => i >= 0).map((i) => ({ node: i }));
      else {
        const A = x.nodes.map((n, i) => (n.layer === 'record' && (!spec.a_kinds || spec.a_kinds.includes(n.kind)) ? i : -1)).filter((i) => i >= 0);
        const B = x.nodes.map((n, i) => (n.layer === 'record' && (!spec.b_kinds || spec.b_kinds.includes(n.kind)) ? i : -1)).filter((i) => i >= 0);
        rs = crossed(A, B);
      }
    }
    if (Array.isArray(rs)) {
      if (!rs.length) return [];
      rs = slices(rs);
    }
    const layers = await this.layers(scope);
    const ctx = { x, H, person, pool: (s.pool ??= poolOf(H, x.n, d)) };
    const out: (HeadOut & { node_id: string | null; b_id: string | null; personal: number | null })[] = [];
    const ps: number[] = []; // out's probabilities, when only the top ones are kept
    await this.o.tick?.();
    let last = Date.now();
    for (const batch of rs) {
      for (const r of batch.length ? readHead(spec, runHead(this.w, spec, ctx, batch)) : []) {
        const a = r.row.a ?? r.row.node ?? -1;
        const b = r.row.b ?? null;
        const l = layers.get(`${name}|${r.item ?? ''}`);
        const p = r.values.p;
        const personal = typeof p === 'number' && l && a >= 0 ? applyLayer(l, p, GraphLearner.z(H, d, a, b), this.o.personal) : null;
        if (keep && typeof p === 'number' && !keep(personal ?? p, r.item)) continue;
        const row = { ...r, node_id: a >= 0 ? x.ids[a] : null, b_id: b != null ? x.ids[b] : null, personal };
        if (top === Infinity || typeof p !== 'number') {
          out.push(row);
          continue;
        }
        const v = personal ?? p;
        if (group) {
          const g = group(r.row);
          const had = out.findIndex((y) => group(y.row) === g);
          if (had >= 0) {
            if (ps[had] >= v) continue;
            ps.splice(had, 1);
            out.splice(had, 1);
          }
        }
        let at = ps.length;
        while (at > 0 && ps[at - 1] < v) at--;
        if (at >= top) continue;
        ps.splice(at, 0, v);
        out.splice(at, 0, row);
        if (ps.length > top) {
          ps.pop();
          out.pop();
        }
      }
      if (this.o.tick && Date.now() - last >= (this.o.sliceMs ?? 5)) {
        await this.o.tick();
        last = Date.now();
      }
    }
    return out;
  }

  /**
   * Why a declared head scored one of evalHead's rows (explain.ts): the facts and the linked nodes that pushed its
   * first output up, strongest first, with node ids. Null when the head does not exist.
   */
  async explain(scope: string, name: string, out: { row: HeadRow; item: string | null }, o: { top?: number } = {}): Promise<{ facts: Credit['facts']; nodes: { id: string; i: number; w: number }[] } | null> {
    const spec = this.head(name);
    if (!spec) return null;
    const s = await this.ready(scope);
    const { x, H } = s;
    const d = this.w.header.cfg.d;
    const person = personIndex(x.nodes);
    const item = out.item != null ? (spec.items ?? []).indexOf(out.item) : -1;
    await this.o.tick?.(); // several rows explained together: each in its own turn
    const c = explainRow(this.w, spec, { x, H, person, pool: (s.pool ??= poolOf(H, x.n, d)) }, out.row, item >= 0 ? item : null, o);
    return { facts: c.facts, nodes: c.nodes.map((n) => ({ ...n, id: x.ids[n.i] })) };
  }

  /** The declared head's threshold for an item. */
  headThreshold(name: string, item: string | null, dflt = 0.5): number {
    const s = this.head(name);
    return s ? headThreshold(s, item, dflt) : Infinity;
  }

  /** Refit the personal layer from the scope's decisions (the truth) and save it. */
  async adapt(scope: string, o: { graph?: LearnGraph } = {}): Promise<PersonalState> {
    const sql = this.o.sql;
    const state: PersonalState = { scope, learner: this.id, answers: 0, byHead: {} };
    if (!sql) return state;
    if (o.graph) await this.refresh(scope, { graph: o.graph });
    const s = await this.ready(scope);
    const d = this.w.header.cfg.d;
    const rows = await decisionRows(sql, scope);
    let suggestedBy: { a_key: string; rel: string; b_key: string }[] = [];
    try {
      suggestedBy = await sql.all('SELECT a_key, rel, b_key FROM pg_suggestions WHERE scope = ? AND origin = ?', scope, `ai:${this.id}`);
    } catch {}
    const labels = labelsOf(rows, { linkRels: this.w.header.vocab.link_rels ?? [], bulkWeight: this.o.personal?.bulkWeight, suggestedBy });
    const byKey = new Map<string, number>();
    s.x.nodes.forEach((n, i) => {
      if (!byKey.has(n.key)) byKey.set(n.key, i);
    });
    const sharedKinds = this.sharedKinds();
    const relIdx = new Map((this.w.header.vocab.link_rels ?? []).map((r, i) => [r, i]));
    const groups = new Map<string, Example[]>();
    for (const l of labels) {
      const a = byKey.get(l.a_key);
      const b = l.b_key != null ? byKey.get(l.b_key) : undefined;
      if (a == null || b == null) continue;
      let l0: number;
      if (l.head === 'same') l0 = this.w.graphHeads.same ? sameLogits(this.w, s.H, [{ a, b, facts: sameFacts(s.x, a, b, this.idSystem()) }])[0] : 0;
      else {
        const r = relIdx.get(l.rel);
        if (r == null || !this.w.graphHeads.link) continue;
        const lg = linkLogits(this.w, s.H, [{ a, b, r, facts: linkFacts(s.x, a, b, sharedKinds) }])[0];
        l0 = l.head === 'odd' ? logit(1 - sigmoid(lg)) : lg;
      }
      const key = `${l.head}|${l.rel}`;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push({ z: GraphLearner.z(s.H, d, a, b), l0, y: l.y, w: l.w });
      const bh = (state.byHead[l.head] ??= { pos: 0, neg: 0 });
      if (l.y) bh.pos++;
      else bh.neg++;
      state.answers++;
    }
    const fitted: PersonalLayer[] = [];
    let last = Date.now();
    for (const [k, ex] of groups) {
      const [head, rel] = k.split('|');
      const fit = fitSteps(head, rel, ex, this.o.personal);
      for (let r = fit.next(); ; r = fit.next()) {
        if (r.done) {
          fitted.push(r.value);
          break;
        }
        if (this.o.tick && Date.now() - last >= (this.o.sliceMs ?? 5)) {
          await this.o.tick();
          last = Date.now();
        }
      }
    }
    const seq = rows.reduce((m, r) => Math.max(m, r.seq), 0);
    await saveLayers(sql, scope, this.id, fitted, seq);
    this.personal.set(scope, new Map(fitted.map((l) => [`${l.head}|${l.rel}`, l])));
    return state;
  }

  /** Forget the personal layer (decisions stay). */
  async resetPersonal(scope: string): Promise<void> {
    this.personal.delete(scope);
    if (this.o.sql) await dropLearn(this.o.sql, scope, { vectors: false, learner: this.id });
  }

  /** Forget everything cached for a scope (vectors and personal layer). */
  async forget(scope: string): Promise<void> {
    this.state.delete(scope);
    this.personal.delete(scope);
    if (this.o.sql) await dropLearn(this.o.sql, scope, { learner: this.id });
  }
}

export const createLearner = (w: Weights, o?: LearnerOpts) => new GraphLearner(w, o);
