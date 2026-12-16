/**
 * pocket-graph schema starter: the spec an app author (or a model, from the author's plain words) writes, its
 * JSON Schema, and the checks that turn a bad spec into clear, numbered problems before anything is compiled.
 *
 * The spec is friendlier than the core `Schema` for a person or a model to write: lists instead of maps, a
 * description on everything, "never"/"none" instead of a missing field, and the app-level choices the core does
 * not hold (who the data is about, what is private, which standards it follows, the questions people will ask).
 * `compileSpec` (compile.ts) turns it into a `Schema` checked by the existing `defineSchema`.
 */
import { LAYERS, ORIGIN_TYPES, type Layer, type OriginType } from '../core/model';
import type { Cardinality, PropType } from '../core/schema';
import { CORRECTION_RELS, META_GROUPS, NEGATED_PREFIX, reservedPropNames, type MetaGroup } from './standard-meta';

export const SPEC_VERSION = 1;

export type SpecProp = {
  name: string;
  type: PropType;
  /** A closed list of values (type string only). */
  enum?: string[];
  /** Must be present on every node of the kind. */
  required?: boolean;
  /** Can be filtered on in queries. */
  indexed?: boolean;
  description?: string;
};

export type SpecMeasurement = {
  /** The unit the number is in ("cm", "count", "minutes"). */
  unit: string;
  /** The expected range the source usually gives, for sample data. */
  low?: number;
  high?: number;
};

export type SpecKind = {
  /** snake_case, singular: "plant", "repair_job". */
  name: string;
  /** Plain words for screens. */
  label?: string;
  description?: string;
  /**
   * thing: one per real-world thing (a place, a skill); record: one per entry written at a moment (a note, an
   * attempt); source: a long text that passages come from; group: a summary of several; approved: shipped reference.
   */
  layer: Layer | Layer[];
  props?: SpecProp[];
  /** Code systems a node of this kind may carry ("species", "part_number"). The first is the main one. */
  codes?: string[];
  /** Set when each entry holds a number: adds value, unit and range props. */
  measurement?: SpecMeasurement | null;
  /** Every node of this kind is private (never sent to a cloud AI). */
  sensitive?: boolean;
  /** Standard metadata groups that make no sense for this kind ("a place has no author"). */
  skipMeta?: MetaGroup[];
  /** Made-up example names, used for sample data. */
  examples?: string[];
};

export type SpecRel = {
  /** Lower-case words, a verb phrase read from → to: "grows at", "fixed by". */
  name: string;
  label?: string;
  description?: string;
  /** Kind names at the start and at the end, or "*" for any kind. */
  from: string[] | '*';
  to: string[] | '*';
  /** out: how many of this link one `from` node may have; in: how many one `to` node may have. */
  card?: { out?: Cardinality; in?: Cardinality; whileCurrent?: boolean };
  /** The link can start and end (has valid_from / valid_until). */
  temporal?: boolean;
  /** a→b means b→a (same kinds at both ends). */
  symmetric?: boolean;
  /** For "same as" links: groups of kinds that may be the same thing. */
  sameFamily?: string[][];
  /** What may make it: record (the app's own rows), rule, reader (a document reader), ai, decision (the person), approved. */
  madeBy: OriginType[];
  /** "suggest": an AI may offer it, always waiting for the person; "never": an AI may not offer it. */
  aiMay?: 'suggest' | 'never';
  /** "required": every link needs the words that prove it. */
  proof?: 'required' | 'optional' | 'none';
  /** People record that it is NOT true ("checked, not there"): adds the twin rel "not <name>". */
  negatable?: boolean;
};

export type QuestionShape = 'neighbors' | 'inverse' | 'as_of' | 'count' | 'path' | 'denied' | 'suggested' | 'measure' | 'private' | 'authored';

export type SpecQuestion = {
  text: string;
  /** Kind and rel names the question needs. */
  uses?: string[];
  shape?: QuestionShape;
};

export type SpecStandard = {
  /** "ISO 8601", "BCP 47", "schema.org", a trade's part-number system. */
  name: string;
  url?: string;
  /** This app's kind, rel or prop name → the standard's term. */
  mapping?: Record<string, string>;
  /** Code systems this standard provides (names used in kinds' `codes`). */
  codeSystems?: string[];
};

