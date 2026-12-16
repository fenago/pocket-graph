/**
 * pocket-graph: what the graph holds (docs/design.md §1a).
 *
 * One table of nodes in five layers, one table of edges, the passages that are the evidence, and the
 * mentions that tie passages to nodes. Every node and edge carries an `origin` (what made it) and the
 * `run_id` of the run that last wrote it (§5).
 *
 * Generic: kinds and rels are plain strings; the app's plug-in decides them (schema.ts).
 */

/** Whose graph a row belongs to (a person, an account, a project). `null` = shared by every scope on the device (approved pages). */
export type Scope = string | null;

/** A partial ISO day: '2024', '2024-06' or '2024-06-15'. Compared as text (they sort correctly). */
export type IsoDay = string;

/**
 * - thing:    one per real-world thing, however many rows or names it has
 * - record:   one per app row (the app's own tables stay the source of truth)
 * - source:   one per long text the passages come from (a file, a page of notes)
 * - group:    a group of nodes with a summary (docs/design.md §6b)
 * - approved: read-only reference pages shipped with the app, shared by every scope
 */
export type Layer = 'thing' | 'record' | 'source' | 'group' | 'approved';
export const LAYERS: readonly Layer[] = ['thing', 'record', 'source', 'group', 'approved'];

/** current: true now. past: was true, ended. mentioned: only named in text, no row of its own. */
export type NodeState = 'current' | 'past' | 'mentioned';

/** A property value a schema can check. Days are strings (IsoDay). */
export type Prop = string | number | boolean | null;
export type Props = Record<string, Prop>;

/** What made a node or edge. */
export type OriginType = 'record' | 'rule' | 'reader' | 'ai' | 'decision' | 'approved';
export const ORIGIN_TYPES: readonly OriginType[] = ['record', 'rule', 'reader', 'ai', 'decision', 'approved'];
/**
 * One grammar for every origin:
 * - `record:<table>:<id>`        worked out from that row's own columns
 * - `rule:<rule id>`             a derive rule of the plug-in or the core
 * - `reader:<name>@<version>`    a reader saved the row it came from
 * - `ai:<model>@<prompt rev>`    an AI suggestion (always suggested until confirmed)
 * - `decision:<decision id>`     the person's own decision
 * - `approved:<revision>`        the approved reference layer
 */
export type Origin = `${OriginType}:${string}`;

/** Split an origin into its type and the rest. Returns null for a string that is not an origin. */
export function parseOrigin(o: string): { type: OriginType; id: string } | null {
  const i = o.indexOf(':');
  if (i <= 0) return null;
  const type = o.slice(0, i) as OriginType;
  const id = o.slice(i + 1);
  return ORIGIN_TYPES.includes(type) && id ? { type, id } : null;
}

/** A node: one row of pg_nodes. */
export type GNode = {
  /** Stable: `nodeId(scope, layer, key)`. The same key always gives the same id. */
  id: string;
  scope: Scope;
  layer: Layer;
  /** The plug-in's kind (checked against the schema). */
  kind: string;
  /** Stable identity key: a thing key (`code:<system>:<code>`, `name:<folded name>`…), or a record ref `<table>:<id>`. */
  key: string;
  /** Display name, after rename decisions. */
  name: string;
  code_system: string | null;
  code: string | null;
  state: NodeState;
  first_on: IsoDay | null;
  last_on: IsoDay | null;
  /** The day it stopped being true; '' = ended on an unknown day; null while true. */
  ended: IsoDay | '' | null;
  /** Never shown to a cloud AI (audience 'cloud' drops it in SQL). */
  sensitive: boolean;
  /** Not confirmed by the person yet. */
  suggested: boolean;
  props: Props;
  origin: Origin;
  run_id: string | null;
  /** Content key: changes when anything saved for this node would. The diff save skips rows whose h is unchanged. */
  h: string;
  updated_at: number;
};

/** Every name a node goes by (for finding it in text and questions). */
export type NodeName = { node_id: string; scope: Scope; name: string };

