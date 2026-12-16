# Schema starter: from plain words to a working graph

Status: built, December 15, 2026. Code in `../starter/`, test in `test/starter-selftest.ts`.
Every example here is made up (docs/design.md §7d).

## In plain words

You are starting a new app. You describe it in a few sentences. The starter gives you back:

1. **The ontology**: the kinds of things (nodes), the links between them (edges: from → to, how many, whether
   they can end), and their props.
2. **The metadata every fact carries**, for free: where it came from, who it is about, said or denied, how sure,
   still going or done, who wrote it, when it was written and when it was true, what it replaces, its unit and
   range, its codes, who may see it, its language.
3. **Working schema code**: a `Schema` already checked by `defineSchema`, plus TypeScript you can paste.
4. **Sample data**: a small synthetic graph that passes every rule of that schema.
5. **A test set**: questions with the exact query and the expected node ids, so the app has tests on day one.

The model call is yours. The starter makes no network calls: it writes the prompts and checks the answers.

## Sixty seconds

```ts
import { startSchema, compileSpec } from 'pocket-graph/starter';

// With any model (cloud, laptop, or on the phone). ask(prompt) => Promise<string>.
const { starter, tries } = await startSchema({
  description: 'A walker keeps notes on plants seen at places, stem counts, and who came along.',
  ask: (prompt) => myModel.complete(prompt),
});

starter.schema;     // Schema, with standard metadata merged in
starter.compiled;   // CompiledSchema from defineSchema
starter.sample;     // DerivedGraph in scope 'sample', passes the schema
starter.questions;  // TestQuestion[]: text, query, expected ids
starter.code;       // `export const schema: Schema = …` to paste into your plug-in

// Without a model: from a spec you wrote or saved.
const again = compileSpec(savedSpec);   // pure, deterministic, throws StarterSpecError with plain problems
```

## The steps

```
description ──interviewPrompt──▶ model ──▶ answers (12 questions; guesses marked "(guess)")
            ──specPrompt──────▶ model ──▶ spec JSON ──specProblems──▶ ok? ──compileSpec──▶ Starter
                                              ▲                         │ no
                                              └────repairPrompt─────────┘ (up to 2 more tries)
```

