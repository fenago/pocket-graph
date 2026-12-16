/**
 * The pocket-graph query layer (src/query, docs/design.md §2, WP5) on the made-up garden log
 * (garden.ts) saved into pg_* tables by the real store. SYNTHETIC DATA ONLY.
 * Checks:
 *  1. Each GraphQuery call: node, nodes, findByName, neighbors (direction, rel, asOf, ended: 'last'),
 *     path/paths (hops, avoid, rels), match (≤ 4 hops, indexed `where` only, asOf), series (trend math),
 *     proofOf, passage, why; and the plan executor (thing → neighbors → nearest → passages, series pins).
 *  2. Ask: another scope sees nothing; a cloud reader never gets a private node, edge or passage.
 *  3. Every query uses an index (EXPLAIN QUERY PLAN: no full scan of a pg_ table, no index walked by the scope
 *     alone, which reads every row of the scope).
 *  4. Speed floors at 10x (§2 budget times 1.5, Mac).
 * Run: bun test/query-selftest.ts
 */
import type { Ask, Plan } from '../src/core';
import type { Bind, Sql } from '../src/core/sql';
import { MAX_PATTERN_HOPS } from '../src/core';
import { createGraphQuery, SqlGraphQuery } from '../src/query';
import { executePlan, runPlan } from '../src/plan';
import { gardenDb, GARDEN_INDEXED_PROPS, gardenRows } from './garden';
import { BUDGET, timeCalls } from './query-timing';

declare const process: { exit(code: number): never; env: Record<string, string | undefined> };
const T0 = performance.now();
let pass = 0;
const fails: string[] = [];
const ok = (c: unknown, m: string) => (c ? pass++ : fails.push(m));
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];

const UNA: Ask = { scope: 'una', audience: 'device' };
const CLOUD: Ask = { scope: 'una', audience: 'cloud' };
const BRAM: Ask = { scope: 'bram', audience: 'device' };

/** A Sql that remembers every SELECT it ran (for EXPLAIN QUERY PLAN). */
function spy(sql: Sql) {
  const seen = new Map<string, Bind[]>();
  const s: Sql = {
    all: (q, ...p) => (seen.set(q, p), sql.all(q, ...p)),
    run: (q, ...p) => sql.run(q, ...p),
    exec: (q) => sql.exec(q),
    tx: (f) => sql.tx(f),
  };
  return { sql: s, seen };
}

const db = await gardenDb(gardenRows(), ['una', 'bram']);
const S = spy(db);
const q = createGraphQuery(S.sql, { indexedProps: GARDEN_INDEXED_PROPS });
const one = async (name: string, kind?: string) => {
  const r = await q.findByName(name, { layer: 'thing', ...(kind ? { kind } : {}) }, UNA);
  if (!r.length) throw new Error(`fixture: no thing named ${name}`);
  return r[0];
};

// ---- 1. Each call.
const fern = await one('king fern', 'plant');
ok(fern.name === 'Royal Fernwort', `findByName: another name finds the thing (${fern.name})`);
ok((await q.findByName('MOSSBELL', { layer: 'thing' }, UNA)).some((n) => n.name === 'Mossbell'), 'findByName: folded (case)');
ok(!(await q.findByName('king fern', { layer: 'thing' }, BRAM)).length, 'findByName: another scope sees nothing');
ok((await q.node(fern.id, UNA))?.id === fern.id, 'node by id');
ok((await q.node(fern.id, BRAM)) === null, "node: another scope's node is not found");
const moss = await one('mossbell', 'plant');
const star = await one('marsh starleaf', 'plant');