export type StarterSpec = {
  specVersion?: number;
  /** kebab-case app name: "field-notes". */
  app: string;
  summary?: string;
  /** Who the graph belongs to and is mostly about ("the person keeping the notes"). */
  owner?: string;
  /** Other parties facts can be about ("people met on a walk", "the contractor"). */
  relatedParties?: string[];
  kinds: SpecKind[];
  rels: SpecRel[];
  metadata?: { groups?: MetaGroup[] };
  privacy?: { sensitiveKinds?: string[]; notes?: string };
  /** What the AI may do, in plain words (the per-rel `aiMay` is the rule; this is the reason). */
  aiPolicy?: string;
  standards?: SpecStandard[];
  questions?: SpecQuestion[];
};

/** A spec that can't be compiled. `problems` are plain sentences with the path of the bad part. */
export class StarterSpecError extends Error {
  readonly problems: string[];
  constructor(problems: string[], head = 'the starter spec is not valid') {
    super(`${head}:\n- ${problems.join('\n- ')}`);
    this.name = 'StarterSpecError';
    this.problems = problems;
  }
}

const KIND_NAME = /^[a-z][a-z0-9_]*$/;
const PROP_NAME = /^[a-z][a-z0-9_]*$/;
const REL_NAME = /^[a-z][a-z0-9 _-]*[a-z0-9]$/;
const APP_NAME = /^[a-z][a-z0-9-]*$/;
const PROP_TYPES: readonly PropType[] = ['string', 'number', 'boolean', 'day'];
const CARDS: readonly Cardinality[] = ['one', 'many'];
const SHAPES: readonly QuestionShape[] = ['neighbors', 'inverse', 'as_of', 'count', 'path', 'denied', 'suggested', 'measure', 'private', 'authored'];

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const isStrList = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string');
const near = (x: string, xs: readonly string[]) => (xs.length ? ` (known: ${xs.slice(0, 12).join(', ')})` : '');

