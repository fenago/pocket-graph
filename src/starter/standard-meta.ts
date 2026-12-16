/**
 * pocket-graph schema starter: the standard metadata every fact can carry, for free.
 *
 * An app author describes their kinds and rels; the starter adds the same small set of "facts about the fact"
 * to every kind, so every app built on pocket-graph can answer the same questions about any node:
 * where did this come from, who is it about, was it said or denied, how sure are we, is it still going,
 * who wrote it, when was it written and when was it true, what does it replace, what unit is it in, which
 * codes name it, who may see it, and what language is it in.
 *
 * Where each piece lives (see `META_PLACES` for the full table):
 * - Some are core columns already (origin, run_id, proof, suggested, sensitive, first_on/ended, valid_from/until,
 *   code_system/code). The starter does not duplicate them; it adds props that refine them and a check
 *   (`metaProblems`) that the two agree.
 * - The rest are node props (`PropDef`s), merged into every kind by `withStandardMeta`.
 * - Corrections are rels (`supersedes`, `corrected by`), since they point at another node.
 * - Negation on links is a twin rel (`not <rel>`), because edges carry no props in the frozen core.
 *
 * Edge props, list-valued props and timestamp props are not in the frozen core contract; the starter works
 * around them and the gap is written up in docs/schema-starter.md ("Proposed core additions").
 */
import type { GNode, Layer } from '../core/model';
import type { KindDef, PropDef, RelDef, Schema } from '../core/schema';

/** The groups of standard metadata. An app picks the groups it wants (default: all). */
export type MetaGroup =
  | 'provenance'
  | 'subject'
  | 'negation'
  | 'certainty'
  | 'status'
  | 'author'
  | 'time'
  | 'corrections'
  | 'measure'
  | 'codes'
  | 'sensitivity'
  | 'language';

export const META_GROUPS: readonly MetaGroup[] = [
  'provenance',
  'subject',
  'negation',
  'certainty',
  'status',
  'author',
  'time',
  'corrections',
  'measure',
  'codes',
  'sensitivity',
  'language',
];

/** One line per group, for prompts, docs and screens. */
export const META_GROUP_TEXT: Record<MetaGroup, string> = {
  provenance: 'where a fact came from: the origin and run (core columns), the proof quote (core), and the source item it was read from',
  subject: 'who or what the fact is about: the owner of the graph, or a related party (a friend, a neighbor, a client)',
  negation: 'whether the fact was asserted or denied ("saw it" vs "did not see it")',
  certainty: 'how sure: confirmed, suggested (an AI offer), suspected (a working guess the source has not checked), possible, or ruled out',
  status: 'lifecycle: active, provisional (not checked yet), resolved, or inactive',
  author: 'who wrote it: the person, an expert, a document, or an AI',
  time: 'when it was written (recorded_at) and when it was true (valid_from / valid_until)',
  corrections: 'what this replaces and what corrected it (supersedes / corrected by)',
  measure: 'for numbers: the value, its unit, and the expected range that came with it',
  codes: 'standard codes, possibly from several code systems',
  sensitivity: 'how private it is and who may see it',
  language: 'the language the words are in',
};

/** Groups that only apply to some kinds: `measure` to kinds that hold a number, `codes` to kinds with code systems. */
export const CONDITIONAL_GROUPS: readonly MetaGroup[] = ['measure', 'codes'];

export const CERTAINTY = ['confirmed', 'suggested', 'suspected', 'possible', 'ruled_out'] as const;
export const POLARITY = ['asserted', 'denied'] as const;
export const STATUS = ['active', 'provisional', 'resolved', 'inactive'] as const;
/**
 * What the source said about how far a fact was checked. `suspected` (a working guess, not yet checked) never
 * becomes status 'active': it is 'provisional' until the source or the person verifies it.
 */
export const VERIFICATION = ['verified', 'unverified', 'suspected', 'refuted'] as const;
export type Verification = (typeof VERIFICATION)[number];
export const AUTHOR = ['person', 'expert', 'document', 'ai'] as const;
export const SUBJECT = ['owner', 'related', 'shared'] as const;
export const SENSITIVITY = ['normal', 'private', 'restricted'] as const;
export const AUDIENCE = ['owner', 'circle', 'anyone'] as const;
export const RANGE_SOURCE = ['own_source', 'reference', 'none'] as const;
export const RANGE_FLAG = ['below', 'within', 'above'] as const;

