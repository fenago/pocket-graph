/**
 * @pocket-graph/learn: candidate pairs by rules, never by scanning all pairs (gnn-build-50.md §4b).
 *
 * Link candidates: record pairs (kinds from header.vocab.link_src / link_dst_by / link_dst) that are named in one passage, share
 * a neighbor of a shared kind (header.vocab.shared_kinds, else the app's own list), or whose name vectors are
 * close (top 10 per node). Same-thing candidates: things of one kind (header.vocab.same_kinds minus same_gated_off)
 * with the same code, or enough shared words / letter triples (the trainer's rule), or close name vectors.
 * Every candidate carries the reasons that put it on the list: a candidate with none is never made.
 */
import { dayNum, fold, NEG_RELS, jacc, nameCos, passageSet, sharedSet, trigrams, type ModelInput } from './features';
import type { ReasonPart, Weights } from './types';

export type LinkCand = { a: number; b: number; r: number; rel: string; reasons: ReasonPart[] };
export type SameCand = { a: number; b: number; reasons: ReasonPart[] };

const MAX_BUCKET = 200;
const VEC_TOP = 10;
const VEC_MIN = 0.8;
const CLOSE_DAYS = 14;

export type PassageText = (passageId: string) => string | undefined;

function reasonsFor(x: ModelInput, a: number, b: number, sharedKinds: ReadonlySet<string>, text: PassageText, viaRel: (i: number, j: number) => string): ReasonPart[] {
  const out: ReasonPart[] = [];
  const pa = passageSet(x, a);
  const pb = passageSet(x, b);
  for (const p of pa)
    if (pb.has(p)) {
      out.push({ t: 'passage', passage_id: p, quote: (text(p) ?? '').slice(0, 240) });
      break;
    }
  const sa = sharedSet(x, a, sharedKinds);
  for (const s of sharedSet(x, b, sharedKinds))
    if (sa.has(s)) {
      out.push({ t: 'shared', via: x.ids[s], rel: viaRel(a, s) });
      break;
    }
  const da = dayNum(x.nodes[a].first_on);
  const db = dayNum(x.nodes[b].first_on);
  if (da && db && Math.abs(da - db) <= CLOSE_DAYS) out.push({ t: 'time', a_on: x.nodes[a].first_on!, b_on: x.nodes[b].first_on! });
  return out;
}

/** The rel by which node i reaches neighbor s (for a 'shared' reason). Built once: a map lookup per pair. */
function relTo(x: ModelInput): (i: number, s: number) => string {
  const thingOf = (id: string) => {
    const k = x.idx.get(id);
    return k == null ? undefined : x.ids[x.tid[k]];
  };
  const fwd = new Map<string, string>();
  const back = new Map<string, string>();
  const put = (m: Map<string, string>, k: string, rel: string) => {
    if (!m.has(k)) m.set(k, rel);
  };
  for (const e of x.edgesUsed) {
    if (NEG_RELS.includes(e.rel)) continue; // the person's answers are never a reason
    const tb = thingOf(e.b);
    const ta = thingOf(e.a);
    put(fwd, `${e.a}|${e.b}`, e.rel);
    if (tb) put(fwd, `${e.a}|${tb}`, e.rel);
    put(back, `${e.b}|${e.a}`, e.rel);
    if (ta) put(back, `${e.b}|${ta}`, e.rel);
  }
  return (i, s) => {
    const id = x.ids[i];
    const ti = x.ids[x.tid[i]];
    const si = x.ids[s];
    return fwd.get(`${id}|${si}`) ?? fwd.get(`${ti}|${si}`) ?? back.get(`${id}|${si}`) ?? back.get(`${ti}|${si}`) ?? '';
  };
}

/** Close name vectors: for each node in `from`, the top `k` in `to` above `min` cosine. */
function vecNeighbors(x: ModelInput, from: number[], to: number[], k = VEC_TOP, min = VEC_MIN): Map<number, number[]> {
  const out = new Map<number, number[]>();
  if (!x.vec) return out;
  for (const i of from) {
    const best: [number, number][] = [];
    for (const j of to) {
      if (i === j) continue;
      const [c, has] = nameCos(x, i, j);
      if (!has || c < min) continue;
      best.push([c, j]);
    }
    best.sort((p, q) => q[0] - p[0]);
    out.set(
      i,
      best.slice(0, k).map((p) => p[1]),
    );
  }
  return out;
}

