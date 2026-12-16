/**
 * Parity with PyTorch (gnn-build-50.md §9 L1): the .pgw + <name>.ref.json pair that
 * training/health-gnn/train/export.py writes. For each reference person:
 *   1. features.ts on the compact graph == the trainer's feature rows and edge lists,
 *   2. node vectors from the trainer's own inputs == its outputs.h,
 *   3. link and same-thing probabilities == outputs.link_p / same_p,
 *   4. declared heads (header.heads[]) == outputs.heads.<name>, when the file has them.
 * Bar: max abs diff < tolerance (1e-3).
 */
import { buildInput, fromCompact, linkFacts, sameFacts, type ModelInput } from '../../src/learn/features';
import { encode } from '../../src/learn/gnn';
import { linkLogits, poolOf, readHead, runHead, sameLogits } from '../../src/learn/heads';
import { sigmoid } from '../../src/learn/tensor';
import { loadPgw } from '../../src/learn/weights';

declare const require: (m: string) => unknown;
const fs = require('node:fs') as { readFileSync(p: string): Uint8Array & { toString(e?: string): string }; existsSync(p: string): boolean };

type Ref = {
  tolerance: number;
  people: {
    graph: { nodes: unknown[][]; edges: unknown[][]; passages: unknown[][]; mentions: unknown[][] };
    inputs: { node_ids: string[]; kind: number[]; feat: number[][]; src: number[]; dst: number[]; rel: number[]; link: { a: number[]; b: number[]; r: number[]; facts: number[][] }; same: { a: number[]; b: number[]; facts: number[][] }; heads?: Record<string, { node?: number; a?: number; b?: number; item?: number; facts?: number[] }[]> };
    outputs: { h: number[][]; link_p: number[]; same_p: number[]; heads?: Record<string, number[][]> };
  }[];
};

export type ParityResult = { people: number; worst: Record<string, number>; tolerance: number; heads: string[] };

