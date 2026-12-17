/**
 * pocket-graph: `defineSchema` (docs/design.md §3).
 *
 * Compiles an app's `Schema` into a `CompiledSchema`: the rules every node and edge is checked against when it
 * is saved. A schema that contradicts itself (a rel naming a kind that does not exist, an AI-offered rel the AI
 * may not make) is refused here, at start-up, not later on a row.
 *
 * Generic: knows layers, kinds, rels, props, codes, cardinality and origins, never what they mean.
 */
import { LAYERS, ORIGIN_TYPES, parseOrigin, type GEdge, type GNode, type Layer, type OriginType } from '../core/model';
import type { Cardinality, CompiledSchema, DefineSchema, KindDef, PropDef, RelDef, Schema, Violation } from '../core/schema';

/** A schema that contradicts itself. Thrown by `defineSchema`, listing every problem found. */
export class SchemaDefinitionError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`schema is not valid:\n- ${problems.join('\n- ')}`);
    this.name = 'SchemaDefinitionError';
    this.problems = problems;
  }
}

const PROP_TYPES = ['string', 'number', 'boolean', 'day'] as const;
const CARDS: readonly Cardinality[] = ['one', 'many'];
/** A partial ISO day: '2024', '2024-06' or '2024-06-15'. */
const DAY = /^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/;

const layersOf = (k: KindDef): readonly Layer[] => (typeof k.layer === 'string' ? [k.layer] : k.layer);

/** Every contradiction in a schema (empty when it is sound). */
export function schemaProblems(s: Schema): string[] {
  const out: string[] = [];
  if (!s || typeof s !== 'object') return ['the schema is missing'];
  if (!String(s.name ?? '').trim()) out.push('name is empty');
  if (!String(s.rev ?? '').trim()) out.push('rev is empty');
  const kinds = s.kinds ?? {};
  const rels = s.rels ?? {};
  if (!Object.keys(kinds).length) out.push('no kinds');
  for (const [name, k] of Object.entries(kinds)) {
    if (!name.trim() || name !== name.trim()) out.push(`kind "${name}": the name has spaces at the ends or is empty`);
    const ls = layersOf(k);
    if (!ls.length) out.push(`kind "${name}": no layer`);
    for (const l of ls) if (!LAYERS.includes(l)) out.push(`kind "${name}": unknown layer "${l}"`);
    for (const [p, d] of Object.entries(k.props ?? {})) {
      if (!PROP_TYPES.includes(d.type)) out.push(`kind "${name}" prop "${p}": unknown type "${d.type}"`);
      if (d.enum && d.type !== 'string') out.push(`kind "${name}" prop "${p}": a closed list needs type string`);
      if (d.enum && !d.enum.length) out.push(`kind "${name}" prop "${p}": empty closed list`);
    }
    for (const p of k.required ?? []) if (!k.props?.[p]) out.push(`kind "${name}": required prop "${p}" is not declared in props`);
    if (k.codes && new Set(k.codes).size !== k.codes.length) out.push(`kind "${name}": a code system is listed twice`);
  }
  const knownKinds = (side: string, rel: string, ks: readonly string[] | '*') => {
    if (ks === '*') return;
    if (!ks.length) out.push(`rel "${rel}": ${side} lists no kinds`);
    for (const k of ks) if (!kinds[k]) out.push(`rel "${rel}": ${side} names unknown kind "${k}"`);
  };
  for (const [name, r] of Object.entries(rels)) {
    if (!name.trim() || name !== name.trim()) out.push(`rel "${name}": the name has spaces at the ends or is empty`);
    knownKinds('from', name, r.from);
    knownKinds('to', name, r.to);
    if (!r.madeBy?.length) out.push(`rel "${name}": madeBy is empty (nothing could make it)`);
    for (const o of r.madeBy ?? []) if (!ORIGIN_TYPES.includes(o)) out.push(`rel "${name}": unknown origin type "${o}"`);
    if (r.aiMay && !r.madeBy?.includes('ai')) out.push(`rel "${name}": aiMay is set but 'ai' is not in madeBy`);
    if (r.aiMay && r.aiMay !== 'suggest') out.push(`rel "${name}": aiMay may only be 'suggest'`);
    if (r.card) {
      if (r.card.out && !CARDS.includes(r.card.out)) out.push(`rel "${name}": card.out must be 'one' or 'many'`);
      if (r.card.in && !CARDS.includes(r.card.in)) out.push(`rel "${name}": card.in must be 'one' or 'many'`);
      if (r.card.whileCurrent && r.card.out !== 'one' && r.card.in !== 'one') out.push(`rel "${name}": whileCurrent needs a card of 'one'`);
      if (r.card.whileCurrent && !r.temporal) out.push(`rel "${name}": whileCurrent needs temporal (only edges with valid_until can end)`);
    }
    if (r.supersedes && !r.temporal) out.push(`rel "${name}": supersedes needs temporal (only edges with valid_until can end)`);
    if (r.symmetric) {
      const same = r.from === '*' || r.to === '*' ? r.from === r.to : r.from.length === r.to.length && r.from.every((k) => (r.to as readonly string[]).includes(k));
      if (!same) out.push(`rel "${name}": symmetric needs the same kinds at both ends`);
      if (r.card && (r.card.out ?? 'many') !== (r.card.in ?? 'many')) out.push(`rel "${name}": symmetric needs card.out = card.in`);
    }
    for (const fam of r.sameFamily ?? []) {
      if (!fam.length) out.push(`rel "${name}": an empty family in sameFamily`);
      for (const k of fam) if (!kinds[k]) out.push(`rel "${name}": sameFamily names unknown kind "${k}"`);
    }
  }
  return out;
}

