/**
 * pocket-graph derive: what the derivation takes beyond the plug-in contract (core/plugin.ts), and what it
 * returns (docs/design.md §1b). The extra hooks are optional: a plug-in without them gets plain defaults.
 */
import type { CompiledSchema } from '../core/schema';
import type { DeriveCtx, EdgeIn, GraphPlugin, RecordIn, ThingKeyOut } from '../core/plugin';
import type { DerivedGraph, GNode, IsoDay, Passage, Props, Suggestion } from '../core/model';
import type { Decision } from '../core/decisions';

/** What the plug-in's edge rules may read besides the contract's context. */
export type DeriveCtxX<Rows> = DeriveCtx<Rows> & {
  /** The thing node id a record is (its `is` edge), if any. */
  thingOf: (ref: string) => string | undefined;
  /** A node by id (records, sources and things made so far). */
  byId: (id: string) => GNode | undefined;
  /** The passages cut from a source or record, in order. */
  passagesOf: (ref: string) => readonly Passage[];
  /** The whole text of a source or record. */
  textOf: (ref: string) => string;
};

/** A thing as the name rules see it: its node and every name it goes by (folded). */
export type ThingView = { node: GNode; names: ReadonlySet<string> };
/** A thing a name rule adds (when it is not there yet). */
export type ThingIn = { key: string; kind: string; name: string; names: string[]; suggested?: boolean };

/** Optional hooks a plug-in may add (structurally: the plug-in object may simply carry them). */
export type DeriveHooks<Rows> = {
  /** `records` in steps (derive gives the thread back between them). Used instead of `records` when given. */
  recordSteps?: (rows: Rows, scope: string) => Generator<void, RecordIn[]>;
  /** `edges` in steps (derive gives the thread back between them). Used instead of `edges` when given. */
  edgeSteps?: (ctx: DeriveCtx<Rows>) => Generator<void, EdgeIn[]>;
  /**
   * Work done once before the records are read, in steps: derive gives the thread back between them (a plug-in
   * that reads a big snapshot up front keeps every hold short). Results are the plug-in's own (memoized).
   */
  prepare?: (rows: Rows, scope: string) => Iterable<void>;
  /** How names are folded for matching. Default: core fold. */
  fold?: (s: string) => string;
  /** A misspelled word → the known word it is closest to (null when none). `own` = the scope's own long name words. */
  fixWord?: (word: string, own: readonly string[]) => string | null;
  /**
   * Props a thing takes from a record that is it (its type, its severity). Called per record with what earlier
   * records set (`had`); what it returns is set (so the hook decides which record wins).
   */
  thingProps?: (r: RecordIn, t: ThingKeyOut, had: Props) => Props;
  /** Things a record names besides the one it is (what a row is about, where it was bought). Made as
   *  'mentioned' things when no record is them, so edge rules can reach them by key. */
  alsoThings?: (r: RecordIn) => readonly ThingKeyOut[];
  /** Days a thing was seen by rows that are not the thing itself (extends its first and last day). */
  thingDays?: (ctx: DeriveCtxX<Rows>) => Iterable<readonly [string, IsoDay]>;
  /** Kinds never linked by "named together". */
  coMentionSkip?: (kind: string) => boolean;
  /** Rules over the things and their names, run after the mentions (they may add things). */
  nameRules?: (things: readonly ThingView[], scope: string) => { nodes: ThingIn[]; edges: EdgeIn[] };
};

export type PluginX<Rows> = GraphPlugin<Rows> & DeriveHooks<Rows>;

/** What a derivation reuses from the last one (kept in memory, or read back from the store). */
export type DeriveCache = {
  /** Changes when the names looked for change. */
  nameSig: string;
  /** passage id → its key and the things found in it, in order, with the words. */
  found: Map<string, { h: string; found: [string, string][] }>;
  /** Source ref → its text and passages (memory only). */
  docs?: Map<string, SourceCut>;
};
export type SourceCut = { text: string; key: string; textHash: string; passages: Passage[] };

export type DeriveOpts = {
  /** Passage size (chunker target). */
  chunkTarget?: number;
  cache?: DeriveCache | null;
  /** The scope's decisions, in seq order (undone ones left out by the caller or skipped here). */
  decisions?: readonly Decision[];
  /** AI-suggested edges waiting for the person. */
  suggestions?: readonly Suggestion[];
  /** Check the graph before it is saved (docs/design.md §3). Without it nothing is checked. */
  schema?: CompiledSchema | null;
  onViolation?: 'throw' | 'quarantine';
  run_id?: string | null;
  today?: IsoDay;
  now?: () => number;
  /** Filled with ms per step, for measuring. */
  timing?: Record<string, number>;
};

/** How far a derivation is: sources read so far, of all. */
/** `before` = a long step comes next (the caller should give the thread back now). */
export type DeriveStep = { done: number; total: number; before?: 'heavy' };

export type DeriveOut = {
  graph: DerivedGraph;
  cache: DeriveCache;
  /** Passages whose names came from the cache. */
  reused: number;
  /** Decisions whose target is not in the graph (kept; they apply again when it comes back). */
  dormant: string[];
};