/** Every problem in a spec, and softer warnings. An empty `errors` means `compileSpec` will accept it. */
export function specProblems(spec: unknown): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObj(spec)) return { errors: ['the spec must be a JSON object'], warnings };
  const s = spec as Partial<StarterSpec>;
  if (s.specVersion != null && s.specVersion !== SPEC_VERSION) errors.push(`specVersion: must be ${SPEC_VERSION}`);
  if (typeof s.app !== 'string' || !APP_NAME.test(s.app)) errors.push(`app: must be a kebab-case name like "field-notes" (got ${JSON.stringify(s.app)})`);
  if (!Array.isArray(s.kinds) || !s.kinds.length) errors.push('kinds: must be a non-empty list');
  if (!Array.isArray(s.rels)) errors.push('rels: must be a list (it may be empty)');
  const kinds = Array.isArray(s.kinds) ? s.kinds : [];
  const rels = Array.isArray(s.rels) ? s.rels : [];
  const reserved = reservedPropNames();
  const kindNames: string[] = [];

  kinds.forEach((k, i) => {
    const at = `kinds[${i}]${isObj(k) && typeof k.name === 'string' ? ` "${k.name}"` : ''}`;
    if (!isObj(k)) return void errors.push(`${at}: must be an object`);
    if (typeof k.name !== 'string' || !KIND_NAME.test(k.name)) errors.push(`${at}: name must be snake_case like "repair_job"`);
    else if (kindNames.includes(k.name)) errors.push(`${at}: the kind name is used twice`);
    else kindNames.push(k.name);
    const ls = typeof k.layer === 'string' ? [k.layer] : Array.isArray(k.layer) ? k.layer : null;
    if (!ls || !ls.length) errors.push(`${at}: layer must be one of ${LAYERS.join(', ')} (or a list of them)`);
    else for (const l of ls) if (!LAYERS.includes(l as Layer)) errors.push(`${at}: unknown layer "${l}" (use ${LAYERS.join(', ')})`);
    const props = k.props ?? [];
    if (!Array.isArray(props)) errors.push(`${at}: props must be a list`);
    else {
      const seen = new Set<string>();
      props.forEach((p, j) => {
        const pat = `${at} props[${j}]${isObj(p) && typeof p.name === 'string' ? ` "${p.name}"` : ''}`;
        if (!isObj(p)) return void errors.push(`${pat}: must be an object`);
        if (typeof p.name !== 'string' || !PROP_NAME.test(p.name)) errors.push(`${pat}: name must be snake_case`);
        else if (seen.has(p.name)) errors.push(`${pat}: the prop name is used twice`);
        else if (reserved.has(p.name) || p.name.startsWith('code__'))
          errors.push(`${pat}: "${p.name}" is a standard metadata prop the starter adds for you${p.name === 'value' || p.name === 'unit' ? ' (set "measurement" on the kind instead)' : ''}; remove it or rename it`);
        else seen.add(p.name);
        if (!PROP_TYPES.includes(p.type as PropType)) errors.push(`${pat}: type must be one of ${PROP_TYPES.join(', ')} (got ${JSON.stringify(p.type)})`);
        if (p.enum != null) {
          if (!isStrList(p.enum) || !p.enum.length) errors.push(`${pat}: enum must be a non-empty list of strings`);
          else if (p.type !== 'string') errors.push(`${pat}: enum needs type "string"`);
        }
      });
    }
    if (k.codes != null) {
      if (!isStrList(k.codes)) errors.push(`${at}: codes must be a list of code-system names`);
      else if (new Set(k.codes).size !== k.codes.length) errors.push(`${at}: a code system is listed twice`);
      else for (const c of k.codes) if (!/^[a-z][a-z0-9_.-]*$/i.test(c)) errors.push(`${at}: code system "${c}" must be a short name (letters, digits, _ . -)`);
    }
    if (k.measurement != null) {
      const m = k.measurement;
      if (!isObj(m) || typeof m.unit !== 'string' || !m.unit.trim()) errors.push(`${at}: measurement needs a unit ("count" for plain counts)`);
      else {
        if (m.low != null && typeof m.low !== 'number') errors.push(`${at}: measurement.low must be a number`);
        if (m.high != null && typeof m.high !== 'number') errors.push(`${at}: measurement.high must be a number`);
        if (typeof m.low === 'number' && typeof m.high === 'number' && m.low > m.high) errors.push(`${at}: measurement.low is above measurement.high`);
      }
    }
    for (const g of k.skipMeta ?? []) if (!META_GROUPS.includes(g)) errors.push(`${at}: skipMeta names unknown group "${g}"${near('', META_GROUPS)}`);
    if (k.examples != null && !isStrList(k.examples)) errors.push(`${at}: examples must be a list of names`);
  });

  const relNames: string[] = [];
  const knownKinds = (at: string, side: string, ks: unknown) => {
    if (ks === '*') return;
    if (!isStrList(ks) || !ks.length) return void errors.push(`${at}: ${side} must be a list of kind names or "*"`);
    for (const k of ks) if (!kindNames.includes(k)) errors.push(`${at}: ${side} names unknown kind "${k}"${near(k, kindNames)}`);
  };
  rels.forEach((r, i) => {
    const at = `rels[${i}]${isObj(r) && typeof r.name === 'string' ? ` "${r.name}"` : ''}`;
    if (!isObj(r)) return void errors.push(`${at}: must be an object`);
    if (typeof r.name !== 'string' || !REL_NAME.test(r.name)) errors.push(`${at}: name must be lower-case words like "grows at"`);
    else if (r.name.startsWith(NEGATED_PREFIX)) errors.push(`${at}: don't write "not …" rels; set negatable: true on the positive rel`);
    else if (CORRECTION_RELS[r.name]) errors.push(`${at}: "${r.name}" is a standard correction rel the starter adds; remove it`);
    else if (relNames.includes(r.name)) errors.push(`${at}: the rel name is used twice`);
    else if (kindNames.includes(r.name)) errors.push(`${at}: a rel may not have the same name as a kind`);
    else relNames.push(r.name);
    knownKinds(at, 'from', r.from);
    knownKinds(at, 'to', r.to);
    if (!isStrList(r.madeBy) || !r.madeBy.length) errors.push(`${at}: madeBy must list what may make it (${ORIGIN_TYPES.join(', ')})`);
    else for (const o of r.madeBy) if (!ORIGIN_TYPES.includes(o as OriginType)) errors.push(`${at}: madeBy has unknown origin "${o}" (use ${ORIGIN_TYPES.join(', ')})`);
    const madeBy = isStrList(r.madeBy) ? r.madeBy : [];
    if (r.aiMay != null && r.aiMay !== 'suggest' && r.aiMay !== 'never') errors.push(`${at}: aiMay must be "suggest" or "never"`);
    if (r.aiMay === 'suggest' && !madeBy.includes('ai')) errors.push(`${at}: aiMay is "suggest" but madeBy does not include "ai" (add "ai" or set aiMay "never")`);
    if (r.aiMay !== 'suggest' && madeBy.includes('ai')) warnings.push(`${at}: madeBy includes "ai" but aiMay is not "suggest", so relation extraction will never offer it`);
    if (r.proof != null && !['required', 'optional', 'none'].includes(r.proof)) errors.push(`${at}: proof must be "required", "optional" or "none"`);
    if (r.card != null) {
      if (!isObj(r.card)) errors.push(`${at}: card must be an object like {"out":"one"}`);
      else {
        if (r.card.out != null && !CARDS.includes(r.card.out)) errors.push(`${at}: card.out must be "one" or "many"`);
        if (r.card.in != null && !CARDS.includes(r.card.in)) errors.push(`${at}: card.in must be "one" or "many"`);
        if (r.card.whileCurrent && r.card.out !== 'one' && r.card.in !== 'one') errors.push(`${at}: card.whileCurrent needs card.out or card.in "one"`);
        if (r.card.whileCurrent && !r.temporal) errors.push(`${at}: card.whileCurrent needs temporal: true (only links that can end can have "one current")`);
      }
    }
    if (r.symmetric) {
      const same = r.from === '*' || r.to === '*' ? r.from === r.to : isStrList(r.from) && isStrList(r.to) && r.from.length === r.to.length && r.from.every((k) => (r.to as string[]).includes(k));
      if (!same) errors.push(`${at}: symmetric needs the same kinds in from and to`);
    }
    if (r.sameFamily != null) {
      if (!Array.isArray(r.sameFamily) || !r.sameFamily.every(isStrList)) errors.push(`${at}: sameFamily must be a list of lists of kind names`);
      else for (const fam of r.sameFamily) for (const k of fam) if (!kindNames.includes(k)) errors.push(`${at}: sameFamily names unknown kind "${k}"`);
    }
  });

  if (s.metadata != null) {
    if (!isObj(s.metadata)) errors.push('metadata: must be an object like {"groups": [...]}');
    else if (s.metadata.groups != null) {
      if (!isStrList(s.metadata.groups)) errors.push('metadata.groups: must be a list of group names');
      else for (const g of s.metadata.groups) if (!META_GROUPS.includes(g as MetaGroup)) errors.push(`metadata.groups: unknown group "${g}" (use ${META_GROUPS.join(', ')})`);
    }
  }
  for (const k of s.privacy?.sensitiveKinds ?? []) if (!kindNames.includes(k)) errors.push(`privacy.sensitiveKinds: unknown kind "${k}"${near(k, kindNames)}`);
  const allCodes = new Set(kinds.flatMap((k) => (isObj(k) && isStrList(k.codes) ? k.codes : [])));
  (s.standards ?? []).forEach((st, i) => {
    if (!isObj(st) || typeof st.name !== 'string' || !st.name.trim()) return void errors.push(`standards[${i}]: needs a name`);
    for (const c of st.codeSystems ?? []) if (!allCodes.has(c)) warnings.push(`standards[${i}] "${st.name}": code system "${c}" is not used by any kind`);
    for (const key of Object.keys(st.mapping ?? {})) {
      const known = kindNames.includes(key) || relNames.includes(key) || kinds.some((k) => isObj(k) && Array.isArray(k.props) && k.props.some((p) => isObj(p) && p.name === key));
      if (!known) warnings.push(`standards[${i}] "${st.name}": mapping names "${key}", which is not a kind, rel or prop`);
    }
  });
  (s.questions ?? []).forEach((q, i) => {
    if (!isObj(q) || typeof q.text !== 'string' || !q.text.trim()) return void errors.push(`questions[${i}]: needs text`);
    for (const u of q.uses ?? []) if (!kindNames.includes(u) && !relNames.includes(u)) warnings.push(`questions[${i}]: uses "${u}", which is not a kind or rel${near(u, [...kindNames, ...relNames])}; it is left out of the test anchors`);
    if (q.shape != null && !SHAPES.includes(q.shape)) errors.push(`questions[${i}]: shape must be one of ${SHAPES.join(', ')}`);
  });
  if (!(s.questions ?? []).length) warnings.push('questions: none given; only generated test questions will be made');
  return { errors, warnings };
}

