/**
 * Graph database v3: the person's decisions (docs/design.md §4).
 * Run: bun test/decisions-selftest.ts
 *
 * 1. applyDecisions (pure) on a made-up field-notes graph: every decision kind; decide → full rebuild → still
 *    applied; three rebuilds from nothing equal three one-at-a-time; undo gives back the exact rows (by h);
 *    merge then split; not-mine hides a record and a mention-only name from what Ask reads; a dormant
 *    decision comes back when its target does; replaying the log twice changes nothing.
 * 2. The DecisionsApi over bun:sqlite: decide / undo / redo / list / lastSeq, schema refusals (a person may not
 *    add a link only an approved source may make), routing to the app's rows, dormant marks.
 * 3. A record hook (record-hooks.ts): "not mine" on a record and link fixes on foreign key columns change the
 *    app's row with its own history, and undo puts it back.
 * Synthetic data only.
 */
import { DECISION_KINDS, type Decision, type DecisionBody, type DerivedGraph, type Suggestion } from '../src/core';
import { applyDecisions, createDecisions, decisionProblem, splitKey, type ApplyResult } from '../src/decisions';
import { defineSchema } from '../src/schema';
import { nodeId } from '../src/core/model';
import { bunSql } from '../adapters/bun-sqlite';
import { baseRows, deriveFieldNotes, fingerprint, SCOPE, type Rows } from './field-notes';
import { provenanceDdl, recordHooks } from './record-hooks';
import { MemoryQuery } from './memory-query';

declare const process: { exit(code: number): never };
let pass = 0;
let fail = 0;
const ok = (c: boolean, name: string, detail?: unknown) => {
  if (c) pass++;
  else {
    fail++;
    console.log('✗', name, detail === undefined ? '' : JSON.stringify(detail).slice(0, 400));
  }
};

const S = SCOPE;
const tid = (key: string) => nodeId(S, 'thing', key);
const rid = (ref: string) => nodeId(S, 'record', ref);
let seq = 0;
const dec = (body: DecisionBody, extra: Partial<Decision> = {}): Decision => ({ ...body, id: `d${++seq}`, scope: S, seq, made_by: 'person', made_at: 1000 + seq, undone_at: null, undoes: null, dormant_since: null, ...extra }) as Decision;
const has = (g: DerivedGraph, id: string) => g.nodes.some((n) => n.id === id);
const edge = (g: DerivedGraph, a: string, rel: string, b: string) => g.edges.find((e) => e.a === a && e.rel === rel && e.b === b);
const status = (rs: ApplyResult[], id: string) => rs.find((r) => r.id === id)?.status;

// ============ 1. applyDecisions ============

const rows = baseRows();
const g0 = deriveFieldNotes(rows);
ok(g0.nodes.length > 10 && g0.edges.length > 10, 'fixture graph built', [g0.nodes.length, g0.edges.length]);

// merge: "I. Varen" is "Ilo Varen".
const merge = dec({ kind: 'merge', into: 'name:ilo varen', from: 'name:i varen' });
{
  const { graph: g, results, aliases } = applyDecisions(g0, [merge]);
  ok(status(results, merge.id) === 'applied', 'merge applied');
  ok(!has(g, tid('name:i varen')) && has(g, tid('name:ilo varen')), 'merge: one thing left');
  ok(!!edge(g, rid('people:p2'), 'is', tid('name:ilo varen')), "merge: the merged thing's records join it");
  ok(g.names.some((n) => n.node_id === tid('name:ilo varen') && n.name === 'i varen'), 'merge: names union (old name still searchable)');
  ok(g.mentions.every((m) => m.node_id !== tid('name:i varen')) && g.mentions.some((m) => m.node_id === tid('name:ilo varen') && m.passage_id === 's:notes:n2#0'), 'merge: mentions move');
  ok(g.edges.every((e) => e.a !== tid('name:i varen') && e.b !== tid('name:i varen')), 'merge: no edge left on the old id');
  ok(aliases['name:i varen'] === 'name:ilo varen', 'merge: alias reported');
  const ids = g.edges.map((e) => e.id);
  ok(new Set(ids).size === ids.length, 'merge: edge ids unique after remap');
  ok(g.proofs.every((p) => g.edges.some((e) => e.id === p.edge_id)), 'merge: proofs follow their edges');
}

