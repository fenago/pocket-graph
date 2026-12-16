/**
 * Step 1: made-up graphs to training data. Run: bun training/make-data.ts [how many, default 2000]
 *
 * The numbers the model sees are made by the same code the phone runs (buildInput, linkCandidates, linkFacts), so
 * training and the phone can't disagree. Whole graphs go to train, check or test, never split between them.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { buildInput, linkCandidates, linkFacts, sameCandidates, sameFacts, type Weights } from '../src/learn';
import { header, linkRule, makeSample, pair } from './example';

const N = Number(process.argv[2] ?? 2000);
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const w = { header } as unknown as Weights; // only the vocabulary is read here
const shared = new Set(header.vocab.shared_kinds);
const out: Record<'train' | 'check' | 'test', unknown[]> = { train: [], check: [], test: [] };
const count = { link: 0, linkYes: 0, linkMissed: 0, same: 0, sameYes: 0, sameMissed: 0 };

for (let i = 0; i < N; i++) {
  const s = makeSample(seeded(1000 + i));
  const x = buildInput(s.graph, header as never);
  const link = (await linkCandidates(w, x, () => undefined)).map((c) => ({ a: c.a, b: c.b, r: c.r, f: linkFacts(x, c.a, c.b, shared), rule: linkRule(x.nodes[c.a], x.nodes[c.b]), y: s.links.has(`${x.ids[c.a]}|${x.ids[c.b]}`) ? 1 : 0 }));
  const same = sameCandidates(w, x).map((c) => {
    const f = sameFacts(x, c.a, c.b);
    return { a: c.a, b: c.b, r: 0, f, rule: f[1], y: s.same.has(pair(x.ids[c.a], x.ids[c.b])) ? 1 : 0 };
  });
  const yes = (l: { y: number }[]) => l.reduce((n, p) => n + p.y, 0);
  count.link += link.length;
  count.linkYes += yes(link);
  count.linkMissed += s.links.size - yes(link);
  count.same += same.length;
  count.sameYes += yes(same);
  count.sameMissed += s.same.size - yes(same);
  const split = i % 10 === 8 ? 'check' : i % 10 === 9 ? 'test' : 'train';
  out[split].push({ n: x.n, kind: [...x.kind], feat: [...x.feat], src: [...x.src], dst: [...x.dst], rel: [...x.rel], link, same });
}
const dir = new URL('./data/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('data.json', dir), JSON.stringify({ header, ...out }));
console.log(`${N} graphs: ${out.train.length} to train, ${out.check.length} to check, ${out.test.length} for the final test.`);
console.log(`Links: ${count.link} pairs to judge, ${count.linkYes} true (${count.linkMissed} true ones the candidate rules never offered).`);
console.log(`Same thing: ${count.same} pairs to judge, ${count.sameYes} true (${count.sameMissed} never offered).`);