/**
 * Read a spec from a model's answer: the first JSON object in it (code fences and words around it are
 * ignored). Throws `StarterSpecError` when there is no JSON object or it does not parse.
 */
export function parseSpec(text: string): StarterSpec {
  const t = String(text ?? '');
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : t;
  const a = body.indexOf('{');
  const b = body.lastIndexOf('}');
  if (a < 0 || b <= a) throw new StarterSpecError(['the answer has no JSON object'], 'could not read the spec');
  try {
    return JSON.parse(body.slice(a, b + 1)) as StarterSpec;
  } catch (e) {
    throw new StarterSpecError([`the JSON does not parse: ${(e as Error).message}`], 'could not read the spec');
  }
}

const TYPE_ALIASES: Record<string, PropType> = {
  date: 'day',
  datetime: 'day',
  timestamp: 'day',
  int: 'number',
  integer: 'number',
  float: 'number',
  decimal: 'number',
  percent: 'number',
  text: 'string',
  enum: 'string',
  bool: 'boolean',
};

/**
 * Fix the slips small models make when only one reading is possible, and say what was fixed: a prop type
 * alias ("date" → "day"), a missing prop type ("string", or "string" with its enum), a question written as a
 * bare string, a rel name with underscores ("is_part_of" → "is part of"), a kind name in another case.
 * Anything with more than one reading (an unknown kind, a rel named twice) is left for `specProblems`.
 */
