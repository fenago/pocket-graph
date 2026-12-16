# pocket-graph for Learning Voyage (LearnGemma / LearnGraph)

> A worked example: a learning app on PocketGraph, with EmbeddingGemma 2, Gemma 4, SQLite and graph RAG. This file says
> what goes *in* that graph.

> For GNN training, see [playbook.md](playbook.md): the whole process for a new use case, from framing tasks to tuning after launch.

The second app on the framework. Same core (points, links, time on links, vectors, the graph doctor, 3D views,
the GNN trainer); a learning plug-in replaces the health one. Two requirements:

1. **Load any content** (a chapter, syllabus, video, PDF, slides) and pull out its **concepts and how they map to
   each other**, as it reads — the **concept graph**.
2. Keep a **learner graph**: everything about the learner. The product is the **intersection** of the two.

## Two graphs, one store

| | Concept graph | Learner graph |
|---|---|---|
| Points | concept, skill, term, example, question, passage (the source text) | learner, attempt, answer, mistake, goal, session, note |
| Links | `needs_first` (prerequisite), `part_of`, `example_of`, `contrasts_with`, `explained_by` (→ passage), `tested_by` (→ question) | `tried`, `got_right` / `got_wrong` (with hint level, unaided or helped), `confused_with`, `wants`, `studied` |
| Owner | built from content; shared by every learner of that course | private to one learner, on their device |
| Time | version of the content | every link stamped (when learned, when last seen) |

Both live in one SQLite store with a `graph` column, so a query can cross them. The learner graph links **into**
concept points (`got_wrong → concept`), so the intersection is a walk, not a join of two systems.

## The concept graph (domain model) in detail (2026-12-16)

The concept graph is everything there is to learn in a course or a learner's material, and how it fits together.
In the Google Pedagogical Framework it is the **domain model**; LearnGraph calls its points **skills** (Google:
*knowledge components*). It is built from content, checked by code, fixable by a teacher or learner, and every
point and link carries the passage that proves it.

### Points

| Kind | Holds | Rules |
|---|---|---|
| `concept` (skill) | name, aliases, short description from the material, KLI type, Bloom knowledge type, difficulty, depth, course-concept id (full list in the metadata architecture below) | at least one proof passage; names normalised for merging |
| `passage` | numbered source text (`sN.pM`: M-th block of the N-th section; video: transcript span with timestamps) | never cut mid-passage; carries source, license and attribution |
| `term` | a word the material defines | `defines → concept` |
| `example` | a worked example in the material | `example_of → concept` |
| `misconception` | a named wrong idea ("a bigger denominator means a bigger fraction") | `breaks → concept`; comes from the material, the question bank's wrong answers, or many learners' mistakes |
| `question` | an item in the bank (recall, summarize, evaluate reasoning, create an example, apply) | `tests → concept`; each wrong option tied to a named misconception, with its own hint; three hint levels |
| `source` | the book, chapter, syllabus, slide deck or video | license, attribution, version, fetch date |
| `course` / `goal` | a syllabus or a target (an exam, a job skill) | `course covers → concept`, `goal needs → concept` |

### Links

| Link | Meaning | Rules |
|---|---|---|
| `needs_first` (prerequisite) | learn A before B | points forward in the material (no cycles by construction); has confidence and a justification; a disputable link carries a `disputed` note |
| `part_of` | A is a piece of a bigger concept | tree-shaped within a course |
| `example_of`, `defines` | an example or term illustrates the concept | from the passage that contains both |
| `contrasts_with` | often confused pairs | feeds misconception detection |
| `explained_by` | concept → passage | every concept has at least one |
| `tests` | question → concept | every concept should have questions (the graph doctor asks for them) |
| `breaks` | misconception → concept | many-to-many |
| `same_as` | across sources or courses | merges "rate of change" (ch. 1) and "derivative" (ch. 2) into one point with both proofs; also aligns one course with another |
| `aligned_to` (optional) | concept → an outside skill framework | only from a licensed framework; never guessed |

Every link carries `created_by` (model, teacher, learner), confidence, proof passage and content version.

### Building it from content (as it reads)

This follows LearnGraph's skill-map pipeline, measured on the device with Gemma 4 E2B. One call for a whole
chapter was valid only 4 of 20 times on a short passage and 0 of 3 on whole chapters, so the work is split into
small calls plus code:

