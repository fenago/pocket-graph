/**
 * pocket-graph store (docs/design.md WP1), on bun:sqlite with synthetic records only:
 *  - ensure makes the pg_* tables and renames the old vectors table in place (no re-embedding);
 *  - a save writes every row; the same graph saved again changes nothing; a change writes only itself and
 *    logs it in pg_changes;
 *  - one passage's text change replaces only its full-text row; no statement binds more than MAX_BINDS;
 *  - a save cut short ('writing') makes the next sync full; quarantine is kept per scope;
 *  - dropScope removes one person and nothing else; the tick runs during long saves.
 * Run: bun test/store-selftest.ts
 */
import { bunSql } from '../adapters/bun-sqlite';
import { gardenPlugin, gardenRows } from './garden';
import { derive } from '../src/derive/derive';
import { graphStore, syncGraph } from '../src/store';
import { MAX_BINDS, type Bind, type Sql } from '../src/core/sql';
import type { DerivedGraph } from '../src/core/model';

declare const process: { exit(n: number): never };
const ROWS = gardenRows();
let pass = 0;
const fails: string[] = [];
const ok = (c: unknown, m: string) => (c ? pass++ : fails.push(m));
const t0 = performance.now();

// ---- 1. ensure: tables, and the old vectors table renamed in place.
const A = bunSql();
A.db.exec('CREATE TABLE kb_vectors (ref TEXT NOT NULL, person_id TEXT, model TEXT NOT NULL, dim INTEGER NOT NULL, text_hash TEXT NOT NULL, vec BLOB NOT NULL, PRIMARY KEY (ref, model))');
A.db.exec('CREATE INDEX kb_vectors_person ON kb_vectors (person_id, model)');
A.db.query('INSERT INTO kb_vectors VALUES (?,?,?,?,?,?)').run('s:notes:doc-1#0' as never, 'una' as never, 'gemma@768' as never, 4 as never, 'h' as never, new Uint8Array(16) as never);
// Every statement's binds, to check batching.
let maxBinds = 0;
const spy: Sql = { ...A, all: (q, ...p: Bind[]) => ((maxBinds = Math.max(maxBinds, p.length)), A.all(q, ...p)), run: (q, ...p: Bind[]) => ((maxBinds = Math.max(maxBinds, p.length)), A.run(q, ...p)) };
const store = graphStore(spy);
await store.ensure();
const tables = new Set((A.db.query("SELECT name FROM sqlite_master WHERE type IN ('table')").all() as { name: string }[]).map((r) => r.name));
for (const t of ['pg_nodes', 'pg_names', 'pg_edges', 'pg_proof', 'pg_passages', 'pg_mentions', 'pg_fts', 'pg_vectors', 'pg_meta', 'pg_quarantine', 'pg_decisions', 'pg_changes', 'pg_runs']) ok(tables.has(t), `ensure makes ${t}`);
ok(!tables.has('kb_vectors'), 'the old vectors table is renamed, not copied');
const vec = A.db.query('SELECT ref, scope, model FROM pg_vectors').all() as { ref: string; scope: string }[];
ok(vec.length === 1 && vec[0].scope === 'una', `vectors kept with their scope (${JSON.stringify(vec)})`);
await store.ensure();
ok(true, 'ensure runs twice');

// ---- 2. A full save writes every row.
const g = derive(gardenPlugin, ROWS, 'una').graph;
let ticks = 0;
const r1 = await store.save(g, { meta: { scope: 'una', sig: 's1', decisions_seq: 0, schema_rev: 'r', name_sig: null }, cause: 'run:test-1', tick: async () => void ticks++, sliceMs: 0 });
const count = (t: string, where = "scope = 'una'") => (A.db.query(`SELECT count(*) AS n FROM ${t} WHERE ${where}`).all() as { n: number }[])[0].n;
ok(count('pg_nodes') === g.nodes.length, `every node saved (${count('pg_nodes')} of ${g.nodes.length})`);
ok(count('pg_edges') === g.edges.length, `every edge saved (${count('pg_edges')} of ${g.edges.length})`);
ok(count('pg_passages') === g.passages.length, `every passage saved (${count('pg_passages')} of ${g.passages.length})`);
ok(count('pg_fts') === g.passages.length, 'one full-text row per passage');
ok(count('pg_mentions') === g.mentions.length, 'every mention saved');
ok(r1.inserted > 0 && r1.deleted === 0, `first save inserts (${JSON.stringify(r1)})`);
ok(ticks > 0, `the save gives the thread back (${ticks} ticks)`);
ok(maxBinds <= MAX_BINDS, `no statement binds more than ${MAX_BINDS} (${maxBinds})`);
const meta = await store.meta('una');
ok(meta?.state === 'ok' && meta.sig === 's1', `meta says ok (${JSON.stringify(meta)})`);
ok(count('pg_changes', "scope = 'una' AND op = 'add'") === g.nodes.length + g.edges.length, 'the change log has one add per node and edge');

