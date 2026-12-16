/**
 * Graph database v3: runs, the change log, "why is this here?", undo of a whole run, retention
 * (docs/design.md §5). Run: bun test/history-selftest.ts
 *
 * On made-up app tables (record-hooks.ts, bun:sqlite) with the real graph store:
 * 1. why(): a record node → its row, the file, page, words, reader and the run that saved it; a thing → its
 *    records; an AI edge → its origin, proof and run; a person's decision shows up; 'cloud' gets nothing of a
 *    sensitive edge and no proof from a sensitive passage.
 * 2. undoRun of an AI run: its edge and thing get reject decisions and stay gone after a full rebuild; its
 *    pending suggestions too.
 * 3. undoRun of a reader run: rows it saved are soft-deleted, a row the person edited is kept (and listed), a
 *    row another source also saved is kept.
 * 4. purge: plain rebuild rows go after 30 days, reader/AI/decision rows after 365, the per-scope cap removes
 *    rebuild rows first, decisions are never purged.
 * Synthetic data only.
 */
import { edgeId, nodeId, RETENTION, type DerivedGraph, type GEdge, type GNode, type Origin } from '../src/core';
import { applyDecisions, contentHash, createDecisions } from '../src/decisions';
import { createHistory, keepsBodies, whyOf } from '../src/history';
import { graphStore } from '../src/store';
import { bunSql } from '../adapters/bun-sqlite';
import { provenanceDdl, recordHooks, rowEvidence, runRecords } from './record-hooks';

declare const process: { exit(code: number): never };
let pass = 0;
let fail = 0;
const ok = (c: boolean, name: string, detail?: unknown) => {
  if (c) pass++;
  else {
    fail++;
    console.log('✗', name, detail === undefined ? '' : JSON.stringify(detail).slice(0, 500));
  }
};

const P = 'pz';
const DAY = 86_400_000;
const T0 = 1_760_000_000_000;
let clock = T0;
const now = () => clock;
const sql = bunSql();
await sql.exec(`
  CREATE TABLE notes (id TEXT PRIMARY KEY, scope TEXT NOT NULL, title TEXT, deleted_at INTEGER, updated_at INTEGER);
  CREATE TABLE sightings (id TEXT PRIMARY KEY, scope TEXT NOT NULL, text TEXT, status TEXT NOT NULL DEFAULT 'confirmed', by_id TEXT, deleted_at INTEGER, updated_at INTEGER);
  ${provenanceDdl}
`);
const store = graphStore(sql);
await store.ensure();

// ---------- app rows: a scanned page read by a reader run ----------
const run = (q: string, ...p: (string | number | null)[]) => sql.run(q, ...p);
await run("INSERT INTO notes (id, scope, title, updated_at) VALUES ('doc1', ?, 'x', ?), ('doc2', ?, 'y', ?)", P, T0, P, T0);
const seen = (id: string, text: string) => run('INSERT INTO sightings (id, scope, text, updated_at) VALUES (?, ?, ?, ?)', id, P, text, T0);
await seen('m1', 'Fernwort 5 stems');
await seen('m2', 'Mossbell 10 stems');
await seen('m3', 'Starleaf 20 stems');
const prov = (id: string, row: string, runId: string | null, doc: string, quote: string, page: number | null) =>
  run("INSERT INTO provenance (id, scope, tbl, row_id, source_id, page, quote, reader, decision, created_at, run_id) VALUES (?, ?, 'sightings', ?, ?, ?, ?, 'parser', 'confirmed', ?, ?)", id, P, row, doc, page, quote, T0, runId);

const hist = createHistory({ sql, now, removeRunRecords: runRecords(sql, { now }) });
const reader = await hist.startRun({ scope: P, kind: 'reader', name: 'page-reader', version: '3', model: null });
await prov('pv1', 'm1', reader.id, 'doc1', 'Fernwort 5 stems by the old wall', 2);
await prov('pv2', 'm2', reader.id, 'doc1', 'Mossbell 10 stems', 2);
await prov('pv3', 'm3', reader.id, 'doc1', 'Starleaf 20 stems', null);
await prov('pv4', 'm3', null, 'doc2', 'Starleaf 20 stems (second file)', null); // also saved from another file
await hist.finishRun(reader.id, { added: 3 });
ok((await hist.run(reader.id))?.finished_at === T0 && (await hist.runs(P, { kind: 'reader' })).length === 1, 'runs: start, finish, list');

