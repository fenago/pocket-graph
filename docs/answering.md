# Answering questions from the graph

How to turn a question into what a small on-device model needs to answer it right, what we measured, and the
mistakes that cost the most. Written from a benchmark of 126 questions over three made-up people in a health app
(December 2026), checked against how Neo4j GraphRAG, Zep/Graphiti, Microsoft GraphRAG local search and HippoRAG 2
answer. Examples here use the garden in `test/garden.ts`.

## The short version

1. **A graph wins by handing the model finished facts, not by graph algorithms.** For one person's records, what
   helped was: linking the question to the right things, reading those things' dated links, and saying whether
   each is still true. PageRank and community summaries added nothing at this size.
2. **Never make a 2B model work something out.** Not "which is the latest", not "has this ended", not "which came
   first". Work it out in code and say it in words: `CURRENT since Jan 2022`, `FORMER, until Feb 2025`, `OPEN, due
   Feb 10, 2027`, `OVERDUE`.
3. **Every question gets a fact card for each thing it names**, even questions no rule was written for. This is
   the fallback that stops a reworded question from getting nothing.
4. **Measure two things separately:** did the needed fact reach the model (fast, no model), and was the answer
   right (slow, real model). Most failures are the first kind, and they are cheap to find.

## The pipeline

```
question
  │  1. link to things: names, other names, spelling fixes, word search, meaning vectors (fused, RRF)
  ▼
things the question names ─────────────┐
  │  2. worked-out facts (code)         │  3. fact cards (query/card.ts)
  │     latest, value at a date,        │     the thing: CURRENT / FORMER / only mentioned
  │     trend, what is due, totals      │     each link, dated, now or until when
  ▼                                     │     the other things of its kind
passages (the proof), last              ◄┘
  │
  ▼
prompt: answer line first, then facts, cards, passages
```

Order matters: a small model leans on what it reads first (Lost in the Middle, arxiv.org/abs/2307.03172). Put
the worked-out answer line at the top and the passages at the bottom.

## Fact cards (`thingCard`)

```ts
import { thingCard } from 'pocket-graph/query';

const card = await thingCard(query, thingId, { peerKinds: ['person', 'place'], perRel: 4 }, ask);
// card.thing      the node
// card.now        not ended and current
// card.links[]    { rel, dir: 'out' | 'in', node, from, until, now }, now first, newest first, per relation
// card.peers[]    the other things of the same kind (when there are few), each with from, until, now
```

The app turns a card into a few short lines. For the garden:

```
Mossbell (plant): PAST.
  Kept by: none now; earlier Ilo Varen (until Jan 2022).
  Grown at: none now; earlier Tasselwick Ford (until Jan 2022).
Oda Fenn (person): CURRENT.
  Keeps: Royal Fernwort, Ghost Orchid, Marsh Starleaf.
  Other people: Mira Tolven, CURRENT; Ilo Varen, FORMER.
```

(A cloud reader's card for Oda leaves out Ghost Orchid, which is private.)

What the card answers that no single record does: **which one came before** ("who kept it before Oda?"),
**which one is current** ("where is it grown now?"), and **what is linked from the other side** ("what does Oda
keep?"). Questions like these failed in the benchmark until cards existed.

Rules the card follows:

- **A replaced link is not "now", even if no row ended it.** Two `kept by` links going out to people, the second
  starting after the first was last seen: the first ended when it was last seen. Records often never say a thing
  ended; the newer link says it. Only links going out: a plant has one keeper at a time, but a keeper keeps many
  plants at once, so links coming in are never "replaced" (our first version got this wrong).
- **An end with no date shows the last day it was seen**, so the model can say "until about Mar 2019" rather than
  nothing or a made-up date.
- **`mentioned with` is skipped by default.** Co-mention links are many and weak; they crowd out the typed ones.
- **Peers only when there are few** (`peerMax`, default 6). "The other places" helps with four; with forty it is
  noise.
- **Audience rules hold**, because the card reads through `GraphQuery`: a cloud reader never sees a private thing,
  and another scope sees nothing (`test/card-selftest.ts`).

Keep cards short (we cap about 450 characters each, at most 3 per question). The plug-in decides the words.

## Mistakes that cost the most

Each of these lost correct answers in the benchmark. Most are about linking the question, not about the graph.

| Mistake | What happened | Fix |
|---|---|---|
| A thing named in a note and the same thing in the records were two things | "Creatinine" from a lab row (kept by its code) and "creatinine" named in a doctor's note never met, so the note's facts never reached questions about the test | Derive now merges a mention-only thing into the recorded thing of the same kind and name (`derive.ts`, step 2) |
| An item name read as the wrong thing | "Potassium chloride" became the thing "Chloride"; "Sacubitril-valsartan" became "Sacubitril" | The plug-in's naming hook must keep two-word names and hyphenated combinations |
| A question word read as a person | "What's my latest…" was read as a question about someone called "What" (a capital letter plus `'s`) | Never treat question words as names |
| A possessive hid the word | "my OB's phone" searched for "obs" | Take off `'s` before matching |
| A detail word counted as "not found" | "phone number" is not a thing, so the search said it found nothing, though it found the person | Words for details of a found thing (phone, address, hours) are not search words |
| Short forms unknown | "OB" did not name the obstetrician | Short forms go in the plug-in's word list |
| Only current records listed | "Which place did I use before?" had nothing to answer from | Cards show former links and peers with their end dates |
| An alarm word in a history question | A safety check caught a scary word in "does it run in my family?" and stopped the answer | Take out only the history phrase; a scary word anywhere else still counts (and test both ways) |

