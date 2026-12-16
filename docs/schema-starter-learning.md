# Schema starter, worked example 3: a learning app

Read [schema-starter.md](schema-starter.md) first. This is the third worked example: a learning app in the style
of [learning-voyage.md](learning-voyage.md) (skills, prerequisites, lessons, attempts, mistakes, goals). Recorded
spec: `LEARNING_SPEC` in `../starter/examples.ts`. Every name is made up.

## The description

"A learning app for school kids and adult learners. Skills are arranged in a map where some skills need others
first. Lessons teach skills. The learner makes practice attempts; each attempt is right or wrong, may use hints,
and may show a mistake pattern. Learners set goals (reach a skill by a date) and take quizzes that give a percent
score. They write short private reflections. A tutor or parent may set goals. The AI may suggest prerequisites and
name mistakes, but never changes scores."

## What the interview turns into

| Answer | Spec |
|---|---|
| who it is about | owner: the learner; related parties: a tutor or parent who sets goals, classmates |
| lasting things | `skill` (thing, and approved when it ships with the app; code system `curriculum_code`; level), `mistake` (a mistake pattern: slip, misread, wrong rule, gap) |
| shipped content | `lesson` (approved, or a source the learner adds; minutes) |
| entries at a moment | `attempt` (correct, required; hints used), `goal` (due day), `score` (quiz, percent 0 to 100), `reflection` (private) |
| links | `needs` skill → skill (prerequisite), `teaches` lesson → skill, `practises` attempt → one skill, `shows` attempt → mistake, `mistake in` mistake → skill, `aims at` goal → one current skill (temporal), `score in` score → one skill, `mentions` reflection → skill or mistake (proof required) |
| what the AI may do | suggest `needs`, `shows` and `mentions`; never `practises`, `score in` or `aims at` (scores and correctness come from the app's own rows) |
| denied | `shows` is negatable: a tutor can record "this attempt did not show a misread" |
| private | `reflection` is sensitive: never to a cloud AI, and every link to it is sensitive too |
| standards | a curriculum framework, mapped to `skill`, providing `curriculum_code` |

## What compiles

- 11 rels: the 8 above, `not shows`, `supersedes`, `corrected by`.
- Every kind gets the standard metadata. `score` also gets `value`, `unit` (percent), `range_low` 0,
  `range_high` 100, `range_source`, `range_flag`.
- `aims at` is `card.out: one, whileCurrent`: a goal aims at one skill at a time, and the sample keeps an ended
  earlier aim so "what did this goal aim at in March 2024?" has an answer.
- `needs` is a directed rel within one kind. The sample points it forward, so the prerequisite map has no cycle.
  (The schema itself does not forbid cycles: a "no cycles" rule for a rel is a possible core addition, next to
  cardinality.)
- Lessons are in the approved layer, so they are shared by every scope (`scope: null`, id = key).
- Sample: 22 nodes, 34 edges, no violations, no metadata problems. 35 questions, among them:

| shape | question |
|---|---|
| measure | How has the quiz score changed over time, and was any outside its range? |
| private | (cloud) List the reflections. → none |
| suggested | Which "shows" links for attempt 1 are only suggested so far? |
| denied | Is it true that attempt 3 shows drops the remainder? → no |
| as_of | On 2024-03-15, goal 1 aims at which skill? |
| path | How is Parts of a whole connected to ratios? |
| authored | What should I practise next for my goal? (anchored on the goal, its skill, the skills it needs, the attempts) |

## Live run on a local model

`READER_BENCH_MODEL=gemma4-e4b READER_BENCH_URL=http://127.0.0.1:9379/v1 bun test/starter-selftest.ts`
runs the whole starter on the description above: interview, spec, repairs, compile.

Result with Gemma 4 E4B (litert-lm server on this Mac, temperature 0), December 15, 2026, after the normalizer
and prompt fixes: **a valid spec in 3 tries (4 model calls, about 6 minutes)**. The sample it compiled to has 21
nodes and 25 edges with no violations, and there are 25 test questions (5 written by the model).

| | Gemma's spec | recorded spec |
|---|---|---|
| kinds | learner, skill, lesson, goal, practice_attempt, quiz, reflection | skill, lesson, attempt, mistake, goal, score, reflection |
| rels | requires (skill→skill), teaches, has goal, set by, contains quiz, tracks attempt, reflects on | needs, teaches, practises, shows (+ not shows), mistake in, aims at, score in, mentions |
| AI may suggest | requires | needs, shows, mentions |
| measurement | none (score is a plain number prop) | score in percent, 0 to 100 |
| private | none | reflection |
| negatable | none | shows |

What it got right: the skill map (`requires` skill → skill, the one rel the AI may suggest, with proof required),
`teaches`, dates as `day`, sensible questions tied to its own rels.

What it missed, all things the interview asked about:
- **Mistakes as things**: it put "mistake pattern" in a string prop of the attempt, so "which mistake do I keep
  making" can't be a graph question.
- **The attempt → skill link**: attempts hang off the learner, not the skill they practise.
- **The owner as a kind**: it added `learner`, though the graph already belongs to the learner (the scope).
- **Privacy**: "short private reflections" did not make `reflection` sensitive.
- **Numbers and denials**: the quiz percent is not a measurement, and nothing is negatable.

Earlier runs, before the fixes, failed after 4 calls. The model wrote `"date"` as a type, left out prop types,
wrote questions as bare strings, used `snake_case` rel names in one place and spaced names in another, and named
kinds (`tutor`, `parent`) it never defined. `normalizeSpec` now fixes the cases that have only one reading. The
prompt now says the four types exactly and that every kind in a rel must be defined.

**Verdict.** A small on-device model gets a working, valid starting schema, which then needs a person's review.
It does not reach the recorded spec's depth. The checks did their job: every bad answer was refused with a
problem the model could act on, and nothing invalid compiled. For a first draft that is close to final, use a
larger model, or run `interviewPrompt` and let a person answer or correct the twelve answers before
`specPrompt`. The interview answers are where Gemma lost "private" and "mistakes".
