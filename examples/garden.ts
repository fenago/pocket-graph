/**
 * PocketGraph in action. Run: bun run example
 *
 * A garden log: rows in, a graph out. Asks questions, says why a link exists, then makes a correction that
 * survives a rebuild, and undoes it. The schema and the plug-in are in garden-plugin.ts.
 */
import { bunSql } from '../adapters/bun-sqlite';
import { createDecisions, createGraphQuery, defineSchema, graphStore, nodeId, syncGraph } from '../src';
import { plugin, rows, schema } from './garden-plugin';

// 1. Build it. On a phone, swap bunSql() for expoSql(db). Nothing else changes.
const sql = bunSql();
const store = graphStore(sql);
const compiled = defineSchema(schema);
const scope = 'me';
const build = async () => {
  const r = await syncGraph(store, plugin, rows, scope, { schema: compiled, decisions: await decisions.active(scope) });
  return r.graph;
};
const decisions = createDecisions({ sql, schema: compiled, rebuild: build });
await store.ensure();
const g = await build();
console.log(`Built ${g.nodes.length} points and ${g.edges.length} links.\n`);

// 2. Ask. Every call says whose graph, and who will read the answer ('cloud' drops private rows).
const q = createGraphQuery(sql);
const me = { scope, audience: 'device' as const };
const bed = nodeId(scope, 'thing', 'bed:north bed');
const growing = async () => (await q.neighbors(bed, { rel: 'grows in', dir: 'in' }, me)).map((s) => s.node.name);

console.log('What grows in the North Bed?   ', (await growing()).join(', '));
console.log('What grew there in June 2024?  ', (await q.neighbors(bed, { rel: 'grows in', dir: 'in', when: { asOf: '2024-06-01' } }, me)).map((s) => s.node.name).join(', '));
const s = await q.series(bed, {}, me);
console.log(`How is its moisture changing?   ${s.first?.value}${s.unit} to ${s.last?.value}${s.unit} over ${s.n} readings`);
const [step] = await q.neighbors(bed, { rel: 'grows in', dir: 'in' }, me);
console.log(`How do we know?                 "${(await q.proofOf(step.edge.id, me))[0].quote}"\n`);

// 3. Correct it. "Ashbell" and "Ash bell" are one plant. The fix is applied on every rebuild until it is undone.
const plants = async () => (await q.nodes({ layer: 'thing', kind: 'plant' }, me)).map((n) => n.name).sort().join(', ');
console.log('Plants before the fix:', await plants());
const { id } = await decisions.decide(scope, { kind: 'merge', into: 'plant:ashbell', from: 'plant:ash bell' });
console.log('After "same plant":   ', await plants());
await build();
console.log('After a rebuild:      ', await plants());
await decisions.undo(id);
console.log('After undo:           ', await plants());