export function normalizeSpec(spec: unknown): { spec: StarterSpec; fixes: string[] } {
  const fixes: string[] = [];
  if (!isObj(spec)) return { spec: spec as StarterSpec, fixes };
  const s = JSON.parse(JSON.stringify(spec)) as Record<string, unknown>;
  const kinds = Array.isArray(s.kinds) ? (s.kinds as Record<string, unknown>[]) : [];
  const kindFix = new Map<string, string>();
  kinds.forEach((k, i) => {
    if (!isObj(k)) return;
    if (typeof k.name === 'string' && !KIND_NAME.test(k.name)) {
      const n = k.name.trim().replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      if (KIND_NAME.test(n)) {
        fixes.push(`kinds[${i}]: name "${k.name}" → "${n}"`);
        kindFix.set(k.name, n);
        k.name = n;
      }
    }
    if (!Array.isArray(k.props)) return;
    k.props.forEach((p: unknown, j: number) => {
      if (!isObj(p)) return;
      const at = `kinds[${i}] props[${j}]`;
      if (typeof p.type === 'string' && !PROP_TYPES.includes(p.type as PropType) && TYPE_ALIASES[p.type.toLowerCase()]) {
        fixes.push(`${at}: type "${p.type}" → "${TYPE_ALIASES[p.type.toLowerCase()]}"`);
        p.type = TYPE_ALIASES[p.type.toLowerCase()];
      } else if (p.type == null) {
        fixes.push(`${at}: missing type → "string"`);
        p.type = 'string';
      }
    });
  });
  const fixKinds = (x: unknown) => (Array.isArray(x) ? x.map((k) => (typeof k === 'string' ? (kindFix.get(k) ?? k) : k)) : x);
  const rels = Array.isArray(s.rels) ? (s.rels as Record<string, unknown>[]) : [];
  rels.forEach((r, i) => {
    if (!isObj(r)) return;
    if (typeof r.name === 'string' && /_/.test(r.name)) {
      const n = r.name.replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
      fixes.push(`rels[${i}]: name "${r.name}" → "${n}"`);
      r.name = n;
    }
    r.from = fixKinds(r.from);
    r.to = fixKinds(r.to);
  });
  const relFix = (u: unknown) => {
    if (typeof u !== 'string') return u;
    const k = kindFix.get(u) ?? u;
    if (kinds.some((x) => isObj(x) && x.name === k)) return k;
    const r = k.replace(/_/g, ' ').trim().toLowerCase();
    return rels.some((x) => isObj(x) && x.name === r) ? r : k;
  };
  if (Array.isArray(s.questions)) {
    s.questions = s.questions.map((q: unknown, i: number) => {
      if (isObj(q) && Array.isArray(q.uses)) q.uses = q.uses.map(relFix);
      if (typeof q === 'string') {
        fixes.push(`questions[${i}]: a bare string → {"text": …}`);
        return { text: q };
      }
      if (isObj(q) && typeof q.text !== 'string' && typeof q.question === 'string') {
        fixes.push(`questions[${i}]: "question" → "text"`);
        return { ...q, text: q.question };
      }
      return q;
    });
  }
  return { spec: s as unknown as StarterSpec, fixes };
}