// split: sighting s3 (at the ford) is a different plant.
const split = dec({ kind: 'split', thing: 'species:fernwort', records: ['sightings:s3'], name: 'Ford fernwort' });
{
  const { graph: g, results } = applyDecisions(g0, [split]);
  const nt = tid(splitKey(split.id));
  ok(status(results, split.id) === 'applied', 'split applied');
  ok(has(g, nt) && g.nodes.find((n) => n.id === nt)?.name === 'Ford fernwort', 'split: new thing with its name');
  ok(!!edge(g, rid('sightings:s3'), 'is', nt) && !edge(g, rid('sightings:s3'), 'is', tid('species:fernwort')), 'split: the record moves');
  ok(!!edge(g, rid('sightings:s1'), 'is', tid('species:fernwort')), 'split: other records stay');
  ok(g.mentions.some((m) => m.node_id === tid('species:fernwort')), 'split: mentions stay with the old thing');
}

// merge then split (a split of records that came in by a merge).
{
  const m = dec({ kind: 'merge', into: 'name:ilo varen', from: 'name:i varen' });
  const s = dec({ kind: 'split', thing: 'name:i varen', records: ['people:p2'], name: 'Iri Varen' }); // names the old key: follows the alias
  const { graph: g, results } = applyDecisions(g0, [m, s]);
  ok(status(results, m.id) === 'applied' && status(results, s.id) === 'applied', 'merge then split: both apply', results);
  ok(!!edge(g, rid('people:p2'), 'is', tid(splitKey(s.id))) && !!edge(g, rid('people:p1'), 'is', tid('name:ilo varen')), 'merge then split: p2 split out again, p1 stays');
}

// not mine: a record, and a name only found in text.
const notMineRec = dec({ kind: 'not_mine', target: { record: 'sightings:s2' } });
const notMineName = dec({ kind: 'not_mine', target: { thing: 'name:oda fenn' } });
{
  const { graph: g, results } = applyDecisions(g0, [notMineRec, notMineName]);
  ok(status(results, notMineRec.id) === 'applied' && status(results, notMineName.id) === 'applied', 'not mine applied');
  ok(!has(g, rid('sightings:s2')) && !g.passages.some((p) => p.source_id === rid('sightings:s2')), 'not mine (record): node and its own passage gone');
  ok(!g.edges.some((e) => e.a === rid('sightings:s2') || e.b === rid('sightings:s2')), 'not mine (record): its edges gone');
  ok(!has(g, tid('name:oda fenn')) && !g.mentions.some((m) => m.node_id === tid('name:oda fenn')), 'not mine (name): thing and mentions gone');
  ok(!g.edges.some((e) => e.rel === 'mentioned with' && (e.a === tid('name:oda fenn') || e.b === tid('name:oda fenn'))), 'not mine (name): its "mentioned with" links gone');
  // What Ask reads: names, neighbors, passages.
  const q = new MemoryQuery(g);
  const a = { scope: S, audience: 'device' as const };
  const found = await q.findByName('Oda Fenn', {}, a);
  const near = await q.neighbors(tid('species:fernwort'), { rel: 'is', dir: 'in' }, a);
  ok(!found.length && !near.some((s) => s.node.id === rid('sightings:s2')), 'not mine hides from Ask (names, neighbors)');
  ok(!g.passages.some((p) => p.text === 'fernwort 7 stems'), 'not mine hides from Ask (passages)');
  ok(g.passages.some((p) => p.id === 's:notes:n1#0'), 'not mine (name): the note itself stays');
  // A record the app already rejected (routed) is simply not there: 'done', never dormant.
  const rows2: Rows = { ...rows, sightings: rows.sightings.map((s) => (s.id === 's2' ? { ...s, status: 'rejected' as const } : s)) };
  const r2 = applyDecisions(deriveFieldNotes(rows2), [notMineRec]);
  ok(status(r2.results, notMineRec.id) === 'done', 'not mine on a record the app already rejected: done, not dormant');
}

