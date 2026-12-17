/**
 * pocket-graph: the derivation (docs/design.md §1b). Pure: the app's rows for one scope in, every node, edge,
 * passage and mention the graph will hold out, so the same code runs on the phone and in tests.
 *
 *  1. Rows → record and source nodes (plug-in `records`). A source's long text is cut into passages
 *     (chunk.ts) that keep their page and character offsets; a record is one passage (its one line), so a
 *     row and a page are found and cited the same way.
 *  2. Records grouped into things (plug-in `thingKey`); merge, split, not-mine and rename decisions apply
 *     here. Names in text that no row has yet (plug-in `textThings`) become "mentioned" things when found.
 *  3. Mentions: every passage is read for every name of every thing (whole words, misspellings fixed by the
 *     plug-in), and the exact words found are kept. The last run's `cache` is reused for passages that did
 *     not change while the names looked for are the same.
 *  4. Edges: record → its thing (`is`), the plug-in's rules (`edges`), things named together in a source
 *     passage ("mentioned with", weighted by how often), the plug-in's name rules; an edge to something that
 *     ended ends the last day a row showed it.
 *  5. AI suggestions still waiting, then edge decisions (add, remove, fix, confirm, reject).
 *  6. Schema check (when given): misfits throw or go to quarantine.
 *
 * `deriveSteps` is a generator: `deriveAsync` gives the JS thread back between batches. Every step is linear
 * in the number of rows (maps, never a search of a list per row).
 */
import { chunk } from './chunk';
import { fold as coreFold, tokSpans } from './fold';
import { checkDerived } from '../schema/check';
import { edgeId, hash, nodeId, type DerivedGraph, type GEdge, type GNode, type IsoDay, type Mention, type NodeName, type Origin, type Passage, type Proof } from '../core/model';
import type { EdgeIn, RecordIn } from '../core/plugin';
import type { Decision, EdgeKey } from '../core/decisions';
import type { DeriveCtxX, DeriveOpts, DeriveOut, DeriveStep, PluginX, SourceCut, ThingView } from './types';

/** Rel of a record to the thing it is. */
export const IS_REL = 'is';
/** Rel of two things named in the same source passage. */
export const CO_MENTION_REL = 'mentioned with';
/** Rels that never end with their ends. */
const TIMELESS = new Set([CO_MENTION_REL, 'about']);

/** A passage's id: the source or record ref and its order. Stable, so meaning vectors are kept. */
export const passageId = (ref: string, n: number) => `s:${ref}#${n}`;
/** A passage's key: changes when anything saved for it (its row, its search text) would. */
const passageKey = (sid: string, textHash: string, title: string, c: { n: number; page: number | null; start: number; end: number; heading: string | null }, on: string | null, sensitive: number) =>
  hash(`${sid}|${textHash}|${c.n}|${c.page}|${c.start}|${c.end}|${on}|${sensitive}|${c.heading ?? ''}|${title}`);

/** The rows of one scope as a derived graph (synchronous). The same as running `deriveSteps` to the end. */
export function derive<Rows>(plugin: PluginX<Rows>, rows: Rows, scope: string, opts: DeriveOpts = {}): DeriveOut {
  const it = deriveSteps(plugin, rows, scope, opts);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
  }
}

/** The same, giving the JS thread back (`tick`) when `sliceMs` has passed since the last time. */
export async function deriveAsync<Rows>(
  plugin: PluginX<Rows>,
  rows: Rows,
  scope: string,
  opts: DeriveOpts & { tick?: () => Promise<void>; sliceMs?: number; onProgress?: (s: DeriveStep) => void } = {},
): Promise<DeriveOut> {
  const tick = opts.tick ?? (() => new Promise<void>((r) => setTimeout(r, 0)));
  const slice = opts.sliceMs ?? 12;
  let last = Date.now();
  const it = deriveSteps(plugin, rows, scope, opts);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
    opts.onProgress?.(r.value);
    if (Date.now() - last >= slice || r.value.before === 'heavy') {
      await tick();
      last = Date.now();
    }
  }
}

type Thing = { node: GNode; names: Set<string> };
type Link = GEdge & { proof: Map<string, string> };

