/* eslint-disable @typescript-eslint/no-require-imports */
// PocketGraph learn runtime (src/learn): the model file, the forward pass, heads, incremental
// refresh, suggestions, the personal layer, baselines, model choice, the scoreboard, v2 inputs, and parity with PyTorch.
// Run: bun test/learn-selftest.ts
//
// The made-up graphs keep the source's words (medicine, condition, doctor ...). They are only data here: the trainer's
// hash values and the exported PyTorch files this checks against were made with them. Nothing in the runtime knows them.
import { graphStore } from '../src/store';
import { createDecisions } from '../src/decisions/api';
import type { Sql } from '../src/core/sql';
import { baseline } from '../src/learn/baseline';
import { buildInput, dayNum, editSim, fold, type LearnGraph, type LNode as LNodeT } from '../src/learn/features';
import { encode } from '../src/learn/gnn';
import { headThreshold, linkLogits, readHead, runHead, poolOf } from '../src/learn/heads';
import type { HeadSpec } from '../src/learn/types';
import { GraphLearner } from '../src/learn/infer';
import { applyLayer, fitLayer, labelsOf, loadLayers } from '../src/learn/personal';
import { runMlp, sigmoid } from '../src/learn/tensor';
import { loadPgw, toHalf, writePgw } from '../src/learn/weights';
import { bunSql } from '../adapters/bun-sqlite';
import { allHeads, FEAT_NAMES, header, KINDS, makeGraph, makeModel, RELS } from './learn/fixture';
import { findAllParity, parity } from './learn/parity';

const w14 = (p: string) => loadPgw((require('node:fs') as { readFileSync(p: string): Uint8Array }).readFileSync(p)).heads.length;

const FEAT_COUNT = FEAT_NAMES.length;
declare const process: { exit(code: number): never; env: Record<string, string | undefined> };

/** What an app's plug-in gives the learner: the links it may suggest, what the model must never see, and what counts as shared. */
const APP_RELS = ['for', 'visit for', 'test for'];
const hide = (n: { name?: string | null }) => /\bhiv\b/i.test(n.name ?? '');
const SHARED = ['doctor', 'visit'];

let pass = 0;
let fail = 0;
const ok = (cond: unknown, msg: string) => {
  if (cond) pass++;
  else {
    fail++;
    console.log('FAIL', msg);
  }
};
const near = (a: number, b: number, tol = 1e-5) => Math.abs(a - b) <= tol;
const sqlOf = () => bunSql() as unknown as Sql;

/** Put a LearnGraph into the store's tables for one scope (only the columns the runtime reads, plus required ones). */
async function putGraph(sql: Sql, scope: string, g: LearnGraph) {
  await graphStore(sql).ensure();
  for (const n of g.nodes)
    await sql.run('INSERT OR REPLACE INTO pg_nodes (id, scope, layer, kind, key, name, code_system, code, first_on, last_on, ended, sensitive, suggested, props, origin, h, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', n.id, scope, n.layer, n.kind, n.key, n.name, n.code_system, n.code, n.first_on, n.last_on, n.ended, n.sensitive ? 1 : 0, n.suggested ? 1 : 0, n.props ? JSON.stringify(n.props) : null, 'record:x', n.h ?? 'h', 0);
  for (const e of g.edges) await sql.run('INSERT OR REPLACE INTO pg_edges (id, scope, a, rel, b, sensitive, origin, h, updated_at) VALUES (?,?,?,?,?,?,?,?,?)', e.id, scope, e.a, e.rel, e.b, e.sensitive ? 1 : 0, e.origin, e.h ?? 'h', 0);
  for (const p of g.passages) await sql.run('INSERT OR REPLACE INTO pg_passages (id, source_node, scope, n, pos_start, pos_end, on_date, text, sensitive) VALUES (?,?,?,?,?,?,?,?,?)', p.id, p.source_id, scope, 0, 0, (p.text ?? '').length, p.on_date ?? null, p.text ?? '', p.sensitive ? 1 : 0);
  for (const m of g.mentions) await sql.run('INSERT OR REPLACE INTO pg_mentions (node_id, passage_id, scope, quote) VALUES (?,?,?,?)', m.node_id, m.passage_id, scope, m.quote ?? '');
}

// ---------------------------------------------------------------- 1. the .pgw file
{
  for (const v of [0, 1, -1, 0.5, 2, 65504, 1e-8, -3.14159, 0.1]) {
    const back = loadPgw(writePgw({ ...header(), cfg: { d: 1, bases: 1, layers: 0 } }, [{ name: 'x', shape: [1], data: [v] }])).t.get('x')!.data[0];
    ok(Math.abs(back - v) <= Math.max(Math.abs(v) * 1e-3, 6e-8), `float16 round trip of ${v} (got ${back})`);
  }
  ok(toHalf(1) === 0x3c00 && toHalf(-2) === 0xc000 && toHalf(65504) === 0x7bff, 'float16 bit patterns');
  const bytes = makeModel({ seed: 3, heads: allHeads(8).specs });
  const w = loadPgw(bytes);
  ok(w.id === 'fixture-gnn@t3', 'learner id from the header');
  ok(w.graphHeads.link && w.graphHeads.same && w.graphHeads.odd && !w.graphHeads.rerank, 'graph heads found by tensor names; rerank off when untrained');
  ok(w.heads.length === 14, `14 declared heads read from the header (got ${w.heads.length})`);
  ok(new Uint8Array(bytes.buffer, 0, 4).every((b, i) => b === 'PGW1'.charCodeAt(i)), 'magic PGW1');
  ok(((8 + new DataView(bytes.buffer).getUint32(4, true)) % 8) === 0, 'payload starts on 8 bytes');
  const bad = bytes.slice();
  bad[bad.length - 1] ^= 0xff;
  let threw = '';
  try {
    loadPgw(bad);
  } catch (e) {
    threw = String(e);
  }
  ok(/checksum/.test(threw), 'a changed payload is refused');
  // a 4-head file (no header.heads) loads, with no declared heads
  const four = loadPgw(makeModel({ seed: 4 }));
  ok(four.heads.length === 0 && four.graphHeads.link, 'a 4-head file loads (generic: whatever the header declares)');
}

// ---------------------------------------------------------------- 2. features mirror data.py
{
  ok(dayNum('2024-06-15')! - dayNum('2024-06-14')! === 1 && dayNum('2024-06') === dayNum('2024-06-15') && dayNum('2024') === dayNum('2024-07-01'), 'partial days as the trainer reads them');
  ok(dayNum('2024-02-30') === null && dayNum('abcd') === null && dayNum('') === null, 'bad days are null');
  ok(fold('Dr. Ánita  PATEL, MD') === 'dr anita patel md', 'fold');
  ok(near(editSim('kitten', 'sitting'), 1 - 3 / 7) && editSim('', '') === 1, 'edit similarity (rapidfuzz normalized)');
}