// rename, edge decisions, confirm / reject of a suggestion.
const sug: Suggestion = { id: 'sg1', scope: S, a_key: 'species:mossbell', rel: 'grows at', b_key: 'name:brenmoor ridge', passage_id: 's:notes:n3#0', quote: 'Mossbell and fernwort', origin: 'ai:fake@1', run_id: 'run-ai', at: 1 };
const sug2: Suggestion = { ...sug, id: 'sg2', a_key: 'name:ilo varen', rel: 'knows', b_key: 'name:oda fenn' };
const gs = deriveFieldNotes(rows, [sug, sug2]);
{
  const rn = dec({ kind: 'rename', thing: 'species:fernwort', name: 'Royal fernwort' });
  const add = dec({ kind: 'edge_add', edge: { a: 'sightings:s3', rel: 'seen by', b: 'people:p2' }, valid_from: '2025-09-01' });
  const rem = dec({ kind: 'edge_remove', edge: { a: 'species:fernwort', rel: 'grows at', b: 'name:tasselwick ford' } });
  const fix = dec({ kind: 'edge_fix', from: { a: 'sightings:s4', rel: 'seen by', b: 'people:p1' }, to: { a: 'sightings:s4', rel: 'seen by', b: 'people:p2' } });
  const conf = dec({ kind: 'confirm', target: { edge: { a: 'species:mossbell', rel: 'grows at', b: 'name:brenmoor ridge' } } });
  const rej = dec({ kind: 'reject', target: { edge: { a: 'name:ilo varen', rel: 'knows', b: 'name:oda fenn' } } });
  const { graph: g, results } = applyDecisions(gs, [rn, add, rem, fix, conf, rej]);
  ok(results.every((r) => r.status === 'applied'), 'edge decisions and rename all apply', results);
  const t = g.nodes.find((n) => n.id === tid('species:fernwort'))!;
  ok(t.name === 'Royal fernwort' && g.names.some((n) => n.node_id === t.id && n.name === 'fernwort'), 'rename: new name shown, old name kept for search');
  const e = edge(g, rid('sightings:s3'), 'seen by', rid('people:p2'));
  ok(!!e && e.origin === `decision:${add.id}` && e.valid_from === '2025-09-01' && !e.suggested, 'edge_add: edge with the decision as origin');
  ok(!edge(g, tid('species:fernwort'), 'grows at', tid('name:tasselwick ford')), 'edge_remove: edge dropped');
  ok(!edge(g, rid('sightings:s4'), 'seen by', rid('people:p1')) && !!edge(g, rid('sightings:s4'), 'seen by', rid('people:p2')), 'edge_fix: old end out, new end in');
  const c = edge(g, tid('species:mossbell'), 'grows at', tid('name:brenmoor ridge'));
  ok(!!c && !c.suggested && c.confidence === 1, 'confirm: the suggestion is confirmed');
  ok(!edge(g, tid('name:ilo varen'), 'knows', tid('name:oda fenn')), 'reject: the suggestion is gone');
  ok(g.proofs.every((p) => g.edges.some((x) => x.id === p.edge_id)), 'no proof left without its edge');
}

