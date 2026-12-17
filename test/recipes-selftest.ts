/**
 * Recipes (src/query/recipes.ts, docs/recipes.md): the fixed questions a graph answers by itself. SYNTHETIC DATA ONLY.
 * Run: bun test/recipes-selftest.ts
 */
import { createGraphQuery } from '../src/query';
import { between, inOrder, loadWeb, onTop, rank, under, webOf, type WebLink } from '../src/query/recipes';
import { gardenDb, gardenRows } from './garden';

declare const process: { exit(code: number): never };
let pass = 0;
const fails: string[] = [];
const ok = (c: unknown, m: string) => (c ? pass++ : fails.push(m));
const eq = (x: unknown, y: unknown, m: string) => ok(JSON.stringify(x) === JSON.stringify(y), `${m}: got ${JSON.stringify(x)}`);
const L = (a: string, b: string, trust = 1, rel = 'needs'): WebLink => ({ id: `${a}-${rel}-${b}`, a, rel, b, trust, suggested: trust < 1 });

// Bread needs dough; dough needs flour and yeast; yeast needs sugar. Cake needs flour. Jam is like cake.
const web = webOf([L('bread', 'dough'), L('dough', 'flour'), L('dough', 'yeast'), L('yeast', 'sugar'), L('cake', 'flour'), L('jam', 'cake', 1, 'like')]);

// ---- between
const p = between(web, ['bread'], ['cake']);
eq(p.found === 'path' && p.points, ['bread', 'dough', 'flour', 'cake'], 'a path goes through links in either direction');
eq(between(web, ['bread'], ['cake'], { maxHops: 2 }).found, 'none', 'no path within the hops is "none"');
eq(between(web, ['bread'], ['nowhere']).found, 'none', 'a thing without links has no path');
eq(between(web, ['bread'], ['cake'], { avoid: new Set(['flour']) }).found, 'none', 'a hub can be ruled out');
ok(between(web, ['cake'], ['cake']).found === 'path', 'a thing is connected to itself');
const sure = webOf([L('a', 'b', 0.2), L('a', 'm'), L('m', 'b')]);
const q = between(sure, ['a'], ['b']);
eq(q.found === 'path' && q.points, ['a', 'm', 'b'], 'two sure links beat one doubtful link');
const short = between(sure, ['a'], ['b'], { maxHops: 1 });
eq(short.found === 'path' && short.points, ['a', 'b'], 'the doubtful one is used when nothing else fits');

// ---- under, onTop
eq(under(web, ['bread'], 'needs').map((x) => `${x.id}${x.hops}`), ['dough1', 'flour2', 'yeast2', 'sugar3'], 'under: everything, nearest first');
eq(under(web, ['bread'], 'needs', 1).map((x) => x.id), ['dough'], 'under: only as deep as asked');
eq(onTop(web, ['flour'], 'needs').map((x) => x.id), ['cake', 'dough', 'bread'], 'onTop: the other way');
eq(under(web, ['jam'], 'needs'), [], 'under: other relations are not followed');
eq(under(webOf([L('a', 'b'), L('b', 'a')]), ['a'], 'needs').map((x) => x.id), ['b'], 'a circle ends');

// ---- inOrder
const o = inOrder(web, ['bread', 'sugar', 'flour', 'cake'], 'needs');
ok(o.order.indexOf('sugar') < o.order.indexOf('bread') && o.order.indexOf('flour') < o.order.indexOf('cake'), 'inOrder: needs come first, also through a step left out');
eq(o.layers[0], ['flour', 'sugar'], 'inOrder: the first layer needs nothing');
eq([...o.order].sort(), ['bread', 'cake', 'flour', 'sugar'], 'inOrder: exactly the ones asked for');
const loop = inOrder(webOf([L('a', 'b'), L('b', 'c'), L('c', 'a', 0.5), L('d', 'a', 0.1)]), ['a', 'b', 'c', 'd'], 'needs');
eq(loop.aside.map((x) => x.id), ['c-needs-a'], 'inOrder: a circle is opened at its least trusted link, and only there');
eq(loop.order, ['c', 'b', 'a', 'd'], 'inOrder: nobody in a circle is dropped');
eq(inOrder(webOf([]), ['x', 'y', 'z'], 'needs', (id) => ({ x: 3, y: 1, z: 2 })[id]!).order, ['y', 'z', 'x'], 'inOrder: ties by date');

// ---- rank
const r = rank(web, new Map([['bread', 1]]));
ok(r.get('dough')! > r.get('flour')! && r.get('flour')! > (r.get('cake') ?? 0), 'rank: nearer matters more');
ok(Math.abs([...r.values()].reduce((x, y) => x + y, 0) - 1) < 1e-9, 'rank: nothing leaks away');
ok(!rank(web, new Map()).size, 'rank: no seeds, no answer');
const two = rank(web, new Map([['bread', 1], ['cake', 1]]));
ok(two.get('flour')! > two.get('yeast')!, 'rank: what two seeds share comes up');

// ---- from the database
const db = await gardenDb(gardenRows(), ['una', 'bram']);
const ask = { scope: 'una', audience: 'device' } as const;
const rels = (await db.all<{ rel: string }>('SELECT DISTINCT rel FROM pg_edges')).map((x) => x.rel);
const all = await loadWeb(db, { rels }, ask);
const g = createGraphQuery(db);
let checked = 0;
for (const n of await g.nodes({ layer: 'thing', state: ['current'] }, ask)) {
  const mine = [...(all.out.get(n.id) ?? []), ...(all.in.get(n.id) ?? [])].map((l) => l.id).sort();
  const theirs = [...new Set((await g.neighbors(n.id, { dir: 'both', ended: 'exclude' }, ask)).filter((s) => s.node.state !== 'past').map((s) => s.edge.id))].sort();
  eq(mine, theirs, `loadWeb agrees with neighbors (${n.name})`);
  checked += mine.length;
}
ok(checked > 10, 'loadWeb: links were compared');
const cloud = await loadWeb(db, { rels }, { scope: 'una', audience: 'cloud' });
const hidden = new Set((await db.all<{ id: string }>('SELECT id FROM pg_nodes WHERE sensitive = 1')).map((x) => x.id));
ok(hidden.size > 0 && ![...cloud.out.values()].flat().some((l) => hidden.has(l.a) || hidden.has(l.b)), 'loadWeb: a cloud reader gets nothing private');
ok(![...(await loadWeb(db, { rels }, { scope: 'bram', audience: 'device' })).out.keys()].some((id) => all.out.has(id)), 'loadWeb: another scope is another web');

// ---- speed: 5,000 points, 20,000 links
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const many = webOf(Array.from({ length: 20000 }, (_, i) => { const b = Math.floor(rnd() * 4999); return { ...L(`n${b + 1 + Math.floor(rnd() * (4999 - b))}`, `n${b}`), id: `e${i}` }; }));
const time = (f: () => unknown) => { const t = performance.now(); f(); return performance.now() - t; };
const ms = { between: time(() => between(many, ['n4000'], ['n10'])), under: time(() => under(many, ['n4000'], 'needs', 3)), rank: time(() => rank(many, new Map([['n4000', 1]]))) };
ok(ms.between < 1500 && ms.under < 100 && ms.rank < 1500, `fast enough on a big graph: ${JSON.stringify(ms)}`);

console.log(fails.length ? `RECIPES: ${fails.length} FAILED\n${fails.map((f) => `  - ${f}`).join('\n')}` : `recipes: ${pass} checks passed (${Object.entries(ms).map(([k, v]) => `${k} ${v.toFixed(1)} ms`).join(', ')})`);
process.exit(fails.length ? 1 : 0);