// ---------- the derivation for this test: rows → graph, + AI items of a run, + decisions ----------
let aiRun: string | null = null;
const thing = (key: string, kind: string, name: string, origin: Origin = 'rule:things', run_id: string | null = null): GNode => ({
  id: nodeId(P, 'thing', key),
  scope: P,
  layer: 'thing',
  kind,
  key,
  name,
  code_system: null,
  code: null,
  state: 'current',
  first_on: null,
  last_on: null,
  ended: null,
  sensitive: false,
  suggested: origin.startsWith('ai:'),
  props: {},
  origin,
  run_id,
  h: '',
  updated_at: 1,
});
const edge = (a: string, rel: string, b: string, origin: Origin, extra: Partial<GEdge> = {}): GEdge => ({
  id: edgeId(a, rel, b),
  scope: P,
  a,
  rel,
  b,
  confidence: 1,
  weight: 1,
  suggested: false,
  valid_from: null,
  valid_until: null,
  last_seen: null,
  sensitive: false,
  origin,
  run_id: null,
  h: '',
  updated_at: 1,
  ...extra,
});
async function derive(): Promise<DerivedGraph> {
  const rows = await sql.all<{ id: string; text: string }>("SELECT id, text FROM sightings WHERE scope = ? AND deleted_at IS NULL AND status != 'rejected' ORDER BY id", P);
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  for (const r of rows) {
    const rec: GNode = { ...thing(`sightings:${r.id}`, 'plant', r.text, `record:sightings:${r.id}`), id: nodeId(P, 'record', `sightings:${r.id}`), layer: 'record', suggested: false };
    const t = thing(`species:${r.text.split(' ')[0].toLowerCase()}`, 'plant', r.text.split(' ')[0]);
    nodes.push(rec, t);
    edges.push(edge(rec.id, 'is', t.id, `record:sightings:${r.id}`));
  }
  const cond = thing('name:brenmoor ridge', 'place', 'Brenmoor Ridge');
  const src: GNode = { ...thing('notes:doc1', 'note', 'Scan'), id: nodeId(P, 'source', 'notes:doc1'), layer: 'source', sensitive: true };
  nodes.push(cond, src);
  const passages = [{ id: 's:notes:doc1#0', source_id: src.id, scope: P, n: 0, page: 2, start: 0, end: 40, on_date: null, text: 'Fernwort at Brenmoor Ridge, said the note.', heading: null, sensitive: true, h: 'p1' }];
  const proofs = [];
  if (aiRun) {
    const tm = nodeId(P, 'thing', 'species:fernwort');
    if (nodes.some((n) => n.id === tm)) {
      const e = edge(tm, 'grows at', cond.id, `ai:some-model@r1` as Origin, { suggested: true, confidence: 0.6, run_id: aiRun, sensitive: true });
      edges.push(e);
      proofs.push({ edge_id: e.id, passage_id: passages[0].id, quote: 'Fernwort at Brenmoor Ridge' });
    }
    nodes.push(thing('name:oda fenn', 'person', 'Oda Fenn', 'ai:some-model@r1' as Origin, aiRun));
    const open = edge(tm, 'grows at', nodeId(P, 'thing', 'name:oda fenn'), 'ai:some-model@r1' as Origin, { suggested: true, confidence: 0.5, run_id: aiRun });
    edges.push(open);
  }
  for (const n of nodes) n.h = contentHash(n);
  for (const e of edges) e.h = contentHash(e);
  return { scope: P, nodes, edges, names: nodes.filter((n) => n.layer === 'thing').map((n) => ({ node_id: n.id, scope: P, name: n.name.toLowerCase() })), passages, proofs, mentions: [], quarantine: [] };
}
let decisions: ReturnType<typeof createDecisions>;
async function rebuild(scope: string, cause: `run:${string}` | `decision:${string}` = 'run:build') {
  const { graph } = applyDecisions(await derive(), await decisions.active(scope));
  return store.save(graph, { meta: { scope, sig: 'x', decisions_seq: await decisions.lastSeq(scope), schema_rev: 't', name_sig: null }, cause, full: false, withValues: await keepsBodies(sql, cause) });
}
decisions = createDecisions({ sql, ...recordHooks({ sql, now }), rebuild: (s, cause) => rebuild(s, cause), now });
const hist2 = createHistory({ sql, now, decisions, removeRunRecords: runRecords(sql, { now }), rebuild: (s) => rebuild(s) });