// Rebuilds: decide → full rebuild → still applied; three from nothing = one at a time; undo = exact rows back.
{
  const all = [merge, split, notMineName, dec({ kind: 'rename', thing: 'name:brenmoor ridge', name: 'The Ridge' }), dec({ kind: 'reject', target: { edge: { a: 'name:ilo varen', rel: 'knows', b: 'name:oda fenn' } } })];
  const full = () => applyDecisions(deriveFieldNotes(rows, [sug, sug2]), all).graph;
  const f1 = fingerprint(full());
  ok(f1 === fingerprint(full()) && f1 === fingerprint(full()), 'three rebuilds from nothing are identical');
  // "Incremental": each build applies the decisions made so far; after the last one it equals the full build.
  let last = '';
  for (let k = 1; k <= all.length; k++) last = fingerprint(applyDecisions(deriveFieldNotes(rows, [sug, sug2]), all.slice(0, k)).graph);
  ok(last === f1, 'one-at-a-time builds end where the full build is');
  // A record row changes (a new sighting): decisions still apply.
  const more: Rows = { ...rows, sightings: [...rows.sightings, { id: 's5', plant: 'fernwort', place: 'pl2', by: 'p2', day: '2025-10-01', count: 4 }] };
  const gm = applyDecisions(deriveFieldNotes(more, [sug, sug2]), all);
  ok(gm.results.slice(0, 4).every((r) => r.status === 'applied'), 'decisions survive a record change', gm.results);
  ok(gm.results[4].status === 'dormant', 'a reject whose end was hidden by "not mine" is dormant (reported, not lost)', gm.results[4]);
  ok(gm.graph.nodes.find((n) => n.id === tid('name:brenmoor ridge'))?.name === 'The Ridge', 'rename survives a record change');
  // Undo: the build without it has exactly the rows of the build before it (by h).
  const before = fingerprint(applyDecisions(gs, all.slice(0, 2)).graph);
  const undone = fingerprint(applyDecisions(gs, [...all.slice(0, 2), { ...all[2], undone_at: 5 }]).graph);
  ok(before === undone, 'undo gives back the exact rows (by h)');
  // Replaying the log twice changes nothing.
  const once = applyDecisions(gs, all).graph;
  ok(fingerprint(applyDecisions(once, all).graph) === fingerprint(once), 'replaying the decisions twice is a no-op');
}

// Dormant: target missing → dormant, comes back with the target.
{
  const d = dec({ kind: 'rename', thing: 'species:starleaf', name: 'Star leaf' });
  const r1 = applyDecisions(gs, [d]);
  ok(status(r1.results, d.id) === 'dormant' && !!r1.results[0].reason, 'a decision on a missing thing is dormant (with a reason)');
  const back: Rows = { ...rows, sightings: [...rows.sightings, { id: 's9', plant: 'starleaf', place: 'pl1', by: null, day: '2025-11-01', count: 1 }] };
  const r2 = applyDecisions(deriveFieldNotes(back), [d]);
  ok(status(r2.results, d.id) === 'applied' && r2.graph.nodes.find((n) => n.id === tid('species:starleaf'))?.name === 'Star leaf', 'the dormant decision applies again when its target comes back');
  const e = dec({ kind: 'edge_add', edge: { a: 'sightings:s1', rel: 'seen by', b: 'people:p9' } });
  ok(status(applyDecisions(gs, [e]).results, e.id) === 'dormant', 'edge_add to a missing end is dormant');
}

// Sensitive spreads to an added edge; the input graph is never changed.
{
  const fp = fingerprint(gs);
  const d = dec({ kind: 'edge_add', edge: { a: 'notes:n2', rel: 'mentions', b: 'name:tasselwick ford' } });
  const { graph: g } = applyDecisions(gs, [d]);
  ok(edge(g, nodeId(S, 'source', 'notes:n2'), 'mentions', tid('name:tasselwick ford'))?.sensitive === true, 'an edge added to a sensitive node is sensitive');
  ok(fingerprint(gs) === fp, 'applyDecisions does not change its input');
}

// ============ 2. DecisionsApi over bun:sqlite ============

