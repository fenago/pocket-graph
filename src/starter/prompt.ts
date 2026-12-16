/**
 * pocket-graph schema starter: the prompts an app author runs with any model (a cloud model, or one on the
 * phone or laptop) to turn a plain description of an app into a strict JSON spec.
 *
 * Two steps, both plain strings so any model API works:
 * 1. Interview. `INTERVIEW` is the list of questions. A person can answer them in a form, or
 *    `interviewPrompt(description)` asks a model to draft the answers from the description, marking guesses.
 * 2. Spec. `specPrompt({ description, answers })` asks for the JSON spec (shape in spec.ts, JSON Schema in
 *    `SPEC_JSON_SCHEMA`). `repairPrompt` sends back the problems `specProblems` found, for one more try.
 *
 * No network here: the caller makes the model call (`startSchema` in compile.ts takes an `ask` function).
 */
import { ORIGIN_TYPES } from '../core/model';
import { META_GROUPS, META_GROUP_TEXT, reservedPropNames } from './standard-meta';
import { SPEC_JSON_SCHEMA, SPEC_VERSION, type StarterSpec } from './spec';

/** Bump when a prompt changes: it is part of the `ai:<model>@<prompt rev>` origin of anything a model writes. */
export const STARTER_PROMPT_REV = 'starter-1';

export type InterviewQuestion = { id: string; ask: string; why: string };

/** The interview. Ordered so each answer helps the next one. */
export const INTERVIEW: readonly InterviewQuestion[] = [
  { id: 'what', ask: 'In two sentences: what does the app do, and who uses it?', why: 'names the app and the owner of the graph' },
  {
    id: 'about',
    ask: 'Who is the data about? Only the person using the app, or also other people (family, clients, neighbors)? Is anything shared between people?',
    why: 'the subject metadata, related parties, and what a scope is',
  },
  {
    id: 'things',
    ask: 'What kinds of things does it keep track of? Which are lasting things with one identity (a place, a skill, a tool) and which are entries written at a moment (a note, an attempt, a visit)?',
    why: 'kinds, and their layer: thing or record',
  },
  {
    id: 'links',
    ask: 'How do those things connect? For each link: from what to what, can one have many or only one, and can the link end?',
    why: 'rels, direction, cardinality, temporal',
  },
  {
    id: 'time',
    ask: 'What changes over time? What has a start and an end? What gets corrected or replaced later, and should the old version be kept?',
    why: 'temporal rels, whileCurrent cardinality, status and corrections',
  },
  {
    id: 'numbers',
    ask: 'Which entries hold a number? In what unit? Does the source give an expected range next to it?',
    why: 'measurement kinds: value, unit, range',
  },
  {
    id: 'private',
    ask: 'What is private? What must never leave the device or reach a cloud AI? Who else may see what?',
    why: 'sensitive kinds, sensitivity and audience',
  },
  {
    id: 'ai',
    ask: 'What may an AI suggest (always waiting for the person to confirm), what may it only record from what the person said, and what must it never make?',
    why: 'madeBy and aiMay per rel',
  },
  {
    id: 'proof',
    ask: 'Which links must come with the exact words that prove them (a quote from a note or a document)?',
    why: 'proof: required',
  },
  {
    id: 'denied',
    ask: 'Do people record that something is NOT true ("looked, not there", "tried, did not work")? For which links?',
    why: 'negatable rels and the polarity metadata',
  },
  {
    id: 'standards',
    ask: 'Are there standards, vocabularies or code systems to follow (date and language standards, a trade catalog, part numbers, a curriculum framework)?',
    why: 'code systems on kinds and the standards mapping',
  },
  {
    id: 'questions',
    ask: 'Write 5 to 10 questions people will ask the app, in their own words.',
    why: 'the test questions the graph must answer on day one',
  },
];

/** A small, complete spec in a made-up domain: the model copies its shape, not its content. */
export const EXAMPLE_SPEC: StarterSpec = {
  specVersion: SPEC_VERSION,
  app: 'field-notes',
  summary: 'A walker keeps notes on plants seen at places, and who they walked with.',
  owner: 'the walker keeping the notes',
  relatedParties: ['people met on walks'],
  kinds: [
    { name: 'place', label: 'place', layer: 'thing', props: [{ name: 'region', type: 'string', indexed: true }], skipMeta: ['author'], examples: ['Brenmoor Ridge'] },
    { name: 'plant', label: 'plant', layer: 'thing', codes: ['species'], examples: ['fernwort'] },
    { name: 'note', label: 'note', layer: ['record', 'source'], props: [{ name: 'weather', type: 'string', enum: ['dry', 'wet', 'snow'] }] },
    { name: 'count', label: 'stem count', layer: 'record', measurement: { unit: 'stems', low: 0, high: 40 } },
  ],
  rels: [
    { name: 'mentions', from: ['note'], to: '*', madeBy: ['rule', 'ai'], aiMay: 'suggest', proof: 'required' },
    { name: 'grows at', from: ['plant'], to: ['place'], temporal: true, madeBy: ['rule', 'decision', 'ai'], aiMay: 'suggest', proof: 'optional', negatable: true },
    { name: 'counted at', from: ['count'], to: ['place'], card: { out: 'one' }, madeBy: ['record', 'decision'], aiMay: 'never' },
  ],
  metadata: { groups: [...META_GROUPS] },
  privacy: { sensitiveKinds: [], notes: 'Notes may name people; a note marked private stays on the device.' },
  aiPolicy: 'The AI may suggest which plants grow where, from the words of a note. It never makes counts.',
  standards: [{ name: 'ISO 8601', mapping: { note: 'dates as YYYY-MM-DD' } }],
  questions: [
    { text: 'Where does fernwort grow?', uses: ['grows at'], shape: 'neighbors' },
    { text: 'How did the stem count at Brenmoor Ridge change this year?', uses: ['count', 'counted at'], shape: 'measure' },
  ],
};

