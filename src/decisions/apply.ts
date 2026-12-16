/**
 * pocket-graph: apply the person's decisions to a freshly derived graph (docs/design.md §1b,
 * steps 2 and 5, and §4).
 *
 * Pure and synchronous: the same derived graph and the same decisions always give the same result, so a
 * rebuild from nothing equals an incremental one. The derivation (lane WP3) calls it once per build, after the
 * edges and pending suggestions are made and before the schema check:
 *
 *   records → nodes → things → edges → passages → suggestions → applyDecisions → schema check → save
 *
 * Decisions are applied in `seq` order. Identity decisions (merge, split, rename, not_mine) and edge decisions
 * name their targets by stable keys, so they find their target again in every rebuild. A decision whose target
 * is missing is reported `dormant` (kept; it applies again when the target comes back).
 */
import type { Decision, DecisionKind, EdgeKey } from '../core/decisions';
import { edgeId, hash, nodeId, type DerivedGraph, type GEdge, type GNode, type Layer, type Mention, type NodeName, type Passage, type Proof } from '../core/model';

/** What happened to one decision in this build. */
export type ApplyStatus =
  /** It changed the graph. */
  | 'applied'
  /** Nothing to do: what it asks for is already true (a record taken out by the app's own rows, an edge already confirmed). */
  | 'done'
  /** Its target is not in this build. Kept; it applies again when the target comes back. */
  | 'dormant';

export type ApplyResult = {
  id: string;
  seq: number;
  kind: DecisionKind;
  status: ApplyStatus;
  reason?: string;
};

export type ApplyOptions = {
  /** Rels stored once with a < b (RelDef.symmetric). An edge key of such a rel matches either order. */
  symmetric?: (rel: string) => boolean;
  /**
   * Thing keys that changed between builds (old key → new key), so a decision made on the old key follows the
   * thing (docs/design.md §9, "key aliases"). Merges add to these as they are applied.
   */
  aliases?: Readonly<Record<string, string>>;
};

export type ApplyOut = {
  graph: DerivedGraph;
  results: ApplyResult[];
  /** Every alias in force after the merges (old key → the key it now resolves to). */
  aliases: Record<string, string>;
};

/** The key a split decision gives its new thing. */
export const splitKey = (decisionId: string) => `split:${decisionId}`;
/** The origin a decision writes on what it makes. */
export const decisionOrigin = (decisionId: string) => `decision:${decisionId}` as const;

const LOOKUP_ORDER: readonly Layer[] = ['thing', 'record', 'source', 'approved', 'group'];
const STATE_RANK: Record<GNode['state'], number> = {
  current: 3,
  past: 2,
  mentioned: 1,
};

/** A stable content hash of a row (everything but h, updated_at and run_id), so the diff save sees a change. */
export function contentHash(row: GNode | GEdge): string {
  const o = row as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => k !== 'h' && k !== 'updated_at' && k !== 'run_id')
    .sort();
  return hash(JSON.stringify(keys.map((k) => [k, o[k]])));
}

const minDay = (a: string | null, b: string | null) => (!a ? b : !b ? a : a < b ? a : b);
const maxDay = (a: string | null, b: string | null) => (!a ? b : !b ? a : a > b ? a : b);