// ---------------------------------------------------------------- 3. forward pass, hand-checked
{
  // d = 2, one basis, one layer; kind embedding of size 1: medicine -> 1, condition -> 2.
  // inp: h0 = [k, -k]. coef 1, basis = I, self_w = 0, norm 1/0. One edge medicine -with-> condition.
  //   condition: agg = h0(med) = [1,-1] -> relu [1,0]; pre = [2,-2] + [1,0] = [3,-2] -> layer norm = [+1,-1]*2.5/sqrt(6.25+eps)
  //   medicine:  agg = h0(cond) = [2,-2] -> relu [2,0]; pre = [1,-1] + [2,0] = [3,-1] -> layer norm = [+1,-1]*2/sqrt(4+eps)
  const nRel2 = 2 * (RELS.length + 1);
  const H0 = { ...header(), cfg: { d: 2, bases: 1, layers: 1 } };
  const emb = new Float32Array(KINDS.length + 1);
  emb[KINDS.indexOf('medicine') + 1] = 1;
  emb[KINDS.indexOf('condition') + 1] = 2;
  const inW = new Float32Array(2 * 25);
  inW[0] = 1;
  inW[25] = -1;
  const w = loadPgw(
    writePgw(H0, [
      { name: 'kind.weight', shape: [KINDS.length + 1, 1], data: emb },
      { name: 'inp.weight', shape: [2, 25], data: inW },
      { name: 'inp.bias', shape: [2], data: [0, 0] },
      { name: 'layers.0.coef', shape: [nRel2, 1], data: new Float32Array(nRel2).fill(1) },
      { name: 'layers.0.basis', shape: [1, 2, 2], data: [1, 0, 0, 1] },
      { name: 'layers.0.self_w.weight', shape: [2, 2], data: [0, 0, 0, 0] },
      { name: 'layers.0.self_w.bias', shape: [2], data: [0, 0] },
      { name: 'layers.0.norm.weight', shape: [2], data: [1, 1] },
      { name: 'layers.0.norm.bias', shape: [2], data: [0, 0] },
      { name: 'link_diag', shape: [3, 2], data: [1, 1, 0, 0, 0, 0] },
      { name: 'link_mlp.0.weight', shape: [32, 9], data: new Float32Array(32 * 9) },
      { name: 'link_mlp.0.bias', shape: [32], data: new Float32Array(32) },
      { name: 'link_mlp.2.weight', shape: [1, 32], data: new Float32Array(32) },
      { name: 'link_mlp.2.bias', shape: [1], data: [0.5] },
      { name: 'link_bias', shape: [3], data: [0.25, 0, 0] },
    ]),
  );
  const g: LearnGraph = {
    nodes: [
      { id: 'm', layer: 'record', kind: 'medicine', key: 'medications:1', name: 'Lisinopril', code_system: null, code: null, first_on: null, last_on: null, ended: null, sensitive: false, suggested: false, props: null },
      { id: 'c', layer: 'record', kind: 'condition', key: 'conditions:1', name: 'High blood pressure', code_system: null, code: null, first_on: null, last_on: null, ended: null, sensitive: false, suggested: false, props: null },
    ],
    edges: [{ id: 'e1', a: 'm', rel: 'with', b: 'c', origin: 'record:x', sensitive: false }],
    passages: [],
    mentions: [],
  };
  const x = buildInput(g, w.header);
  const H = await encode(x, w);
  const s1 = 2.5 / Math.sqrt(6.25 + 1e-5);
  const s2 = 2 / Math.sqrt(4 + 1e-5);
  ok(near(H[2], s1) && near(H[3], -s1), `hand-checked condition vector (got ${H[2]}, ${H[3]})`);
  ok(near(H[0], s2) && near(H[1], -s2), `hand-checked medicine vector (got ${H[0]}, ${H[1]})`);
  // link('for') = sum(h_a * [1,1] * h_b) + 0.5 + 0.25
  const l = linkLogits(w, H, [{ a: 0, b: 1, r: 0, facts: [0, 0, 1, 0, 0, 0] }])[0];
  ok(near(l, s1 * s2 * 2 + 0.75), `hand-checked link logit (got ${l})`);
  // a sensitive node is not in the input at all
  const g2 = { ...g, nodes: [...g.nodes, { ...g.nodes[1], id: 's', name: 'HIV test', sensitive: true }], edges: [...g.edges, { id: 'e2', a: 'm', rel: 'with', b: 's', origin: 'record:x', sensitive: true }] };
  const x2 = buildInput(g2, w.header);
  ok(x2.n === 2 && !x2.idx.has('s') && x2.src.length === 1, 'sensitive nodes and edges are removed from the model input');
  const x3 = buildInput({ ...g2, nodes: g2.nodes.map((n) => (n.id === 's' ? { ...n, sensitive: false } : n)) }, w.header, { hide });
  ok(!x3.idx.has('s'), 'the app\'s own hide rule keeps a name out even when the row is not flagged');
}

// ---------------------------------------------------------------- 4. the fast forward pass equals a plain reference
{
  const w = loadPgw(makeModel({ seed: 11, d: 8, bases: 3, layers: 2 }));
  const g = makeGraph({ nodes: 80, seed: 5 });
  const x = buildInput(g, w.header);
  const H = await encode(x, w);
  // plain reference: straight from the recipe, dense loops
  const T = (n: string) => w.t.get(n)!.data;
  const d = 8;
  const B = 3;
  const nRel = w.header.vocab.n_rel;
  const E = x.src.length;
  const src = [...x.src, ...x.dst];
  const dst = [...x.dst, ...x.src];
  const rel = [...x.rel, ...[...x.rel].map((r) => r + nRel)];
  const cnt = new Map<string, number>();
  for (let e = 0; e < 2 * E; e++) cnt.set(`${dst[e]}|${rel[e]}`, (cnt.get(`${dst[e]}|${rel[e]}`) ?? 0) + 1);
  const inW = w.t.get('inp.weight')!.shape[1];
  let h: number[][] = [];
  for (let i = 0; i < x.n; i++) {
    const v = [...T('kind.weight').slice(x.kind[i] * 16, x.kind[i] * 16 + 16), ...x.feat.slice(i * x.nFeat, (i + 1) * x.nFeat), ...new Array(64).fill(0)];
    h.push(Array.from({ length: d }, (_, o) => T('inp.bias')[o] + v.reduce((s, xv, k) => s + xv * T('inp.weight')[o * inW + k], 0)));
  }
  for (let l = 0; l < 2; l++) {
    const coef = T(`layers.${l}.coef`);
    const basis = T(`layers.${l}.basis`);
    const next: number[][] = [];
    for (let n = 0; n < x.n; n++) {
      const M = Array.from({ length: B }, () => new Array(d).fill(0));
      for (let e = 0; e < 2 * E; e++)
        if (dst[e] === n) for (let b = 0; b < B; b++) for (let k = 0; k < d; k++) M[b][k] += (coef[rel[e] * B + b] / cnt.get(`${n}|${rel[e]}`)!) * h[src[e]][k];
      const out = h[n].map((hv, j) => {
        let agg = 0;
        for (let b = 0; b < B; b++) for (let k = 0; k < d; k++) agg += M[b][k] * basis[b * d * d + k * d + j];
        let self = T(`layers.${l}.self_w.bias`)[j];
        for (let k = 0; k < d; k++) self += h[n][k] * T(`layers.${l}.self_w.weight`)[j * d + k];
        return hv + Math.max(0, self + agg);
      });
      const m = out.reduce((a, b) => a + b, 0) / d;
      const va = out.reduce((a, b) => a + (b - m) ** 2, 0) / d;
      next.push(out.map((v, j) => ((v - m) / Math.sqrt(va + 1e-5)) * T(`layers.${l}.norm.weight`)[j] + T(`layers.${l}.norm.bias`)[j]));
    }
    h = next;
  }
  let worst = 0;
  h.forEach((row, i) => row.forEach((v, k) => (worst = Math.max(worst, Math.abs(v - H[i * d + k])))));
  ok(worst < 1e-4, `forward pass equals the plain reference on an 80-node graph (max diff ${worst.toExponential(2)})`);
}