/** An edge: one row of pg_edges. Direction matters: `a rel b` ("a note mentions a place"). */
export type GEdge = {
  /** Stable: `edgeId(a, rel, b)`. */
  id: string;
  scope: Scope;
  a: string;
  rel: string;
  b: string;
  /** 0..1 */
  confidence: number;
  /** For co-mention edges: how many passages name both. 1 otherwise. */
  weight: number;
  suggested: boolean;
  valid_from: IsoDay | null;
  /** null = still true; 'ended' = ended on an unknown day. */
  valid_until: IsoDay | 'ended' | null;
  /** The newest day a row showed this edge. */
  last_seen: IsoDay | null;
  /** Either end is sensitive. */
  sensitive: boolean;
  origin: Origin;
  run_id: string | null;
  h: string;
  updated_at: number;
};

/** The words that prove an edge: a passage and the exact quote in it. */
export type Proof = { edge_id: string; passage_id: string; quote: string };

/** A passage: a short piece of a source's text that remembers where it sits. The unit of search and citation. */
export type Passage = {
  id: string;
  /** The node (layer record or source) whose text this is. */
  source_id: string;
  scope: Scope;
  /** Order within the source. */
  n: number;
  /** Page number when the source has pages. */
  page: number | null;
  /** Character offsets into the source's whole text: `whole.slice(start, end) === text`. */
  start: number;
  end: number;
  /** Its own day (an entry inside a long log), else its source's. */
  on_date: IsoDay | null;
  text: string;
  /** The section heading it sits under, when known. */
  heading: string | null;
  sensitive: boolean;
  h: string;
};

/** A passage names a node: with the exact words found (misspellings included). */
export type Mention = {
  node_id: string;
  passage_id: string;
  scope: Scope;
  quote: string;
  /** Order found in the passage; -1 for a record's own node. */
  n: number;
  /** The passage's day, for "newest first" without a join. */
  day: IsoDay | null;
  /** True when the passage is in a source document (not a record's own line). */
  doc: boolean;
};

/** Something the schema refused, kept aside instead of saved (docs/design.md §3). */
export type Quarantined = {
  id: string;
  scope: Scope;
  target: 'node' | 'edge';
  item: GNode | GEdge;
  /** Which rule it broke (Violation.rule). */
  rule: string;
  message: string;
  origin: Origin;
  run_id: string | null;
  at: number;
};

/**
 * An AI-suggested edge waiting for the person (docs/design.md §6c). Kept by keys, so it survives rebuilds;
 * the derivation adds it as a suggested edge with its proof passage.
 */
export type Suggestion = {
  id: string;
  scope: Scope;
  a_key: string;
  rel: string;
  b_key: string;
  passage_id: string;
  quote: string;
  /** `ai:<model>@<prompt rev>` */
  origin: Origin;
  run_id: string;
  at: number;
};

/** Everything one derivation produces for one scope, before saving (store.save diffs it against the database). */
export type DerivedGraph = {
  scope: Scope;
  nodes: GNode[];
  names: NodeName[];
  edges: GEdge[];
  proofs: Proof[];
  passages: Passage[];
  mentions: Mention[];
  quarantine: Quarantined[];
};

// ---------- stable ids (every lane must use these, so ids agree everywhere) ----------

/** FNV-1a, 32 bits, base 36, plus the length. The same as the knowledge base's `hash` (kb/build.ts). */
export function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36) + ':' + s.length.toString(36);
}

const LAYER_PREFIX: Record<Layer, string> = { thing: 't', record: 'r', source: 'r', group: 'g', approved: 'a' };

/**
 * A node's id from its scope, layer and key. Records and sources keep a readable id (`r:<table>:<id>`),
 * approved pages keep their key, things and groups are hashed with their scope.
 */
export function nodeId(scope: Scope, layer: Layer, key: string): string {
  if (layer === 'approved') return key;
  if (layer === 'record' || layer === 'source') return `r:${key}`;
  return `${LAYER_PREFIX[layer]}:${hash(`${scope ?? ''}|${key}`)}`;
}

/** An edge's id: the same three ends always give the same id. */
export const edgeId = (a: string, rel: string, b: string): string => `e:${hash(`${a}|${rel}|${b}`)}`;