## When a link is replaced: `supersedes`

Some relations hold several at once but move over time: tests done at two labs in the same years, then every test
at the new one. The rows never say the old link ended, so without help it stays open for years and the old place
stays "current". Mark such a relation `supersedes: true` (it needs `temporal: true`; `defineSchema` refuses it
otherwise):

```ts
'tested at': { from: ['test'], to: ['lab'], temporal: true, supersedes: true, madeBy: ['record', 'decision'] },
```

Derive then ends a link on the last day it was seen when another link of the same relation, from the same thing,
to a different thing, began after that day. Links used side by side (each began before the other was last seen)
both stay open. A link the person decided on is never changed. A place every link to which has ended this way,
with no link to it still open, becomes `past`. Test: `test/supersedes-selftest.ts`.

## What "working perfectly" means: six checks

A graph that is the model of a person (or a learner, or a garden) has to be right, not just useful. These six
checks, each its own test, say what right means. Treat a miss in any of them as a defect.

| # | Check | How to test it |
|---|---|---|
| 1 | **True links only** | Write the true map of links by hand, from the raw rows, by someone (or an agent) who has not seen the graph. Every link the graph makes must be in it (precision). |
| 2 | **Connect across records** | The same map: every true link must be in the graph (recall), with dates that agree, and every thing with the right current or former state. |
| 3 | **Find everything a question needs** | For a set of questions, what a right answer needs must reach the model (the `find` check: seconds, no model). |
| 4 | **Beat plain search** | Real answers from the graph and from plain search over the same passages, paired as A and B in random order, the key kept apart, graded by a reader who does not know which is which. |
| 5 | **Know the person** | Each person's answers have their own items and no one else's; private items are counted, never named. |
| 6 | **Stay right as records change** | Add, stop, delete and restore a record: the graph and the answers follow. |

Links the graph is not sure of (a word match, a specialty that fits) are made `suggested`: shown as "not sure"
for the person to confirm, and counted apart from the graph's claims in check 1.

What the first app on pocket-graph found with these checks (the six numbers before and after are in its
`docs/benchmarks/graph-bench/`):

- Replaced links never ended, and a place everything had moved away from stayed current (now `supersedes`).
- A schema rule was only checked when another option was also set (a nested `if`): a test of the error, not just
  of the happy path, caught it.
- A test known by a different name at each lab must be one thing, or "who ordered my last one" reads an older
  name's doctor. Mark the newest result of each thing as LATEST in the facts.
- A link from a symptom phrase ("nausea of pregnancy") to the condition it names is likely, not sure: suggested.
- Comparing dates against the hand map: when two true links land on one graph link (two names of one test), compare
  the graph's dates with their combined span.

## Measuring it

The benchmark that found all this lives in the app that uses pocket-graph; the method is general:

- **Several made-up people**, each with history: things that changed (a place replaced, an amount changed in a
  note but not in the row), things only in notes, family members, nothing-on-file questions, another language.
- **Categories:** lookup, latest, value at a past time, current or past, trend, complete list, count, compare,
  two-link, time window, nothing on file, family, only in notes, why, other language. Plus **held-out rewordings**
  that no rule was written for.
- **Two checks per question:** `find` (what the prompt must contain; seconds, no model) and `ok`/`bad` (what the
  answer must and must not say; real model). Patterns about wording only ("not found", "yes") belong to the
  answer check.
- **Switches to take one part out at a time** (graph search, worked-out facts, question-type helpers, cards), so
  each part's value is a number, not an opinion. Compare against plain word search and plain meaning search over
  the same passages.

Results on 126 questions, `find` check (what the model was given):

| | Full | No cards | No worked-out facts | No question helpers | Plain word search |
|---|---|---|---|---|---|
| Needed facts reached the model | **126** | 122 | 120 | 121 | 106 |

(Answer results with the real model are in the app's `docs/benchmarks/graph-bench/`.)

## What to build next, in order

From the research (sources in the app's `docs/benchmarks/graph-bench/research.md`):

1. **Meaning-based question router.** 10–30 example phrasings per kind of question, embedded once; pick the
   nearest kind, keep word patterns as one vote. Word patterns alone miss rewordings.
2. **Time phrases to date windows.** "a year ago", "before I switched", "this year" become a range used as a
   filter, then said back in words.
3. **"Nothing on file" lines.** For list and "ever" questions, the whole list and then "No other … on record."
4. **Check the answer in code.** Every number, date, name and phone number in the answer must be in the facts
   given; on a mismatch, answer once more with only those values.
5. **Seeded spreading from the linked things** (HippoRAG-lite), for passages only. Small gain; last.

Not worth it for one person's records: community summaries, model-written SQL or Cypher.

Walks across many links (paths, order, everything below or above a thing, ranking) are in [recipes.md](recipes.md),
with what each part added in a second app's benchmark.