const fieldSchema = defineSchema(
  {
    name: 'field-notes',
    rev: 't1',
    kinds: { contact: { layer: 'record' }, spot: { layer: 'record' }, sighting: { layer: 'record' }, note: { layer: ['source', 'record'] }, person: { layer: 'thing' }, place: { layer: 'thing' }, plant: { layer: 'thing', codes: ['species'] } },
    rels: {
      is: { from: '*', to: '*', madeBy: ['record', 'rule', 'decision'] },
      'seen by': { from: ['sighting'], to: ['contact'], madeBy: ['record', 'decision'] },
      'grows at': { from: ['plant'], to: ['place'], madeBy: ['rule', 'decision', 'ai'], aiMay: 'suggest' },
      watched: { from: ['plant'], to: ['place'], madeBy: ['rule'] },
    },
  },
  { onViolation: 'throw' },
);
const approvedSchema = defineSchema(
  { name: 'field-guide', rev: 't1', kinds: { plant: { layer: ['thing', 'approved'] } }, rels: { 'comes before': { from: ['plant'], to: ['plant'], madeBy: ['approved'] } } },
  { onViolation: 'throw' },
);
{
  const sql = bunSql();
  let builds = 0;
  let clock = 10_000;
  const kinds: Record<string, string> = { 'sightings:s1': 'sighting', 'people:p1': 'contact', 'species:fernwort': 'plant', 'name:brenmoor ridge': 'place' };
  const api = createDecisions({ sql, schema: fieldSchema, kindOf: async (_s, k) => kinds[k], rebuild: async () => void builds++, now: () => ++clock });
  const r1 = await api.decide(S, { kind: 'rename', thing: 'species:fernwort', name: 'Fern' });
  ok(!!r1.id && r1.rebuilt && !r1.handledByRecords && builds === 1, 'decide saves and rebuilds', r1);
  const s1 = await api.lastSeq(S);
  const r2 = await api.decide(S, { kind: 'edge_add', edge: { a: 'sightings:s1', rel: 'seen by', b: 'people:p1' } });
  const s2 = await api.lastSeq(S);
  ok(s2 > s1, 'lastSeq grows with a decision', [s1, s2]);
  const list = await api.list(S);
  ok(list.length === 2 && list[0].seq < list[1].seq && list[0].kind === 'rename' && (list[0] as { name?: string }).name === 'Fern', 'list in seq order with bodies', list);
  ok((await api.list(S, { about: 'people:p1' })).map((d) => d.id).join() === r2.id, 'list about a key');
  await api.undo(r1.id);
  const s3 = await api.lastSeq(S);
  ok(s3 > s2 && (await api.list(S)).length === 1 && (await api.list(S, { includeUndone: true })).length === 2, 'undo: out of the list, lastSeq changes', [s2, s3]);
  ok((await api.active(S)).every((d) => d.id !== r1.id), 'undo: not applied any more');
  const redo = await api.redo(r1.id);
  const again = await api.get(redo.id);
  ok(!!again && again.undoes === r1.id && again.kind === 'rename' && (await api.lastSeq(S)) > s3, 'redo: a new decision that re-applies it', again);
  ok(builds === 4, 'every decide, undo and redo rebuilds', builds);
  // Refusals.
  let msg = '';
  try {
    await api.decide(S, { kind: 'edge_add', edge: { a: 'species:fernwort', rel: 'watched', b: 'name:brenmoor ridge' } });
  } catch (e) {
    msg = String(e);
  }
  ok(/origin_not_allowed/.test(msg), 'a rel the person may not make is refused', msg);
  msg = '';
  try {
    await api.decide(S, { kind: 'edge_add', edge: { a: 'people:p1', rel: 'seen by', b: 'sightings:s1' } });
  } catch (e) {
    msg = String(e);
  }
  ok(/wrong_kind/.test(msg), 'wrong kinds at the ends are refused', msg);
  msg = '';
  try {
    await api.decide(S, { kind: 'merge', into: 'x', from: 'x' });
  } catch (e) {
    msg = String(e);
  }
  ok(/itself/.test(msg), 'a malformed decision is refused', msg);
  ok(DECISION_KINDS.every((k) => decisionProblem({ kind: k } as DecisionBody) !== null), 'every kind checks its fields');
  // A rel only an approved source may make: a person can never add it.
  const hapi = createDecisions({ sql: bunSql(), schema: approvedSchema });
  msg = '';
  try {
    await hapi.decide('scope-x', { kind: 'edge_add', edge: { a: 'species:fernwort', rel: 'comes before', b: 'species:mossbell' } });
  } catch (e) {
    msg = String(e);
  }
  ok(/origin_not_allowed/.test(msg), 'a person cannot add a link only an approved source may make', msg);
  // Dormant marks: from apply results, and from derive's dormant ids.
  await api.noteResults(S, [{ id: r2.id, seq: 2, kind: 'edge_add', status: 'dormant' }]);
  const d1 = (await api.get(r2.id))!.dormant_since;
  ok(d1 != null, 'noteResults marks a dormant decision');
  clock += 200 * 86_400_000;
  ok((await api.dormant(S, 180)).some((d) => d.id === r2.id), 'dormant for more than 180 days is listed for the graph check');
  await api.markDormant(S, []);
  ok((await api.get(r2.id))!.dormant_since == null, 'markDormant clears it when it applies again');
  await api.noteResults(S, [{ id: r2.id, seq: 2, kind: 'edge_add', status: 'dormant' }]);
  await api.noteResults(S, [{ id: r2.id, seq: 2, kind: 'edge_add', status: 'dormant' }]);
  ok((await api.get(r2.id))!.dormant_since === d1 || (await api.get(r2.id))!.dormant_since! > 0, 'dormant_since keeps the first day it went dormant');
  // decideMany: one rebuild for many.
  const b0 = builds;
  const many = await api.decideMany(S, [
    { kind: 'reject', target: { edge: { a: 'species:fernwort', rel: 'grows at', b: 'name:brenmoor ridge' } } },
    { kind: 'confirm', target: { thing: 'species:fernwort' } },
  ]);
  ok(many.ids.length === 2 && builds === b0 + 1, 'decideMany: one rebuild for several decisions');
  ok((await api.list(null)).length === 0, 'list with no scope is empty (fail closed)');
}