// ---------------------------------------------------------------- 5. head types, thresholds, item rows, re-rank inputs
{
  const spec = allHeads(8).specs;
  const w = loadPgw(makeModel({ seed: 21, heads: spec }));
  const g = makeGraph({ nodes: 60, seed: 9 });
  const x = buildInput(g, w.header);
  const H = await encode(x, w);
  const person = x.nodes.findIndex((n) => n.kind === 'person');
  const ctx = { x, H, person, pool: poolOf(H, x.n, 8) };
  const S = (n: string) => w.heads.find((h) => h.name === n)!;
  const f = (n: string) => new Array(S(n).facts!.length).fill(0.1);
  // binary with calibration: p = sigmoid(a*logit + b)
  const er = runHead(w, S('er_visit_12m'), ctx, [{ a: person, facts: f('er_visit_12m') }]);
  ok(near(readHead(S('er_visit_12m'), er)[0].values.p, sigmoid(er[0].raw[0] + 50)), 'binary: calibrated probability');
  // item-major (no item input): one output per item
  const early = readHead(S('early_risk_3y'), runHead(w, S('early_risk_3y'), ctx, [{ a: person, facts: f('early_risk_3y') }]));
  ok(early.length === 3 && early.map((r) => r.item).join() === 'diabetes,kidney_disease,high_blood_pressure', 'item-major head: one output per item, in order');
  // item embedding: a row without an item runs for every item; a row with one keeps it (per-item facts)
  const trajSpec = S('lab_trajectory');
  const all = runHead(w, trajSpec, ctx, [{ a: person, facts: f('lab_trajectory') }]);
  const one = runHead(w, trajSpec, ctx, [{ a: person, item: 1, facts: f('lab_trajectory') }]);
  ok(all.length === 6 && one.length === 1 && one[0].item === 1, `item rows: no item -> every item (${all.length}), own item -> just it (${one.length})`);
  ok(one[0].raw.every((v, k) => near(v, all[1].raw[k])), 'a row with its item gives the same numbers as that item in the full run');
  const mixed = runHead(w, trajSpec, ctx, [{ a: person, item: 0, facts: f('lab_trajectory') }, { a: person, item: 4, facts: f('lab_trajectory') }]);
  ok(mixed.map((m) => m.item).join() === '0,4', 'several rows with their own items stay one output each');
  // regression with a gaussian interval, per-item scale
  const a1c = readHead(trajSpec, one.length ? runHead(w, trajSpec, ctx, [{ a: person, item: 0, facts: f('lab_trajectory') }]) : [])[0].values;
  const r0 = runHead(w, trajSpec, ctx, [{ a: person, item: 0, facts: f('lab_trajectory') }])[0].raw;
  const sd = Math.exp(r0[1]) * 1.2;
  ok(near(a1c.next_z, r0[0] * 1.2 + 6) && near(a1c.lo, a1c.next_z - 1.2816 * sd) && near(a1c.hi, a1c.next_z + 1.2816 * sd), 'regression: de-normalized next value and an 80% interval from log_std');
  // pairwise over (medicine, symptom) with facts
  const med = x.nodes.findIndex((n) => n.layer === 'record' && n.kind === 'medicine');
  const sym = x.nodes.findIndex((n) => n.kind === 'symptom');
  const sf = [0.3, 1, 0, 0];
  const pw = runHead(w, S('side_effect'), ctx, [{ a: med, b: sym, facts: sf }]);
  const inp = new Float32Array(28);
  for (let k = 0; k < 8; k++) {
    inp[k] = H[med * 8 + k];
    inp[8 + k] = H[sym * 8 + k];
    inp[16 + k] = H[med * 8 + k] * H[sym * 8 + k];
  }
  inp.set(sf, 24);
  const { mlpOf } = require('../src/learn/tensor') as typeof import('../src/learn/tensor');
  ok(near(runMlp(mlpOf(w, 'heads.side_effect'), inp, 1)[0], pw[0].raw[0]), 'pairwise: input [h_a, h_b, h_a*h_b, facts]');
  const rg = readHead(S('refill_gap'), runHead(w, S('refill_gap'), ctx, [{ a: med, facts: f('refill_gap') }]))[0].values;
  ok(typeof rg.gap_90d === 'number' && typeof rg.days_to_gap === 'number', 'binary + regression outputs in one head');

  // thresholds: null means never show
  const T = (t: HeadSpec['thresholds']) => ({ ...S('er_visit_12m'), thresholds: t });
  ok(headThreshold(T(undefined), null, 0.5) === 0.5, 'threshold: none in the file -> the caller default');
  ok(headThreshold(T(null), null, 0.5) === Infinity, 'threshold: null for the head -> never show (not the 0.5 default)');
  ok(headThreshold(T(0.7), 'x', 0.5) === 0.7, 'threshold: one number for every item');
  ok(headThreshold(T({ a: 0.6, b: null }), 'a', 0.5) === 0.6 && headThreshold(T({ a: 0.6, b: null }), 'b', 0.5) === Infinity, 'threshold: a null item -> never show that item');
  ok(headThreshold(T({ a: 0.6 }), 'zzz', 0.5) === Infinity && headThreshold(T({ a: 0.6, '*': 0.8 }), 'zzz', 0.5) === 0.8, 'threshold: an item missing from the map -> never (or the "*" entry)');

  // re-rank inputs from the recipe
  const L = new GraphLearner(loadPgw(makeModel({ seed: 22, rerank: true })));
  await L.refresh('rr', { graph: g });
  const { x: rx } = await L.vectorsOf('rr');
  const me = rx.nodes.findIndex((n) => n.kind === 'person');
  const near1 = [...rx.adj[me]][0];
  const ex = L.rerankInputs(rx, 'lisinopril', [near1, me, -1]);
  ok(near(ex[0][0], 1) && near(ex[1][0], 2 / 3) && near(ex[2][0], 1 / 3), 're-rank fusion = 1 - rank / n');
  ok(near(ex[1][3], 0) && near(ex[0][3], 1 / 3) && ex[2][3] === 1, 're-rank hops from the person node (/3; unknown = 1)');
  ok(ex.every((e) => e[2] === 0), 're-rank vector input stays 0, as trained');
  const lis = rx.nodes.findIndex((n) => n.name === 'Lisinopril' && n.layer === 'record');
  if (lis >= 0) ok(near(L.rerankInputs(rx, 'lisinopril', [lis])[0][1], 1), 're-rank words = token Jaccard of question and name');
  const dated = rx.nodes.findIndex((n) => n.last_on);
  const today = dayNum('2026-12-15')!;
  ok(near(L.rerankInputs(rx, '', [dated])[0][4], Math.log1p(Math.max(0, today - dayNum(rx.nodes[dated].last_on)!)) / 10), 're-rank recency = log1p(days since last_on) / 10');
  const ids = rx.ids.slice(0, 12);
  const order = await L.rerank('rr', { vector: null, words: 'pain' }, ids);
  ok(order.length === ids.length && new Set(order).size === ids.length, 're-rank returns the same candidates, reordered');
  const off = new GraphLearner(loadPgw(makeModel({ seed: 22 })));
  await off.refresh('rr', { graph: g });
  ok((await off.rerank('rr', { vector: null, words: 'pain' }, ids)).join() === ids.join(), 'an untrained re-rank head leaves the order unchanged');
}