export type Certainty = (typeof CERTAINTY)[number];
export type Polarity = (typeof POLARITY)[number];
export type Status = (typeof STATUS)[number];
export type Author = (typeof AUTHOR)[number];

/** Prop names the starter owns. An app's own prop may not reuse one (the spec check says so). */
export const META_PROPS: Record<Exclude<MetaGroup, 'corrections' | 'codes'>, Record<string, PropDef>> = {
  provenance: {
    /** The app row or source item the fact was read from (`<table>:<id>`), when it is not the node itself. */
    source_ref: { type: 'string', indexed: true },
    /** The page or section within that source, in plain words ("page 3", "entry of June 4"). */
    source_spot: { type: 'string' },
  },
  subject: {
    /** Who the fact is about, relative to the graph's owner. */
    subject: { type: 'string', enum: SUBJECT, indexed: true },
    /** When `subject` is 'related': the related party's thing key (`name:<folded>`), never a raw contact. */
    subject_ref: { type: 'string', indexed: true },
    /** The relation of that party to the owner, in the app's words ("neighbor", "client"). */
    subject_role: { type: 'string' },
  },
  negation: {
    polarity: { type: 'string', enum: POLARITY, indexed: true },
  },
  certainty: {
    certainty: { type: 'string', enum: CERTAINTY, indexed: true },
  },
  status: {
    status: { type: 'string', enum: STATUS, indexed: true },
  },
  author: {
    author: { type: 'string', enum: AUTHOR, indexed: true },
    /** The author's thing key when the author is a node of this graph (an expert, a document). */
    author_ref: { type: 'string' },
  },
  time: {
    /** The day the fact was written down (not the day it was true: that is first_on / valid_from). */
    recorded_at: { type: 'day', indexed: true },
    /** Day it became true, when it differs from first_on (a fact recorded later about an earlier start). */
    valid_from: { type: 'day', indexed: true },
    /** Day it stopped being true. Mirrors the core `ended` column for things that carry an end day. */
    valid_until: { type: 'day', indexed: true },
  },
  measure: {
    value: { type: 'number' },
    unit: { type: 'string', indexed: true },
    /** The expected range as the source gave it, never one the app made up. */
    range_low: { type: 'number' },
    range_high: { type: 'number' },
    /** The range as written ("10-20", "under 5") when it is not two numbers. */
    range_text: { type: 'string' },
    range_source: { type: 'string', enum: RANGE_SOURCE },
    /** Below, within or above the range, as the source said (the app does not compute it unless asked). */
    range_flag: { type: 'string', enum: RANGE_FLAG, indexed: true },
  },
  sensitivity: {
    sensitivity: { type: 'string', enum: SENSITIVITY, indexed: true },
    /** Who may see it, on top of the core rule that sensitive rows never go to a cloud AI. */
    audience: { type: 'string', enum: AUDIENCE },
  },
  language: {
    /** BCP 47 tag ("en", "es", "pt-BR"). */
    lang: { type: 'string', indexed: true },
  },
};

/**
 * Extra codes beyond the core's one code per node. The core keeps one (code_system, code) pair per node; every
 * other system the kind allows goes in a prop `code__<system>` (string). Systems are folded to [a-z0-9_].
 */