/** The JSON Schema (2020-12) of a spec, for models with structured output and for editors. */
export const SPEC_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'pocket-graph/starter-spec/v1',
  title: 'pocket-graph starter spec',
  type: 'object',
  required: ['app', 'kinds', 'rels'],
  additionalProperties: false,
  properties: {
    specVersion: { const: SPEC_VERSION },
    app: { type: 'string', pattern: APP_NAME.source },
    summary: { type: 'string' },
    owner: { type: 'string' },
    relatedParties: { type: 'array', items: { type: 'string' } },
    kinds: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['name', 'layer'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', pattern: KIND_NAME.source },
          label: { type: 'string' },
          description: { type: 'string' },
          layer: { oneOf: [{ enum: [...LAYERS] }, { type: 'array', minItems: 1, items: { enum: [...LAYERS] } }] },
          props: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'type'],
              additionalProperties: false,
              properties: {
                name: { type: 'string', pattern: PROP_NAME.source },
                type: { enum: [...PROP_TYPES] },
                enum: { type: 'array', minItems: 1, items: { type: 'string' } },
                required: { type: 'boolean' },
                indexed: { type: 'boolean' },
                description: { type: 'string' },
              },
            },
          },
          codes: { type: 'array', items: { type: 'string' }, uniqueItems: true },
          measurement: {
            oneOf: [
              { type: 'null' },
              { type: 'object', required: ['unit'], additionalProperties: false, properties: { unit: { type: 'string', minLength: 1 }, low: { type: 'number' }, high: { type: 'number' } } },
            ],
          },
          sensitive: { type: 'boolean' },
          skipMeta: { type: 'array', items: { enum: [...META_GROUPS] } },
          examples: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    rels: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'from', 'to', 'madeBy'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', pattern: REL_NAME.source },
          label: { type: 'string' },
          description: { type: 'string' },
          from: { oneOf: [{ const: '*' }, { type: 'array', minItems: 1, items: { type: 'string' } }] },
          to: { oneOf: [{ const: '*' }, { type: 'array', minItems: 1, items: { type: 'string' } }] },
          card: {
            type: 'object',
            additionalProperties: false,
            properties: { out: { enum: [...CARDS] }, in: { enum: [...CARDS] }, whileCurrent: { type: 'boolean' } },
          },
          temporal: { type: 'boolean' },
          symmetric: { type: 'boolean' },
          sameFamily: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
          madeBy: { type: 'array', minItems: 1, items: { enum: [...ORIGIN_TYPES] } },
          aiMay: { enum: ['suggest', 'never'] },
          proof: { enum: ['required', 'optional', 'none'] },
          negatable: { type: 'boolean' },
        },
      },
    },
    metadata: { type: 'object', additionalProperties: false, properties: { groups: { type: 'array', items: { enum: [...META_GROUPS] } } } },
    privacy: { type: 'object', additionalProperties: false, properties: { sensitiveKinds: { type: 'array', items: { type: 'string' } }, notes: { type: 'string' } } },
    aiPolicy: { type: 'string' },
    standards: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name'],
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          url: { type: 'string' },
          mapping: { type: 'object', additionalProperties: { type: 'string' } },
          codeSystems: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        required: ['text'],
        additionalProperties: false,
        properties: { text: { type: 'string' }, uses: { type: 'array', items: { type: 'string' } }, shape: { enum: [...SHAPES] } },
      },
    },
  },
} as const;