/** Apply decisions (any order given; applied by seq; undone ones skipped) to a derived graph. Does not change its input. */
export function applyDecisions(input: DerivedGraph, decisions: readonly Decision[], o: ApplyOptions = {}): ApplyOut {
  const scope = input.scope;
  const nodes = new Map<string, GNode>(input.nodes.map((n) => [n.id, n]));
  let edges = new Map<string, GEdge>(input.edges.map((e) => [e.id, e]));
  let names: NodeName[] = input.names.slice();
  let proofs: Proof[] = input.proofs.slice();
  let passages: Passage[] = input.passages.slice();
  let mentions: Mention[] = input.mentions.slice();
  const touchedNodes = new Set<string>();
  const touchedEdges = new Set<string>();
  const aliases: Record<string, string> = { ...(o.aliases ?? {}) };
  const sym = o.symmetric ?? (() => false);

  // Index by layer + key. Kept in step as nodes are added and removed.
  const byKey = new Map<string, string>();
  const ik = (layer: Layer, key: string) => `${layer}\u0000${key}`;
  for (const n of nodes.values()) byKey.set(ik(n.layer, n.key), n.id);

  /** A thing key after aliases (merges and key changes), cycle-safe. */
  const canon = (key: string): string => {
    let k = key;
    for (let i = 0; i < 32 && aliases[k] && aliases[k] !== k; i++) k = aliases[k];
    return k;
  };
  const thing = (key: string): GNode | undefined => {
    const id = byKey.get(ik('thing', canon(key)));
    return id ? nodes.get(id) : undefined;
  };
  const anyNode = (key: string): GNode | undefined => {
    for (const layer of LOOKUP_ORDER) {
      const id = byKey.get(ik(layer, layer === 'thing' ? canon(key) : key));
      if (id) return nodes.get(id);
    }
    return undefined;
  };
  const record = (ref: string): GNode | undefined => {
    const id = byKey.get(ik('record', ref)) ?? byKey.get(ik('source', ref));
    return id ? nodes.get(id) : undefined;
  };

  const setNode = (n: GNode) => {
    nodes.set(n.id, n);
    byKey.set(ik(n.layer, n.key), n.id);
    touchedNodes.add(n.id);
  };
  const setEdge = (e: GEdge) => {
    edges.set(e.id, e);
    touchedEdges.add(e.id);
  };

  /** Drop edges (and their proofs) matching a test. */
  const dropEdges = (test: (e: GEdge) => boolean): number => {
    const gone = new Set<string>();
    for (const e of edges.values()) if (test(e)) gone.add(e.id);
    if (!gone.size) return 0;
    for (const id of gone) edges.delete(id);
    proofs = proofs.filter((p) => !gone.has(p.edge_id));
    return gone.size;
  };
  const removeNode = (n: GNode) => {
    nodes.delete(n.id);
    byKey.delete(ik(n.layer, n.key));
    dropEdges((e) => e.a === n.id || e.b === n.id);
    names = names.filter((x) => x.node_id !== n.id);
    mentions = mentions.filter((m) => m.node_id !== n.id);
    // A record's own text goes with it: its passages, their mentions and the proofs that quote them.
    const own = new Set(passages.filter((p) => p.source_id === n.id).map((p) => p.id));
    if (own.size) {
      passages = passages.filter((p) => !own.has(p.id));
      mentions = mentions.filter((m) => !own.has(m.passage_id));
      proofs = proofs.filter((p) => !own.has(p.passage_id));
    }
  };

  /** Merge two edges with the same id (after an end moved). */
  const mergeEdge = (x: GEdge, y: GEdge): GEdge => ({
    ...x,
    confidence: Math.max(x.confidence, y.confidence),
    weight: Math.max(x.weight, y.weight),
    suggested: x.suggested && y.suggested,
    valid_from: minDay(x.valid_from, y.valid_from),
    valid_until: x.valid_until === null || y.valid_until === null ? null : x.valid_until === 'ended' ? y.valid_until : y.valid_until === 'ended' ? x.valid_until : maxDay(x.valid_until, y.valid_until),
    last_seen: maxDay(x.last_seen, y.last_seen),
    sensitive: x.sensitive || y.sensitive,
  });

  /** Re-point edge ends with `move` (old id → new id); edges that become self links are dropped. */
  const moveEnds = (move: (e: GEdge) => { a: string; b: string } | null) => {
    const next = new Map<string, GEdge>();
    const renamed = new Map<string, string>();
    for (const e of edges.values()) {
      const m = move(e);
      if (!m || (m.a === e.a && m.b === e.b)) {
        next.set(e.id, next.has(e.id) ? mergeEdge(next.get(e.id)!, e) : e);
        continue;
      }
      let { a, b } = m;
      if (a === b) {
        renamed.set(e.id, '');
        continue;
      }
      if (sym(e.rel) && a > b) [a, b] = [b, a];
      const id = edgeId(a, e.rel, b);
      const ends = [a, b].map((x) => nodes.get(x));
      const moved: GEdge = {
        ...e,
        id,
        a,
        b,
        sensitive: e.sensitive || ends.some((x) => x?.sensitive === true),
      };
      next.set(id, next.has(id) ? mergeEdge(next.get(id)!, moved) : moved);
      renamed.set(e.id, id);
      touchedEdges.add(id);
    }
    edges = next;
    if (renamed.size) {
      const seen = new Set<string>();
      proofs = proofs
        .map((p) => (renamed.has(p.edge_id) ? { ...p, edge_id: renamed.get(p.edge_id)! } : p))
        .filter((p) => p.edge_id && !seen.has(`${p.edge_id}|${p.passage_id}`) && (seen.add(`${p.edge_id}|${p.passage_id}`), true));
    }
  };

  /** The edge an edge key names, in either order for symmetric rels. */
  const findEdge = (k: EdgeKey): GEdge | undefined => {
    const a = anyNode(k.a);
    const b = anyNode(k.b);
    if (!a || !b) return undefined;
    return edges.get(edgeId(a.id, k.rel, b.id)) ?? (sym(k.rel) ? edges.get(edgeId(b.id, k.rel, a.id)) : undefined);
  };
  const addEdge = (d: Decision, k: EdgeKey, from?: string | null, until?: string | null): ApplyResult['status'] | string => {
    const a = anyNode(k.a);
    const b = anyNode(k.b);
    if (!a) return `no node for ${k.a}`;
    if (!b) return `no node for ${k.b}`;
    if (a.id === b.id) return 'both ends are the same';
    let [x, y] = [a.id, b.id];
    if (sym(k.rel) && x > y) [x, y] = [y, x];
    const id = edgeId(x, k.rel, y);
    const have = edges.get(id);
    if (have) {
      const confirmed = {
        ...have,
        suggested: false,
        confidence: 1,
        valid_from: from ?? have.valid_from,
        valid_until: until === undefined ? have.valid_until : (until as GEdge['valid_until']),
      };
      if (contentHash(confirmed) === contentHash(have)) return 'done';
      setEdge(confirmed);
      return 'applied';
    }
    setEdge({
      id,
      scope,
      a: x,
      rel: k.rel,
      b: y,
      confidence: 1,
      weight: 1,
      suggested: false,
      valid_from: from ?? null,
      valid_until: (until ?? null) as GEdge['valid_until'],
      last_seen: null,
      sensitive: a.sensitive || b.sensitive,
      origin: decisionOrigin(d.id),
      run_id: null,
      h: '',
      updated_at: d.made_at,
    });
    return 'applied';
  };
  const removeEdge = (k: EdgeKey): ApplyResult['status'] | string => {
    const e = findEdge(k);
    if (!e) return `no edge ${k.a} ${k.rel} ${k.b}`;
    dropEdges((x) => x.id === e.id);
    return 'applied';
  };

  const results: ApplyResult[] = [];
  const active = decisions.filter((d) => d.undone_at == null && (d.scope === scope || scope == null)).sort((x, y) => x.seq - y.seq);

  for (const d of active) {
    const res = (status: ApplyStatus | string) =>
      results.push(
        status === 'applied' || status === 'done' || status === 'dormant'
          ? { id: d.id, seq: d.seq, kind: d.kind, status }
          : {
              id: d.id,
              seq: d.seq,
              kind: d.kind,
              status: 'dormant',
              reason: status,
            },
      );

    switch (d.kind) {
      case 'merge': {
        const into = thing(d.into);
        const from = thing(d.from);
        if (into && from && into.id === from.id) {
          res('done');
          break;
        }
        if (!into || !from) {
          res(!into ? `no thing ${d.into}` : `no thing ${d.from}`);
          break;
        }
        aliases[from.key] = into.key;
        if (canon(d.from) !== into.key) aliases[d.from] = into.key;
        const merged: GNode = {
          ...into,
          first_on: minDay(into.first_on, from.first_on),
          last_on: maxDay(into.last_on, from.last_on),
          ended: into.ended === null || from.ended === null ? null : (maxDay(into.ended || null, from.ended || null) ?? ''),
          state: STATE_RANK[from.state] > STATE_RANK[into.state] ? from.state : into.state,
          sensitive: into.sensitive || from.sensitive,
          suggested: into.suggested && from.suggested,
          code_system: into.code_system ?? from.code_system,
          code: into.code ?? from.code,
        };
        nodes.delete(from.id);
        byKey.delete(ik('thing', from.key));
        setNode(merged);
        const seen = new Set(names.filter((x) => x.node_id === into.id).map((x) => x.name));
        const add: NodeName[] = [];
        for (const x of names)
          if (x.node_id === from.id && !seen.has(x.name)) {
            seen.add(x.name);
            add.push({ ...x, node_id: into.id });
          }
        if (!seen.has(from.name)) add.push({ node_id: into.id, scope, name: from.name });
        names = [...names.filter((x) => x.node_id !== from.id), ...add];
        const mseen = new Set(mentions.filter((m) => m.node_id === into.id).map((m) => m.passage_id));
        mentions = mentions.filter((m) => m.node_id !== from.id || !mseen.has(m.passage_id)).map((m) => (m.node_id === from.id ? { ...m, node_id: into.id } : m));
        moveEnds((e) =>
          e.a === from.id || e.b === from.id
            ? {
                a: e.a === from.id ? into.id : e.a,
                b: e.b === from.id ? into.id : e.b,
              }
            : null,
        );
        res('applied');
        break;
      }
      case 'split': {
        const t = thing(d.thing);
        if (!t) {
          res(`no thing ${d.thing}`);
          break;
        }
        const moving = d.records.map(record).filter((r): r is GNode => !!r);
        const ids = new Set(moving.map((r) => r.id));
        const linked = [...edges.values()].some((e) => (ids.has(e.a) && e.b === t.id) || (ids.has(e.b) && e.a === t.id));
        if (!moving.length || !linked) {
          res(moving.length ? 'the records are not that thing any more' : 'none of the records are here');
          break;
        }
        const key = splitKey(d.id);
        const id = nodeId(scope, 'thing', key);
        setNode({
          id,
          scope,
          layer: 'thing',
          kind: t.kind,
          key,
          name: d.name,
          code_system: null,
          code: null,
          state: t.state === 'mentioned' ? 'current' : t.state,
          first_on: moving.reduce<string | null>((m, r) => minDay(m, r.first_on), null),
          last_on: moving.reduce<string | null>((m, r) => maxDay(m, r.last_on), null),
          ended: null,
          sensitive: moving.some((r) => r.sensitive),
          suggested: false,
          props: {},
          origin: decisionOrigin(d.id),
          run_id: null,
          h: '',
          updated_at: d.made_at,
        });
        names = [...names, { node_id: id, scope, name: d.name }];
        moveEnds((e) => (ids.has(e.a) && e.b === t.id ? { a: e.a, b: id } : ids.has(e.b) && e.a === t.id ? { a: id, b: e.b } : null));
        res('applied');
        break;
      }
      case 'not_mine': {
        if ('record' in d.target) {
          const r = record(d.target.record);
          // Gone already: the app's own rows took it (the record is rejected), which is what was asked.
          if (!r) res('done');
          else {
            removeNode(r);
            res('applied');
          }
        } else {
          const t = thing(d.target.thing);
          if (!t) res(`no thing ${d.target.thing}`);
          else {
            removeNode(t);
            res('applied');
          }
        }
        break;
      }
      case 'rename': {
        const t = thing(d.thing);
        if (!t) {
          res(`no thing ${d.thing}`);
          break;
        }
        if (t.name === d.name) {
          res('done');
          break;
        }
        setNode({ ...t, name: d.name });
        if (!names.some((x) => x.node_id === t.id && x.name === d.name)) names = [...names, { node_id: t.id, scope, name: d.name }];
        if (!names.some((x) => x.node_id === t.id && x.name === t.name)) names = [...names, { node_id: t.id, scope, name: t.name }];
        res('applied');
        break;
      }
      case 'edge_add':
        res(addEdge(d, d.edge, d.valid_from ?? null, d.valid_until));
        break;
      case 'edge_remove':
        res(removeEdge(d.edge));
        break;
      case 'edge_fix': {
        const old = findEdge(d.from);
        const added = addEdge(d, d.to, old?.valid_from ?? null, old ? old.valid_until : undefined);
        if (added !== 'applied' && added !== 'done') {
          res(added);
          break;
        }
        const same = old && findEdge(d.to)?.id === old.id;
        if (old && !same) dropEdges((x) => x.id === old.id);
        res(old || added === 'applied' ? 'applied' : 'done');
        break;
      }
      case 'confirm': {
        if ('edge' in d.target) {
          const e = findEdge(d.target.edge);
          if (!e) res(`no edge ${d.target.edge.a} ${d.target.edge.rel} ${d.target.edge.b}`);
          else if (!e.suggested && e.confidence >= 1) res('done');
          else {
            setEdge({ ...e, suggested: false, confidence: 1 });
            res('applied');
          }
        } else {
          const t = thing(d.target.thing);
          if (!t) res(`no thing ${d.target.thing}`);
          else if (!t.suggested) res('done');
          else {
            setNode({ ...t, suggested: false });
            res('applied');
          }
        }
        break;
      }
      case 'reject': {
        if ('edge' in d.target) res(removeEdge(d.target.edge));
        else {
          const t = thing(d.target.thing);
          if (!t) res(`no thing ${d.target.thing}`);
          else {
            removeNode(t);
            res('applied');
          }
        }
        break;
      }
    }
  }

  // New content keys for what the decisions touched, so the diff save writes exactly those rows.
  const outNodes = [...nodes.values()].map((n) => (touchedNodes.has(n.id) ? { ...n, h: contentHash(n) } : n));
  const outEdges = [...edges.values()].map((e) => (touchedEdges.has(e.id) ? { ...e, h: contentHash(e) } : e));
  const live = new Set(outNodes.map((n) => n.id));
  const graph: DerivedGraph = {
    ...input,
    nodes: outNodes,
    names: names.filter((x) => live.has(x.node_id)),
    edges: outEdges,
    proofs,
    passages,
    mentions,
    quarantine: input.quarantine,
  };
  return { graph, results, aliases };
}
