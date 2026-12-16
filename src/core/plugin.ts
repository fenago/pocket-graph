/**
 * pocket-graph: what an app's plug-in gives the core (docs/design.md §1b, §6b, §6c, §7b).
 *
 * The core runs the derivation; the plug-in says what the app's rows mean:
 *   rows → record and source nodes (with their text) → thing keys → edges.
 * Decisions, schema checks, passages, mentions, full text, the diff save and the change log are the core's.
 *
 * `Rows` is the app's snapshot type (rows by table, for one scope). The core never reads it, only passes it back.
 */
import type { Embedder } from './embed';
import type { GEdge, GNode, IsoDay, NodeState, Origin, Passage, Props } from './model';
import type { Ask, GraphQuery } from './query';
import type { Schema } from './schema';
import type { RecordDecisionHook } from './decisions';

/** A row as a record (or source) node, before ids and hashes are added. */
export type RecordIn = {
  /** `<table>:<id>`: the node key and the ref the app opens. */
  ref: string;
  layer: 'record' | 'source';
  kind: string;
  /** One-line name. */
  name: string;
  /** Whole text to cut into passages (a source's full text; a record's one-line description). */
  text: string;
  date: IsoDay | null;
  ended: IsoDay | '' | null;
  sensitive: boolean;
  suggested: boolean;
  props: Props;
  /** Usually `record:<ref>`; `reader:<name>@<v>` when the app knows the reader that saved the row. */
  origin: Origin;
  run_id?: string | null;
};

/** Which thing a record is. Null when the record is an event about things, not a thing itself. */
export type ThingKeyOut = {
  key: string;
  kind: string;
  name: string;
  code: { system: string; code: string } | null;
  /** Every name it goes by. */
  names: string[];
  state?: NodeState;
};

/** A name to look for in free text that no row may have yet ("mentioned" things). */
export type TextThing = { key: string; kind: string; name: string; names: string[] };

/** An edge before ids: ends by node id (use nodeId). */
export type EdgeIn = Pick<GEdge, 'a' | 'rel' | 'b' | 'origin'> &
  Partial<Pick<GEdge, 'confidence' | 'weight' | 'suggested' | 'valid_from' | 'valid_until' | 'last_seen'>> & {
    /** The passage and words that prove it, when known. */
    proof?: { passage_id: string; quote: string };
  };

/** What edge rules see: the nodes made so far, by id and by key. */
export type DeriveCtx<Rows> = {
  scope: string;
  rows: Rows;
  records: readonly GNode[];
  things: readonly GNode[];
  byKey: (layer: GNode['layer'], key: string) => GNode | undefined;
  /** The passage id of a record's own one-line text. */
  ownPassage: (ref: string) => string | undefined;
  today: IsoDay;
};

/** The derivation plug-in (lane WP3 writes the app's; the core runs it). Every hook is pure and synchronous. */
export interface GraphPlugin<Rows> {
  schema: Schema;
  /** Rows → record and source nodes. */
  records(rows: Rows, scope: string): RecordIn[];
  /** A record → the thing it is (null for event records). */
  thingKey(r: RecordIn): ThingKeyOut | null;
  /** Names to find in text, beyond the things the records make. */
  textThings(): readonly TextThing[];
  /** Edges between records, from records to things, and between things. */
  edges(ctx: DeriveCtx<Rows>): EdgeIn[];
  /** The day of a passage, from its words (skip labelled dates that are not the day of the event). Default: the source's day. */
  dayOf?(text: string, ctx: { sourceDay: IsoDay | null; scope: string }): IsoDay | null;
  /** Mark a passage's text sensitive (in addition to its source's flag). */
  isSensitiveText?(text: string): boolean;
  /** Names too short or too common to find alone in free text. */
  weakName?(name: string): boolean;
  /** Route decisions the app's rows can hold. */
  onRecordDecision?: RecordDecisionHook;
}

// ---------- groups (§6b) ----------

/** One group a recipe found: a key stable across rebuilds, a title, and its member node ids. */
export type GroupOut = { key: string; title: string; members: string[] };

/** A group recipe: deterministic, so the same graph always gives the same groups. */
export interface GroupRecipe {
  id: string;
  find(q: GraphQuery, a: Ask): Promise<GroupOut[]>;
  /** The facts summary, written by code from the members (always there, instant). */
  factsText(q: GraphQuery, g: GroupOut, a: Ask): Promise<string>;
}

export type GroupText = {
  group_id: string;
  kind: 'facts' | 'ai';
  text: string;
  model: string | null;
  /** Hash of member ids and their h: when it changes the text is stale. */
  member_sig: string;
  at: number;
};

// ---------- relation extraction (§6c) ----------

/** What the AI is given: one passage and the things named in it. */
export type ExtractInput = { passage: Passage; things: { id: string; key: string; kind: string; name: string }[]; rels: string[] };
/** What the AI returns, before grounding. Names as written; the quote must be in the passage. */
export type ExtractOut = { a: string; rel: string; b: string; quote: string };
/** A text model call (on the device by default). Returns the model's raw text. */
export type AskModel = (system: string, user: string, signal?: AbortSignal) => Promise<string>;

/** Settings an app passes when it opens its graph. */
export type GraphOptions<Rows> = {
  plugin: GraphPlugin<Rows>;
  embedder?: Embedder | null;
  /** 'throw' in development and tests, 'quarantine' in production. */
  onViolation: 'throw' | 'quarantine';
  groups?: readonly GroupRecipe[];
  /** Give the JS thread back during long work (every ~16 ms). */
  tick?: () => Promise<void>;
  now?: () => number;
  /** For logs in development: counts only, never content. */
  log?: (msg: string) => void;
};