/** The derivation in steps. Progress only counts up (a later part never reports less done than an earlier one). */
export function* deriveSteps<Rows>(plugin: PluginX<Rows>, rows: Rows, scope: string, opts: DeriveOpts = {}): Generator<DeriveStep, DeriveOut> {
  const it = stepsOf(plugin, rows, scope, opts);
  let done = 0;
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
    done = Math.max(done, Math.min(r.value.done, r.value.total || r.value.done));
    yield { ...r.value, done: r.value.total ? Math.min(done, r.value.total) : r.value.done };
  }
}

function* stepsOf<Rows>(plugin: PluginX<Rows>, rows: Rows, scope: string, opts: DeriveOpts = {}): Generator<DeriveStep, DeriveOut> {
  const tm = opts.timing;
  let t0 = Date.now();
  const lap = (k: string) => {
    if (tm) tm[k] = (tm[k] ?? 0) + Date.now() - t0;
    t0 = Date.now();
  };
  const fold = plugin.fold ?? coreFold;
  const now = opts.now?.() ?? 0;
  const today = opts.today ?? new Date(opts.now?.() ?? Date.now()).toISOString().slice(0, 10);

  // ---- Decisions by what they apply to (docs/design.md §4): identity ones here, edge ones at the end.
  const decisions = [...(opts.decisions ?? [])].filter((d) => d.scope === scope && d.undone_at == null).sort((a, b) => a.seq - b.seq);
  const alias = new Map<string, string>();
  const splits = new Map<string, { key: string; name: string; id: string }>();
  const dropThing = new Map<string, string>();
  const dropRecord = new Map<string, string>();
  const renames = new Map<string, { name: string; id: string }>();
  for (const d of decisions) {
    if (d.kind === 'merge' && d.from !== d.into) alias.set(d.from, d.into);
    else if (d.kind === 'split') for (const r of d.records) splits.set(`${d.thing}\u0001${r}`, { key: `split:${d.id}`, name: d.name, id: d.id });
    else if (d.kind === 'not_mine') {
      if ('record' in d.target) dropRecord.set(d.target.record, d.id);
      else dropThing.set(d.target.thing, d.id);
    } else if (d.kind === 'reject' && 'thing' in d.target) dropThing.set(d.target.thing, d.id);
    else if (d.kind === 'rename') renames.set(d.thing, { name: d.name, id: d.id });
  }
  const keyOf = (k: string) => {
    for (let i = 0; i < 16 && alias.has(k); i++) k = alias.get(k)!;
    return k;
  };
  const used = new Set<string>();

  // ---- 0. The plug-in's own up-front work, in steps.
  if (plugin.prepare) {
    const steps = plugin.prepare(rows, scope)[Symbol.iterator]();
    while (!steps.next().done) yield { done: 0, total: 0 };
  }

  // ---- 1. Records and sources, their passages.
  const recs = (plugin.recordSteps ? yield* stepped(plugin.recordSteps(rows, scope), 0) : plugin.records(rows, scope)).filter((r) => {
    const by = dropRecord.get(r.ref);
    if (by) used.add(by);
    return !by;
  });
  const total = recs.length;
  yield { done: 0, total };
  lap('records');
  const nodes: GNode[] = [];
  const byId = new Map<string, GNode>();
  const passages: Passage[] = [];
  const passagesBy = new Map<string, Passage[]>();
  const textBy = new Map<string, string>();
  const ownPassage = new Map<string, string>();
  const docs = new Map<string, SourceCut>();
  const ownDayFrom = 4;
  let read = 0;
  for (const r of recs) {
    const id = nodeId(scope, r.layer, r.ref);
    const sid = `s:${r.ref}`;
    const sens = r.sensitive ? 1 : 0;
    const text = r.text;
    let th: string;
    let ps: Passage[];
    if (r.layer === 'source') {
      const on = r.date;
      // The same text as last time (compared whole, so never wrong): its passages as they were.
      const key = `${r.name}|${on}|${sens}|${opts.chunkTarget ?? ''}`;
      const was = opts.cache?.docs?.get(r.ref);
      let cut: SourceCut;
      if (was && was.key === key && was.text === text) cut = was;
      else {
        const textHash = hash(text);
        const cs = chunk(text, { target: opts.chunkTarget });
        const out: Passage[] = [];
        for (const c of cs) {
          // A long source (years of entries) dates each passage by its own words.
          const pOn = (cs.length >= ownDayFrom ? plugin.dayOf?.(c.text, { sourceDay: on, scope }) : null) ?? on;
          const s = sens || (plugin.isSensitiveText?.(c.text) ? 1 : 0);
          out.push({ id: passageId(r.ref, c.n), source_id: id, scope, n: c.n, page: c.page, start: c.start, end: c.end, on_date: pOn, text: c.text, heading: c.heading, sensitive: !!s, h: passageKey(sid, textHash, r.name, c, pOn, s) });
        }
        cut = { text, key, textHash, passages: out };
      }
      docs.set(r.ref, cut);
      th = cut.textHash;
      ps = cut.passages;
      if (++read % 50 === 0) yield { done: read, total };
    } else {
      th = hash(text);
      const c = { n: 0, page: null, start: 0, end: text.length, heading: null };
      ps = [{ id: passageId(r.ref, 0), source_id: id, scope, n: 0, page: null, start: 0, end: text.length, on_date: r.date, text, heading: null, sensitive: !!sens, h: passageKey(sid, th, r.name, c, r.date, sens) }];
      ownPassage.set(r.ref, ps[0].id);
    }
    const node: GNode = {
      id,
      scope,
      layer: r.layer,
      kind: r.kind,
      key: r.ref,
      name: r.name,
      code_system: null,
      code: null,
      state: r.ended != null ? 'past' : 'current',
      first_on: r.date,
      last_on: r.date,
      ended: r.ended,
      sensitive: !!r.sensitive,
      suggested: !!r.suggested,
      props: { ...r.props, text_hash: th },
      origin: r.origin,
      run_id: r.run_id ?? opts.run_id ?? null,
      h: '',
      updated_at: now,
    };
    nodes.push(node);
    byId.set(id, node);
    textBy.set(r.ref, text);
    passagesBy.set(r.ref, ps);
    for (const p of ps) passages.push(p);
  }
  lap('passages');
  yield { done: total, total };

  // ---- 2. Things from records.
  const things = new Map<string, Thing>();
  const isLinks: EdgeIn[] = [];
  const thingOfRef = new Map<string, string>();
  const tid = (key: string) => nodeId(scope, 'thing', key);
  const newThing = (key: string, kind: string, name: string, o: Partial<GNode> = {}): Thing => {
    const node: GNode = { id: tid(key), scope, layer: 'thing', kind, key, name, code_system: null, code: null, state: 'past', first_on: null, last_on: null, ended: null, sensitive: false, suggested: true, props: {}, origin: 'rule:things', run_id: opts.run_id ?? null, h: '', updated_at: now, ...o };
    return { node, names: new Set() };
  };
  let rk = 0;
  for (const r of recs) {
    if (++rk % 3000 === 0) yield { done: total, total };
    const t = plugin.thingKey(r);
    if (!t) continue;
    let key = keyOf(t.key);
    let name = t.name;
    const sp = splits.get(`${key}\u0001${r.ref}`);
    if (sp) {
      used.add(sp.id);
      key = sp.key;
      name = sp.name;
    }
    const drop = dropThing.get(key);
    if (drop) {
      used.add(drop);
      continue;
    }
    if (alias.has(t.key)) for (const d of decisions) if (d.kind === 'merge' && d.from === t.key) used.add(d.id);
    const id = tid(key);
    let th = things.get(id);
    if (!th) {
      th = newThing(key, t.kind, name, { code_system: t.code?.system ?? null, code: t.code?.code ?? null, origin: `record:${r.ref}` as Origin });
      things.set(id, th);
    }
    const n = th.node;
    // A code standing in for a name ('name' system) gives way to a real one.
    if ((!n.code || n.code_system === 'name') && t.code && t.code.system !== 'name') {
      n.code_system = t.code.system;
      n.code = t.code.code;
    }
    for (const x of t.names) {
      const f = fold(x);
      if (f) th.names.add(f);
    }
    if (r.sensitive) n.sensitive = true;
    if (!r.suggested) n.suggested = false;
    if (r.ended == null || t.state === 'current') n.state = 'current';
    if (r.date) {
      if (!n.first_on || r.date < n.first_on) n.first_on = r.date;
      if (!n.last_on || r.date > n.last_on) n.last_on = r.date;
    }
    if (plugin.thingProps) {
      // The hook sees what earlier records set and returns what to set now (it may overwrite).
      Object.assign(n.props, plugin.thingProps(r, t, n.props));
    }
    isLinks.push({ a: nodeId(scope, r.layer, r.ref), rel: IS_REL, b: id, origin: `record:${r.ref}` as Origin, valid_from: r.date });
    thingOfRef.set(r.ref, id);
  }
  // Things records name besides themselves: made as 'mentioned' when no record is them.
  if (plugin.alsoThings)
    for (const r of recs)
      for (const t of plugin.alsoThings(r)) {
        const key = keyOf(t.key);
        if (dropThing.has(key)) continue;
        const id = tid(key);
        let th = things.get(id);
        if (!th) {
          th = newThing(key, t.kind, t.name, { state: 'mentioned', suggested: false, code_system: t.code?.system ?? null, code: t.code?.code ?? null, origin: `record:${r.ref}` as Origin });
          things.set(id, th);
        }
        // A state the plug-in knows (a place named on a current row is current too): current wins.
        if (t.state && th.node.state !== 'current' && (th.node.state === 'mentioned' || t.state === 'current')) th.node.state = t.state;
        for (const x of t.names) {
          const f = fold(x);
          if (f) th.names.add(f);
        }
        if (r.sensitive) th.node.sensitive = true;
      }
  // Mention-only things: created only when a passage names them.
  const textThing = new Map<string, { key: string; kind: string; name: string; names: string[] }>();
  for (const t of plugin.textThings()) {
    const key = keyOf(t.key);
    if (dropThing.has(key)) continue;
    if (!things.has(tid(key)) && !textThing.has(tid(key))) textThing.set(tid(key), { ...t, key });
  }
  // Renames: the new name is shown and found; the old ones stay searchable.
  for (const [key, rn] of renames) {
    const th = things.get(tid(keyOf(key)));
    if (!th) continue;
    used.add(rn.id);
    th.node.name = rn.name;
    th.names.add(fold(rn.name));
  }

  // A mention-only thing that a record already holds under another key (a test kept by its code, named in a note
  // by its name) is that record's thing: its names go there, so a note's mention and the rows meet in one thing.
  const recordedName = new Map<string, string>();
  for (const th of things.values()) for (const x of th.names) if (!recordedName.has(`${th.node.kind}|${x}`)) recordedName.set(`${th.node.kind}|${x}`, th.node.id);
  for (const [id, t] of [...textThing]) {
    const same = t.names.map((x) => recordedName.get(`${t.kind}|${fold(x)}`)).find((x): x is string => !!x);
    if (!same) continue;
    for (const x of t.names) things.get(same)!.names.add(fold(x));
    textThing.delete(id);
  }

  yield { done: total, total };
  // ---- 3. Mentions.
  const nameIndex = new Map<string, Set<string>>();
  const addName = (x: string, id: string) => {
    const k = fold(x);
    if (!k || plugin.weakName?.(k)) return;
    const s = nameIndex.get(k);
    if (s) s.add(id);
    else nameIndex.set(k, new Set([id]));
  };
  for (const th of things.values()) for (const x of th.names) addName(x, th.node.id);
  for (const [id, t] of textThing) for (const x of t.names) addName(x, id);
  let maxN = 1;
  // The most words a name starting with each word has, so most words are looked up once.
  const firstMax = new Map<string, number>();
  for (const k of nameIndex.keys()) {
    const ws = k.split(' ');
    if (ws.length > maxN) maxN = ws.length;
    if (ws.length > (firstMax.get(ws[0]) ?? 0)) firstMax.set(ws[0], ws.length);
  }
  maxN = Math.min(5, maxN);
  const ownWords = [...new Set([...things.values()].flatMap((t) => [...t.names].flatMap((x) => x.split(' '))).filter((w) => w.length >= 5))];
  // What the mentions depend on besides the passage: when this is the same, last run's are reused.
  const nameSig = hash(`${[...nameIndex].map(([k, ids]) => `${k}=${[...ids].join(',')}`).join('|')}#${ownWords.join(',')}`);
  const reuse = opts.cache && opts.cache.nameSig === nameSig ? opts.cache.found : null;
  const spell = new Map<string, string | null>();
  const fix = (w: string) => {
    let f = spell.get(w);
    if (f === undefined) spell.set(w, (f = plugin.fixWord?.(w, ownWords) ?? null));
    return f;
  };
  const scan = (text: string): [string, string][] => {
    const words = tokSpans(text);
    const found = new Map<string, string>();
    for (let i = 0; i < words.length; i++) {
      const top = Math.min(maxN, firstMax.get(words[i].w) ?? 1, words.length - i);
      for (let n = top; n >= 1; n--) {
        let key = words[i].w;
        for (let j = 1; j < n; j++) key += ' ' + words[i + j].w;
        let ids = nameIndex.get(key);
        if (!ids && n === 1 && key.length >= 5) {
          const f = fix(key);
          if (f) ids = nameIndex.get((key = f));
        }
        if (ids) {
          const quote = text.slice(words[i].s, words[i + n - 1].e);
          for (const id of ids) if (!found.has(id)) found.set(id, quote);
          i += n - 1;
          break;
        }
      }
    }
    return [...found];
  };
  lap('things');
  const found: { node_id: string; passage_id: string; quote: string; n: number }[] = [];
  const passageThings = new Map<string, string[]>();
  const foundBy = new Map<string, { h: string; found: [string, string][] }>();
  let reused = 0;
  let lastSource = '';
  for (let k = 0; k < passages.length; k++) {
    const ps = passages[k];
    const was = reuse?.get(ps.id);
    let got: [string, string][];
    if (was && was.h === ps.h) {
      got = was.found;
      reused++;
    } else got = scan(ps.text);
    foundBy.set(ps.id, { h: ps.h, found: got });
    const ids: string[] = [];
    for (const [id, quote] of got) {
      if (textThing.has(id) && !things.has(id)) {
        const t = textThing.get(id)!;
        const th = newThing(t.key, t.kind, t.name, { state: 'mentioned', origin: 'rule:text-names' });
        for (const x of t.names) th.names.add(fold(x));
        things.set(id, th);
      }
      // A thing set aside by a decision after the cache was made is not named any more.
      if (!things.has(id)) continue;
      found.push({ node_id: id, passage_id: ps.id, quote, n: ids.length });
      ids.push(id);
    }
    // A record's own passage always names its own thing.
    const own = thingOfRef.get(byId.get(ps.source_id)?.key ?? '');
    if (own && !ids.includes(own)) {
      found.push({ node_id: own, passage_id: ps.id, quote: ps.text.slice(0, 80), n: -1 });
      ids.push(own);
    }
    passageThings.set(ps.id, ids);
    if (ps.source_id !== lastSource) {
      lastSource = ps.source_id;
      read++;
    }
    if (k % 128 === 127) yield { done: Math.min(read, total), total };
  }
  lap('mentions');

  // ---- 4. Edges, each with proof.
  const links = new Map<string, Link>();
  const add = (e: EdgeIn) => {
    if (e.a === e.b) return;
    const id = edgeId(e.a, e.rel, e.b);
    const from = e.valid_from ?? null;
    let l = links.get(id);
    if (!l) {
      l = { id, scope, a: e.a, rel: e.rel, b: e.b, confidence: e.confidence ?? 1, weight: 0, suggested: !!e.suggested, valid_from: from, valid_until: e.valid_until ?? null, last_seen: null, sensitive: false, origin: e.origin, run_id: opts.run_id ?? null, h: '', updated_at: now, proof: new Map() };
      links.set(id, l);
    } else {
      if (from && (!l.valid_from || from < l.valid_from)) l.valid_from = from;
      // An edge is still true if any of its rows says so.
      if (l.valid_until && !e.valid_until) l.valid_until = null;
      else if (l.valid_until && e.valid_until && e.valid_until > l.valid_until) l.valid_until = e.valid_until;
      if (!e.suggested) l.suggested = false;
    }
    l.weight++;
    if (from && (!l.last_seen || from > l.last_seen)) l.last_seen = from;
    if (e.proof?.passage_id && l.proof.size < 12) l.proof.set(e.proof.passage_id, e.proof.quote);
  };
  for (const e of isLinks) add(e);
  const thingNodes = () => [...things.values()].map((t) => t.node);
  const records = nodes.slice();
  const ctx: DeriveCtxX<Rows> = {
    scope,
    rows,
    records,
    things: thingNodes(),
    byKey: (layer, key) => (layer === 'thing' ? things.get(tid(key))?.node : byId.get(nodeId(scope, layer, key))),
    ownPassage: (ref) => ownPassage.get(ref),
    today,
    thingOf: (ref) => thingOfRef.get(ref),
    byId: (id) => byId.get(id) ?? things.get(id)?.node,
    passagesOf: (ref) => passagesBy.get(ref) ?? [],
    textOf: (ref) => textBy.get(ref) ?? '',
  };
  yield { done: total, total };
  const plain = plugin.edgeSteps ? yield* stepped(plugin.edgeSteps(ctx), total) : plugin.edges(ctx);
  for (let i = 0; i < plain.length; i++) {
    add(plain[i]);
    if (i % 20000 === 19999) yield { done: total, total };
  }
  yield { done: total, total };
  // Days a thing was seen by other rows (a place's first and last visit).
  for (const [id, day] of plugin.thingDays?.(ctx) ?? []) {
    const n = things.get(id)?.node;
    if (!n || !day) continue;
    if (!n.first_on || day < n.first_on) n.first_on = day;
    if (!n.last_on || day > n.last_on) n.last_on = day;
  }
  lap('edges');
  yield { done: total, total };
  let beat = 0;
  const pulse = (k = 1) => (beat += k) >= 3000 && ((beat = 0), true);
  // Named together in a source passage: "mentioned with", with that passage as proof.
  const skip = plugin.coMentionSkip;
  for (const ps of passages) {
    if (pulse()) yield { done: total, total };
    if (byId.get(ps.source_id)?.layer !== 'source') continue;
    const ts = (passageThings.get(ps.id) ?? []).filter((id) => !skip?.(things.get(id)!.node.kind)).slice(0, 10);
    for (let i = 0; i < ts.length; i++)
      for (let j = i + 1; j < ts.length; j++) {
        // Oriented by the things' keys (stable and readable), so the same pair is always one edge.
        const ki = things.get(ts[i])!.node.key;
        const kj = things.get(ts[j])!.node.key;
        const [a, b] = ki < kj ? [ts[i], ts[j]] : [ts[j], ts[i]];
        add({ a, rel: CO_MENTION_REL, b, origin: 'rule:mentioned-with', proof: { passage_id: ps.id, quote: ps.text.slice(0, 160) }, valid_from: byId.get(ps.source_id)?.first_on ?? null, confidence: 0.5 });
      }
  }
  // Rules over things and their names (the plug-in's groups by words).
  if (plugin.nameRules) {
    const view: ThingView[] = [...things.values()].map((t) => ({ node: t.node, names: t.names }));
    const r = plugin.nameRules(view, scope);
    for (const t of r.nodes) {
      const key = keyOf(t.key);
      if (things.has(tid(key)) || dropThing.has(key)) continue;
      const th = newThing(key, t.kind, t.name, { state: 'mentioned', suggested: !!t.suggested, origin: 'rule:name-rules' });
      for (const x of t.names) th.names.add(fold(x));
      things.set(tid(key), th);
    }
    for (const e of r.edges) if (things.has(e.a) && things.has(e.b)) add(e);
  }
  yield { done: total, total };
  // An edge to something no longer current (a former place, a stopped row) ended the last day a row showed it.
  for (const l of links.values()) {
    if (l.valid_until || TIMELESS.has(l.rel)) continue;
    const a = things.get(l.a)?.node;
    const b = things.get(l.b)?.node;
    if (!a || !b) continue;
    if (a.state !== 'past' && b.state !== 'past') continue;
    // It ended when the first of its two ends did (a place left, a person gone), never before the last row that showed it.
    const ended = [a, b].filter((x) => x.state === 'past').map((x) => x.last_on).filter((d): d is string => !!d).sort()[0] ?? null;
    l.valid_until = ended && (!l.last_seen || ended >= l.last_seen) ? ended : (l.last_seen ?? ended ?? 'ended');
  }
  // A rel that is one-at-a-time while current (one owner at a time): when rows give several current ones,
  // the older ones ended when the newest began (never two current, never a cardinality quarantine).
  if (opts.schema) {
    const groups = new Map<string, Link[]>();
    for (const l of links.values()) {
      const card = opts.schema.schema.rels[l.rel]?.card;
      if (!card?.whileCurrent || l.suggested || l.valid_until != null) continue;
      if (card.out === 'one') groups.set(`a|${l.rel}|${l.a}`, [...(groups.get(`a|${l.rel}|${l.a}`) ?? []), l]);
      if (card.in === 'one') groups.set(`b|${l.rel}|${l.b}`, [...(groups.get(`b|${l.rel}|${l.b}`) ?? []), l]);
    }
    for (const xs of groups.values()) {
      if (xs.length < 2) continue;
      const day = (l: Link) => l.last_seen ?? l.valid_from ?? '';
      xs.sort((x, y) => day(y).localeCompare(day(x)) || x.id.localeCompare(y.id));
      const keep = xs[0];
      if (keep.origin.startsWith('decision:')) continue;
      for (const l of xs.slice(1)) if (!l.origin.startsWith('decision:')) l.valid_until = day(keep) || 'ended';
    }
  }
  // A rel that moves over time (schema `supersedes`): a link last seen before another of the same rel from the
  // same `a` began has been replaced, and ended the last day it was seen. A link to the old place stayed open
  // for two years after every later one went to the new place.
  if (opts.schema) {
    const byA = new Map<string, Link[]>();
    for (const l of links.values()) {
      if (!opts.schema.schema.rels[l.rel]?.supersedes || l.suggested) continue;
      const k = `${l.rel}|${l.a}`;
      byA.set(k, [...(byA.get(k) ?? []), l]);
    }
    // Where a link was replaced: its `b` (the old place), checked below.
    const replaced = new Set<string>();
    for (const xs of byA.values()) {
      if (xs.length < 2) continue;
      for (const l of xs) {
        // Also when an end was already given that is later than the last day seen (the other end left some time
        // after its last use): the replacement says the link was over by then.
        if (!l.last_seen || l.origin.startsWith('decision:') || (l.valid_until != null && l.valid_until <= l.last_seen)) continue;
        const seen = l.last_seen;
        if (xs.some((o) => o !== l && o.b !== l.b && o.valid_from && o.valid_from > seen)) {
          l.valid_until = seen;
          replaced.add(l.b);
        }
      }
    }
    // A place replaced everywhere (a link to it was replaced, and no link to it is still open) is in the past: an
    // old place stayed "current" after everything had moved to the new one.
    if (replaced.size) {
      const open = new Set<string>();
      for (const l of links.values()) if (l.rel !== IS_REL && !TIMELESS.has(l.rel) && !l.valid_until) open.add(l.a).add(l.b);
      for (const id of replaced) {
        const n = things.get(id)?.node;
        if (n && n.state === 'current' && !open.has(id) && !n.origin.startsWith('decision:')) n.state = 'past';
      }
    }
  }
  // How sure "mentioned with" is grows with how often the two are named together.
  for (const l of links.values()) if (l.rel === CO_MENTION_REL) l.confidence = Math.min(0.9, 0.3 + 0.15 * l.weight);

  yield { done: total, total };
  // ---- 5. Suggestions, then edge decisions.
  const allNode = (id: string) => byId.get(id) ?? things.get(id)?.node;
  const idOfKey = (key: string): string | undefined => {
    const k = keyOf(key);
    if (things.has(tid(k))) return tid(k);
    // A record, or a source (a document): the same ref names either layer.
    for (const layer of ['record', 'source'] as const) {
      const r = nodeId(scope, layer, k);
      if (byId.has(r)) return r;
    }
    return undefined;
  };
  const edgeOf = (k: EdgeKey) => {
    const a = idOfKey(k.a);
    const b = idOfKey(k.b);
    return a && b ? { a, b, id: edgeId(a, k.rel, b) } : null;
  };
  for (const s of opts.suggestions ?? []) {
    if (s.scope !== scope) continue;
    const a = idOfKey(s.a_key);
    const b = idOfKey(s.b_key);
    if (!a || !b) continue;
    add({ a, rel: s.rel, b, origin: s.origin, suggested: true, confidence: 0.5, proof: passageIds(passages).has(s.passage_id) ? { passage_id: s.passage_id, quote: s.quote } : undefined });
  }
  const dropEdge = (k: EdgeKey, d: Decision) => {
    const e = edgeOf(k);
    if (e && links.delete(e.id)) used.add(d.id);
  };
  const addEdge = (k: EdgeKey, d: Decision, from?: string | null, until?: string | null) => {
    const e = edgeOf(k);
    if (!e) return;
    used.add(d.id);
    const was = links.get(e.id);
    links.delete(e.id);
    add({ a: e.a, rel: k.rel, b: e.b, origin: `decision:${d.id}`, valid_from: from ?? null, valid_until: until ?? null });
    // The person said so: the words that prove it are the ones it had, else the line of the record at either end.
    const l = links.get(e.id)!;
    for (const [pid, q] of was?.proof ?? []) l.proof.set(pid, q);
    if (!l.proof.size) {
      const pid = ownPassage.get(keyOf(k.a)) ?? ownPassage.get(keyOf(k.b));
      const ps = pid ? passages.find((x) => x.id === pid) : undefined;
      if (ps) l.proof.set(ps.id, ps.text.slice(0, 160));
    }
  };
  for (const d of decisions) {
    if (d.kind === 'edge_add') addEdge(d.edge, d, d.valid_from, d.valid_until);
    else if (d.kind === 'edge_remove') dropEdge(d.edge, d);
    else if (d.kind === 'edge_fix') {
      dropEdge(d.from, d);
      addEdge(d.to, d);
    } else if (d.kind === 'reject' && 'edge' in d.target) dropEdge(d.target.edge, d);
    else if (d.kind === 'confirm') {
      if ('edge' in d.target) {
        const e = edgeOf(d.target.edge);
        const l = e && links.get(e.id);
        if (l) {
          l.suggested = false;
          used.add(d.id);
        }
      } else {
        const th = things.get(tid(keyOf(d.target.thing)));
        if (th) {
          th.node.suggested = false;
          used.add(d.id);
        }
      }
    } else if (d.kind === 'not_mine' && 'record' in d.target) used.add(d.id);
  }
  lap('links');
  yield { done: total, total };

  // ---- 6. The graph, keyed, checked.
  const thingList = [...things.values()];
  for (const t of thingList) nodes.push(t.node);
  for (const n of nodes) {
    n.h = nodeH(n);
    if (pulse()) yield { done: total, total };
  }
  const names: NodeName[] = [];
  for (const t of thingList) for (const x of t.names) names.push({ node_id: t.node.id, scope, name: x });
  const edges: GEdge[] = [];
  const proofs: Proof[] = [];
  for (const l of links.values()) {
    if (pulse()) yield { done: total, total };
    const { proof, ...e } = l;
    e.sensitive = !!(allNode(e.a)?.sensitive || allNode(e.b)?.sensitive);
    e.h = edgeH(e);
    edges.push(e);
    for (const [passage_id, quote] of proof) proofs.push({ edge_id: e.id, passage_id, quote });
  }
  const mentions: Mention[] = [];
  const pass = new Map(passages.map((p) => [p.id, p]));
  for (const m of found) {
    if (pulse(0.3)) yield { done: total, total };
    const p = pass.get(m.passage_id)!;
    const src = byId.get(p.source_id);
    mentions.push({ ...m, scope, day: p.on_date ?? src?.first_on ?? null, doc: src?.layer === 'source' });
  }
  yield { done: total, total, before: 'heavy' };
  let graph: DerivedGraph = { scope, nodes, names, edges, proofs, passages, mentions, quarantine: [] };
  if (opts.schema) graph = checkDerived(opts.schema, graph, { onViolation: opts.onViolation, run_id: opts.run_id ?? null, now: opts.now }).graph;
  const dormant = decisions.filter((d) => !used.has(d.id)).map((d) => d.id);
  lap('check');
  yield { done: total, total };
  return { graph, cache: { nameSig, found: foundBy, docs }, reused, dormant };
}