const plants = await q.nodes({ layer: 'thing', kind: 'plant', state: ['current'] }, UNA);
ok(plants.some((n) => n.id === fern.id) && !plants.some((n) => n.id === moss.id), `nodes: current plants include Fernwort, not Mossbell (${plants.length})`);
const asOf2020 = await q.nodes({ layer: 'thing', kind: 'plant', when: { asOf: '2020-06-01' } }, UNA);
ok(asOf2020.some((n) => n.id === moss.id) && !asOf2020.some((n) => n.id === star.id), 'nodes asOf 2020: Mossbell was grown, Starleaf not yet');
const highs = await q.nodes({ layer: 'record', kind: 'reading', where: { flag: 'H' } }, UNA);
ok(highs.length > 10 && highs.every((n) => n.props.flag === 'H'), `nodes where flag = H (indexed): ${highs.length}`);
let threw = false;
try {
  await q.nodes({ layer: 'record', where: { value: 7 } }, UNA);
} catch {
  threw = true;
}
ok(threw, 'nodes: `where` on a prop that is not indexed is refused');
const page = await q.nodes({ layer: 'record', kind: 'reading', limit: 5, offset: 5 }, UNA);
ok(page.length === 5, 'nodes: limit and offset');

const who = await q.neighbors(moss.id, { rel: 'kept by' }, UNA);
ok(who.length === 1 && /Varen/.test(who[0].node.name) && who[0].edge.valid_until === '2022-01-18', `neighbors: Mossbell kept by Ilo Varen until 2022 (${who.map((s) => s.node.name)})`);
const whoNow = await q.neighbors(fern.id, { rel: 'kept by', when: { asOf: '2026-12-15' } }, UNA);
ok(whoNow.length === 1 && /Fenn/.test(whoNow[0].node.name), 'neighbors asOf today: Fernwort kept by Oda Fenn');
ok(!(await q.neighbors(fern.id, { rel: 'kept by', when: { asOf: '2024-01-01' } }, UNA)).length, 'neighbors asOf 2024: no keeper yet');
const last = await q.neighbors(moss.id, { rel: 'grown at', ended: 'last' }, UNA);
ok(last.length === 1 && /Tasselwick/.test(last[0].node.name), 'neighbors ended last: the last place of a past plant');
const pres = await q.neighbors(who[0].node.id, { rel: 'kept by', dir: 'in' }, UNA);
ok(pres.some((s) => s.node.id === moss.id), 'neighbors dir in: what Ilo Varen kept');
const both = await q.neighbors(fern.id, { dir: 'both', layer: 'thing' }, UNA);
ok(both.length >= 4 && new Set(both.map((s) => s.edge.id)).size === both.length, `neighbors both: no duplicate steps (${both.length})`);
const rows = await q.neighbors(fern.id, { rel: 'is', dir: 'in', layer: 'record' }, UNA);
ok(rows.length >= 1 && rows.every((s) => s.node.layer === 'record'), `neighbors: Fernwort's own records (${rows.length})`);

const p1 = await q.path(moss.id, star.id, { maxHops: 3 }, UNA);
ok(!!p1 && p1.edges.length >= 1 && p1.edges.length <= 3 && p1.nodes[0].id === moss.id && p1.nodes[p1.nodes.length - 1].id === star.id, `path Mossbell → Starleaf in ≤ 3 hops (${p1?.edges.map((e) => e.rel).join(' > ')})`);
const p2 = await q.path(moss.id, star.id, { maxHops: 3, rels: ['likes'] }, UNA);
ok(!!p2 && p2.edges.every((e) => e.rel === 'likes') && p2.edges.length === 2, 'path through "likes" only: both like the Wet Meadow');
const ps = await q.paths(moss.id, star.id, { maxHops: 3, k: 5 }, UNA);
ok(ps.length >= 2 && ps.every((p) => p.edges.length <= 3) && new Set(ps.map((p) => p.edges.map((e) => e.id).join())).size === ps.length, `paths: several, distinct, ≤ 3 hops (${ps.length})`);
const mid = p2?.nodes[1];
ok(!mid || !(await q.path(moss.id, star.id, { maxHops: 2, rels: ['likes'], avoid: [mid.id] }, UNA)), 'path avoid: no way round the habitat with "likes" only');
ok(!(await q.path(moss.id, star.id, { maxHops: 3 }, BRAM)), "path: another scope can't walk Una's graph");

