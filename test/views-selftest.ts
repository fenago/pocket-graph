/** The parts of views/ that need no phone: layouts, labels and reading the picture. Run: bun test/views-selftest.ts */
import { bunSql } from '../adapters/bun-sqlite';
import { plugin, rows, schema } from '../examples/garden-plugin';
import { createGraphQuery, defineSchema, graphStore, syncGraph } from '../src';
import { placeLabels } from '../views/labels';
import { groups3dLayout, layered3dLayout, layeredLayout, web3dLayout, type XYZ } from '../views/layout';
import { loadPicture } from '../views/picture';

let pass = 0;
let fail = 0;
const ok = (c: boolean, m: string) => (c ? pass++ : (fail++, console.log(`✗ ${m}`)));

const ids = Array.from({ length: 40 }, (_, i) => `n${i}`);
const links = ids.slice(1).map((a, i) => ({ a, b: ids[Math.floor(i / 3)] }));
const inBall = (m: Map<string, XYZ>, r: number) => [...m.values()].every((p) => Number.isFinite(p.x + p.y + p.z) && Math.hypot(p.x, p.y, p.z) <= r + 1e-9);
const web = web3dLayout(ids, links);
ok(web.size === 40 && inBall(web, 1.1), 'web: every dot placed, inside the ball');
ok(JSON.stringify([...web]) === JSON.stringify([...web3dLayout([...ids].reverse(), links)]), 'web: the same graph gives the same picture in any order');
const dist = (a: string, b: string) => Math.hypot(web.get(a)!.x - web.get(b)!.x, web.get(a)!.y - web.get(b)!.y, web.get(a)!.z - web.get(b)!.z);
const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;
ok(mean(links.map((l) => dist(l.a, l.b))) < 0.7 * mean(ids.flatMap((a, i) => ids.slice(i + 1).map((b) => dist(a, b)))), 'web: linked dots sit closer than the rest');
const lay = layeredLayout(ids, links);
ok(links.every((l) => lay.layer.get(l.a)! > lay.layer.get(l.b)!), 'layers: what a thing builds on comes first');
ok(inBall(layered3dLayout(lay.pos, ''), 1), 'layers: inside the ball');
const g = groups3dLayout('', ids.map((r, i) => ({ ref: r, group: `g${i % 4}` })), ['g0', 'g1', 'g2', 'g3']);
ok(ids.every((i) => g.has(i)) && inBall(g, 1), 'groups: every dot placed, inside the ball');
ok(web3dLayout([], []).size === 0 && web3dLayout(['a'], []).get('a')!.x === 0, 'an empty graph and a single dot work');
const boxes = [...placeLabels(ids.slice(0, 12).map((r, i) => ({ ref: r, x: 40 + (i % 4) * 30, y: 60 + Math.floor(i / 4) * 12, r: 8, text: `Thing number ${i}`, prio: 3 })), { w: 300, h: 300 }).values()];
ok(boxes.every((a, i) => boxes.slice(i + 1).every((b) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y)), 'names never cover each other');

const sql = bunSql();
await syncGraph(graphStore(sql), plugin, rows, 'me', { schema: defineSchema(schema) });
const q = createGraphQuery(sql);
const ask = { scope: 'me', audience: 'device' } as const;
const pic = await loadPicture(q, ask, { faint: ['mentioned with'] });
ok(pic.dots.length === 5 && pic.hidden === 0, `picture: 3 plants and 2 beds (got ${pic.dots.length})`);
ok(pic.lines.filter((l) => l.rel === 'grows in').length === 3, 'picture: 3 "grows in" links');
ok(pic.lines.every((l) => pic.dots.some((d) => d.id === l.a) && pic.dots.some((d) => d.id === l.b)), 'picture: both ends of every link are drawn');
const small = await loadPicture(q, ask, { limit: 2 });
ok(small.dots.length === 2 && small.hidden === 3, 'picture: says how many did not fit');
console.log(`views: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