1. **Chunk** (code): split each section into chunks of whole passages. Video: transcript with timestamps →
   passages; slide text only where it matters. PDF, text or Markdown up to 50 pages or 60,000 words.
2. **Extract** (model, one call per chunk): list 1 to N concepts, each citing passage ids picked from a fixed list.
   Constrained decoding is required: without it, valid tool calls collapse.
3. **Merge** (code): same normalised name, or nearly, becomes one concept; order concepts by the first passage
   that teaches them. The learner already sees a usable map here (concepts, no links yet).
4. **Link** (model, one call per concept): pick its direct prerequisites from the concepts taught *earlier*, so
   links always point forward and can't form cycles.
5. **Check** (code): drop duplicate and self links, run a cycle check anyway, compute depths.
6. **Questions**: generate or attach the question bank; check the mix, cited passages and verbatim quotations.

Every call goes through one runner: schema, constrained decoding, validation, one repair retry, a fallback that
never guesses (a failed extract becomes one concept per chunk named from the section title; a failed link call
leaves that concept without prerequisites), and a glass-box log the learner can open.

### Checking quality (fixed rules, set before scoring)

- **Validation** reports: schema errors, duplicate or unknown concepts, self-links, duplicate links, cycles (with
  the path), concepts with no passage, unknown passages, depth mismatch; orphan concepts as a warning.
- **Cycle repair**, one cycle at a time: remove the lowest-confidence link; on a tie, the link from a harder concept
  to an easier one (largest drop); then the latest link. Learner-made links are kept unless every link in the cycle
  is learner-made. Every removal is reported.
- **Golden graphs**: hand-built graphs for real, licensed chapters (about 15 concepts each, with justified links
  and disputed notes) plus question banks (six items per concept).
- **Scoring** (`scoreGraph`): names normalised; similarity = best word overlap (Jaccard) across name, id and
  aliases; a match needs ≥ 0.5, one to one, greedy. Report concept precision and recall, link precision and recall,
  and path recall. **Target: link recall ≥ 0.70.** Never change the matching rule to raise a score.

### Teachers and learners can fix it

A teacher (or a learner, for their own material) can rename, merge, split, add or remove concepts and links.
Their edits are records too (`created_by`), win over the model, and survive a rebuild. The graph doctor lists:
cycles, orphan concepts, concepts with no question, links with no justification, and disputed links to review.

### Shared and private

- A **course graph** built from published material can be shared by every learner of that course.
- A graph built from a **learner's own material** stays on their device, like the learner model.
- Content changes create a new **version**; learner evidence stays linked to the version it was earned on and is
  carried forward where the concept survived.

### The graph model's part on the concept side

The same trainer learns, from many courses and many learners, things rules can only approximate. It ranks; code and
people decide.

| Task | Type | Plain rule to beat |
|---|---|---|
| `prerequisite_link` (is A needed before B?) | pairwise | order of first use in the material |
| `same_concept` (merge across sources) | pairwise | normalised-name overlap |
| `difficulty` (how hard for a typical learner) | regression | Bloom level + depth |
| `question_concept` (which concepts a question really tests) | ranking | the concept it was written for |
| `misconception_link` (which misconception breaks which concept) | pairwise | the question bank's tagged wrong answers |

The learner model feeds this back: if learners who skip A keep failing B, that is evidence for `A needs_first B`
even if the text never said it. Such links are proposed to a teacher, never added silently.

### Training data for the concept side

- **Open textbooks** with licenses that allow it (public domain, CC BY; for example OpenStax), each approved and
  recorded with attribution, as the playbook requires.
- **Golden graphs and question banks** written for those chapters (the test set; never tuned on).
- **Synthetic courses**: generated concept graphs with known structure, used with synthetic learners.

## Learner graph

Every answer, hint used, mistake and session is a record (same rule as Super Health: all learner data goes into
the graph). Mastery follows LearnGraph's tested rule: closes only on an app-checked, unaided right answer (or two
written ones in separate sessions, 24 h apart). The full design is the next section.

## The learner model in the graph (2026-12-16)