const RULES = `Rules:
- Kinds are nouns, snake_case, singular. layer "thing" = one lasting thing with one identity (a place, a skill); "record" = an entry written at a moment (a note, an attempt); "source" = a long text; a kind may list both ["record","source"].
- Prop "type" is exactly one of: string, number, boolean, day (a date is "day"). Every prop has a type.
- Every kind named in a rel's from or to must be in kinds. Each rel name is used once.
- Rels are short lower-case verb phrases read from -> to ("grows at", "fixed by"). Give from and to as lists of kind names, or "*".
- card.out "one" = a from-node has at most one such link; card.in "one" = a to-node has at most one. Add temporal: true when a link can start and end; with whileCurrent: true, "one" counts only links still true.
- madeBy lists what may make a link: ${ORIGIN_TYPES.join(', ')}. "record" = the app's own rows, "decision" = the person, "reader" = a document reader, "ai" = an AI.
- aiMay "suggest" only if madeBy has "ai"; an AI link always waits for the person to confirm. Use aiMay "never" for anything an AI must not make.
- proof "required" when the link must quote the words that prove it.
- negatable: true when people record that the link is NOT true. Never write "not ..." rels yourself.
- measurement {unit, low, high} on kinds whose entries hold a number. Do not add props named value or unit.
- Do NOT add these props, the library adds them to every kind: ${[...reservedPropNames()].join(', ')}.
- metadata.groups picks the standard metadata (default all): ${META_GROUPS.map((g) => `${g} (${META_GROUP_TEXT[g]})`).join('; ')}.
- skipMeta on a kind removes groups that make no sense for it.
- privacy.sensitiveKinds lists kinds that are always private.
- questions: 5 to 10 objects {"text": "...", "uses": [kind and rel names]}.
- Example names must be made up. No real people, no real addresses.`;

/** Ask a model to draft interview answers from a description. Answer: JSON {"answers": {"<id>": "..."}}. */
export function interviewPrompt(description: string): string {
  return `You help an app author design the data model of a new app. Here is the app, in the author's words:

"""
${description.trim()}
"""

Answer each interview question below from the description. Where the description does not say, make a sensible guess and start that answer with "(guess)". Be concrete and short.

${INTERVIEW.map((q) => `- ${q.id}: ${q.ask}`).join('\n')}

Reply with only JSON: {"answers": {${INTERVIEW.map((q) => `"${q.id}": "..."`).join(', ')}}}`;
}

/** Read the interview answers a model gave (or a form's). Unknown ids are dropped. */
export function parseAnswers(text: string): Record<string, string> {
  const t = String(text ?? '');
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return {};
  try {
    const j = JSON.parse(t.slice(a, b + 1)) as { answers?: Record<string, unknown> } & Record<string, unknown>;
    const src = (j.answers && typeof j.answers === 'object' ? j.answers : j) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const q of INTERVIEW) if (typeof src[q.id] === 'string') out[q.id] = (src[q.id] as string).trim();
    return out;
  } catch {
    return {};
  }
}

export type SpecPromptOpts = {
  description: string;
  /** Interview answers by question id. */
  answers?: Record<string, string>;
  /** Include the full JSON Schema (long; useful for large models, skip it for small on-device ones). Default false. */
  jsonSchema?: boolean;
  /** Include the worked example. Default true. */
  example?: boolean;
};

/** Ask a model for the strict JSON spec. */
export function specPrompt(o: SpecPromptOpts): string {
  const answers = Object.entries(o.answers ?? {}).filter(([, v]) => v && v.trim());
  const parts = [
    `You design the data model of an app as a graph: kinds of things (nodes), the links between them (rels), their props, and what metadata every fact carries. Write the spec as JSON.`,
    `The app, in the author's words:\n"""\n${o.description.trim()}\n"""`,
  ];
  if (answers.length) parts.push(`Interview answers:\n${answers.map(([k, v]) => `- ${k}: ${v}`).join('\n')}`);
  parts.push(RULES);
  if (o.example !== false) parts.push(`A complete example for a different app (copy the shape, not the content):\n${JSON.stringify(EXAMPLE_SPEC)}`);
  if (o.jsonSchema) parts.push(`The JSON Schema the answer must match:\n${JSON.stringify(SPEC_JSON_SCHEMA)}`);
  parts.push(`Reply with only the JSON object for this app (specVersion ${SPEC_VERSION}), no words before or after it.`);
  return parts.join('\n\n');
}

/** Send the problems back for one more try. */
export function repairPrompt(o: { previous: string; problems: readonly string[] }): string {
  return `This app spec has problems. Fix every one and reply with only the whole corrected JSON object.

Problems:
${o.problems.map((p) => `- ${p}`).join('\n')}

${RULES}

The spec:
${o.previous.trim()}`;
}