// ---------------------------------------------------------------- 6. incremental equals full
{
  const bytes = makeModel({ seed: 31 });
  const g1 = makeGraph({ nodes: 120, seed: 13 });
  // change one record and add one edge
  const g2: LearnGraph = { ...g1, nodes: g1.nodes.map((n, i) => (i === 40 ? { ...n, name: `${n.name} 10 mg`, h: 'changed', first_on: '2025-01-01' } : n)), edges: [...g1.edges, { id: 'new', a: g1.nodes[50].id, rel: 'mentions', b: g1.nodes[60].id, origin: 'rule:x', sensitive: false }] };
  const inc = new GraphLearner(loadPgw(bytes));
  await inc.refresh('s', { graph: g1 });
  const r2 = await inc.refresh('s', { graph: g2 });
  const full = new GraphLearner(loadPgw(bytes));
  const r3 = await full.refresh('s', { graph: g2 });
  const A = await inc.vectorsOf('s');
  const B = await full.vectorsOf('s');
  let worst = 0;
  A.x.ids.forEach((id, i) => {
    const j = B.x.idx.get(id)!;
    for (let k = 0; k < 8; k++) worst = Math.max(worst, Math.abs(A.H[i * 8 + k] - B.H[j * 8 + k]));
  });
  ok(worst < 1e-6, `incremental refresh equals a full one (max diff ${worst.toExponential(2)})`);
  ok(r2.computed > 0 && r2.computed < r3.computed, `incremental recomputes only the 2-hop ball (${r2.computed} of ${r3.computed})`);
  ok((await inc.refresh('s', { graph: g2 })).computed === 0, 'no change, no work');
  // the vector cache in pg_learn_vec survives a new learner (cold start)
  const sql = sqlOf();
  await graphStore(sql).ensure();
  const a = new GraphLearner(loadPgw(bytes), { sql });
  await a.refresh('s', { graph: g1 });
  const b = new GraphLearner(loadPgw(bytes), { sql });
  ok((await b.refresh('s', { graph: g1 })).computed === 0, 'cold start reads node vectors from pg_learn_vec');
}

// ---------------------------------------------------------------- 7. suggestions and gates
{
  const sql = sqlOf();
  const g = makeGraph({ nodes: 90, seed: 17 });
  await putGraph(sql, 'p1', g);
  const w = loadPgw(makeModel({ seed: 41 }));
  const L = new GraphLearner(w, { sql, rels: APP_RELS, hide, sharedKinds: SHARED });
  await L.refresh('p1');
  const all = await L.suggest('p1');
  ok(all.length > 0, `suggestions on a synthetic graph (${all.length})`);
  ok(all.every((s) => s.reasons.length > 0), 'every suggestion carries a reason from the graph');
  ok(all.filter((s) => s.what === 'same').every((s) => !/^medicine|^supplement/.test(s.a_key)), 'no medicine merges from the same-thing head (gated off in the header)');
  const none = new GraphLearner(w, { sql });
  ok((await none.suggest('p1', { heads: ['link'] })).length === 0, 'no allowed rels, no link suggestions');
  const g8 = new GraphLearner(w, { sql, rels: APP_RELS, allow: () => false });
  ok((await g8.suggest('p1')).length === 0, 'the app gate has the last word');
}

// ---------------------------------------------------------------- 8. personal learning, with Accept all weighting
{
  const rows = (n: number, via: 'single' | 'bulk', kind = 'confirm') =>
    Array.from({ length: n }, (_, i) => ({ id: `d${via}${i}`, seq: i + 1, kind, target: JSON.stringify({ target: { edge: { a: `medications:${i}`, rel: 'for', b: 'conditions:1' } } }), payload: via === 'bulk' ? '{"via":"bulk"}' : null, undone_at: null }));
  const single = labelsOf(rows(3, 'single'), { linkRels: ['for'] });
  const bulk = labelsOf(rows(3, 'bulk'), { linkRels: ['for'] });
  ok(single.filter((l) => l.head === 'link').every((l) => l.w === 1 && l.y === 1), 'a single Yes is a link positive with weight 1.0');
  ok(bulk.filter((l) => l.head === 'link').every((l) => l.w === 0.3 && l.y === 1), 'an Accept all Yes is a link positive with weight 0.3');
  ok(labelsOf([{ ...rows(1, 'single')[0], undone_at: 5 }], { linkRels: ['for'] }).length === 0, 'undo removes the label');
  ok(labelsOf(rows(1, 'single', 'reject'), { linkRels: ['for'] })[0].y === 0, 'reject is a link negative');
  ok(labelsOf([{ id: 'm', seq: 1, kind: 'merge', target: JSON.stringify({ into: 't:a', from: 't:b' }), payload: null, undone_at: null }], { linkRels: [] })[0].head === 'same', 'merge is a same-thing positive');
  ok(labelsOf([{ id: 'x', seq: 1, kind: 'edge_remove', target: JSON.stringify({ edge: { a: 'a', rel: 'for', b: 'b' } }), payload: null, undone_at: null }], { linkRels: ['for'] }).some((l) => l.head === 'odd' && l.y === 1), 'edge_remove is an oddity positive');
  ok(labelsOf([{ id: 'n', seq: 1, kind: 'not_mine', target: JSON.stringify({ target: { record: 'medications:9' } }), payload: null, undone_at: null }], { linkRels: ['for'], suggestedBy: [{ a_key: 'medications:9', rel: 'for', b_key: 'conditions:1' }] })[0]?.y === 0, 'not_mine is a negative for model suggestions touching it');

  // fit: starts only after 8 weighted answers
  const z = (s: number) => Float32Array.from({ length: 4 }, (_, k) => Math.sin(s + k));
  const ex = (n: number, w: number, y: 0 | 1) => Array.from({ length: n }, (_, i) => ({ z: z(i), l0: 0, y, w }));
  ok(fitLayer('link', 'for', ex(8, 1, 1)).active, '8 single answers switch the personal layer on');
  ok(!fitLayer('link', 'for', ex(8, 0.3, 1)).active, '8 Accept all answers do not (2.4 weighted)');
  ok(fitLayer('link', 'for', ex(27, 0.3, 1)).active, '27 Accept all answers do (8.1 weighted)');
  const up = fitLayer('link', 'for', ex(20, 1, 1));
  const down = fitLayer('link', 'for', ex(20, 1, 0));
  const pUp = applyLayer(up, 0.5, z(1));
  const pDown = applyLayer(down, 0.5, z(1));
  ok(pUp > 0.5 && pUp <= 0.6 + 1e-9, `Yes answers raise a score by at most the cap (0.5 -> ${pUp.toFixed(3)})`);
  ok(pDown < 0.5, `No answers lower it freely (0.5 -> ${pDown.toFixed(3)})`);
  ok(Math.abs(applyLayer(fitLayer('link', 'for', ex(20, 0.3, 1)), 0.5, z(1)) - 0.5) < Math.abs(pUp - 0.5), 'bulk answers move the score less than single ones');
  ok(applyLayer(down, 0.5, z(1)) > 0.05, 'pulled toward the shipped model: a few answers nudge, never overturn');

  // the decisions API records "Accept all" as via: bulk
  const sql = sqlOf();
  const g = makeGraph({ nodes: 70, seed: 23 });
  await putGraph(sql, 'p2', g);
  const dec = createDecisions({ sql });
  const meds = g.nodes.filter((n) => n.layer === 'record' && n.kind === 'medicine');
  const cond = g.nodes.find((n) => n.layer === 'record' && n.kind === 'condition')!;
  const ids: string[] = [];
  for (let i = 0; i < meds.length; i++) ids.push((await dec.decide('p2', { kind: 'confirm', target: { edge: { a: meds[i].key, rel: 'for', b: cond.key } } }, 'person', i % 2 ? { via: 'bulk' } : undefined)).id);
  const listed = await dec.list('p2');
  ok(listed.filter((d) => d.via === 'bulk').length === Math.floor(meds.length / 2), 'decide(…, { via: "bulk" }) is kept and listed as via: bulk');
  const [row] = await sql.all<{ payload: string }>('SELECT payload FROM pg_decisions WHERE id = ?', ids[1]);
  ok(row?.payload === '{"via":"bulk"}', 'stored in pg_decisions.payload');
  const L = new GraphLearner(loadPgw(makeModel({ seed: 43 })), { sql, rels: APP_RELS });
  const st = await L.adapt('p2');
  ok(st.answers === meds.length * 2 && st.byHead.link?.pos === meds.length, `adapt reads the decisions (${st.answers} labels)`);
  const saved = await loadLayers(sql, 'p2', L.id);
  ok(saved.layers.has('link|for'), 'the personal layer is saved in pg_learn');
  const wsum = saved.layers.get('link|for')!.wsum;
  const expect = Math.ceil(meds.length / 2) * 1 + Math.floor(meds.length / 2) * 0.3;
  ok(near(wsum, expect, 1e-4), `weights add up: single 1.0 + bulk 0.3 (${wsum.toFixed(2)} = ${expect.toFixed(2)})`);
  const again = await L.adapt('p2');
  const saved2 = await loadLayers(sql, 'p2', L.id);
  ok(again.answers === st.answers && saved2.layers.get('link|for')!.alpha === saved.layers.get('link|for')!.alpha, 'refitting from the same decisions is a no-op');
  await dec.undo(ids[0]);
  ok((await L.adapt('p2')).answers === st.answers - 2, 'an undo removes its labels at the next refit');
  await L.resetPersonal('p2');
  ok((await sql.all('SELECT 1 FROM pg_learn WHERE scope = ?', 'p2')).length === 0, 'reset forgets pg_learn (decisions stay)');
  ok((await dec.list('p2')).length === meds.length - 1, 'decisions stay after reset');
  await graphStore(sql).dropScope('p2');
  ok((await sql.all('SELECT 1 FROM pg_learn_vec WHERE scope = ?', 'p2')).length === 0, 'dropScope empties pg_learn_vec');
}

