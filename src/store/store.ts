/**
 * pocket-graph: the store (docs/design.md §1a, §1b step 8; contract core/store.ts). Saves one scope's derived
 * graph into the pg_* tables by difference: it reads back what is stored (keys and short hashes, never passage
 * text) and inserts, replaces or deletes just the rows that differ, so adding ten files to three thousand writes
 * the ten files' passages and full-text rows, not all of them. The rows that end up stored are exactly those of
 * a save from nothing. `full` (a save that was cut short) deletes the scope's rows and writes them all.
 *
 * Writes go in batches (many rows per statement, a few thousand rows per transaction) and, given `tick`, give
 * the JS thread back between transactions. Every node and edge added, changed or removed gets a change-log row
 * (with the rows before and after when the cause is not a plain rebuild).
 */
import { QUERY_INDEXES, propIndexes } from '../query/rows';
import { MAX_BINDS, PG_VERSION, type Bind, type Sql } from '../core/sql';
import { hash } from '../core/model';
import type { BuildMeta, GraphStore, SaveResult } from '../core/store';
import type { DerivedGraph, GEdge, GNode, Passage, Quarantined, Scope } from '../core/model';
import type { ChangeCause } from '../core/history';
import { ensureDecisions } from '../decisions/ddl';
import { ensureHistory } from '../history/ddl';
import { ensureLearn, LEARN_TABLES } from '../learn/ddl';
import { PG_DDL, PG_DERIVED_TABLES } from './ddl';

export type SaveOpts = {
  meta: Omit<BuildMeta, 'built_at' | 'state'>;
  cause: ChangeCause;
  full?: boolean;
  tick?: () => Promise<void>;
  /** Give the thread back when this many ms have passed (default 12). */
  sliceMs?: number;
  /** Rows per transaction (default 2,000). */
  txRows?: number;
  onProgress?: (done: number, total: number) => void;
  /** Keep the rows before and after in the change log (default: for decisions only). */
  withValues?: boolean;
};

/** Bumped whenever pg_vectors is written or emptied, so in-memory copies of the vectors are read again. */
export const vectorGen = { n: 0 };

/** A statement; its binds are built when it runs (so a 30x save never builds millions of binds in one go). */
type Op = { sql: string; params: Bind[] | (() => Bind[]); rows: number };
const bindsOf = (op: Op) => (typeof op.params === 'function' ? op.params() : op.params);
/** Insert rows `per` at a time: `INSERT … VALUES (?,?),(?,?)…`, one call for many rows. */
function inserts(head: string, cols: number, rows: Bind[][]): Op[] {
  return insertsOf(head, cols, rows);
}
/** As inserts, with each row built only when its statement runs. */
function insertsOf<T>(head: string, cols: number, items: readonly T[], row?: (x: T) => Bind[]): Op[] {
  const per = Math.max(1, Math.floor(MAX_BINDS / cols));
  const one = `(${Array(cols).fill('?').join(',')})`;
  const out: Op[] = [];
  for (let i = 0; i < items.length; i += per) {
    const n = Math.min(per, items.length - i);
    const at = i;
    out.push({ sql: `${head} VALUES ${Array(n).fill(one).join(',')}`, params: () => items.slice(at, at + n).flatMap((x) => (row ? row(x) : (x as unknown as Bind[]))), rows: n });
  }
  return out;
}
/** Delete rows by one key column, many keys per statement. */
function deletes(table: string, col: string, keys: Bind[]): Op[] {
  const out: Op[] = [];
  for (let i = 0; i < keys.length; i += MAX_BINDS) {
    const part = keys.slice(i, i + MAX_BINDS);
    out.push({ sql: `DELETE FROM ${table} WHERE ${col} IN (${part.map(() => '?').join(',')})`, params: part, rows: part.length });
  }
  return out;
}
/** Delete rows by a two-column key. */
function deletes2(table: string, a: string, b: string, keys: [Bind, Bind][]): Op[] {
  const out: Op[] = [];
  const per = Math.floor(MAX_BINDS / 2);
  for (let i = 0; i < keys.length; i += per) {
    const part = keys.slice(i, i + per);
    out.push({ sql: `DELETE FROM ${table} WHERE ${part.map(() => `(${a} = ? AND ${b} = ?)`).join(' OR ')}`, params: part.flat(), rows: part.length });
  }
  return out;
}