const build = await hist2.startRun({ scope: P, kind: 'build', name: 'build', version: '1', model: null });
await rebuild(P, `run:${build.id}`);
await hist2.finishRun(build.id);
ok(!(await keepsBodies(sql, `run:${build.id}`)) && (await keepsBodies(sql, `run:${reader.id}`)), 'keepsBodies: not for a plain rebuild, yes for a reader run');
const ai = await hist2.startRun({ scope: P, kind: 'ai_extract', name: 'relation-extract', version: '1', model: 'some-model' });
aiRun = ai.id;
await run('INSERT INTO pg_suggestions (id, scope, a_key, rel, b_key, passage_id, quote, origin, run_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', 'sg1', P, 'species:mossbell', 'grows at', 'name:brenmoor ridge', 's:notes:doc1#0', 'Mossbell', 'ai:some-model@r1', ai.id, T0);
await rebuild(P, `run:${ai.id}`);
await hist2.finishRun(ai.id, { suggested: 2 });
const aiChanges = await hist2.changes(P, { cause: `run:${ai.id}` });
ok(aiChanges.length >= 3 && aiChanges.every((c) => c.after !== null || c.op === 'remove'), 'an AI run logs its changes with bodies', aiChanges.length);
const buildChanges = await hist2.changes(P, { cause: `run:${build.id}` });
ok(buildChanges.length > 0 && buildChanges.every((c) => c.before === null && c.after === null), 'a plain rebuild logs ids only');

// ============ 1. why() ============
const dev = { scope: P, audience: 'device' as const };
const cloud = { scope: P, audience: 'cloud' as const };
const why = (id: string, a: { scope: string; audience: 'device' | 'cloud' } = dev) => whyOf(sql, id, a, { evidence: rowEvidence(sql) });
{
  const w = await why(nodeId(P, 'record', 'sightings:m1'));
  const ev = w.steps.find((s) => s.type === 'evidence');
  ok(w.steps[0].type === 'origin' && w.steps.some((s) => s.type === 'record' && s.ref === 'sightings:m1'), 'why(record): origin and its row', w.steps);
  ok(ev?.type === 'evidence' && ev.source_id === 'doc1' && ev.page === 2 && ev.quote === 'Fernwort 5 stems by the old wall' && ev.reader === 'parser' && ev.at === T0, 'why(record): file, page, exact words, reader, when', ev);
  ok(w.steps.some((s) => s.type === 'run' && s.run.id === reader.id && s.run.kind === 'reader'), 'why(record): the reader run that saved it');
}
{
  const w = await why(nodeId(P, 'thing', 'species:starleaf'));
  const evs = w.steps.filter((s) => s.type === 'evidence');
  ok(w.steps.some((s) => s.type === 'record' && s.ref === 'sightings:m3') && evs.length === 2, 'why(thing): its records and both files that said so', w.steps);
}
{
  const id = edgeId(nodeId(P, 'thing', 'species:fernwort'), 'grows at', nodeId(P, 'thing', 'name:brenmoor ridge'));
  const w = await why(id);
  ok(w.steps[0].type === 'origin' && w.steps[0].origin.startsWith('ai:'), 'why(AI edge): its AI origin');
  ok(w.steps.some((s) => s.type === 'proof' && s.quote === 'Fernwort at Brenmoor Ridge') && w.steps.some((s) => s.type === 'run' && s.run.id === ai.id && s.run.model === 'some-model'), 'why(AI edge): proof and the AI run', w.steps);
  ok((await why(id, cloud)).steps.length === 0, 'why for a cloud AI: nothing about a sensitive edge');
  const open = edgeId(nodeId(P, 'thing', 'species:fernwort'), 'grows at', nodeId(P, 'thing', 'name:oda fenn'));
  const wc = await why(open, cloud);
  ok(wc.steps.length > 0 && !wc.steps.some((s) => s.type === 'proof'), 'why for a cloud AI: no words from a sensitive passage');
}
{
  await decisions.decide(P, { kind: 'rename', thing: 'species:mossbell', name: 'Marsh mossbell' });
  const w = await why(nodeId(P, 'thing', 'species:mossbell'));
  const d = w.steps.find((s) => s.type === 'decision');
  ok(d?.type === 'decision' && d.kind === 'rename' && d.undoable, "why: the person's own decision, undoable", w.steps);
  ok((await hist2.changes(P, { id: nodeId(P, 'thing', 'species:mossbell') })).some((c) => c.cause.startsWith('decision:') && (c.after as GNode | null)?.name === 'Marsh mossbell' && (c.before as GNode | null)?.name === 'Mossbell'), 'changes(): before and after of a decision');
}