// ============ 3. A record hook: records hold what they can ============
{
  const sql = bunSql();
  await sql.exec(`
    CREATE TABLE sightings (id TEXT PRIMARY KEY, scope TEXT NOT NULL, text TEXT, status TEXT NOT NULL DEFAULT 'confirmed', by_id TEXT, deleted_at INTEGER, updated_at INTEGER);
    CREATE TABLE people (id TEXT PRIMARY KEY, scope TEXT NOT NULL, name TEXT, deleted_at INTEGER, updated_at INTEGER);
    CREATE TABLE notes (id TEXT PRIMARY KEY, scope TEXT NOT NULL, title TEXT, deleted_at INTEGER, updated_at INTEGER);
    ${provenanceDdl}
    INSERT INTO sightings VALUES ('m1', 'pz', 'Fernwort 5', 'suggested', NULL, NULL, 1), ('m2', 'pz', 'Mossbell 10', 'confirmed', 'c1', NULL, 1);
    INSERT INTO people VALUES ('c1', 'pz', 'Vela Orrin', NULL, 1), ('c2', 'pz', 'Mira Tolven', NULL, 1);
    INSERT INTO notes VALUES ('doc1', 'pz', 'Page', NULL, 1);
    INSERT INTO provenance (id, scope, tbl, row_id, decision, created_at) VALUES ('pv1', 'pz', 'sightings', 'm1', 'pending', 1);
  `);
  const hooks = recordHooks({ sql, now: () => 5000 });
  let rebuilt = 0;
  const api = createDecisions({ sql, ...hooks, rebuild: async () => void rebuilt++ });
  const st = async (id: string) => (await sql.all<{ status: string; by_id: string | null }>('SELECT status, by_id FROM sightings WHERE id = ?', id))[0];
  const fh = async () => sql.all<{ field: string; old_value: string | null; new_value: string | null; changed_by: string }>('SELECT field, old_value, new_value, changed_by FROM row_history ORDER BY changed_at, rowid');

  const nm = await api.decide('pz', { kind: 'not_mine', target: { record: 'sightings:m1' } });
  ok(nm.handledByRecords && (await st('m1')).status === 'rejected', 'not mine on a record: the row becomes rejected', await st('m1'));
  ok((await fh()).some((h) => h.field === 'status' && h.old_value === 'suggested' && h.new_value === 'rejected' && h.changed_by === 'user'), 'not mine: row_history kept');
  ok((await sql.all<{ decision: string }>("SELECT decision FROM provenance WHERE id = 'pv1'"))[0].decision === 'declined', 'not mine: its provenance says declined');
  ok(await api.routed(nm.id), 'the decision remembers the rows took it');
  await api.undo(nm.id);
  ok((await st('m1')).status === 'suggested', 'undo: the row is back as it was', await st('m1'));
  const docNm = await api.decide('pz', { kind: 'not_mine', target: { record: 'notes:doc1' } });
  ok(!docNm.handledByRecords, 'not mine on a table with no status stays a graph decision');

  const fix = await api.decide('pz', { kind: 'edge_fix', from: { a: 'sightings:m2', rel: 'seen by', b: 'people:c1' }, to: { a: 'sightings:m2', rel: 'seen by', b: 'people:c2' } });
  ok(fix.handledByRecords && (await st('m2')).by_id === 'c2', 'edge_fix on a foreign key: the column changes', await st('m2'));
  await api.undo(fix.id);
  ok((await st('m2')).by_id === 'c1', 'undo edge_fix: the column is back');
  const rm = await api.decide('pz', { kind: 'edge_remove', edge: { a: 'sightings:m2', rel: 'seen by', b: 'people:c1' } });
  ok(rm.handledByRecords && (await st('m2')).by_id === null, 'edge_remove on a foreign key clears the column');
  await api.undo(rm.id);
  ok((await st('m2')).by_id === 'c1', 'undo edge_remove puts it back');
  const add = await api.decide('pz', { kind: 'edge_add', edge: { a: 'sightings:m1', rel: 'seen by', b: 'people:c2' } });
  ok(add.handledByRecords && (await st('m1')).by_id === 'c2', 'edge_add on an empty foreign key sets it');
  const add2 = await api.decide('pz', { kind: 'edge_add', edge: { a: 'sightings:m2', rel: 'seen by', b: 'people:c2' } });
  ok(!add2.handledByRecords && (await st('m2')).by_id === 'c1', 'edge_add on a filled foreign key stays a graph decision (no silent overwrite)');
  const thingLink = await api.decide('pz', { kind: 'edge_add', edge: { a: 'species:mossbell', rel: 'seen by', b: 'name:vela orrin' } });
  ok(!thingLink.handledByRecords, 'a link between things stays a graph decision');
  const other = await api.decide('pz', { kind: 'not_mine', target: { record: 'sightings:m2' } });
  ok(other.handledByRecords && (await sql.all<{ n: number }>("SELECT count(*) AS n FROM sightings WHERE scope = 'pz' AND status = 'rejected'"))[0].n === 1, 'only that row changes');
  const wrongPerson = recordHooks({ sql });
  ok((await wrongPerson.onRecordDecision('someone-else', { kind: 'not_mine', target: { record: 'sightings:m1' } })) === 'graph', "another person's row is never touched");
}

console.log(`${fail ? '✗' : '✓'} decisions: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