/**
 * Link candidates, one per pair of things (not each repeat record of them): the most
 * recent record of each stands for its thing, and a link already on any record of the two things counts as linked.
 */
export async function linkCandidates(w: Weights, x: ModelInput, text: PassageText, o: { rels?: readonly string[]; sharedKinds?: Iterable<string>; tick?: () => Promise<void> } = {}): Promise<LinkCand[]> {
  const v = w.header.vocab;
  const rels = v.link_rels ?? [];
  // a learner passes its own set (already the header's when it has one), so the per-point sets are shared with linkFacts
  const sharedKinds: ReadonlySet<string> = o.sharedKinds instanceof Set ? o.sharedKinds : new Set(v.shared_kinds ?? o.sharedKinds ?? []);
  const unit = (i: number) => x.tid[i];
  const existing = new Set<string>();
  for (const e of x.edgesUsed) {
    const ia = x.idx.get(e.a);
    const ib = x.idx.get(e.b);
    existing.add(`${e.a}|${e.rel}|${e.b}`);
    if (ia != null && ib != null) existing.add(`${unit(ia)}|${e.rel}|${unit(ib)}`);
  }
  const rec = (i: number) => x.nodes[i].layer === 'record';
  let rel2: ReturnType<typeof relTo> | null = null;
  const via = (i: number, s: number) => (rel2 ??= relTo(x))(i, s); // only when a shared neighbor is the reason
  await o.tick?.();
  // records grouped by their thing (a record with no thing is its own group)
  const members = new Map<number, number[]>();
  for (let i = 0; i < x.n; i++) {
    if (!rec(i)) continue;
    let l = members.get(unit(i));
    if (!l) members.set(unit(i), (l = []));
    l.push(i);
  }
  // pairs of groups that share a passage or a shared-kind neighbor
  const near = new Map<number, Set<number>>();
  const bucketPairs = (by: Map<string | number, Set<number>>) => {
    for (const l of by.values()) {
      if (l.size > MAX_BUCKET) continue;
      for (const i of l)
        for (const j of l) {
          if (i === j) continue;
          let s = near.get(i);
          if (!s) near.set(i, (s = new Set()));
          s.add(j);
        }
    }
  };
  const byPassage = new Map<string | number, Set<number>>();
  const byShared = new Map<string | number, Set<number>>();
  for (const [u, l] of members)
    for (const i of l) {
      // the thing's own passages are in every record's set: read once per thing, then only the record's own
      for (const p of i === l[0] ? passageSet(x, i) : (x.passagesOf.get(x.ids[i]) ?? [])) {
        let b = byPassage.get(p);
        if (!b) byPassage.set(p, (b = new Set()));
        b.add(u);
      }
      for (const sh of sharedSet(x, i, sharedKinds)) {
        let b = byShared.get(sh);
        if (!b) byShared.set(sh, (b = new Set()));
        b.add(u);
      }
    }
  await o.tick?.();
  bucketPairs(byPassage);
  bucketPairs(byShared);
  await o.tick?.();
  const day = (i: number) => dayNum(x.nodes[i].last_on ?? x.nodes[i].first_on) ?? -Infinity;
  /** The group's most recent record of one of these kinds. */
  const pick = (u: number, kinds: ReadonlySet<string>) => {
    let best = -1;
    for (const i of members.get(u) ?? []) if (kinds.has(x.nodes[i].kind) && (best < 0 || day(i) > day(best))) best = i;
    return best;
  };

  const out: LinkCand[] = [];
  let last = Date.now();
  for (let r = 0; r < rels.length; r++) {
    const rel = rels[r];
    if (o.rels && !o.rels.includes(rel)) continue;
    const srcKinds = new Set(v.link_src?.[rel] ?? []);
    const dst = new Set(v.link_dst_by?.[rel] ?? v.link_dst ?? []);
    const repA = new Map<number, number>();
    const repB = new Map<number, number>();
    for (const u of members.keys()) {
      const a = pick(u, srcKinds);
      if (a >= 0) repA.set(u, a);
      const b = pick(u, dst);
      if (b >= 0) repB.set(u, b);
    }
    const B = [...repB.values()];
    const vn = vecNeighbors(x, [...repA.values()], B);
    for (const [ua, a] of repA) {
      const cands = new Set<number>();
      for (const ub of near.get(ua) ?? []) {
        const b = repB.get(ub);
        if (b != null) cands.add(b);
      }
      for (const b of vn.get(a) ?? []) cands.add(b);
      for (const b of cands) {
        if (o.tick && Date.now() - last >= 5) {
          await o.tick();
          last = Date.now();
        }
        if (unit(a) === unit(b) || existing.has(`${unit(a)}|${rel}|${unit(b)}`) || existing.has(`${x.ids[a]}|${rel}|${x.ids[b]}`)) continue;
        const reasons = reasonsFor(x, a, b, sharedKinds, text, via);
        if (vn.get(a)?.includes(b)) reasons.push({ t: 'name', a: x.nodes[a].name, b: x.nodes[b].name });
        if (reasons.length) out.push({ a, b, r, rel, reasons });
      }
    }
  }
  return out;
}