/** Run statements in transactions of about `txRows` rows, giving the thread back between them. */
async function runOps(sql: Sql, ops: Op[], o: SaveOpts) {
  const total = ops.reduce((s, x) => s + x.rows, 0);
  const txRows = o.txRows ?? 2000;
  const slice = o.sliceMs ?? 12;
  let done = 0;
  let last = Date.now();
  for (let i = 0; i < ops.length; ) {
    let n = 0;
    const start = i;
    while (i < ops.length && (n === 0 || n + ops[i].rows <= txRows)) n += ops[i++].rows;
    await sql.tx(async () => {
      for (let j = start; j < i; j++) await sql.run(ops[j].sql, ...bindsOf(ops[j]));
    });
    done += n;
    o.onProgress?.(done, total);
    if (o.tick && Date.now() - last >= slice) {
      await o.tick();
      last = Date.now();
    }
  }
}

/** What gets searched for a passage: its words, its section heading and its source's name. */
export const ftsText = (text: string, heading: string | null, title: string) => `${text}\n${heading ?? ''}\n${text.startsWith(title) ? '' : title}`;

const b = (x: boolean) => (x ? 1 : 0);
const scopeIs = (col: string, s: Scope) => (s === null ? `${col} IS NULL` : `${col} = ?`);
const sp = (s: Scope): Bind[] => (s === null ? [] : [s]);

/** The things named in each passage, in order, as one short key (pg_passages.mh). */
function mentionKeys(g: DerivedGraph): Map<string, string> {
  const by = new Map<string, string>();
  for (const m of g.mentions) by.set(m.passage_id, (by.get(m.passage_id) ?? '') + `${m.node_id}\u0001${m.quote}\u0001${m.n}\u0002`);
  for (const [k, v] of by) by.set(k, hash(v));
  return by;
}

const ready = new WeakSet<Sql>();

export type StoreOptions = {
  /** Props the schema marks `indexed`: each gets an expression index (query/rows.ts propIndexes). */
  indexedProps?: readonly string[];
};

export class SqlGraphStore implements GraphStore {
  constructor(
    readonly sql: Sql,
    readonly o: StoreOptions = {},
  ) {}