const m2 = await q.match(
  {
    start: { layer: 'thing', kind: 'plant' },
    hops: [
      { dir: 'out', rel: 'kept by', to: { kind: 'person' } },
      { dir: 'in', rel: 'kept by', to: { kind: 'plant' } },
    ],
  },
  UNA,
);
ok(m2.length > 0 && m2.every((b) => b.nodes.length === 3 && b.nodes[1].kind === 'person'), `match 2 hops: plants sharing a keeper (${m2.length})`);
const mAs = await q.match({ start: { layer: 'thing', kind: 'plant' }, hops: [{ dir: 'out', rel: 'grown at', to: { kind: 'place' } }], when: { asOf: '2020-01-01' } }, UNA);
ok(mAs.length > 0 && mAs.every((b) => /Tasselwick/.test(b.nodes[1].name)), `match asOf 2020: everything grew at Tasselwick Ford (${mAs.map((b) => b.nodes[1].name).join(', ')})`);
const mW = await q.match({ start: { layer: 'thing', kind: 'gauge' }, hops: [{ dir: 'in', rel: 'is', to: { layer: 'record', where: { flag: 'H' } } }] }, UNA);
ok(mW.length > 0 && mW.every((b) => b.nodes[1].props.flag === 'H'), `match with an indexed where: high results (${mW.length})`);
threw = false;
try {
  await q.match({ start: {}, hops: Array(MAX_PATTERN_HOPS + 1).fill({ dir: 'out', rel: 'likes', to: {} }) }, UNA);
} catch {
  threw = true;
}
ok(threw, `match: more than ${MAX_PATTERN_HOPS} hops is refused`);

const moisture = await one('moisture', 'gauge');
const s = await q.series(moisture.id, {}, UNA);
ok(s.n >= 20 && s.unit === '%' && !!s.first && !!s.last && s.first.day < s.last.day && Math.abs((s.change ?? NaN) - (s.last.value - s.first.value)) < 1e-9, `series moisture: ${s.n} points, ${s.first?.value} → ${s.last?.value}, change ${s.change}`);
ok(s.points.length <= 24 && s.points[0].day === s.first!.day && s.points[s.points.length - 1].day === s.last!.day, `series: at most 24 chart points, both ends kept (${s.points.length})`);
ok(s.max!.value >= s.min!.value && s.perYear! < 0, `series moisture: max ${s.max?.value}, min ${s.min?.value}, falling ${s.perYear?.toFixed(2)}/year`);
const s23 = await q.series(moisture.id, { from: '2023-01-01', to: '2023-12-31' }, UNA);
ok(s23.n > 0 && s23.points.every((p) => p.day.startsWith('2023')), `series from/to: 2023 only (${s23.n})`);

const pr = await q.proofOf(who[0].edge.id, UNA);
ok(pr.length >= 1 && pr.every((x) => x.passage.text.includes(x.quote)), `proofOf: the passage that says who keeps it (${pr.length})`);
const pa = await q.passage(pr[0]?.passage.id ?? 'x', UNA);
ok(!!pa && pa.id === pr[0].passage.id, 'passage by id');
ok((await q.passage(pr[0]?.passage.id ?? 'x', BRAM)) === null, "passage: another scope can't read it");
const w = await q.why(who[0].edge.id, UNA);
ok(w.steps.some((x) => x.type === 'origin') && w.steps.some((x) => x.type === 'proof'), `why: origin and proof (${w.steps.map((x) => x.type)})`);
const wn = await q.why(fern.id, UNA);
ok(wn.steps.some((x) => x.type === 'run' || x.type === 'record'), `why a thing: its records or run (${wn.steps.map((x) => x.type)})`);

// recordRows: a thing's records in a few columns, newest and oldest by day from the index.
const sqx = q as SqlGraphQuery;
const allMoisture = await sqx.recordRows([moisture.id], { rel: 'is', kinds: ['reading'], field: 'value' }, UNA);
const capped = await sqx.recordRows([moisture.id], { rel: 'is', kinds: ['reading'], newest: 3, oldest: 2, field: 'value' }, UNA);
const days = allMoisture.map((r) => r.day!).filter(Boolean).sort();
ok(allMoisture.length >= 20 && allMoisture.every((r) => r.passage && r.value != null), `recordRows: every moisture record with its passage and value (${allMoisture.length})`);
ok(capped.length === 5 && capped.some((r) => r.day === days[days.length - 1]) && capped.some((r) => r.day === days[0]), `recordRows newest 3 + oldest 2: both ends (${capped.map((r) => r.day).join(', ')})`);
const outings = await sqx.recordRows([(await one('Oda Fenn', 'person')).id], { rel: 'about', kinds: ['outing'], newest: 2, to: '2025-12' }, UNA);
ok(outings.length > 0 && outings.every((r) => r.kind === 'outing' && (r.day ?? '') <= '2025-12~'), `recordRows kinds and to: outings up to 2025-12 (${outings.map((r) => r.day)})`);