export const codeProp = (system: string): string => `code__${system.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;

/** Standard rels for the corrections group. A correction points at the node it replaces or that replaced it. */
export const CORRECTION_RELS: Record<string, RelDef> = {
  supersedes: { from: '*', to: '*', card: { out: 'one', in: 'one' }, madeBy: ['record', 'rule', 'reader', 'decision'], label: 'replaces' },
  'corrected by': { from: '*', to: '*', card: { out: 'one' }, madeBy: ['record', 'rule', 'decision'], label: 'was corrected by' },
};

/** The denied twin of a rel: "not grows at". Made for every rel whose spec says `negatable`. */
export const negatedRel = (rel: string): string => `not ${rel}`;
export const NEGATED_PREFIX = 'not ';

/** Where each requested piece of metadata lives: a core column, a starter prop, a starter rel, or a work-around. */
export const META_PLACES: readonly { meta: string; node: string; edge: string }[] = [
  { meta: 'source / provenance', node: 'origin + run_id (core); source_ref, source_spot (props); mentions (core)', edge: 'origin + run_id (core); Proof (core)' },
  { meta: 'subject', node: 'subject, subject_ref, subject_role (props)', edge: 'not expressible (no edge props): inherit from the ends' },
  { meta: 'negation', node: 'polarity (prop)', edge: 'twin rel `not <rel>`' },
  { meta: 'certainty', node: 'certainty (prop) + suggested (core); metaProblems keeps them in step', edge: 'suggested + confidence (core); ruled_out = `not <rel>`' },
  { meta: 'status', node: 'status (prop) + state/ended (core)', edge: 'valid_until (core)' },
  { meta: 'author', node: 'author, author_ref (props)', edge: 'origin type (core): decision=person, reader=document, ai=ai' },
  { meta: 'recorded_at vs valid', node: 'recorded_at, valid_from, valid_until (props, day only) + first_on/ended (core)', edge: 'valid_from/valid_until (core); recorded_at not expressible' },
  { meta: 'supersedes / corrected_by', node: 'rels `supersedes`, `corrected by`', edge: 'not expressible (edges are not nodes); a decision replaces an edge' },
  { meta: 'units and range', node: 'value, unit, range_low/high/text/source/flag (props, measurement kinds)', edge: 'not expressible' },
  { meta: 'codes', node: 'code_system/code (core, one) + code__<system> (props, the rest)', edge: 'n/a' },
  { meta: 'sensitivity / audience', node: 'sensitive (core) + sensitivity, audience (props)', edge: 'sensitive (core, spreads from the ends)' },
  { meta: 'language', node: 'lang (prop)', edge: 'not expressible' },
];

export type MetaOpts = {
  /** Groups to add. Default: all. */
  groups?: readonly MetaGroup[];
  /** Kinds that hold a number (get the measure group). */
  measurement?: readonly string[];
  /** Per kind: groups to leave out ("a place has no author"). */
  skip?: Record<string, readonly MetaGroup[]>;
};

/** The standard props for one kind. */
export function standardProps(kind: string, def: KindDef, o: MetaOpts = {}): Record<string, PropDef> {
  const groups = new Set(o.groups ?? META_GROUPS);
  for (const g of o.skip?.[kind] ?? []) groups.delete(g);
  const out: Record<string, PropDef> = {};
  for (const g of groups) {
    if (g === 'corrections' || g === 'codes') continue;
    if (g === 'measure' && !(o.measurement ?? []).includes(kind)) continue;
    Object.assign(out, META_PROPS[g]);
  }
  if (groups.has('codes')) for (const sys of def.codes ?? []) out[codeProp(sys)] = { type: 'string', indexed: true };
  return out;
}

/** Every prop name the starter may add to some kind (for collision checks). */
export function reservedPropNames(): Set<string> {
  const s = new Set<string>();
  for (const g of Object.values(META_PROPS)) for (const p of Object.keys(g)) s.add(p);
  return s;
}

export class MetaMergeError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`standard metadata does not fit:\n- ${problems.join('\n- ')}`);
    this.name = 'MetaMergeError';
    this.problems = problems;
  }
}

/** The version of the standard metadata set; part of the merged schema's rev, so a change rebuilds. */
export const META_REV = 'm1';

/**
 * A schema with the standard metadata merged in: props on every kind, correction rels when that group is on,
 * and `rev` suffixed with the metadata version. Throws `MetaMergeError` when an app prop or rel clashes with a
 * standard one (rename yours). Pass the result to `defineSchema`.
 */
export function withStandardMeta(s: Schema, o: MetaOpts = {}): Schema {
  const problems: string[] = [];
  const kinds: Record<string, KindDef> = {};
  for (const [k, def] of Object.entries(s.kinds)) {
    const std = standardProps(k, def, o);
    for (const p of Object.keys(def.props ?? {})) if (std[p]) problems.push(`kind "${k}": prop "${p}" is a standard metadata prop; rename it`);
    kinds[k] = { ...def, props: { ...(def.props ?? {}), ...std } };
  }
  const rels: Record<string, RelDef> = { ...s.rels };
  if ((o.groups ?? META_GROUPS).includes('corrections')) {
    for (const [r, def] of Object.entries(CORRECTION_RELS)) {
      if (s.rels[r]) problems.push(`rel "${r}" is a standard correction rel; rename yours`);
      else rels[r] = def;
    }
  }
  if (problems.length) throw new MetaMergeError(problems);
  return { ...s, rev: `${s.rev}+${META_REV}`, kinds, rels };
}

/** Default standard values for a new node, from what the app knows. Only the groups the kind has are filled. */
export function defaultMeta(o: {
  props: Record<string, PropDef>;
  recordedAt?: string | null;
  suggested?: boolean;
  ended?: string | null;
  sensitive?: boolean;
  author?: Author;
  lang?: string;
  /** How far the source checked it. Missing: verified, unless `suggested`. */
  verification?: Verification;
}): Record<string, string> {
  const v: Record<string, string> = {};
  const has = (p: string) => !!o.props[p];
  if (has('polarity')) v.polarity = 'asserted';
  const ver = o.verification;
  if (has('certainty')) v.certainty = ver === 'refuted' ? 'ruled_out' : ver === 'suspected' ? 'suspected' : ver === 'unverified' ? 'possible' : o.suggested ? 'suggested' : 'confirmed';
  // A suspected or unchecked item is never 'active': it stays 'provisional' until verified; a refuted one is inactive.
  if (has('status')) v.status = o.ended ? 'resolved' : ver === 'refuted' ? 'inactive' : ver === 'suspected' || ver === 'unverified' ? 'provisional' : 'active';
  if (has('author')) v.author = o.author ?? (o.suggested ? 'ai' : 'person');
  if (has('subject')) v.subject = 'owner';
  if (has('sensitivity')) v.sensitivity = o.sensitive ? 'private' : 'normal';
  if (has('audience')) v.audience = o.sensitive ? 'owner' : 'circle';
  if (has('lang')) v.lang = o.lang ?? 'en';
  if (has('recorded_at') && o.recordedAt) v.recorded_at = o.recordedAt;
  if (has('valid_until') && o.ended) v.valid_until = o.ended;
  return v;
}

/**
 * Do a node's standard props agree with its core columns? Empty when they do. The schema check covers types
 * and closed lists; this covers the rules that span two fields.
 */
export function metaProblems(n: Pick<GNode, 'id' | 'suggested' | 'sensitive' | 'ended' | 'state' | 'props' | 'first_on'>): string[] {
  const p = n.props ?? {};
  const out: string[] = [];
  const at = `node ${n.id}`;
  if (p.certainty != null) {
    if (n.suggested && p.certainty === 'confirmed') out.push(`${at}: certainty is confirmed but the node is still a suggestion`);
    if (!n.suggested && p.certainty === 'suggested') out.push(`${at}: certainty is suggested but the node is confirmed`);
  }
  if (p.status === 'active' && (p.certainty === 'suspected' || p.certainty === 'possible' || p.certainty === 'ruled_out')) out.push(`${at}: a ${p.certainty} item cannot be active (use provisional until it is verified)`);
  if (p.status === 'active' && n.ended != null) out.push(`${at}: status is active but the node has ended`);
  if ((p.status === 'resolved' || p.status === 'inactive') && n.state === 'current' && n.ended == null) out.push(`${at}: status is ${p.status} but the node is still current`);
  if (p.sensitivity != null && (p.sensitivity !== 'normal') !== n.sensitive) out.push(`${at}: sensitivity "${p.sensitivity}" does not match sensitive=${n.sensitive}`);
  if (p.audience === 'anyone' && n.sensitive) out.push(`${at}: a sensitive node cannot have audience "anyone"`);
  if (p.subject === 'related' && !p.subject_ref) out.push(`${at}: subject is related but subject_ref is missing`);
  if (p.subject === 'owner' && p.subject_ref) out.push(`${at}: subject is owner but subject_ref names someone`);
  if (typeof p.range_low === 'number' && typeof p.range_high === 'number' && p.range_low > p.range_high) out.push(`${at}: range_low is above range_high`);
  if ((p.range_low != null || p.range_high != null || p.range_flag != null) && p.value == null) out.push(`${at}: a range without a value`);
  if (p.value != null && p.unit == null) out.push(`${at}: a value without a unit (use "count" for plain counts)`);
  if (typeof p.valid_from === 'string' && typeof p.valid_until === 'string' && p.valid_from > p.valid_until) out.push(`${at}: valid_from is after valid_until`);
  if (typeof p.lang === 'string' && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(p.lang)) out.push(`${at}: lang "${p.lang}" is not a BCP 47 tag`);
  return out;
}

/** The layers a kind may be in, as a list. */
export const layersOfKind = (k: KindDef): readonly Layer[] => (typeof k.layer === 'string' ? [k.layer] : k.layer);