  /**
   * Create the tables; when their layout changed (PG_VERSION), drop and recreate the derived ones (they are
   * rebuilt from the app's rows). Vectors, decisions, suggestions, runs and the change log are kept. The older
   * knowledge base's vectors table is renamed in place the first time, so nothing is embedded again.
   */
  async ensure(): Promise<void> {
    const sql = this.sql;
    if (ready.has(sql)) return;
    await sql.exec('CREATE TABLE IF NOT EXISTS pg_schema (v INTEGER NOT NULL)');
    const v = (await sql.all<{ v: number }>('SELECT v FROM pg_schema LIMIT 1'))[0]?.v;
    if (v !== PG_VERSION) {
      await sql.tx(async () => {
        for (const t of PG_DERIVED_TABLES) await sql.run(`DROP TABLE IF EXISTS ${t}`);
        await sql.run('DELETE FROM pg_schema');
        await sql.run('INSERT INTO pg_schema (v) VALUES (?)', PG_VERSION);
      });
    }
    const tables = new Set((await sql.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('kb_vectors', 'pg_vectors')")).map((r) => r.name));
    if (tables.has('kb_vectors') && !tables.has('pg_vectors')) {
      await sql.tx(async () => {
        await sql.run('ALTER TABLE kb_vectors RENAME TO pg_vectors');
        await sql.run('ALTER TABLE pg_vectors RENAME COLUMN person_id TO scope');
        await sql.run('DROP INDEX IF EXISTS kb_vectors_person');
      });
      vectorGen.n++;
    }
    await sql.exec(PG_DDL);
    // What the query layer reads by (query/rows.ts), and an index per indexed prop.
    for (const q of [...QUERY_INDEXES, ...propIndexes(this.o.indexedProps ?? [])]) await sql.run(q);
    await ensureDecisions(sql);
    await ensureHistory(sql);
    await ensureLearn(sql);
    ready.add(sql);
  }

  async meta(scope: Scope): Promise<BuildMeta | null> {
    await this.ensure();
    const r = (await this.sql.all<BuildMeta>(`SELECT scope, sig, decisions_seq, schema_rev, name_sig, built_at, state FROM pg_meta WHERE ${scopeIs('scope', scope)}`, ...sp(scope)))[0];
    return r ? { ...r, state: r.state === 'ok' ? 'ok' : 'writing' } : null;
  }

  async save(g: DerivedGraph, o: SaveOpts): Promise<SaveResult> {
    const t0 = Date.now();
    await this.ensure();
    const sql = this.sql;
    const p = g.scope;
    if (p === null) throw new Error('save: a derived graph needs a scope');
    const now = Date.now();
    // Give the thread back between parts of the work before the writes, too (reads and diffs of a 30x graph).
    let lastTick = Date.now();
    const pause = async () => {
      if (o.tick && Date.now() - lastTick >= (o.sliceMs ?? 12)) {
        await o.tick();
        lastTick = Date.now();
      }
    };
    /** All rows of a scope's table, by primary key a page at a time. */
    const paged = async <T extends { id: string }>(cols: string, table: string, into: (r: T) => void) => {
      let after = '';
      for (;;) {
        const rows = await sql.all<T>(`SELECT ${cols} FROM ${table} WHERE +scope = ? AND id > ? ORDER BY id LIMIT 4000`, p, after);
        for (const r of rows) into(r);
        await pause();
        if (rows.length < 4000) return;
        after = rows[rows.length - 1].id;
      }
    };
    /** Rows whose key column is one of `keys`, a few hundred keys per read. */
    const byKeys = async <T,>(q: (marks: string) => string, keys: readonly string[], into: (r: T) => void) => {
      for (let i = 0; i < keys.length; i += 400) {
        const part = keys.slice(i, i + 400);
        for (const r of await sql.all<T>(q(part.map(() => '?').join(',')), ...part)) into(r);
        await pause();
      }
    };
    const run_id = o.cause.startsWith('run:') ? o.cause.slice(4) : null;
    const withValues = o.withValues ?? o.cause.startsWith('decision:');
    await sql.run(
      "INSERT OR REPLACE INTO pg_meta (scope, sig, built_at, name_sig, decisions_seq, schema_rev, state) VALUES (?, '', ?, NULL, 0, '', 'writing')",
      p,
      now,
    );
    await pause();
    const nodeById = new Map(g.nodes.map((n) => [n.id, n]));
    const mh = mentionKeys(g);
    await pause();
    const mentionsOf = new Map<string, DerivedGraph['mentions']>();
    for (const m of g.mentions) {
      const xs = mentionsOf.get(m.passage_id);
      if (xs) xs.push(m);
      else mentionsOf.set(m.passage_id, [m]);
    }
    const any = (await sql.all<{ n: number }>('SELECT count(*) AS n FROM (SELECT 1 FROM pg_nodes WHERE scope = ? LIMIT 1)', p))[0]?.n;
    const full = !!o.full || !any;
    let nextFts = ((await sql.all<{ r: number }>('SELECT rowid AS r FROM pg_fts ORDER BY rowid DESC LIMIT 1'))[0]?.r ?? 0) + 1;
    const ops: Op[] = [];
    let deleted = 0;

    // Nodes and edges: by content key (read even for a full save, so the change log is right).
    const hn = new Map<string, string>();
    await paged<{ id: string; h: string }>('id, h', 'pg_nodes', (r) => hn.set(r.id, r.h));
    const he = new Map<string, string>();
    await paged<{ id: string; h: string }>('id, h', 'pg_edges', (r) => he.set(r.id, r.h));
    const edgeIds = new Set(g.edges.map((e) => e.id));
    const ndPut = full ? g.nodes : g.nodes.filter((n) => hn.get(n.id) !== n.h);
    const ndGone = [...hn.keys()].filter((id) => !nodeById.has(id));
    await pause();
    const edPut = full ? g.edges : g.edges.filter((e) => he.get(e.id) !== e.h);
    await pause();
    const edGone = [...he.keys()].filter((id) => !edgeIds.has(id));
    await pause();

    // Passages, their full-text rows and the things named in them.
    type PH = { h: string; mh: string; fts: number | null };
    const hp = new Map<string, PH>();
    if (!full) await paged<{ id: string; h: string; mh: string; fts: number | null }>('id, h, mh, fts', 'pg_passages', (r) => hp.set(r.id, r));
    await pause();
    const pids = new Set(g.passages.map((x) => x.id));
    const pasPut = g.passages.filter((x) => hp.get(x.id)?.h !== x.h);
    const pasGone = full ? [] : [...hp.keys()].filter((id) => !pids.has(id));
    const menPut = g.passages.filter((x) => {
      const was = hp.get(x.id);
      return !was || was.h !== x.h || was.mh !== (mh.get(x.id) ?? '');
    });
    const menGoneP = [...pasGone, ...menPut.filter((x) => hp.has(x.id)).map((x) => x.id)];
    const ftsGone = [...pasGone, ...pasPut.map((x) => x.id)].map((id) => hp.get(id)?.fts).filter((x): x is number => x != null);

    await pause();
    // Names and proof: small, compared row by row.
    const names = new Map<string, [string, string]>();
    for (const x of g.names) names.set(`${x.node_id}\u0001${x.name}`, [x.node_id, x.name]);
    const hnm = new Map<string, string>();
    if (!full) await byKeys<{ node_id: string; name: string }>((m) => `SELECT node_id, name FROM pg_names WHERE node_id IN (${m})`, [...hn.keys()], (r) => hnm.set(`${r.node_id}\u0001${r.name}`, ''));
    const nmPut = [...names].filter(([k]) => !hnm.has(k)).map(([, v]) => v);
    const nmGone = [...hnm.keys()].filter((k) => !names.has(k)).map((k) => k.split('\u0001') as [string, string]);
    await pause();
    const proof = new Map<string, [string, string, string]>();
    for (const x of g.proofs) if (!proof.has(`${x.edge_id}\u0001${x.passage_id}`)) proof.set(`${x.edge_id}\u0001${x.passage_id}`, [x.edge_id, x.passage_id, x.quote]);
    await pause();
    const hpr = new Map<string, string>();
    if (!full) await byKeys<{ edge_id: string; passage_id: string; quote: string }>((m) => `SELECT edge_id, passage_id, quote FROM pg_proof WHERE edge_id IN (${m})`, [...he.keys()], (r) => hpr.set(`${r.edge_id}\u0001${r.passage_id}`, r.quote));
    const prPut = [...proof].filter(([k, v]) => hpr.get(k) !== v[2]).map(([, v]) => v);
    await pause();
    const prGone = [...hpr.keys()].filter((k) => !proof.has(k)).map((k) => k.split('\u0001') as [string, string]);

    // The change log.
    const before = new Map<string, string>();
    if (withValues) {
      const ids = [...ndPut.filter((n) => hn.has(n.id)).map((n) => n.id), ...ndGone];
      for (let i = 0; i < ids.length; i += MAX_BINDS) {
        const part = ids.slice(i, i + MAX_BINDS);
        for (const r of await sql.all<Record<string, unknown>>(`SELECT * FROM pg_nodes WHERE id IN (${part.map(() => '?').join(',')})`, ...part)) before.set(String(r.id), JSON.stringify(nodeOfRow(r)));
        await pause();
      }
      const eids = [...edPut.filter((e) => he.has(e.id)).map((e) => e.id), ...edGone];
      for (let i = 0; i < eids.length; i += MAX_BINDS) {
        const part = eids.slice(i, i + MAX_BINDS);
        for (const r of await sql.all<Record<string, unknown>>(`SELECT * FROM pg_edges WHERE id IN (${part.map(() => '?').join(',')})`, ...part)) before.set(String(r.id), JSON.stringify(edgeOfRow(r)));
        await pause();
      }
    }
    // The change log: rows built (and bodies turned to text) only when they are written.
    type Change = [op: 'add' | 'update' | 'remove', target: 'node' | 'edge', id: string, after: GNode | GEdge | null];
    const changes: Change[] = [];
    const log = (op: Change[0], target: Change[1], id: string, after: Change[3]) => changes.push([op, target, id, after]);
    const changeRow = ([op, target, id, after]: Change): Bind[] => [p, now, op, target, id, o.cause, withValues ? (before.get(id) ?? null) : null, withValues && after ? JSON.stringify(after) : null];
    for (const n of ndPut) if (hn.get(n.id) !== n.h) log(hn.has(n.id) ? 'update' : 'add', 'node', n.id, n);
    for (const id of ndGone) log('remove', 'node', id, null);
    await pause();
    for (const e of edPut) if (he.get(e.id) !== e.h) log(he.has(e.id) ? 'update' : 'add', 'edge', e.id, e);
    for (const id of edGone) log('remove', 'edge', id, null);

    await pause();
    // Deletes first, then inserts (a replaced row is deleted, then written again).
    if (full) await sql.tx(() => dropRows(sql, p));
    else {
      ops.push(...deletes('pg_nodes', 'id', ndGone));
      ops.push(...deletes('pg_fts', 'rowid', ftsGone));
      ops.push(...deletes('pg_mentions', 'passage_id', menGoneP));
      ops.push(...deletes('pg_passages', 'id', pasGone));
      ops.push(...deletes2('pg_names', 'node_id', 'name', nmGone));
      ops.push(...deletes('pg_proof', 'edge_id', edGone));
      ops.push(...deletes2('pg_proof', 'edge_id', 'passage_id', prGone));
      ops.push(...deletes('pg_edges', 'id', edGone));
      deleted = ops.reduce((n, x) => n + x.rows, 0);
    }
    const rid = (x: string | null) => x ?? run_id;
    ops.push(
      ...insertsOf(
        'INSERT OR REPLACE INTO pg_nodes (id, scope, layer, kind, key, name, code_system, code, state, first_on, last_on, ended, sensitive, suggested, props, origin, run_id, h, updated_at)',
        19,
        ndPut,
        (n) => [n.id, p, n.layer, n.kind, n.key, n.name, n.code_system, n.code, n.state, n.first_on, n.last_on, n.ended, b(n.sensitive), b(n.suggested), JSON.stringify(n.props ?? {}), n.origin, rid(n.run_id), n.h, now],
      ),
    );
    const ftsOf = new Map<string, number>();
    for (const x of pasPut) ftsOf.set(x.id, nextFts++);
    const srcHash = (x: Passage) => String(nodeById.get(x.source_id)?.props?.text_hash ?? '');
    ops.push(
      ...insertsOf(
        'INSERT OR REPLACE INTO pg_passages (id, source_node, scope, n, page, pos_start, pos_end, on_date, text, heading, sensitive, src_hash, h, mh, fts)',
        15,
        pasPut,
        (x) => [x.id, x.source_id, p, x.n, x.page, x.start, x.end, x.on_date, x.text, x.heading, b(x.sensitive), srcHash(x), x.h, mh.get(x.id) ?? '', ftsOf.get(x.id)!],
      ),
    );
    // A passage whose words are the same but whose named things changed: just its mention key.
    for (const x of menPut) if (!ftsOf.has(x.id)) ops.push({ sql: 'UPDATE pg_passages SET mh = ? WHERE id = ?', params: [mh.get(x.id) ?? '', x.id], rows: 1 });
    ops.push(...insertsOf('INSERT INTO pg_fts (rowid, text, ref, scope, day)', 5, pasPut, (x) => [ftsOf.get(x.id)!, ftsText(x.text, x.heading, nodeById.get(x.source_id)?.name ?? ''), x.id, p, x.on_date ?? '']));
    ops.push(...insertsOf('INSERT OR IGNORE INTO pg_mentions (node_id, passage_id, scope, quote, n, day, doc)', 7, menPut.flatMap((x) => mentionsOf.get(x.id) ?? []), (m) => [m.node_id, m.passage_id, p, m.quote, m.n, m.day, b(m.doc)]));
    ops.push(...inserts('INSERT OR IGNORE INTO pg_names (node_id, scope, name)', 3, nmPut.map(([t, n]) => [t, p, n])));
    ops.push(
      ...insertsOf(
        'INSERT OR REPLACE INTO pg_edges (id, scope, a, rel, b, confidence, weight, suggested, valid_from, valid_until, last_seen, sensitive, origin, run_id, h, updated_at)',
        16,
        edPut,
        (e) => [e.id, p, e.a, e.rel, e.b, e.confidence, e.weight, b(e.suggested), e.valid_from, e.valid_until, e.last_seen, b(e.sensitive), e.origin, rid(e.run_id), e.h, now],
      ),
    );
    ops.push(...inserts('INSERT OR REPLACE INTO pg_proof (edge_id, passage_id, quote)', 3, prPut));
    ops.push(...insertsOf('INSERT INTO pg_changes (scope, at, op, target, id, cause, before, after)', 8, changes, changeRow));
    await runOps(sql, ops, o);
    // Quarantine: what this build set aside, and nothing older (it clears when it stops being made).
    await sql.tx(async () => {
      await sql.run('DELETE FROM pg_quarantine WHERE scope = ?', p);
      for (const op of inserts(
        'INSERT OR REPLACE INTO pg_quarantine (id, scope, target, item, rule, message, origin, run_id, at)',
        9,
        g.quarantine.map((q) => [q.id, p, q.target, JSON.stringify(q.item), q.rule, q.message, q.origin, q.run_id, q.at]),
      ))
        await sql.run(op.sql, ...bindsOf(op));
      await sql.run(
        "INSERT OR REPLACE INTO pg_meta (scope, sig, built_at, name_sig, decisions_seq, schema_rev, state) VALUES (?, ?, ?, ?, ?, ?, 'ok')",
        p,
        o.meta.sig,
        Date.now(),
        o.meta.name_sig,
        o.meta.decisions_seq,
        o.meta.schema_rev,
      );
    });
    const written = ops.reduce((n, x) => n + x.rows, 0) - deleted - changes.length;
    const updated = ndPut.filter((n) => hn.has(n.id)).length + edPut.filter((e) => he.has(e.id)).length;
    return { full, inserted: written - updated, updated, deleted, passages: pasPut.length, ms: Date.now() - t0 };
  }

  /**
   * Save the shared graph (scope null: the app's approved library pages, the same for everyone on the phone).
   * Small, so it is replaced whole, and only when its content changed (`sig`). Returns whether it was written.
   */
  async saveShared(g: DerivedGraph, sig: string): Promise<boolean> {
    if (g.scope !== null) throw new Error('saveShared: the shared graph has scope null');
    await this.ensure();
    const sql = this.sql;
    const META = '@shared';
    const was = (await sql.all<{ sig: string; state: string }>('SELECT sig, state FROM pg_meta WHERE scope = ?', META))[0];
    if (was?.sig === sig && was.state === 'ok') return false;
    const now = Date.now();
    await sql.tx(async () => {
      await sql.run('DELETE FROM pg_proof WHERE edge_id IN (SELECT id FROM pg_edges WHERE scope IS NULL)');
      for (const t of ['pg_nodes', 'pg_names', 'pg_edges', 'pg_passages', 'pg_mentions', 'pg_fts']) await sql.run(`DELETE FROM ${t} WHERE scope IS NULL`);
      let fts = ((await sql.all<{ r: number }>('SELECT rowid AS r FROM pg_fts ORDER BY rowid DESC LIMIT 1'))[0]?.r ?? 0) + 1;
      const ftsOf = new Map(g.passages.map((x) => [x.id, fts++]));
      const nodeById = new Map(g.nodes.map((n) => [n.id, n]));
      const ops = [
        ...insertsOf('INSERT OR REPLACE INTO pg_nodes (id, scope, layer, kind, key, name, code_system, code, state, first_on, last_on, ended, sensitive, suggested, props, origin, run_id, h, updated_at)', 19, g.nodes, (n) => [n.id, null, n.layer, n.kind, n.key, n.name, n.code_system, n.code, n.state, n.first_on, n.last_on, n.ended, b(n.sensitive), b(n.suggested), JSON.stringify(n.props ?? {}), n.origin, n.run_id, n.h, now]),
        ...insertsOf('INSERT OR IGNORE INTO pg_names (node_id, scope, name)', 3, g.names, (x) => [x.node_id, null, x.name]),
        ...insertsOf('INSERT OR REPLACE INTO pg_passages (id, source_node, scope, n, page, pos_start, pos_end, on_date, text, heading, sensitive, src_hash, h, mh, fts)', 15, g.passages, (x) => [x.id, x.source_id, null, x.n, x.page, x.start, x.end, x.on_date, x.text, x.heading, b(x.sensitive), '', x.h, '', ftsOf.get(x.id)!]),
        ...insertsOf('INSERT INTO pg_fts (rowid, text, ref, scope, day)', 5, g.passages, (x) => [ftsOf.get(x.id)!, ftsText(x.text, x.heading, nodeById.get(x.source_id)?.name ?? ''), x.id, null, x.on_date ?? '']),
        ...insertsOf('INSERT OR IGNORE INTO pg_mentions (node_id, passage_id, scope, quote, n, day, doc)', 7, g.mentions, (m) => [m.node_id, m.passage_id, null, m.quote, m.n, m.day, b(m.doc)]),
        ...insertsOf('INSERT OR REPLACE INTO pg_edges (id, scope, a, rel, b, confidence, weight, suggested, valid_from, valid_until, last_seen, sensitive, origin, run_id, h, updated_at)', 16, g.edges, (e) => [e.id, null, e.a, e.rel, e.b, e.confidence, e.weight, b(e.suggested), e.valid_from, e.valid_until, e.last_seen, b(e.sensitive), e.origin, e.run_id, e.h, now]),
        ...insertsOf('INSERT OR REPLACE INTO pg_proof (edge_id, passage_id, quote)', 3, g.proofs, (x) => [x.edge_id, x.passage_id, x.quote]),
      ];
      for (const op of ops) await sql.run(op.sql, ...bindsOf(op));
      await sql.run("INSERT OR REPLACE INTO pg_meta (scope, sig, built_at, name_sig, decisions_seq, schema_rev, state) VALUES (?, ?, ?, NULL, 0, '', 'ok')", META, sig, now);
    });
    return true;
  }

  async passage(id: string): Promise<Passage | null> {
    await this.ensure();
    const r = (await this.sql.all<Record<string, unknown>>('SELECT * FROM pg_passages WHERE id = ?', id))[0];
    return r ? passageOfRow(r) : null;
  }

  async quarantine(scope: Scope): Promise<Quarantined[]> {
    await this.ensure();
    const rows = await this.sql.all<Record<string, unknown>>(`SELECT * FROM pg_quarantine WHERE ${scopeIs('scope', scope)} ORDER BY at, id`, ...sp(scope));
    return rows.map((r) => ({
      id: String(r.id),
      scope: (r.scope as string | null) ?? null,
      target: r.target === 'edge' ? 'edge' : 'node',
      item: JSON.parse(String(r.item)),
      rule: String(r.rule),
      message: String(r.message),
      origin: r.origin as Quarantined['origin'],
      run_id: (r.run_id as string | null) ?? null,
      at: Number(r.at),
    }));
  }

  /** Forget a scope everywhere (docs/design.md §7c rule 5). */
  async dropScope(scope: string): Promise<void> {
    await this.ensure();
    const sql = this.sql;
    await sql.tx(async () => {
      await dropRows(sql, scope);
      await sql.run('DELETE FROM pg_group_text WHERE group_id IN (SELECT id FROM pg_groups WHERE scope = ?)', scope);
      for (const t of ['pg_vectors', 'pg_meta', 'pg_quarantine', 'pg_decisions', 'pg_suggestions', 'pg_runs', 'pg_changes', 'pg_groups', ...LEARN_TABLES]) await sql.run(`DELETE FROM ${t} WHERE scope = ?`, scope);
    });
    vectorGen.n++;
  }

  /**
   * The names last found in each stored passage, read back from pg_mentions, so a rebuild after the app was
   * closed does not read every passage again. Only when they were found with the same names (`nameSig`).
   */
  async loadFound(scope: string, nameSig: string, o: { tick?: () => Promise<void>; sliceMs?: number } = {}): Promise<{ nameSig: string; found: Map<string, { h: string; found: [string, string][] }> }> {
    await this.ensure();
    let last = Date.now();
    const pause = async () => {
      if (o.tick && Date.now() - last >= (o.sliceMs ?? 12)) {
        await o.tick();
        last = Date.now();
      }
    };
    // A page at a time, giving the thread back between pages (a 30x graph has ~100k mentions).
    const found = new Map<string, { h: string; found: [string, string][] }>();
    for (let after = ''; ; ) {
      const rows = await this.sql.all<{ id: string; h: string }>('SELECT id, h FROM pg_passages WHERE +scope = ? AND id > ? ORDER BY id LIMIT 4000', scope, after);
      for (const r of rows) found.set(r.id, { h: r.h, found: [] });
      await pause();
      if (rows.length < 4000) break;
      after = rows[rows.length - 1].id;
    }
    const ids = [...found.keys()];
    for (let i = 0; i < ids.length; i += 400) {
      const part = ids.slice(i, i + 400);
      const ms = await this.sql.all<{ p: string; t: string; q: string }>(`SELECT passage_id AS p, node_id AS t, quote AS q FROM pg_mentions WHERE passage_id IN (${part.map(() => '?').join(',')}) AND n >= 0 ORDER BY passage_id, n`, ...part);
      for (const m of ms) found.get(m.p)?.found.push([m.t, m.q]);
      await pause();
    }
    return { nameSig, found };
  }
}

/** Every derived row of one scope (not its vectors, decisions or history). */
async function dropRows(sql: Sql, scope: string) {
  await sql.run('DELETE FROM pg_proof WHERE edge_id IN (SELECT id FROM pg_edges WHERE scope = ?)', scope);
  for (const t of ['pg_nodes', 'pg_names', 'pg_edges', 'pg_passages', 'pg_mentions']) await sql.run(`DELETE FROM ${t} WHERE scope = ?`, scope);
  await sql.run('DELETE FROM pg_fts WHERE scope = ?', scope);
}

const bool = (v: unknown) => v === 1 || v === true || v === '1';
export function nodeOfRow(r: Record<string, unknown>): GNode {
  return {
    id: String(r.id),
    scope: (r.scope as string | null) ?? null,
    layer: r.layer as GNode['layer'],
    kind: String(r.kind),
    key: String(r.key),
    name: String(r.name),
    code_system: (r.code_system as string | null) ?? null,
    code: (r.code as string | null) ?? null,
    state: r.state as GNode['state'],
    first_on: (r.first_on as string | null) ?? null,
    last_on: (r.last_on as string | null) ?? null,
    ended: (r.ended as string | null) ?? null,
    sensitive: bool(r.sensitive),
    suggested: bool(r.suggested),
    props: r.props ? JSON.parse(String(r.props)) : {},
    origin: r.origin as GNode['origin'],
    run_id: (r.run_id as string | null) ?? null,
    h: String(r.h),
    updated_at: Number(r.updated_at),
  };
}
export function edgeOfRow(r: Record<string, unknown>): GEdge {
  return {
    id: String(r.id),
    scope: (r.scope as string | null) ?? null,
    a: String(r.a),
    rel: String(r.rel),
    b: String(r.b),
    confidence: Number(r.confidence),
    weight: Number(r.weight),
    suggested: bool(r.suggested),
    valid_from: (r.valid_from as string | null) ?? null,
    valid_until: (r.valid_until as string | null) ?? null,
    last_seen: (r.last_seen as string | null) ?? null,
    sensitive: bool(r.sensitive),
    origin: r.origin as GEdge['origin'],
    run_id: (r.run_id as string | null) ?? null,
    h: String(r.h),
    updated_at: Number(r.updated_at),
  };
}
export function passageOfRow(r: Record<string, unknown>): Passage {
  return {
    id: String(r.id),
    source_id: String(r.source_node),
    scope: (r.scope as string | null) ?? null,
    n: Number(r.n),
    page: r.page == null ? null : Number(r.page),
    start: Number(r.pos_start),
    end: Number(r.pos_end),
    on_date: (r.on_date as string | null) ?? null,
    text: String(r.text),
    heading: (r.heading as string | null) ?? null,
    sensitive: bool(r.sensitive),
    h: String(r.h),
  };
}

/** The store over an app's `Sql`. One per database connection. */
export const graphStore = (sql: Sql, o?: StoreOptions) => new SqlGraphStore(sql, o);