// ---- 3. The same graph again: nothing changes. One change: only it is written.
const r2 = await store.save(g, { meta: { scope: 'una', sig: 's1', decisions_seq: 0, schema_rev: 'r', name_sig: null }, cause: 'run:test-2' });
ok(r2.inserted === 0 && r2.updated === 0 && r2.deleted === 0 && r2.passages === 0, `same graph, nothing written (${JSON.stringify(r2)})`);
const pid = g.passages.find((p) => p.id.startsWith('s:notes:'))!.id;
const ftsBefore = (A.db.query('SELECT rowid AS r, ref FROM pg_fts ORDER BY rowid').all() as { r: number; ref: string }[]).filter((x) => x.ref !== pid);
const g2: DerivedGraph = {
  ...g,
  passages: g.passages.map((p) => (p.id === pid ? { ...p, text: `${p.text} zebrafinch`, h: `${p.h}x` } : p)),
  edges: g.edges.slice(1),
};
const r3 = await store.save(g2, { meta: { scope: 'una', sig: 's2', decisions_seq: 0, schema_rev: 'r', name_sig: null }, cause: 'run:test-3' });
ok(count('pg_edges') === g.edges.length - 1 && r3.passages === 1, `one edge removed, one passage rewritten with its mentions (${JSON.stringify(r3)})`);
const ftsAfter = (A.db.query('SELECT rowid AS r, ref FROM pg_fts ORDER BY rowid').all() as { r: number; ref: string }[]).filter((x) => x.ref !== pid);
ok(JSON.stringify(ftsBefore) === JSON.stringify(ftsAfter), "the other passages' full-text rows are untouched");
ok((A.db.query("SELECT ref FROM pg_fts WHERE pg_fts MATCH 'zebrafinch'").all() as unknown[]).length === 1, 'the changed passage is found by its new words');
ok(count('pg_changes', `op = 'remove' AND id = '${g.edges[0].id}'`) === 1, 'the removed edge is in the change log');

// ---- 4. Cut short: the next sync is full. Quarantine per scope.
A.db.exec("UPDATE pg_meta SET state = 'writing' WHERE scope = 'una'");
const s = await syncGraph(store, gardenPlugin, ROWS, 'una', { sig: 's3' });
ok(s.full, 'a save that was cut short makes the next sync full');
ok((await store.meta('una'))?.state === 'ok', 'and it ends ok');
const q: DerivedGraph = { ...g, quarantine: [{ id: 'q:1', scope: 'una', target: 'node', item: g.nodes[0], rule: 'test', message: 'test', origin: 'rule:test', run_id: null, at: 1 }] };
await store.save(q, { meta: { scope: 'una', sig: 's4', decisions_seq: 0, schema_rev: 'r', name_sig: null }, cause: 'run:test-4' });
ok((await store.quarantine('una')).length === 1, 'quarantine is saved and read back');
ok((await store.passage(pid))?.id === pid, 'a passage reads back by id');

// ---- 5. Another person, then dropScope removes only that person.
const other = 'bram';
await store.save(derive(gardenPlugin, ROWS, other).graph, { meta: { scope: other, sig: 'o', decisions_seq: 0, schema_rev: 'r', name_sig: null }, cause: 'run:test-5' });
const unaNodes = count('pg_nodes');
await store.dropScope(other);
ok(count('pg_nodes', `scope = '${other}'`) === 0 && count('pg_passages', `scope = '${other}'`) === 0 && count('pg_fts', `scope = '${other}'`) === 0, 'dropScope removes the person');
ok(count('pg_nodes') === unaNodes, "and leaves everyone else's rows");

console.log(`store: ${pass} passed, ${fails.length} failed (${(performance.now() - t0).toFixed(0)} ms)`);
for (const f of fails) console.log(`✗ ${f}`);
if (fails.length) process.exit(1);