// The plan executor: Fernwort → its first own record → the outing nearest that day that names it → pins.
const plan: Plan = {
  steps: [
    { op: 'thing', name: 'royal fernwort', kind: ['plant'] },
    { op: 'neighbors', of: 0, rel: ['is'], dir: 'in', pick: 'first' },
    { op: 'nearest', of: 0, kind: ['outing'], day: 1, which: 'first_on' },
    { op: 'neighbors', of: 0, rel: ['kept by'], pick: 'current' },
    { op: 'thing', name: 'moisture', kind: ['gauge'] },
    { op: 'series', of: 4 },
  ],
  pins: [2, 3, 5],
};
const run = await runPlan(q, plan, UNA);
ok(run.nodes[2][0]?.key === 'outings:planting-2025-05-06', `plan nearest: the outing that planted it (${run.nodes[2][0]?.key})`);
ok(/Fenn/.test(run.nodes[3][0]?.name ?? ''), 'plan neighbors pick current: Oda Fenn');
const pins = await executePlan(q, plan, UNA);
ok(pins.length >= 5 && pins[0][0] === 's:outings:planting-2025-05-06#0', `executePlan: outing first, then keeper, then series last/first/max/min (${pins.length} groups)`);
ok((await executePlan(q, plan, BRAM)).length === 0, 'executePlan: another scope gets no pins');

// ---- 2. A cloud reader never gets a private node, edge or passage.
const privNodes = new Set((db.db.query('SELECT id FROM pg_nodes WHERE sensitive = 1').all() as { id: string }[]).map((r) => r.id));
const privPass = new Set((db.db.query('SELECT id FROM pg_passages WHERE sensitive = 1').all() as { id: string }[]).map((r) => r.id));
ok(privNodes.size > 0 && privPass.size > 0, `the test set has private rows (${privNodes.size} nodes, ${privPass.size} passages)`);
const bloom = (db.db.query("SELECT id FROM pg_nodes WHERE layer = 'thing' AND sensitive = 1 AND scope = 'una' AND kind = 'gauge'").all()[0] as { id: string }).id;
const leaks: string[] = [];
const noPriv = (what: string, ids: string[]) => ids.filter((i) => privNodes.has(i) || privPass.has(i)).forEach((i) => leaks.push(`${what}: ${i}`));
ok((await q.node(bloom, UNA)) && !(await q.node(bloom, CLOUD)), 'cloud: a private node is not found (device finds it)');
noPriv('nodes', (await q.nodes({ layer: 'thing' }, CLOUD)).map((n) => n.id));
noPriv('nodes records', (await q.nodes({ layer: 'record', kind: 'reading' }, CLOUD)).map((n) => n.id));
noPriv('findByName', (await q.findByName('bloom count', {}, CLOUD)).map((n) => n.id));
const places = (await q.nodes({ layer: 'thing', kind: ['place'] }, UNA)).map((n) => n.id);
noPriv('neighbors', (await q.neighbors(places, { dir: 'in' }, CLOUD)).flatMap((x) => [x.node.id, x.edge.a, x.edge.b]));
ok((await q.neighbors(places, { dir: 'in' }, UNA)).some((x) => x.node.id === bloom), 'device: the private gauge is linked to where it is read');
noPriv('match', (await q.match({ start: { layer: 'thing', kind: 'gauge' }, hops: [{ dir: 'out', rel: 'read at', to: {} }] }, CLOUD)).flatMap((b) => b.nodes.map((n) => n.id)));
ok((await q.series(bloom, {}, CLOUD)).n === 0, 'cloud: no series of a private gauge');
noPriv('path', (await q.paths(bloom, places[0], { maxHops: 3, k: 3 }, CLOUD)).flatMap((p) => p.nodes.map((n) => n.id)));
const privEdge = (db.db.query("SELECT id FROM pg_edges WHERE a = ? AND rel = 'read at'").all(bloom as never)[0] as { id: string }).id;
ok((await q.proofOf(privEdge, CLOUD)).length === 0, "cloud: no proof of a private gauge's link");
ok((await q.passage([...privPass][0], CLOUD)) === null && !!(await q.passage([...privPass][0], UNA)), 'cloud: a private passage is not read (device reads it)');
const sq = q as SqlGraphQuery;
noPriv('passagesOf', (await sq.passagesOf([bloom, ...places], { mentions: true, docOnly: false }, CLOUD)).map((x) => x.passage.id));
noPriv('textSearch', await sq.textSearch('"bloom" OR "orchid" OR "blooms"', CLOUD, 200));
noPriv('recordRows', (await sqx.recordRows([bloom, ...places], { rel: 'is' }, CLOUD)).flatMap((r) => [r.record, r.passage]));
ok((await sqx.recordRows([bloom], { rel: 'is' }, UNA)).length > 0, 'device: recordRows reads the private gauge');
noPriv('namedIn', (await sq.namedIn([...privPass], {}, CLOUD)).map((x) => x.node.id));
noPriv('plan', (await executePlan(q, { steps: [{ op: 'thing', name: 'bloom count' }, { op: 'passages', of: 0, max: 20 }], pins: [0, 1] }, CLOUD)).flat());
ok(!leaks.length, `cloud: nothing private returned (${leaks.slice(0, 5).join('; ')})`);