The concept graph says what there is to learn; the learner model says who is learning it. The value is the link
between them, and a graph holds a learner far better than a score-per-topic table. Terms follow the Google
Pedagogical Framework that Learning Voyage already uses: **domain model** (the concept graph), **student model**
(this section, with its four groups: cognitive, motivational, socio-cultural, affective), **pedagogical model**
(the rules that pick the teaching move), **inner loop** (within a problem) and **outer loop** (which problem or
concept next). In the app, `adapt()` / `learnerContext()` in `src/lib/personalize.ts` stay the single entry point;
they read this model instead of their own profile logic.

### Three layers, all linked to concept points

| Layer | Points | Links | Rules |
|---|---|---|---|
| **Evidence** (never overwritten) | attempt, answer, hint, session, check-in, note | `tried → question`, `got_right` / `got_wrong → concept` (with hint level, unaided or helped, time taken), `in_session` | append-only; every belief below must point back to evidence |
| **Beliefs** (worked out from evidence) | mastery, misconception, forgetting | `masters → concept` (confidence + freshness), `holds → misconception`, `misconception breaks → concept`, `forgets → concept` (half-life) | recomputed, versioned, each with its "because" |
| **The person** | goal, preference, own words | `wants → goal`, `goal needs → concept`, `helped_by → hint style`, `calls → concept` (their word for it) | shown on the learner profile page, every item deletable |

Details:

- **Mastery is a belief, not a score**: how sure (from how many unaided right answers, on how varied questions)
  and how fresh (time since last shown). The closing rule stays fixed in code; a model can never declare mastery.
- **Misconceptions are their own points.** "A bigger denominator means a bigger fraction" links to every concept it
  breaks. One misconception often explains mistakes across many topics; fixing it clears all of them.