const typeOk = (d: PropDef, v: unknown): boolean => {
  switch (d.type) {
    case 'string':
      return typeof v === 'string' && (!d.enum || d.enum.includes(v));
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'boolean':
      return typeof v === 'boolean';
    case 'day':
      return typeof v === 'string' && DAY.test(v);
  }
  return false;
};

/** Origins in the order a kept edge wins a cardinality tie: the person's own fix first, a suggestion last. */
const ORIGIN_RANK: Record<OriginType, number> = { decision: 0, record: 1, reader: 2, approved: 3, rule: 4, ai: 5 };

type Compiled = {
  from: Set<string> | null;
  to: Set<string> | null;
  madeBy: Set<OriginType>;
  /** kind → family index; null when the rel has no family rule. */
  family: Map<string, number[]> | null;
};

/** Compile a schema. Throws `SchemaDefinitionError` on a contradiction. */
export const defineSchema: DefineSchema = (s, o = {}) => {
  const problems = schemaProblems(s);
  if (problems.length) throw new SchemaDefinitionError(problems);
  const onViolation = o.onViolation ?? 'throw';
  const rels = new Map<string, Compiled>();
  for (const [name, r] of Object.entries(s.rels)) {
    let family: Map<string, number[]> | null = null;
    if (r.sameFamily) {
      family = new Map();
      r.sameFamily.forEach((fam, i) => {
        for (const k of fam) family!.set(k, [...(family!.get(k) ?? []), i]);
      });
    }
    rels.set(name, { from: r.from === '*' ? null : new Set(r.from), to: r.to === '*' ? null : new Set(r.to), madeBy: new Set(r.madeBy), family });
  }
  const kindSet = new Map(Object.entries(s.kinds).map(([k, d]) => [k, { def: d, layers: new Set(layersOf(d)), codes: new Set(d.codes ?? []) }]));
  // A rel the AI may offer, by the kinds at its ends (asked once per pair of kinds per passage: cached).
  const aiCache = new Map<string, string[]>();

  const nodeV = (n: GNode, rule: Violation['rule'], message: string): Violation => ({ rule, target: 'node', id: n.id, message });

  const compiled: CompiledSchema = {
    schema: s,
    onViolation,
    kind: (k) => s.kinds[k],
    rel: (r) => s.rels[r],

    checkNode(n) {
      const k = kindSet.get(n.kind);
      if (!k) return nodeV(n, 'unknown_kind', `unknown kind "${n.kind}"`);
      if (!k.layers.has(n.layer)) return nodeV(n, 'wrong_layer', `a ${n.kind} can't be in layer "${n.layer}"`);
      if (n.code != null || n.code_system != null) {
        if (!n.code_system || n.code == null || n.code === '') return nodeV(n, 'bad_code_system', `a code needs both a system and a value`);
        if (!k.codes.has(n.code_system)) return nodeV(n, 'bad_code_system', `a ${n.kind} can't carry a "${n.code_system}" code`);
      }
      const props = n.props ?? {};
      for (const p of k.def.required ?? []) if (props[p] == null) return nodeV(n, 'missing_prop', `a ${n.kind} needs "${p}"`);
      for (const [p, d] of Object.entries(k.def.props ?? {})) {
        const v = props[p];
        if (v != null && !typeOk(d, v)) return nodeV(n, 'bad_prop', `"${p}" of a ${n.kind} must be ${d.enum ? `one of ${d.enum.join(', ')}` : `a ${d.type}`}`);
      }
      if (!parseOrigin(n.origin)) return nodeV(n, 'origin_not_allowed', `"${n.origin}" is not an origin`);
      return null;
    },

    checkEdge(e, aKind, bKind, hasProof) {
      const v = (rule: Violation['rule'], why: string): Violation => ({ rule, target: 'edge', id: e.id, message: `${aKind} "${e.rel}" ${bKind}: ${why}` });
      const def = s.rels[e.rel];
      const c = rels.get(e.rel);
      if (!def || !c) return v('unknown_rel', `unknown rel "${e.rel}"`);
      if (e.a === e.b) return v('self_link', 'a node linked to itself');
      const origin = parseOrigin(e.origin);
      if (!origin) return v('origin_not_allowed', `"${e.origin}" is not an origin`);
      if (!c.madeBy.has(origin.type)) return v('origin_not_allowed', `may not be made by ${origin.type}`);
      // An AI only ever suggests (§6c). Once the person confirms, the edge carries the decision's origin.
      if (origin.type === 'ai' && !e.suggested) return v('origin_not_allowed', 'an AI link must stay a suggestion until the person confirms it');
      const fits = (x: string, y: string) => (!c.from || c.from.has(x)) && (!c.to || c.to.has(y));
      if (!fits(aKind, bKind) && !(def.symmetric && fits(bKind, aKind))) {
        if (c.from && !c.from.has(aKind) && !(def.symmetric && c.from.has(bKind))) return v('wrong_kind_from', `can't start at a ${aKind}`);
        return v('wrong_kind_to', `can't end at a ${bKind}`);
      }
      if (c.family && aKind !== bKind) {
        const fa = c.family.get(aKind) ?? [];
        const fb = c.family.get(bKind) ?? [];
        if (!fa.some((i) => fb.includes(i))) return v('same_family', `a ${aKind} and a ${bKind} are not the same sort of thing`);
      }
      if (def.proof === 'required' && !hasProof) return v('proof_required', 'needs the words that prove it');
      return null;
    },

    checkCardinality(edges, kindOf) {
      // Per rel with a card of 'one': group the edges that count by their end, keep the best, flag the rest.
      const groups = new Map<string, GEdge[]>();
      for (const e of edges) {
        const card = s.rels[e.rel]?.card;
        if (!card || e.suggested) continue; // a suggestion is not a fact yet: it never breaks a cardinality
        if (card.whileCurrent && e.valid_until != null) continue;
        const sides: ('a' | 'b')[] = [];
        if (card.out === 'one') sides.push('a');
        if (card.in === 'one') sides.push('b');
        for (const side of sides) {
          const k = `${side}|${e.rel}|${e[side]}`;
          const xs = groups.get(k);
          if (xs) xs.push(e);
          else groups.set(k, [e]);
        }
      }
      const out: Violation[] = [];
      const seen = new Set<string>();
      const rank = (e: GEdge) => ORIGIN_RANK[parseOrigin(e.origin)?.type ?? 'ai'];
      const newest = (e: GEdge) => e.last_seen ?? e.valid_from ?? '';
      for (const [k, xs] of groups) {
        if (xs.length < 2) continue;
        // Kept: the person's own fix, then the surest, then the most recently seen, then by id (stable).
        const sorted = [...xs].sort((x, y) => rank(x) - rank(y) || y.confidence - x.confidence || newest(y).localeCompare(newest(x)) || x.id.localeCompare(y.id));
        const side = k.slice(0, 1);
        const node = side === 'a' ? sorted[0].a : sorted[0].b;
        const kind = kindOf(node) ?? '?';
        for (const e of sorted.slice(1)) {
          if (seen.has(e.id)) continue;
          seen.add(e.id);
          out.push({
            rule: 'cardinality',
            target: 'edge',
            id: e.id,
            message: `a ${kind} may have only one${s.rels[e.rel]?.card?.whileCurrent ? ' current' : ''} "${e.rel}" ${side === 'a' ? 'out' : 'in'} (kept ${sorted[0].id})`,
          });
        }
      }
      return out;
    },

    aiRels(aKind, bKind) {
      const key = `${aKind}\u0000${bKind}`;
      let hit = aiCache.get(key);
      if (!hit) {
        hit = [];
        for (const [name, r] of Object.entries(s.rels)) {
          if (r.aiMay !== 'suggest') continue;
          const c = rels.get(name)!;
          if ((!c.from || c.from.has(aKind)) && (!c.to || c.to.has(bKind))) hit.push(name);
        }
        aiCache.set(key, hit);
      }
      return [...hit];
    },
  };
  return compiled;
};

/** Does a rel fit these two kinds (direction as given; a symmetric rel either way)? Origins and proof aside. */
export function relFits(c: CompiledSchema, rel: string, aKind: string, bKind: string): boolean {
  const r: RelDef | undefined = c.rel(rel);
  if (!r) return false;
  const fits = (x: string, y: string) => (r.from === '*' || r.from.includes(x)) && (r.to === '*' || r.to.includes(y));
  if (!fits(aKind, bKind) && !(r.symmetric && fits(bKind, aKind))) return false;
  if (r.sameFamily && aKind !== bKind) return r.sameFamily.some((f) => f.includes(aKind) && f.includes(bKind));
  return true;
}

/** Every rel that may join a node of kind a to one of kind b (in that direction). */
export function relsBetween(c: CompiledSchema, aKind: string, bKind: string): string[] {
  return Object.keys(c.schema.rels).filter((r) => relFits(c, r, aKind, bKind));
}