Before checking, `normalizeSpec` fixes slips with only one reading and lists each fix as a warning
(`fixed: …`): a prop type alias (`date` → `day`, `integer` → `number`), a missing prop type (→ `string`), a rel
name with underscores (`is_part_of` → `is part of`, also in questions' `uses`), a kind name in another case, a
question written as a bare string. Anything with two readings (an unknown kind, a rel named twice) goes back to
the model. A question that uses an unknown name is a warning: that name is left out of its test anchors.

### 1. The interview (`INTERVIEW`)

Twelve questions, each tied to a part of the spec. A person can answer them in a form and pass `answers`;
otherwise `interviewPrompt` asks the model to draft them from the description.

| id | asks | becomes |
|---|---|---|
| what | what the app does, who uses it | app name, owner |
| about | who the data is about, what is shared | subject metadata, related parties |
| things | lasting things vs entries written at a moment | kinds and their layer (thing / record) |
| links | from what to what, one or many, can it end | rels, cardinality, temporal |
| time | what changes, what gets corrected | whileCurrent, status, corrections |
| numbers | which entries hold a number, unit, range | measurement kinds |
| private | what never leaves the device, who may see what | sensitive kinds, sensitivity, audience |
| ai | what an AI may suggest, only record, or never make | madeBy, aiMay |
| proof | which links must quote the words that prove them | proof: required |
| denied | do people record that something is NOT true | negatable rels, polarity |
| standards | vocabularies and code systems to follow | codes, standards mapping |
| questions | 5 to 10 questions people will ask | authored test questions |

### 2. The spec (`StarterSpec`, `SPEC_JSON_SCHEMA`)

A spec is easier to write than a `Schema`: lists instead of maps, a description on everything, and the app-level
choices the core does not hold. The full JSON Schema is `SPEC_JSON_SCHEMA` (2020-12); `specPrompt({ jsonSchema:
true })` includes it for large models. Small on-device models do better with the worked example alone (the
default).

```jsonc
{
  "specVersion": 1,
  "app": "field-notes",
  "owner": "the walker keeping the notes",
  "kinds": [
    { "name": "plant", "layer": "thing", "codes": ["species", "local_name"], "examples": ["fernwort"] },
    { "name": "stem_count", "layer": "record", "measurement": { "unit": "stems", "low": 0, "high": 40 } }
  ],
  "rels": [
    { "name": "grows at", "from": ["plant"], "to": ["place"], "temporal": true,
      "madeBy": ["rule", "decision", "ai"], "aiMay": "suggest", "proof": "optional", "negatable": true }
  ],
  "metadata": { "groups": ["provenance", "certainty", "negation", "..."] },
  "privacy": { "sensitiveKinds": ["person"] },
  "standards": [{ "name": "ISO 8601", "mapping": { "walk": "date of the walk" } }],
  "questions": [{ "text": "Where does fernwort grow?", "uses": ["grows at"], "shape": "neighbors" }]
}
```

Rules the model is given (and `specProblems` enforces, with the path of the bad part):

- Kinds are snake_case nouns. `layer` is `thing` (one lasting thing), `record` (an entry at a moment), `source`
  (a long text), `group` or `approved`, or a list.
- Rels are lower-case verb phrases read from → to. `card.out: "one"` = a from-node has at most one;
  `card.in: "one"` = a to-node has at most one; `whileCurrent` counts only links still true (needs `temporal`).
- `madeBy` lists what may make the link: `record` (the app's rows), `rule`, `reader` (a document reader), `ai`,
  `decision` (the person), `approved`. `aiMay: "suggest"` needs `ai` in `madeBy`; an AI link is always a
  suggestion until the person confirms it.
- `negatable: true` instead of writing "not …" rels; `measurement` instead of props named `value` or `unit`.
- No prop may reuse a standard metadata name (the list is in the prompt).

Examples of problems it reports, word for word:

```
rels[0] "found in": to names unknown kind "rooom" (known: room, appliance, problem, …)
rels[1] "fixes": aiMay is "suggest" but madeBy does not include "ai" (add "ai" or set aiMay "never")
kinds[0] "room" props[0] "certainty": "certainty" is a standard metadata prop the starter adds for you; remove it or rename it
rels[6] "located in": card.whileCurrent needs temporal: true (only links that can end can have "one current")
kinds[6] "cost": measurement.low is above measurement.high
```

### 3. Standard metadata (`standard-meta.ts`)

Twelve groups. `metadata.groups` picks them (default: all); `skipMeta` on a kind drops groups that make no sense
for it ("a place has no author"). `withStandardMeta(schema, opts)` merges them into any schema, so an app that
writes its `Schema` by hand gets them too.

Some of this metadata is already a core column, so the starter does not copy it. It adds props that refine the
columns, plus `metaProblems(node)`, a check that the props and the columns agree.

| Metadata | On a node | On an edge |
|---|---|---|
| source / provenance | `origin`, `run_id` (core); `source_ref`, `source_spot`; mentions (core) | `origin`, `run_id`, Proof (core) |
| subject | `subject` (owner / related / shared), `subject_ref`, `subject_role` | not expressible: inherit from the ends |
| negation | `polarity` (asserted / denied) | twin rel `not <rel>` |
| certainty | `certainty` (confirmed / suggested / suspected / possible / ruled_out) + `suggested` (core) | `suggested`, `confidence` (core); ruled out = `not <rel>` |
| status | `status` (active / provisional / resolved / inactive) + `state`, `ended` (core) | `valid_until` (core) |
| author | `author` (person / expert / document / ai), `author_ref` | origin type: decision = person, reader = document, ai = ai |
| recorded vs valid | `recorded_at`, `valid_from`, `valid_until` (days) + `first_on`, `ended` (core) | `valid_from`, `valid_until` (core); recorded_at not expressible |
| supersedes / corrected by | rels `supersedes`, `corrected by` | not expressible (a decision replaces an edge) |
| units and range | `value`, `unit`, `range_low`, `range_high`, `range_text`, `range_source`, `range_flag` (measurement kinds) | not expressible |
| codes | `code_system` + `code` (core, one) and `code__<system>` props for the rest | n/a |
| sensitivity / audience | `sensitive` (core) + `sensitivity` (normal / private / restricted), `audience` (owner / circle / anyone) | `sensitive` (core, spreads from the ends) |
| language | `lang` (BCP 47) | not expressible |

`measurement` props line up with the query layer's `series` (`value`, `unit`, out of range). The range is always
the one the source gave (`range_source: own_source`), never one the app made up.

`defaultMeta({ verification })` takes what the source said about checking: `verified` → confirmed and active;
`suspected` (a working guess) → certainty `suspected`, status `provisional`; `unverified` → `possible`,
`provisional`; `refuted` → `ruled_out`, `inactive`. A suspected or unchecked item is never `active`.

`metaProblems` catches: a suspected, possible or ruled-out item marked `active`, certainty `confirmed` on a suggestion (and the reverse), status `active` on an ended node,
`resolved` on a current one, `sensitivity` that disagrees with `sensitive`, `audience: anyone` on a sensitive node,
`subject: related` without `subject_ref`, a range without a value, a value without a unit, `range_low` above
`range_high`, `valid_from` after `valid_until`, and a `lang` that is not BCP 47.

### 4. Compile (`compileSpec`)

Pure TypeScript, no network, deterministic (a seeded generator keyed on the app name):

- **Schema.** `specToSchema` → `withStandardMeta` → `defineSchema`. `rev` is a hash of the spec's kinds, rels
  and metadata choice, plus the metadata version (`+m1`), so changing any of them rebuilds the graph.
  Negatable rels get their `not <rel>` twin (same ends and makers, no cardinality: many things can be denied).
- **Sample.** Three nodes per kind (four for measurement kinds, rising, the last above its range); names from
  the spec's `examples`, else made-up syllables; records named "walk 1", "walk 2". Every rel gets edges that
  respect its cardinality; `out: many` rels show two; temporal rels get one ended link before the current one;
  `aiMay: suggest` rels get one AI suggestion (`ai:starter@…`, `suggested: true`); negatable rels get one denial;
  proof rels get a passage and the quote; the first record kind with two entries gets a `supersedes`. Directed
  rels within one kind ("needs") point forward, so the sample has no cycle. The sample is checked with
  `checkDerived` and `metaProblems`; `report.sampleViolations` and `report.metaProblems` must be empty.
- **Questions.** Each `TestQuestion` has `text`, `shape`, `audience`, the `call` in `GraphQuery` terms, and the
  `expect`ed node ids (all real sample ids):

| shape | example (field notes) | call |
|---|---|---|
| count | How many plants are there? | `nodes { kind }` |
| measure | How has the stem count changed over time, and was any outside its range? | `nodes { kind }`, ids by day |
| private | (cloud) List the persons. → none | `nodes`, audience `cloud` |
| neighbors | fernwort grows at which place? | `neighbors out, suggested: false, ended: exclude` |
| inverse | What grows at Brenmoor Ridge? | `neighbors in` |
| as_of | On 2024-03-15, fernwort grows at which place? | `neighbors out, asOf` |
| suggested | Which "grows at" links for ashbell are only suggested so far? | `neighbors out, suggested: true` |
| denied | Is it true that moss rose grows at Calder Flats? → no | `neighbors` over `not grows at` |
| path | How is note 1 connected to Oren Dask? | `path` (at most the expected hops) |
| authored | the spec's own questions | `anchors`: the sample nodes the question touches |

## Worked example 1: field notes

Recorded spec: `FIELD_NOTES_SPEC` in `../starter/examples.ts`.

**Description.** "A walker keeps notes on plants seen at places, stem counts, and who came along. People named in
notes stay on the device. The AI may suggest which plants grow where, quoting the note, but never makes counts."

**What the interview turns into.**

- Things: `person` (private), `place` (region: north / south / coast), `plant` (codes: `species` main,
  `local_name` extra, as `code__local_name`). Records: `walk` (km, weather), `note` (record and source; a title
  is required), `stem_count` (measurement in stems, 0 to 40).
- Links: `mentions` (note → person / place / plant, proof required, AI may suggest), `grows at` (plant → place,
  temporal, AI may suggest, negatable: "looked for ashbell at Calder Flats, not there"), `walked at` (one per
  walk), `walked with`, `counted at` and `count of` (one each per count), `same as` (symmetric, same family only).
- Metadata: all twelve groups; `place` and `person` skip `author`.

**What compiles.** 10 rels (the 7 above, `not grows at`, `supersedes`, `corrected by`). `stem_count` gets 23
standard props on top of its own. The sample has 19 nodes and 37 edges and passes the schema; 31 questions,
5 of them authored. A stem-count node in the sample:

```json
{ "id": "r:stem_count:1", "kind": "stem_count", "name": "stem count 1", "first_on": "2025-04-25",
  "props": { "polarity": "asserted", "certainty": "confirmed", "status": "active", "author": "person",
             "subject": "owner", "sensitivity": "normal", "audience": "circle", "lang": "en",
             "recorded_at": "2025-04-25", "value": 8, "unit": "stems", "range_low": 0, "range_high": 40,
             "range_source": "own_source", "range_flag": "within" },
  "origin": "record:stem_count:1" }
```

## Worked example 2: home repair log

Recorded spec: `HOME_REPAIR_SPEC`.

**Description.** "A home owner logs problems in rooms, the repair jobs that fixed them, the trades people who did
the work, the parts used and what it cost, with receipts. Trades people's names and receipts stay private.
The AI may suggest which job fixed which problem; costs come only from receipts or the owner."

**What the interview turns into.**

- Things: `room`, `appliance` (codes: `model_number`, `serial_number`; installed day), `trades_person` (private;
  trade from a closed list), `part` (`part_number`). Records: `problem` (urgency now / soon / someday, required),
  `repair_job` (warranty_until), `cost` (measurement in USD), `receipt` (source, private).
- Links show every cardinality pattern:
  - `found in` problem → room or appliance, `card.out: one` (a problem is in one place);
  - `fixes` repair_job → problem, `card.in: one` (one job fixes a problem), AI may suggest, negatable
    ("this job did not fix the drip");
  - `done by` `card.out: one`; `cost of` `card.out: one`, may come from a receipt reader;
  - `shown on` cost or part → receipt, **proof required** (the receipt line);
  - `located in` appliance → room, `card.out: one, whileCurrent, temporal`: one room now, past rooms kept
    ("where was the dryer before it moved to the loft?").
- Standards: ISO 4217 for the currency code.

**What compiles.** 10 rels, 25 sample nodes, 32 edges, 34 questions. The cloud questions for `trades_person` and
`receipt` expect nothing back, and every edge touching them is sensitive. The as-of question finds the
appliance's old room through the ended `located in` link, while the current room stays the only current one.

## Worked example 3

The learning app (skills, prerequisites, lessons, attempts, mistakes, goals) is in
[schema-starter-learning.md](schema-starter-learning.md), with the result of a live run on a local model.

## Proposed core additions

The frozen contracts in `../core/` express most of this. These five gaps are worked around today; each needs the
architect's sign-off before the core changes.

1. **Edge props.** `RelDef` has no `props` and `GEdge` has no `props`, so an edge cannot carry subject, author,
   recorded_at, language, unit or a reason. Workaround: negation as a `not <rel>` twin; author from the origin
   type; the rest is inherited from the ends. Proposal:
   ```ts
   // core/schema.ts
   export type RelDef = { /* … */ props?: Record<string, PropDef>; required?: readonly string[] };
   // core/model.ts
   export type GEdge = { /* … */ props: Props };   // pg_edges.props TEXT (JSON), '{}' by default
   // CompiledSchema.checkEdge checks e.props like checkNode checks n.props ('missing_prop' | 'bad_prop').
   ```
2. **Many codes per node.** `GNode` holds one `code_system` + `code`; `KindDef.codes` may list several systems.
   Workaround: `code__<system>` string props. Proposal: keep the columns as the main code and add
   `GNode.codes?: { system: string; code: string }[]` (and a `pg_codes(node_id, system, code)` table indexed on
   `(system, code)` so `NodeFilter.code` finds any of them).
3. **Times, not only days.** `PropType` has `day` only, so `recorded_at` loses the time of day. Proposal:
   `PropType = … | 'time'` (ISO 8601 with offset), compared as text like days.
4. **Lists.** `Prop` is a scalar, so a node cannot hold "tags" or several related parties. Proposal:
   `PropType = … | 'list'` with `Prop = … | readonly string[]` and `PropDef.of?: PropType` for the item type.
5. **Schema metadata.** `Schema` has no place for the app-level choices (metadata groups, standards mapping,
   which kinds are measurements), so they live in the spec beside it. Proposal:
   `Schema.meta?: { groups?: string[]; standards?: { name: string; mapping?: Record<string, string> }[] }`,
   not part of the rev, and `KindDef.measure?: { unit?: string }` so `series` knows which kinds hold numbers.

None of these change how existing schemas behave: every addition is optional.

## Privacy and the boundary

- The starter is inside `src/`: it imports only its own folder, makes no network calls, and
  holds no app-domain words (the self-test scans the starter files and this page).
- `startSchema` takes your `ask` function. Use a model on the device or the laptop when the description itself is
  private. The prompts ask for made-up example names and never include rows.
- Sample data is synthetic: names come from the spec's examples or a fixed list of made-up syllables, days are
  fixed, scope is `sample`. Never feed real rows into the starter.