export async function parity(pgwPath: string, refPath: string): Promise<ParityResult> {
  const w = loadPgw(fs.readFileSync(pgwPath));
  const ref = JSON.parse(fs.readFileSync(refPath).toString('utf8')) as Ref;
  const worst: Record<string, number> = { feat: 0, edges: 0, h: 0, link_p: 0, same_p: 0, link_facts: 0, same_facts: 0 };
  const bump = (k: string, v: number) => (worst[k] = Math.max(worst[k] ?? 0, v));
  const heads = new Set<string>();
  for (const p of ref.people) {
    // 1. features from the compact graph, in the trainer's node order
    const x = buildInput(fromCompact(p.graph), w.header);
    const order = p.inputs.node_ids.map((id) => x.idx.get(id) ?? -1);
    if (order.some((i) => i < 0) || x.n !== order.length) bump('feat', Infinity);
    else
      order.forEach((i, r) => {
        for (let k = 0; k < x.nFeat; k++) bump('feat', Math.abs(x.feat[i * x.nFeat + k] - p.inputs.feat[r][k]));
      });
    const theirs = new Set(p.inputs.src.map((s, e) => `${p.inputs.node_ids[s]}|${p.inputs.rel[e]}|${p.inputs.node_ids[p.inputs.dst[e]]}`));
    const ours = new Set([...x.src].map((s, e) => `${x.ids[s]}|${x.rel[e]}|${x.ids[x.dst[e]]}`));
    let diff = 0;
    for (const k of theirs) if (!ours.has(k)) diff++;
    for (const k of ours) if (!theirs.has(k)) diff++;
    bump('edges', diff);
    // pair facts from features.ts vs the trainer's
    const pos = new Map(order.map((i, r) => [r, i]));
    const shared = new Set(w.header.vocab.shared_kinds ?? ['doctor', 'visit']); // older exports have no shared_kinds
    p.inputs.link.a.forEach((a, j) => {
      const f = linkFacts(x, pos.get(a)!, pos.get(p.inputs.link.b[j])!, shared);
      f.forEach((v, k) => bump('link_facts', Math.abs(v - p.inputs.link.facts[j][k])));
    });
    p.inputs.same.a.forEach((a, j) => {
      const f = sameFacts(x, pos.get(a)!, pos.get(p.inputs.same.b[j])!, w.header.vocab.id_system ?? 'npi');
      f.forEach((v, k) => bump('same_facts', Math.abs(v - p.inputs.same.facts[j][k])));
    });
    // 2-3. the forward pass on the trainer's own inputs
    const n = p.inputs.node_ids.length;
    const nFeat = p.inputs.feat[0]?.length ?? 0;
    const xi: ModelInput = {
      ...x,
      n,
      ids: p.inputs.node_ids,
      idx: new Map(p.inputs.node_ids.map((id, i) => [id, i])),
      nodes: order.map((i) => x.nodes[i]),
      kind: Int32Array.from(p.inputs.kind),
      feat: Float32Array.from(p.inputs.feat.flat()),
      nFeat,
      src: Int32Array.from(p.inputs.src),
      dst: Int32Array.from(p.inputs.dst),
      rel: Int32Array.from(p.inputs.rel),
      vec: null,
    };
    const H = await encode(xi, w);
    const d = w.header.cfg.d;
    p.outputs.h.forEach((row, i) => row.forEach((v, k) => bump('h', Math.abs(H[i * d + k] - v))));
    const ll = linkLogits(w, H, p.inputs.link.a.map((a, j) => ({ a, b: p.inputs.link.b[j], r: p.inputs.link.r[j], facts: p.inputs.link.facts[j] })));
    ll.forEach((v, j) => bump('link_p', Math.abs(sigmoid(v) - p.outputs.link_p[j])));
    const sl = sameLogits(w, H, p.inputs.same.a.map((a, j) => ({ a, b: p.inputs.same.b[j], facts: p.inputs.same.facts[j] })));
    sl.forEach((v, j) => bump('same_p', Math.abs(sigmoid(v) - p.outputs.same_p[j])));
    // 4. declared heads
    for (const spec of w.heads) {
      const rows = p.inputs.heads?.[spec.name];
      const want = p.outputs.heads?.[spec.name];
      if (!rows || !want) continue;
      heads.add(spec.name);
      const person = xi.nodes.findIndex((nn) => nn.kind === 'person');
      const ctx = { x: xi, H, person, pool: poolOf(H, n, d) };
      const got = readHead(spec, runHead(w, spec, ctx, rows));
      if (got.length !== want.length) bump(`head:${spec.name}:count`, Infinity);
      got.forEach((g, j) => Object.values(g.values).forEach((v, k) => want[j]?.[k] != null && bump(`head:${spec.name}`, Math.abs(v - want[j][k]))));
      // A row that names its item runs for that item only (rows with per-item facts). The reference runs every row for
      // every item (row i, item j at i * n_items + j), so give each row an item and compare with that slice.
      if (spec.item_emb && spec.items?.length) {
        const ni = spec.items.length;
        rows.forEach((r, i) =>
          spec.items!.forEach((_, j) => {
            const one = readHead(spec, runHead(w, spec, ctx, [{ ...r, item: j }]));
            if (one.length !== 1) bump(`item-row:${spec.name}:count`, Infinity);
            Object.values(one[0].values).forEach((v, k) => want[i * ni + j]?.[k] != null && bump(`item-row:${spec.name}`, Math.abs(v - want[i * ni + j][k])));
          }),
        );
      }
    }
  }
  return { people: ref.people.length, worst, tolerance: ref.tolerance ?? 1e-3, heads: [...heads] };
}

/** Where a parity pair may be: PG_LEARN_PARITY=<a .pgw with its .ref.json beside it, or a folder holding model.pgw>. None: skipped. */
export function findParity(env: Record<string, string | undefined>): { pgw: string; ref: string } | null {
  return findAllParity(env)[0] ?? null;
}

/** Every parity pair found. */
export function findAllParity(env: Record<string, string | undefined>): { pgw: string; ref: string }[] {
  const tries: string[] = [];
  const e = env.PG_LEARN_PARITY;
  if (e) tries.push(e.endsWith('.pgw') ? e : `${e}/model.pgw`);
  const out: { pgw: string; ref: string }[] = [];
  for (const pgw of tries) {
    const ref = pgw.replace(/\.pgw$/, '.ref.json');
    if (fs.existsSync(pgw) && fs.existsSync(ref) && !out.some((o) => o.pgw === pgw)) out.push({ pgw, ref });
  }
  // a v2 export and the newest v1 one; older pilots add nothing
  return out.slice(0, 2);
}