/** Run a plug-in's stepped part, passing its steps on as derive's. */
function* stepped<T>(g: Generator<void, T>, total: number): Generator<DeriveStep, T> {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
    yield { done: total, total };
  }
}

let pidMemo: { of: Passage[]; ids: Set<string> } | null = null;
function passageIds(ps: Passage[]) {
  if (pidMemo?.of !== ps) pidMemo = { of: ps, ids: new Set(ps.map((p) => p.id)) };
  return pidMemo.ids;
}

const v = (x: unknown) => (x == null ? '\u0000' : typeof x === 'boolean' ? (x ? '1' : '0') : String(x));
/** A node's content key: everything saved for it but when and by which run. */
export const nodeH = (n: GNode) =>
  hash([n.layer, n.kind, n.key, n.name, n.code_system, n.code, n.state, n.first_on, n.last_on, n.ended, n.sensitive, n.suggested, JSON.stringify(n.props ?? {}), n.origin].map(v).join('\u0001'));
/** An edge's content key. */
export const edgeH = (e: GEdge) => hash([e.a, e.rel, e.b, e.confidence, e.weight, e.suggested, e.valid_from, e.valid_until, e.last_seen, e.sensitive, e.origin].map(v).join('\u0001'));

export type { RecordIn, IsoDay };