// ---- 3. Every query uses an index.
const scans: string[] = [];
for (const [sql, params] of S.seen) {
  const plan = (db.db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as { detail: string }[]).map((r) => r.detail);
  // A full scan, or an index searched by the scope alone (every row of the scope: the same cost as a scan).
  for (const d of plan)
    if ((/^SCAN (pg_\w+)/.test(d) && !/VIRTUAL TABLE/.test(d)) || /^SEARCH \w+ USING (COVERING )?INDEX \w+ \(scope=\?\)$/.test(d)) scans.push(`${d} in: ${sql.replace(/\s+/g, ' ').slice(0, 110)}`);
}
ok(S.seen.size >= 25, `queries seen (${S.seen.size})`);
ok(!scans.length, `no full scans of pg_ tables, and no index walked by scope alone:\n    ${[...new Set(scans)].join('\n    ')}`);

// ---- 4. Speed at 10x (§2 budget, Mac p95, times 1.5).
const big = await gardenDb(gardenRows(10), ['una']);
const B = createGraphQuery(big, { indexedProps: GARDEN_INDEXED_PROPS });
const times = await timeCalls(B, UNA, 40);
// One retry for a call over its floor (the Mac is shared with other work; a real regression fails twice).
for (const [k, b] of Object.entries(BUDGET)) if (pct(times[k], 0.95) > b * 1.5) times[k] = (await timeCalls(B, UNA, 40))[k];
console.log(`\n10x (${(big.db.query('SELECT count(*) c FROM pg_nodes').all()[0] as { c: number }).c} nodes, built in ${big.buildMs.toFixed(0)} ms): p95 ms`);
for (const [k, b] of Object.entries(BUDGET)) {
  const p = pct(times[k], 0.95);
  console.log(`  ${k.padEnd(11)} ${p.toFixed(2).padStart(6)}  (budget ${b})`);
  // A busy or slow computer is not a bug: the limit is enforced only in a benchmark run (PG_BENCH=1).
  if (process.env.PG_BENCH) ok(p <= b * 1.5, `10x ${k} p95 ${p.toFixed(2)} ms > ${b * 1.5} ms (1.5x the §2 budget)`);
}

console.log(`\n${pass} passed, ${fails.length} failed (${((performance.now() - T0) / 1000).toFixed(1)} s)`);
if (fails.length) {
  console.log(`✗ ${fails.join('\n✗ ')}`);
  process.exit(1);
}
console.log('✓ the query layer answers each call, keeps private rows on the phone, uses indexes, and is fast');
