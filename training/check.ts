/**
 * Step 3: does the phone's code give the same answers as PyTorch? Run: bun training/check.ts
 * Then it makes suggestions for one new garden, the way an app would.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createLearner, encode, linkLogits, loadPgw, sameLogits, sigmoid, type ModelInput } from '../src/learn';
import { LINK, makeSample } from './example';

const at = (p: string) => new URL(p, import.meta.url);
if (!existsSync(at('out/model.pgw'))) {
  console.error('No model yet. Run: python training/train.py');
  process.exit(1);
}
const w = loadPgw(readFileSync(at('out/model.pgw')));
const ref = JSON.parse(readFileSync(at('out/model.ref.json'), 'utf8')) as { link: number[]; same: number[] };
type Pair = { a: number; b: number; r: number; f: number[] };
type Graph = { n: number; kind: number[]; feat: number[]; src: number[]; dst: number[]; rel: number[]; link: Pair[]; same: Pair[] };
const test = (JSON.parse(readFileSync(at('data/data.json'), 'utf8')) as { test: Graph[] }).test;
let worst = 0;
let i = 0;
let j = 0;
for (const g of test) {
  const x = { n: g.n, kind: Int32Array.from(g.kind), feat: Float32Array.from(g.feat), nFeat: g.feat.length / g.n, src: Int32Array.from(g.src), dst: Int32Array.from(g.dst), rel: Int32Array.from(g.rel), vec: null, vecDim: 8, embedder: 0, hk: null, tf: null } as unknown as ModelInput;
  const H = await encode(x, w);
  const facts = (ps: Pair[]) => ps.map((p) => ({ ...p, facts: p.f }));
  for (const v of linkLogits(w, H, facts(g.link))) worst = Math.max(worst, Math.abs(sigmoid(v) - ref.link[i++]));
  for (const v of g.same.length ? sameLogits(w, H, facts(g.same)) : []) worst = Math.max(worst, Math.abs(sigmoid(v) - ref.same[j++]));
}
const ok = i === ref.link.length && j === ref.same.length && i + j > 0 && worst < 1e-3;
console.log(`${ok ? '✓' : '✗'} ${i + j} answers on ${test.length} test graphs: the phone's code and PyTorch differ by at most ${worst.toExponential(1)} (limit 1e-3)`);

let seed = 7;
const s = makeSample(() => ((seed = (seed * 48271) % 2147483647) / 2147483647));
const learner = createLearner(w, { rels: [LINK] });
await learner.refresh('me', { graph: s.graph });
const name = new Map(s.graph.nodes.map((n) => [n.id, `${n.name}${n.first_on ? ` (${n.first_on})` : ''}`]));
console.log('\nSuggestions for a garden it has never seen:');
for (const g of await learner.suggest('me', { limit: 8 })) {
  const right = g.what === 'edge' ? s.links.has(`${g.a_id}|${g.b_id}`) : s.same.has([g.a_id, g.b_id!].sort().join('|'));
  console.log(`  ${Math.round(g.score * 100)}%  ${name.get(g.a_id)} ${g.rel ?? 'is the same as'} ${name.get(g.b_id!)}   ${right ? 'right' : 'wrong'}`);
}
process.exit(ok ? 0 : 1);