export function sameCandidates(w: Weights, x: ModelInput): SameCand[] {
  const v = w.header.vocab;
  const off = new Set(v.same_gated_off ?? []);
  const kinds = new Set((v.same_kinds ?? []).filter((k) => !off.has(k)));
  const groups = new Map<string, number[]>();
  for (let i = 0; i < x.n; i++) {
    const n = x.nodes[i];
    if (n.layer !== 'thing' || !kinds.has(n.kind)) continue;
    let g = groups.get(n.kind);
    if (!g) groups.set(n.kind, (g = []));
    g.push(i);
  }
  const out: SameCand[] = [];
  for (const ids of groups.values()) {
    const fo = new Map(ids.map((i) => {
      const f = fold(x.nodes[i].name);
      return [i, { f, tok: new Set(f.split(' ').filter(Boolean)), tri: trigrams(f) }];
    }));
    // block by word, letter triple and code, then apply the trainer's rule
    const buckets = new Map<string, number[]>();
    const put = (k: string, i: number) => {
      let l = buckets.get(k);
      if (!l) buckets.set(k, (l = []));
      l.push(i);
    };
    for (const i of ids) {
      const e = fo.get(i)!;
      for (const t of e.tri) put(`g:${t}`, i);
      const n = x.nodes[i];
      if (n.code != null) put(`c:${n.code_system}:${n.code}`, i);
    }
    const seen = new Set<string>();
    const vn = vecNeighbors(x, ids, ids);
    const consider = (i: number, j: number, byVec: boolean) => {
      const [p, q] = i < j ? [i, j] : [j, i];
      const k = `${p}|${q}`;
      if (p === q || seen.has(k)) return;
      seen.add(k);
      const a = fo.get(p)!;
      const b = fo.get(q)!;
      const np = x.nodes[p];
      const nq = x.nodes[q];
      const sameCode = np.code != null && np.code === nq.code && np.code_system === nq.code_system;
      const ok = sameCode || jacc(a.tok, b.tok) >= 0.4 || jacc(a.tri, b.tri) >= 0.5;
      if (!ok && !byVec) return;
      out.push({ a: p, b: q, reasons: [{ t: 'name', a: np.name, b: nq.name }] });
    };
    for (const l of buckets.values()) if (l.length <= MAX_BUCKET) for (let s = 0; s < l.length; s++) for (let t = s + 1; t < l.length; t++) consider(l[s], l[t], false);
    for (const [i, js] of vn) for (const j of js) consider(i, j, true);
  }
  return out;
}

/** Existing record-level why-links, for the oddity head (scored with every why-link left out of the input). */
export function oddCandidates(w: Weights, x: ModelInput, all: { id: string; a: string; rel: string; b: string; origin: string }[]): { a: number; b: number; r: number; rel: string; edge_id: string }[] {
  const rels = w.header.vocab.link_rels ?? [];
  const out: { a: number; b: number; r: number; rel: string; edge_id: string }[] = [];
  for (const e of all) {
    const r = rels.indexOf(e.rel);
    if (r < 0) continue;
    const a = x.idx.get(e.a);
    const b = x.idx.get(e.b);
    if (a == null || b == null || x.nodes[a].layer !== 'record') continue;
    out.push({ a, b, r, rel: e.rel, edge_id: e.id });
  }
  return out;
}