- **Forgetting is personal**: a half-life per learner × concept kind, learned from their own reviews (the same
  idea as Super Health's personal baselines).
- **Affect comes only from explicit check-ins** (Confused, Frustrated, Losing interest, Fine, Need a break). Never
  inferred from typing speed, camera or wording.
- **Motivational and socio-cultural**: goal, major or career aim, preferred examples, language and explanation
  level (a style, not an age). Only what the learner said.

### What it makes possible

1. **Diagnosis, not grading**: a wrong answer walks `needs_first` and `holds` back to the misconception or missing
   piece that caused it; teach that first.
2. **Outer loop in the right order**: next concept = prerequisites truly mastered × fits the goal × due for
   review or new.
3. **Inner loop that fades**: the hint ladder gets lighter as mastery grows; the model learns how fast to fade for
   this learner. Never the answer to the learner's own problem: a worked **twin** (VARIA, varia.cloud), then they
   solve their own with feedback.
4. **Spaced review timed to the person**, just before they would forget.
5. **Transfer**: a concept learned in one course already counts in another course whose concept graph shares it,
   which is the bridge between coursework and employer skills.
6. **Honest evidence of skill**: "can do X" backed by dated, unaided right answers on varied questions (VARIA
   variants), each traceable. The learner chooses what to show.
7. **Cold start in minutes**: a few diagnostic questions, picked by the graph to split the possibilities fastest
   (VARIA variants are ideal), fill in the first beliefs.
8. **Open learner model**: the learner sees what the app thinks they know and why, and can correct it. Showing
   learners their own model builds self-awareness, one of the best-supported ways to help people learn.

### The graph model's part

The same trainer as health (see [playbook.md](playbook.md)) learns from many learners' paths: which
misconceptions come together, which concept unlocks the most when taught first, which hint style works for which
history, how fast different learners forget, and how likely a right answer is (knowledge-tracing on the graph).
It **ranks and predicts only**; the mastery rule, prerequisites and "never give the answer" decide what is allowed.
Each suggestion carries a "because" ("Because you missed X twice, start with Y"), a model version and a rollback.

Proposed tasks (fill the task table in the playbook before training each one):

| Task | Type | Plain rule to beat |
|---|---|---|
| `p_correct` (next answer right, unaided) | binary | recent accuracy on the concept |
| `next_concept` | ranking | prerequisite order |
| `misconception` (which one explains this mistake) | ranking | most common mistake for the question |
| `hint_level` (lightest hint that unblocks) | ranking | always start at hint 1 |
| `forget_days` | regression | fixed spacing schedule |
| `course_fit` (concepts a syllabus assumes and the learner hasn't shown) | ranking | prerequisite list |

### Training data

- **Synthetic learners** generated from real concept graphs: each with hidden true mastery, misconceptions,
  forgetting rate and hint response; they answer generated questions with slips and guesses. This is the main new
  build (the health side had Synthea ready-made).
- **Open student-answer logs** to check the generator and the model against real behavior (for example
  ASSISTments-style datasets), each license-checked and approved one by one, as the playbook requires.

### Guardrails

- **Describe what was shown, never what someone is.** No "slow learner", "bad at math", no rankings of people.
  Every belief can change and points to its evidence.
- **The learner owns it**: on the device; viewable and deletable on the learner profile page; profile text never
  goes to a cloud model (only the fixed directive list).
- **Sharing is opt-in and minimal**: a teacher sees "the class is stuck on fractions", not individual graphs,
  unless a student chooses to share. Employers see only the evidence the learner picks.
- **No gamification**: no streaks, XP, levels or medals. Ages 13 and up only.

### How it maps from Super Health

| Super Health | Learner model |
|---|---|
| lab result with a date | attempt with a date |
| condition | misconception |
| personal baseline | personal forgetting speed |
| Yes/No answers teach the device | "I already knew that" / "this helped" |
| "because…" on each suggestion | "because you missed X twice, start with Y" |
| Synthea patients | synthetic learners from concept graphs |
| accuracy scoreboard | per-task scoreboard from the learner's own answers |

### Where to start

One course, one feature: **find the real missing piece**. A learner answers a few VARIA variants; the graph names
the earliest gap or misconception and generates the next variant aimed at it. It uses parts that mostly exist
(LearnGraph extraction, VARIA variants, the pocket-graph core) and is a demo the Axim cohort can see working.

## Metadata architecture: what we capture, under which framework, and where data comes from (2026-12-16)

This is the full list of what the two graphs record. Each field says which framework it comes from, so the app's
words, the AI's directives and the graph model's inputs all mean the same thing.

### The frameworks, and where each one applies

No taxonomy on its own is proven to cause better learning. What is proven are the practices they point to: active
and constructive work, retrieval practice, spacing, worked examples that fade, feedback, and checking prior
knowledge. The frameworks are used to make sure the app reaches those practices beyond recall, at the level each
was built for.

| Framework | Source | Used at | Why there |
|---|---|---|---|
| **Google Pedagogical Framework** (LearnLM) | Google's paper; LearnGraph's alignment report | whole system | the reference: domain model, student model (cognitive, motivational, socio-cultural, affective), pedagogical model, inner and outer loop; it cites ICAP and revised Bloom (§3.1) |
| **KLI** (Knowledge-Learning-Instruction) | Koedinger, Corbett & Perfetti, 2012 | concept | where "knowledge components" comes from; the most experiment-backed; links the *kind* of knowledge to the *kind* of learning and teaching that works |
| **Revised Bloom** (two dimensions) | Anderson & Krathwohl, 2001 | question, activity, concept | named by Google; knowledge type (factual, conceptual, procedural, metacognitive) on concepts; thinking process (remember → create) on questions; drives "step up" review |
| **ICAP** | Chi & Wylie, 2014 | activity, tutor turn | named by Google; passive < active < constructive < interactive, with strong evidence for the top two |
| **Fink's Significant Learning** | Fink, 2003 (2013 ed.) | course, goal, learner growth | a course-design framework: foundational knowledge, application, integration, human dimension, caring, learning how to learn; covers what Bloom leaves out; not used to tag single questions |
| **Webb's Depth of Knowledge** (optional) | Webb, 1997–2002 | question | when a school's standards use DOK; mapped, never replaces Bloom |
| **Knowledge tracing** (BKT and graph-based) | Corbett & Anderson, 1995; later deep and graph variants | learner beliefs | how mastery is estimated from answers (slip, guess, learn rates) |

How they fit: **Fink** says what a course should grow (including caring and learning how to learn) → **KLI** says
what kind of knowledge each concept is and how it is learned → **Bloom** says how deep each question goes →
**ICAP** says how actively the learner works on it → **knowledge tracing** says what they have shown.

### Concept metadata (domain model)

| Field | Values | Framework | Filled by |
|---|---|---|---|
| `id`, `name`, `aliases`, `description` | text; description from the material | — | extraction, then merge |
| `kli_type` | fact, concept (category), procedure (skill), principle (rule or model) | KLI | model picks from the list; code checks against examples and questions |
| `kli_learning` | memory and fluency; induction and refinement; understanding and sense-making | KLI | derived from `kli_type`; picks the teaching move (retrieval practice; varied examples; explanation and self-explanation) |
| `bloom_knowledge` | factual, conceptual, procedural, metacognitive | revised Bloom | model, checked by code |
| `bloom_target` | the highest thinking process the course expects (remember … create) | revised Bloom | syllabus objectives, else from the questions |
| `fink_area` | foundational, application, integration, human dimension, caring, learning how to learn | Fink | course objectives; a course report shows the balance |
| `difficulty` | 1–10, then learned from learner data | — | model estimate → graph model task |
| `depth` | prerequisite depth | graph | code |
| `big_idea` | true for synthesis concepts that link several others | Google (against reductionism) | extraction adds one or two per material |
| `est_minutes` | time to first mastery | — | learned from learners |
| `proof` | passage ids, source, license | — | extraction; required |
| `standards` | outside framework ids (Common Core, NGSS, O*NET, ESCO, CASE) | standards | `aligned_to` links, licensed sources only |
| `version`, `created_by`, `confidence` | — | — | every point |

### Question and activity metadata

| Field | Values | Framework |
|---|---|---|
| `tests` | concepts (with weights when several) | KLI (Q-matrix) |
| `bloom_process` | remember, understand, apply, analyze, evaluate, create | revised Bloom |
| `icap_mode` | active, constructive, interactive (passive only for reading) | ICAP |
| `format` | pick one, exact match, short answer, create an example, explain, compare or argue, worked twin | — |
| `checkable` | app-checked (closes mastery) or model-graded (never closes it alone) | LearnGraph mastery rule |
| `difficulty` | 1–10, then learned (item response) | — |
| `distractors` | each wrong option → a named misconception + its hint | misconception research |
| `hints` | three levels, each never revealing more than the next | LearnGraph hint rule |
| `dok` (optional) | 1–4 | Webb |
| `proof`, `quote` | cited passage and verbatim quotation | — |
| `variant_of` | VARIA twin family (fair: different enough, same skill, same steps, equally hard) | VARIA |

### Course, goal and source metadata

| Point | Fields |
|---|---|
| `course` | title, level (high school, college, graduate), objectives (each tagged with Fink area and Bloom target), concepts covered, schedule |
| `goal` | what the learner wants (exam, job skill, project), by when, concepts needed, outside skill ids (O*NET, ESCO) |
| `source` | title, authors, URL, license, attribution text, version, fetch date, media type, length |
| `passage` | `sN.pM` id, text, timestamps for video, page for PDF |

### Learner metadata (student model)

Grouped by the Google framework's four groups. Everything is on the device, shown on the learner profile page
with its reason, and deletable. Only what the learner did or said; nothing inferred about who they are.

| Group | What we capture | Source |
|---|---|---|
| **Cognitive** | per concept: mastery belief (confidence, freshness), unaided right answers by Bloom process, misconceptions held, forgetting half-life, best hint level, time to answer | evidence records → knowledge tracing |
| **Metacognitive** (learning how to learn, Fink; metacognition, Google) | confidence before answering vs result (calibration), "I already knew that", self-explanations, self-review | learner's own answers |
| **Motivational** | goals, deadlines, chosen session length, "losing interest" check-ins, what they chose to study next | learner's choices and check-ins |
| **Affective** | Confused, Frustrated, Losing interest, Fine, Need a break | explicit check-ins only |
| **Socio-cultural** | language, explanation level (a style, not an age), preferred example areas (sport, music, work), major or career aim | what the learner said |
| **Human dimension and caring** (Fink) | why this matters to them, in their words; reflections | optional prompts, learner-written |

Evidence records (append-only): attempt (question, answer, right or wrong, hint level used, app-checked or
model-graded, time, confidence before), session (start, end, check-ins), review (scheduled vs done), edit (the
learner fixed the map or their profile).

### Where the data comes from

The playbook's rules apply: allowed licenses are public domain, CC0, CC BY, ODC-By and open-source data licenses;
not allowed are non-commercial (NC), no-derivatives (ND), or anything behind an account, a signed agreement or a
terms click. Every download needs the owner's approval. **Licenses below are as last known; check each one at
download time.**

**Content for concept graphs**

| Source | What | License (verify) | Use |
|---|---|---|---|
| OpenStax | college and AP textbooks | CC BY 4.0 (most titles) | course graphs, golden test chapters |
| LibreTexts | textbooks in many subjects | varies by book (many CC BY, some NC) | only CC BY / public-domain books |
| Online Statistics Education (Lane) | statistics textbook | public domain | already a LearnGraph fixture |
| Wikipedia / Wikidata | concept definitions and `same_as` ids | CC BY-SA / CC0 | Wikidata ids for merging; Wikipedia text only with share-alike care |
| MIT OpenCourseWare | course materials | CC BY-NC-SA | **not allowed** (non-commercial) |
| A learner's own material | PDFs, notes, slides | theirs | stays on their device |

**Skill and standards frameworks (for `aligned_to` and goals)**

| Source | What | License (verify) |
|---|---|---|
| O*NET | job skills, knowledge, abilities | CC BY 4.0 |
| ESCO | EU skills and occupations | EU reuse terms (free with attribution) |
| Common Core (math, ELA) | K-12 standards | public license with attribution |
| NGSS | science standards | check terms |
| 1EdTech CASE | a format for publishing standards and their links | open spec |
| ACM / IEEE curricula | computing knowledge areas | check terms |

**Learner data for checking the model (real behavior)**

| Source | What | License (verify) | Use |
|---|---|---|---|
| ASSISTments public datasets | math problem logs, hints, skills | research terms; check | validate knowledge tracing and hint use |
| PSLC DataShop | many tutor logs with knowledge-component models (KLI's home) | per dataset; often needs an account | only datasets openly downloadable with allowed terms |
| EdNet (Riiid) | very large test-prep logs | CC BY-NC 4.0 | **not allowed** (non-commercial) unless the owner gets a license |
| Junyi Academy | math logs with a prerequisite map | check | validate prerequisite links |
| Eedi (NeurIPS 2020; misconception sets) | math answers with misconception-tagged distractors | competition terms; check | validate misconception links |
| Learning Voyage itself | opt-in, anonymised counts only | ours, with consent | later; never individual graphs |

**Synthetic data (the main training source)**

- **Synthetic learners** generated from real concept graphs, each with hidden mastery, misconceptions, forgetting
  rate, slip and guess rates, hint response and check-ins; they answer generated questions. Built on knowledge-
  tracing models (pyBKT, MIT license, as a reference). Tuned so their statistics match the real datasets above.
- **Synthetic courses** with known structure, to test link prediction and merging.
- **Golden graphs and question banks** for licensed chapters: the test set, never trained on.

### How the metadata flows

```
content ──extract──► concepts (KLI, Bloom knowledge, Fink area) ──► questions (Bloom process, ICAP, misconceptions)
                                                                              │
learner ──answers, check-ins, goals──► evidence ──knowledge tracing──► beliefs (mastery, misconceptions, forgetting)
                                                                              │
             pedagogical model (code rules) ◄── graph model ranks ◄───────────┘
                  │
                  └─► next move: concept (outer loop), activity at the right Bloom/ICAP level, hint level (inner loop),
                      each with its "because", shown on the learner profile page
```

## The intersection (what the learner sees)

- **Known**: mastered concepts → skip, or schedule review on the forgetting curve.
- **Ready next**: every `needs_first` is mastered → the next lesson, ranked.
- **Missing piece**: a wrong answer walks `needs_first` back to the earliest concept not mastered → teach that,
  not the thing they got wrong.
- **Course fit**: "this syllabus assumes 7 concepts you haven't shown yet" before week 1.
- **Their own material**: every claim in an answer cites its passage.

## GNN (same trainer as health)

Predict mastery, the best next concept, which hint level will help, and forgetting time; rank only — rules
(mastery rule, prerequisites) decide what is allowed. Synthetic learners for training, like Synthea for health.

## What stays generic

Core stays free of learning words; the plug-in owns kinds, link names, extraction prompts and rules. Anything
both apps need (streaming extraction, merging, proof passages, intersection walks) goes into core.