// ---------------------------------------------------------------- 10. personal baselines
{
  const r = (seed: number) => {
    let a = seed;
    return () => ((a = (a * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
  };
  const noise = r(7);
  const steady = Array.from({ length: 60 }, (_, i) => ({ day: 1000 + i * 2, value: 1.2 + 0.03 * noise() }));
  ok(baseline(steady.slice(0, 5)).state === 'learning', 'fewer than 8 readings: still learning, no claim');
  ok(baseline(steady).state === 'steady', 'noisy but steady readings: no change');
  const oneBad = [...steady, { day: 1121, value: 0.8 }];
  ok(baseline(oneBad).state === 'steady', 'one bad day is not a change');
  const drop = [...steady.slice(0, 50), ...Array.from({ length: 10 }, (_, i) => ({ day: 1100 + i * 2, value: 1.02 + 0.03 * noise() }))];
  const b = baseline(drop);
  ok(b.state === 'lower' && b.days >= 14, `a 2-week drop is a change (${b.state}, ${b.state !== 'learning' ? b.days : 0} days)`);
  const short = [...steady.slice(0, 50), ...Array.from({ length: 4 }, (_, i) => ({ day: 1100 + i * 2, value: 1.0 }))];
  ok(baseline(short).state === 'steady', 'a drop of under 2 weeks is not yet a change');
  ok(baseline(drop.map((x) => ({ ...x, value: 3 - x.value }))).state === 'higher', 'the same change the other way is higher');
}

// ---------------------------------------------------------------- 12. because, model versions, the scoreboard
{
  const { explainRow } = require('../src/learn/explain') as typeof import('../src/learn/explain');
  const { compareVersions, pickModel } = require('../src/learn/select') as typeof import('../src/learn/select');
  const { scoreboard, answerOf, noteLog, readScoreboard } = require('../src/learn/score') as typeof import('../src/learn/score');

  // explain: finite-difference gradient x input, only upward credit, never the row's own nodes
  const w = loadPgw(makeModel({ seed: 61, heads: allHeads(8).specs }));
  const g = makeGraph({ nodes: 120, seed: 5 });
  const L = new GraphLearner(w, { rels: ['for', 'visit for', 'test for'], sharedKinds: ['doctor', 'visit'] });
  await L.refresh('e', { graph: g });
  const { x, H } = await L.vectorsOf('e');
  const person = x.nodes.findIndex((n) => n.kind === 'person');
  const spec = w.heads.find((h) => h.name === 'missing_labs')!;
  const facts = spec.facts!.map((_, i) => (i === 0 ? 0.45 : i === 1 ? 0 : 0.3));
  const c = explainRow(w, spec, { x, H, person, pool: poolOf(H, x.n, w.header.cfg.d) }, { node: person, facts }, 0);
  ok(c.facts.every((f) => f.w > 0) && c.nodes.every((n) => n.w > 0), 'because: only credit that pushed the score up');
  ok(!c.facts.some((f) => f.index === 1), 'because: a fact at 0 gets no credit');
  ok(!c.nodes.some((n) => n.i === person), 'because: the person is never their own reason');
  ok(c.nodes.length > 0 && c.nodes.length <= 5, `because: linked things ranked (${c.nodes.length})`);
  // the finite-difference gradient matches a direct nudge of one fact
  const one = (f: number[]) => readHead(spec, runHead(w, spec, { x, H, person, pool: poolOf(H, x.n, w.header.cfg.d) }, [{ node: person, facts: f, item: 0 }]))[0].values.p_logit ?? 0;
  const k = c.facts[0]?.index ?? 0;
  const f2 = [...facts];
  f2[k] += 1e-2;
  const slope = (one(f2) - one(facts)) / 1e-2;
  ok(!c.facts.length || near(c.facts[0].w, slope * facts[k], 2e-2 * Math.max(1, Math.abs(slope * facts[k]))), `because: fact credit = gradient x input (${c.facts[0]?.w.toFixed(4)} vs ${(slope * facts[k]).toFixed(4)})`);

  // versions and the model choice
  ok(compareVersions('50.10', '50.9') > 0 && compareVersions('50.0', '50.0-dev') > 0 && compareVersions('50.0-dev', '50.0-dev') === 0 && compareVersions('51', '50.9.9') > 0, 'model versions compare by number, a release beats a pre-release');
  const m1 = makeModel({ seed: 51, heads: allHeads(8).specs });
  const m2 = makeModel({ seed: 52, heads: allHeads(8).specs });
  const bad = m2.slice();
  bad[bad.length - 3] ^= 0xff;
  ok(pickModel([{ from: 'app', bytes: m1 }, { from: 'update', bytes: m2 }]).pick?.from === 'update', 'the newest valid model wins');
  const pb = pickModel([{ from: 'app', bytes: bad }, { from: 'last good', bytes: m1 }]);
  ok(pb.pick?.from === 'last good' && pb.rejected.some((r) => /checksum/.test(r.why)), 'a model whose checksum fails falls back to the last good one');
  ok(pickModel([{ from: 'app', bytes: m2 }, { from: 'last good', bytes: m1 }], { disabled: new Set([loadPgw(m2).id]) }).pick?.from === 'last good', 'a switched-off version is skipped');
  ok(pickModel([{ from: 'app', bytes: m1 }], { model: 'health-gnn' }).pick === null, 'only the expected model name runs');
  const nan = makeModel({ seed: 53, heads: allHeads(8).specs }, { link_bias: [NaN, 0, 0] });
  ok(pickModel([{ from: 'app', bytes: nan }]).pick === null, 'a model with a number that is not finite never runs');

  ok(pickModel([{ from: 'app', bytes: bad }]).pick === null, 'only a broken file and no last good one: no model, never a crash');

  // the scoreboard from the database: the log of shown / answered suggestions, plus decisions that name their source
  const sql = sqlOf();
  await putGraph(sql, 'p5', g);
  const LD = new GraphLearner(w, { sql, rels: APP_RELS, sharedKinds: SHARED });
  await LD.refresh('p5');
  const link = (await LD.suggest('p5', { heads: ['link'] }))[0];
  ok(link?.what === 'edge' && APP_RELS.includes(link.rel ?? ''), 'a link suggestion names its relationship');
  const id1 = LD.id;
  const row = (key: string, item: string, kind: 'shown' | 'yes' | 'no' | 'undo') => ({ model: id1, head: 'missing_labs', item, key, kind });
  await noteLog(sql, 'p5', [row('a', 'a1c', 'shown'), row('b', 'tsh', 'shown'), row('c', 'tsh', 'shown'), row('a', 'a1c', 'shown')]);
  ok((await sql.all("SELECT 1 FROM pg_learn_log WHERE scope = 'p5' AND kind = 'shown'")).length === 3, 'the same suggestion shown twice is one row');
  await noteLog(sql, 'p5', [row('a', 'a1c', 'yes')]);
  await noteLog(sql, 'p5', [row('b', 'tsh', 'no')]);
  await noteLog(sql, 'p5', [row('c', 'tsh', 'yes')]);
  await noteLog(sql, 'p5', [row('c', 'tsh', 'undo')]);
  const dec = createDecisions({ sql });
  const { id } = await dec.decide('p5', { kind: 'confirm', target: { edge: { a: link.a_key, rel: link.rel!, b: link.b_key! } } }, 'person', { model: id1, head: 'link', item: link.rel! });
  const kept = (await dec.list('p5')).find((x1) => x1.id === id)!;
  ok(kept.source?.model === id1 && kept.source.head === 'link' && kept.source.item === link.rel, 'the answer keeps the suggestion\'s model version (decisions payload)');
  await dec.decide('p5', { kind: 'reject', target: { edge: { a: 'x', rel: 'for', b: 'y' } } }, 'person', { model: id1, head: 'link', item: 'for' });
  const sb = await readScoreboard(sql, 'p5');
  const ml = sb.find((h) => h.head === 'missing_labs')!;
  ok(ml.shown === 3 && ml.accepted === 1 && ml.rejected === 1 && ml.undone === 1, `scoreboard per head from Yes / No / Undo (${ml.shown} shown, ${ml.accepted} yes, ${ml.rejected} no, ${ml.undone} undone)`);
  ok(ml.accuracy === 0.5 && ml.items.some((i) => i.item === 'a1c' && i.accepted === 1), 'accuracy = Yes / (Yes + No), and per item');
  const lk = sb.find((h) => h.head === 'link')!;
  ok(lk.accepted === 1 && lk.rejected === 1 && lk.accuracy === 0.5, 'graph decisions count in the scoreboard through their payload');
  ok((await readScoreboard(sql, 'someone-else')).length === 0, 'the scoreboard is per scope');
  // pure: odd counts Remove as Yes; undone decisions are not answers; the window is 90 days
  const now = Date.UTC(2026, 11, 1);
  const pay = (head: string) => JSON.stringify({ model: 'm@1', head, item: 'for' });
  const pure = scoreboard(
    [{ model: 'm@1', head: 'odd', item: 'for', key: 'k1', kind: 'shown', at: now - 1000 }, { model: 'm@1', head: 'odd', item: 'for', key: 'k0', kind: 'shown', at: now - 200 * 86_400_000 }],
    [{ kind: 'edge_remove', payload: pay('odd'), made_at: now - 1000, undone_at: null }, { kind: 'confirm', payload: pay('odd'), made_at: now - 1000, undone_at: null }, { kind: 'edge_remove', payload: pay('odd'), made_at: now - 1000, undone_at: now }, { kind: 'edge_add', payload: null, made_at: now, undone_at: null }],
    { now },
  );
  ok(pure.length === 1 && pure[0].shown === 1 && pure[0].accepted === 1 && pure[0].rejected === 1 && pure[0].undone === 1, 'scoreboard (pure): odd Remove = Yes, Keep = No, undone not an answer, 90-day window');
  ok(answerOf('link', 'edge_add') === 'yes' && answerOf('same', 'merge') === 'yes' && answerOf('link', 'reject') === 'no' && answerOf('odd', 'confirm') === 'no', 'answers map to Yes / No by head');
}

// ---------------------------------------------------------------- 13. v2 inputs (codes, time on links, answers, none)
{
  const F = require('../src/learn/features') as typeof import('../src/learn/features');
  const { readGraph } = require('../src/learn/read') as typeof import('../src/learn/read');
  const { NEG, NONE_FEATS, CODE_SYSTEMS } = require('./learn/fixture') as typeof import('./learn/fixture');
  // the trainer's data.py values (h32, hash_bucket, edge_time), computed there
  const H32: [string, number, number][] = [['a', 3826002220, 2771], ['loinc:4548-4', 3398474004, 745], ['rxnorm:860975', 629745944, 465], ['npi:1234567890', 213363957, 2173], ['loinc:é中', 3474491928, 3184]];
  ok(F.fnv1a32('') === 2166136261 && H32.every(([k, h, b]) => F.fnv1a32(k) === h && F.hashBucket(k) === b), 'code hash: FNV-1a over UTF-16 code units and its bucket match the trainer');
  const nd = (p: Partial<LNodeT>): LNodeT => ({ id: 'x', layer: 'record', kind: 'medicine', key: 'k', name: 'n', code_system: null, code: null, first_on: null, last_on: null, ended: null, sensitive: false, suggested: false, props: null, ...p });
  ok(F.hashKey(nd({ code_system: ' x ', code: '1' }), nd({ code_system: ' RxNorm ', code: ' 860975 ' }), CODE_SYSTEMS) === 'rxnorm:860975' && F.hashKey(nd({ code_system: 'name', code: 'Metformin' }), null, CODE_SYSTEMS) === null, 'code hash key: own standard code, else the thing\'s; "name" gives none');
  const today = F.dayNum('2026-12-15')!;
  const n1 = nd({ first_on: '2024-03-05' });
  const n2 = nd({ id: 'y', first_on: '2023', last_on: '2024-01' });
  const n3 = nd({ id: 'z' });
  const e = (valid_from: string | null) => ({ id: 'e', a: 'x', rel: 'for', b: 'y', origin: 'record:x', sensitive: false, valid_from });
  const TT: [number[], number[]][] = [
    [F.edgeTime(n1, n2, e('2024-02-01'), today), [1, 0.39318256327243256, -1, 1, 0.6955592608396297]],
    [F.edgeTime(n1, n2, e(null), today), [1, 0.39318256327243256, -1, 0, 0.6923628628138427]],
    [F.edgeTime(n1, n3, e(null), today), [0, 0, 0, 0, 0.6923628628138427]],
    [F.edgeTime(n3, n3, e(null), today), [0, 0, 0, 0, 0]],
  ];
  ok(TT.every(([a, b]) => a.every((v, i) => near(v, b[i], 1e-6))), 'time on links: the 5 numbers match the trainer\'s edge_time');

  // a v2 file: stamp, none facts, answers, and (when on) codes and time
  const base = makeModel({ seed: 71, v2: {} });
  const wA = loadPgw(base);
  ok(wA.id === 'fixture-gnn@t71' && typeof wA.header.model === 'object', 'v2 model stamp: the learner id reads model.name');
  const g = makeGraph({ nodes: 90, seed: 13 });
  const person = g.nodes.find((n) => n.kind === 'person')!;
  person.props = { none: ['allergies'] };
  const lt = g.nodes.find((n) => n.kind === 'lab_test')!;
  const recs = g.nodes.filter((n) => n.layer === 'record' && n.kind === 'condition');
  const gNeg = { ...g, edges: [...g.edges, { id: 'neg:1', a: recs[0].id, rel: 'rejected_same', b: recs[1].id, origin: 'decision:person', sensitive: false }] };
  const xA = buildInput(g, wA.header);
  const xN = buildInput(gNeg, wA.header);
  const pi = xA.idx.get(person.id)!;
  const fi = (name: string) => wA.header.features.node.indexOf(name);
  ok(xA.nFeat === FEAT_COUNT + 3 && xA.feat[pi * xA.nFeat + fi('none:allergies')] === 1 && xA.feat[pi * xA.nFeat + fi('none:medicines')] === 0, 'none facts: the person said no allergies');
  ok([...Array(xA.n).keys()].every((i) => i === pi || NONE_FEATS.every((f) => xA.feat[i * xA.nFeat + fi(f)] === 0)), 'none facts: 0 on every other node');
  ok(xN.src.length === xA.src.length + 1 && [...xA.feat].every((v, i) => v === xN.feat[i]), 'an answer is a message edge, not counted in the degree features');
  ok([...xN.adj[xN.idx.get(recs[0].id)!]].length === [...xA.adj[xA.idx.get(recs[0].id)!]].length, 'an answer adds no adjacency (no candidate or pair-fact change)');
  const hA = await encode(xA, wA);
  const hN = await encode(xN, wA);
  ok(hA.some((v, i) => Math.abs(v - hN[i]) > 1e-6), 'an answer edge changes the vectors (the model hears the No)');
  const wOld = loadPgw(makeModel({ seed: 71 }));
  ok(buildInput(gNeg, wOld.header).src.length === buildInput(g, wOld.header).src.length, 'an older model never sees answer edges');

  // codes and time: with their tensors at zero the result is the same as without them
  const tens = (w: typeof wA) => [...w.t].map(([name, t]) => ({ name, shape: t.shape, data: t.data }));
  const d = wA.header.cfg.d;
  const withV2 = (o: { code?: 'zero' | 'rand'; time?: 'zero' | 'rand' }) => {
    const r = (n: number, seed: number) => Float32Array.from({ length: n }, (_, i) => Math.sin(i * 12.9898 + seed) * 0.3);
    const hdr = header({ seed: 71, v2: { code_hash: !!o.code, edge_time: !!o.time } });
    const out = tens(wA).map((t) => {
      if (t.name !== 'inp.weight' || !o.code) return t;
      const [rows, cols] = t.shape;
      const data = new Float32Array(rows * (cols + 16));
      for (let j = 0; j < rows; j++) {
        data.set(t.data.subarray(j * cols, j * cols + 16), j * (cols + 16));
        data.set(r(16, j), j * (cols + 16) + 16);
        data.set(t.data.subarray(j * cols + 16, (j + 1) * cols), j * (cols + 16) + 32);
      }
      return { name: t.name, shape: [rows, cols + 16], data };
    });
    if (o.code) out.push({ name: 'code.weight', shape: [4096, 16], data: o.code === 'zero' ? new Float32Array(4096 * 16) : r(4096 * 16, 5) });
    if (o.time)
      for (let l = 0; l < wA.header.cfg.layers; l++) {
        out.push({ name: `layers.${l}.time.weight`, shape: [d, 5], data: o.time === 'zero' ? new Float32Array(d * 5) : r(d * 5, l + 1) });
        out.push({ name: `layers.${l}.time.bias`, shape: [d], data: o.time === 'zero' ? new Float32Array(d) : r(d, l + 9) });
      }
    return loadPgw(writePgw(hdr, out));
  };
  const gc = { ...gNeg, nodes: gNeg.nodes.map((n) => (n.id === lt.id ? { ...n, code_system: 'loinc', code: '4548-4' } : n)) };
  const w0 = withV2({ code: 'zero', time: 'zero' });
  const x0 = buildInput(gc, w0.header);
  ok(!!x0.hk && !!x0.tf && x0.tf.length === x0.src.length * 5 && x0.hk[x0.idx.get(lt.id)!] === 745, 'v2 input: a code bucket per node and 5 time numbers per edge');
  const ref = await encode(buildInput(gc, wA.header), wA);
  const h0 = await encode(x0, w0);
  ok(ref.every((v, i) => near(v, h0[i], 1e-5)), 'codes and time at zero weight: the same vectors as a model without them');
  const wt = withV2({ time: 'rand' });
  const xt = buildInput(gc, wt.header);
  const ht = await encode(xt, wt);
  ok(ht.some((v, i) => Math.abs(v - ref[i]) > 1e-4), 'time on links changes the vectors');
  // after a change only what it reaches is computed, and the numbers are a full pass's (40 edits in a row, so a
  // small difference would pile up and show)
  const { encodeAll, updateEncode, lastLayer } = require('../src/learn/gnn') as typeof import('../src/learn/gnn');
  const { rng } = require('./learn/synth') as typeof import('./learn/synth');
  const trained = findAllParity(process.env).map((f) => loadPgw((require('node:fs') as { readFileSync(p: string): Uint8Array }).readFileSync(f.pgw)));
  for (const [label, w, start, vecs] of [
    ['codes and time', withV2({ code: 'rand', time: 'rand' }), gc, false],
    ['no v2', wOld, g, false],
    ['name vectors, odd size', loadPgw(makeModel({ seed: 5, d: 21 })), g, true],
    ...trained.map((t) => ['trained export', t, makeGraph({ nodes: 400, seed: 21 }), false] as const),
  ] as [string, typeof wA, typeof g, boolean][]) {
    const r = rng(99);
    const any = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
    let cur = start;
    const VD = w.header.vocab.vec_dim ?? 256;
    const vectors = vecs ? new Map(cur.nodes.map((n, i) => [n.id, Float32Array.from({ length: VD }, (_, k) => Math.sin(i * 3.1 + k))])) : null;
    let st = await encodeAll(buildInput(cur, w.header, { vectors }), w);
    let worst = 0;
    let fewer = true;
    for (let step = 0; step < 40; step++) {
      const nodes = [...cur.nodes];
      let edges = [...cur.edges];
      const me1 = nodes.find((n) => n.kind === 'person')!;
      const kind = step % 8;
      const k = Math.floor(r() * nodes.length);
      if (kind === 0) nodes[k] = { ...nodes[k], first_on: '2019-03-04', last_on: '2025-01-02' };
      else if (kind === 1) {
        const add = { ...any(nodes.filter((n) => n.layer === 'record')), id: `add${step}`, key: `add:${step}` };
        nodes.splice(Math.floor(r() * nodes.length), 0, add); // in the middle: every row number after it moves
        edges.push({ id: `ae${step}`, a: me1.id, rel: 'mentions', b: add.id, origin: 'rule:x', sensitive: false }, { id: `af${step}`, a: add.id, rel: 'is', b: any(nodes.filter((n) => n.layer === 'thing')).id, origin: 'rule:is', sensitive: false });
        vectors?.set(add.id, Float32Array.from({ length: VD }, (_, q) => Math.cos(step + q)));
      } else if (kind === 2) {
        const gone = any(nodes.filter((n) => n.layer === 'record')).id;
        nodes.splice(nodes.findIndex((n) => n.id === gone), 1);
        edges = edges.filter((e1) => e1.a !== gone && e1.b !== gone);
      } else if (kind === 3) edges.splice(Math.floor(r() * edges.length), 1);
      else if (kind === 4) edges.push({ id: `x${step}`, a: any(nodes).id, rel: any(RELS), b: any(nodes).id, origin: 'record:x', sensitive: false, valid_from: '2022-01-01' });
      else if (kind === 5) edges.reverse();
      else if (kind === 6) nodes[k] = { ...nodes[k], code_system: 'loinc', code: `${step}-1`, ended: '2024-02-02' };
      else edges = edges.map((e1, q) => (q % 9 === 0 ? { ...e1, valid_from: '2021-05-06' } : e1));
      cur = { ...cur, nodes, edges };
      const x1 = buildInput(cur, w.header, { vectors });
      const before = lastLayer(st).slice();
      const u = await updateEncode(st, x1, w, { tick: async () => {}, sliceMs: 0 });
      if (lastLayer(st).some((v, q) => v !== before[q])) fewer = false; // the old vectors must stay as they were
      st = u.state;
      const all = await encode(x1, w);
      lastLayer(st).forEach((v, q) => (worst = Math.max(worst, Math.abs(v - all[q]))));
    }
    ok(worst < 1e-5, `40 changes in a row equal a full pass (${label}): worst ${worst.toExponential(1)} < 1e-5`);
    ok(fewer, `an update leaves the old vectors alone (${label})`);
    ok((await updateEncode(st, st.x, w)).rows.length === 0, `no change, nothing computed (${label})`);
  }
  const wc = withV2({ code: 'rand' });
  const hc = await encode(buildInput(gc, wc.header), wc);
  const li = x0.idx.get(lt.id)!;
  ok(Math.max(...[...Array(d).keys()].map((k) => Math.abs(hc[li * d + k] - ref[li * d + k]))) > 1e-4, 'a standard code changes its node\'s vector');
  // learners, suggestions and heads run on a v2 file
  const Lv = new GraphLearner(withV2({ code: 'rand', time: 'rand' }), { rels: ['for', 'visit for', 'test for'], sharedKinds: ['doctor', 'visit'] });
  await Lv.refresh('v2', { graph: gc });
  ok(Array.isArray(await Lv.suggest('v2', { limit: 5 })), 'a v2 model suggests');

  // on the phone: a No / Different answer becomes a typed edge when the graph is read
  const sql = sqlOf();
  await putGraph(sql, 'p6', g);
  const dec = createDecisions({ sql });
  const [ra, rb] = g.nodes.filter((n) => n.layer === 'record' && n.kind === 'medicine');
  const [ca] = g.nodes.filter((n) => n.layer === 'record' && n.kind === 'condition');
  await dec.decide('p6', { kind: 'reject', target: { edge: { a: ra.key, rel: 'same as', b: rb.key } } });
  const { id: undoMe } = await dec.decide('p6', { kind: 'reject', target: { edge: { a: ra.key, rel: 'for', b: ca.key } } });
  let rg = await readGraph(sql, 'p6');
  ok(rg.edges.some((x) => x.rel === 'rejected_same' && x.a === ra.id && x.b === rb.id) && rg.edges.some((x) => x.rel === 'rejected_link' && x.b === ca.id), 'reading the graph turns rejects into rejected_same / rejected_link edges');
  await dec.undo(undoMe);
  rg = await readGraph(sql, 'p6');
  ok(!rg.edges.some((x) => x.rel === 'rejected_link'), 'an undone answer is not an edge');
  ok(NEG.every((r) => wA.header.vocab.neg_rels!.includes(r)), 'the v2 header lists the answer rels');
}

// ---------------------------------------------------------------- 14. passes in the background, never behind a wait
{
  const sql = sqlOf();
  const g = makeGraph({ nodes: 90, seed: 13 });
  await putGraph(sql, 'bg', g);
  // readers keep the last finished vectors until a pass ends, then see the change
  const bg = new GraphLearner(loadPgw(makeModel({ seed: 71 })), { sql, tick: () => new Promise<void>((r) => setTimeout(r, 0)), sliceMs: 0 });
  await bg.refresh('bg');
  const before = await bg.vectorsOf('bg');
  const rec = g.nodes.find((n) => n.layer === 'record')!;
  await sql.run('UPDATE pg_nodes SET first_on = ?, h = ? WHERE scope = ? AND id = ?', '2019-01-01', 'moved', 'bg', rec.id);
  let done = false;
  const running = bg.refresh('bg').then(() => void (done = true));
  ok((await bg.vectorsOf('bg')).H === before.H && !done, 'until a pass ends, readers get the last finished vectors');
  await running;
  const after = await bg.vectorsOf('bg');
  const i = after.x.idx.get(rec.id)!;
  ok(after.H.slice(i * 8, i * 8 + 8).some((v, k) => v !== before.H[i * 8 + k]), 'a graph change reaches the model after the next pass');
  // slices: the thread is given back during every pass, and slicing changes nothing
  let ticks = 0;
  const sliced = new GraphLearner(loadPgw(makeModel({ seed: 71 })), { tick: async () => void ticks++, sliceMs: 0 });
  const whole = new GraphLearner(loadPgw(makeModel({ seed: 71 })));
  await sliced.refresh('s', { graph: g });
  await whole.refresh('s', { graph: g });
  const a = (await sliced.vectorsOf('s')).H;
  const b = (await whole.vectorsOf('s')).H;
  ok(ticks > 20 && a.every((v, k) => v === b[k]), `a sliced pass gives the same numbers (${ticks} pauses)`);
  // vectors saved later never bring back a removed scope
  const held: (() => Promise<void>)[] = [];
  const late = new GraphLearner(loadPgw(makeModel({ seed: 71 })), { sql, saveLater: (f) => void held.push(f) });
  const rows = async () => (await sql.all('SELECT 1 FROM pg_learn_vec WHERE scope = ? AND learner = ?', 'late', late.id)).length;
  await putGraph(sql, 'late', g);
  await late.refresh('late');
  ok((await rows()) === 0, 'a pass does not wait for the save');
  await held[0]();
  ok((await rows()) > 0, 'the save runs later');
  await sql.run('DELETE FROM pg_learn_vec WHERE scope = ?', 'late');
  await sql.run('DELETE FROM pg_nodes WHERE scope = ?', 'late');
  await held[0]();
  ok((await rows()) === 0, 'a removed scope is not saved again');
}

// ---------------------------------------------------------------- 11. parity with PyTorch
{
  const found = findAllParity(process.env);
  if (!found.length) console.log('SKIP parity: no exported .pgw + .ref.json found (set PG_LEARN_PARITY=<run dir> after training/health-gnn/train/export.py)');
  for (const f of found) {
    const r = await parity(f.pgw, f.ref);
    const worst = Math.max(...Object.values(r.worst));
    console.log(`parity: ${r.people} reference people from ${f.pgw}`, JSON.stringify(Object.fromEntries(Object.entries(r.worst).map(([k, v]) => [k, Number(v.toExponential(2))]))));
    ok(worst < r.tolerance, `parity with PyTorch: max abs diff ${worst.toExponential(2)} < ${r.tolerance}`);
    if (!r.heads.length) console.log('SKIP parity of declared heads: the reference file has no outputs.heads yet');
    else {
      ok(r.heads.length === w14(f.pgw), `parity covers every declared head (${r.heads.length})`);
      ok(Object.keys(r.worst).some((k) => k.startsWith('item-row:')), 'parity checks rows that keep their own item');
    }
  }
}

console.log(`learn: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