// ============ 2. undoRun of an AI run ============
{
  const forEdge = edgeId(nodeId(P, 'thing', 'species:fernwort'), 'grows at', nodeId(P, 'thing', 'name:brenmoor ridge'));
  const person = nodeId(P, 'thing', 'name:oda fenn');
  const has = async (table: string, id: string) => (await sql.all<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE id = ?`, id))[0].n > 0;
  ok((await has('pg_edges', forEdge)) && (await has('pg_nodes', person)), 'before undo: the AI edge and thing are there');
  const r = await hist2.undoRun(ai.id);
  ok(r.undone >= 3 && r.keptBecauseChanged.length === 0, 'undoRun(AI): its edges, thing and pending suggestion undone', r);
  ok(!(await has('pg_edges', forEdge)) && !(await has('pg_nodes', person)), 'after undo: gone from the graph');
  await rebuild(P); // a full rebuild: the AI output would come back without the decisions
  ok(!(await has('pg_edges', forEdge)) && !(await has('pg_nodes', person)), 'still gone after a full rebuild');
  const rej = await decisions.list(P, { about: 'name:brenmoor ridge' });
  ok(rej.some((d) => d.kind === 'reject' && 'edge' in d.target && d.target.edge.a === 'species:mossbell'), "the run's pending suggestion is rejected too", rej);
  const again = await hist2.undoRun(ai.id);
  ok(again.keptBecauseChanged.length === 0, 'undoRun twice is harmless');
}

// ============ 3. undoRun of a reader run ============
{
  // The person fixed m2's text after the reader saved it.
  await run("UPDATE sightings SET text = 'Mossbell 15 stems' WHERE id = 'm2'");
  await run("INSERT INTO row_history (scope, tbl, row_id, field, old_value, new_value, changed_by, changed_at) VALUES (?, 'sightings', 'm2', 'text', 'Mossbell 10 stems', 'Mossbell 15 stems', 'user', ?)", P, T0 + 5000);
  const r = await hist2.undoRun(reader.id);
  const live = (await sql.all<{ id: string }>('SELECT id FROM sightings WHERE deleted_at IS NULL ORDER BY id')).map((x) => x.id);
  ok(JSON.stringify(live) === '["m2","m3"]', 'undoRun(reader): the untouched row is removed, the edited and the shared ones stay', live);
  ok(JSON.stringify(r.keptBecauseChanged) === '["sightings:m2"]', 'undoRun(reader): lists what it kept because the person changed it', r);
  ok(!(await sql.all('SELECT 1 FROM pg_nodes WHERE id = ?', nodeId(P, 'record', 'sightings:m1'))).length, 'undoRun(reader): the graph is rebuilt without it');
}

// ============ 4. purge ============
{
  await run('DELETE FROM pg_changes');
  const old = await hist2.startRun({ scope: P, kind: 'build', name: 'build', version: '1', model: null });
  await hist2.finishRun(old.id);
  const add = (cause: string, at: number, n: number, bodies: boolean) =>
    run(
      `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?) INSERT INTO pg_changes (scope, at, op, target, id, cause, before, after) SELECT ?, ?, 'add', 'node', 'n' || i, ?, NULL, ${bodies ? "'{}'" : 'NULL'} FROM c`,
      n,
      P,
      at,
      cause,
    );
  clock = T0 + 400 * DAY;
  await add(`run:${old.id}`, clock - 40 * DAY, 10, false); // rebuild, 40 days: goes
  await add(`run:${old.id}`, clock - 10 * DAY, 10, false); // rebuild, 10 days: stays
  await add(`run:${reader.id}`, clock - 40 * DAY, 10, true); // reader, 40 days: stays
  await add(`run:${reader.id}`, clock - 370 * DAY, 10, true); // reader, 370 days: goes
  await add('decision:dx', clock - 370 * DAY, 5, true); // decision rows, 370 days: go
  const decBefore = (await sql.all<{ n: number }>('SELECT count(*) AS n FROM pg_decisions'))[0].n;
  const gone = await hist2.purge(clock);
  const left = await sql.all<{ cause: string; n: number }>('SELECT cause, count(*) AS n FROM pg_changes GROUP BY cause ORDER BY cause');
  ok(gone === 25, 'purge: 30 days for rebuild rows, 365 for the rest', { gone, left });
  ok((await sql.all<{ n: number }>('SELECT count(*) AS n FROM pg_decisions'))[0].n === decBefore && decBefore > 0, 'purge never touches decisions');
  // The cap: over 50,000 rows in a scope, rebuild rows go first.
  await add(`run:${old.id}`, clock - DAY, RETENTION.maxRowsPerScope, false);
  const t = Date.now();
  const capped = await hist2.purge(clock);
  const after = await sql.all<{ cause: string; n: number }>('SELECT cause, count(*) AS n FROM pg_changes GROUP BY cause');
  const total = after.reduce((s, r) => s + r.n, 0);
  ok(total === RETENTION.maxRowsPerScope && capped === 20 && after.find((r) => r.cause === `run:${reader.id}`)?.n === 10, 'purge: the per-scope cap removes rebuild rows first', { capped, after });
  console.log(`· purge of ${RETENTION.maxRowsPerScope + 20} rows: ${Date.now() - t} ms`);
}

console.log(`${fail ? '✗' : '✓'} history: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
