# The pocket-graph playbook: from a new use case to a tuned model

This is the whole process, start to finish, for putting pocket-graph and its graph model into a new app:
deciding what to predict, finding data, generating and cleaning it, training, checking against plain rules,
shipping to the device and tuning it after launch. It is written from what actually happened when Super Health
built its build-50 model (14 learned tasks, 1 million synthetic people, about $12–14 of rented GPU time), so
every step includes the mistake it prevents.

Read with:

- [learn.md](learn.md): the model, runtime contracts, storage, privacy guarantees.
- [training-on-lambda.md](training-on-lambda.md): renting the GPU, step by step.
- [sources.md](sources.md): data sources and license rules.
- [schema-starter.md](schema-starter.md): turning plain words into a schema.
- [learning-voyage.md](learning-voyage.md): the second app (learning) as a worked plan.

---

## 0. The shape of the work

```
 1 Frame the tasks ──► 2 Schema ──► 3 Find data ──► 4 Generate + convert (freeze first!)
                                                            │
 9 Tune after launch ◄── 8 Ship ◄── 7 Export + parity ◄── 6 Full run ◄── 5 Smoke + ablations
```

Two rules hold at every step:

1. **The model ranks; rules decide.** Fixed rules say what is allowed (emergencies, mastery, safety). The model
   only orders what the rules allow, and is silent when it hasn't earned the right to speak.
2. **Beat a plain rule or stay off.** Every learned task is compared with the simplest honest rule (popularity,
   "last value", a published cut-point). If it doesn't win, the rule ships instead.

---

## 1. Frame the tasks (before any data)

Write one row per task. If you can't fill every column, the task isn't ready.

| Column | What to write | Example (health) | Example (learning) |
|---|---|---|---|
| Name | short `snake_case`, final (it becomes a tensor name) | `refill_gap` | `next_concept` |
| Type | binary, ranking, regression, pairwise | binary + regression | ranking |
| On | person, node or pair | person × medicine | learner × concept |
| Label | exactly how the truth is computed from data | gap or stop within 90 days | concept mastered next, unaided |
| Plain rule to beat | the baseline | refill date + supply | prerequisite order |
| Wording | the exact sentence shown; never a number for risk | "Worth asking your pharmacist…" | "Ready next: …" |
| Who may see it | screen only, notifications, AI | sensitive → screen only | private to learner |
| Never | what it must never say or do | never "stop a medicine" | never mark mastery |

Then decide which tasks are **rules, not models**. Example: reading lab-report photos got from 1% to 90% fully
right with better rules alone, and a model couldn't fix what was left (page geometry). No model was trained, on
purpose. Measure the rule first; train only for the gap.

---

## 2. Schema

Use [schema-starter.md](schema-starter.md). Things that paid off:

- **Standard codes on every record** (health: RxNorm, LOINC, SNOMED/ICD-10, CVX, NPI; learning: a course-concept
  id). They make "same thing" merges correct and give the model a strong input. Unmatched stays uncoded, never
  guessed.
- **Dates on every link.** "A, then B three months later" is the signal for any task about timing.
- **"No" is a record.** "None", "not mine", rejected suggestions are typed negative facts, not missing rows.
- **All personal data in the graph.** Settings and screen state may live in a key–value store; anything about
  the person may not. A self-test fails on a new personal-data blob.

---

## 3. Find data

Order of preference:

1. **A synthetic generator that matches the domain** (health: Synthea; learning: synthetic learners generated
   from concept maps). Unlimited, no privacy risk, but it only contains what its modules simulate.
2. **Open real datasets for checking**, not as the only training source (learning: student-answer logs such as
   ASSISTments; fall risk: LTMM, GSTRIDE).
3. **Public knowledge graphs** for priors (Hetionet, license-filtered). A prior is never shown as a fact.

License rules (see [sources.md](sources.md)):

- Allowed: public domain, CC0, CC BY, ODC-By, Apache/MIT data.
- Not allowed: non-commercial (NC), no-derivatives (ND), anything behind an account, a signed data-use agreement
  or a terms click. Skip and report; never sign up on someone's behalf.
- **Every download needs the owner's approval**, named one by one with size and license.
- Keep a `LICENSES` file: URL, version/DOI, license, citation, checksum.

Write down what each source **lacks** before training; it bounds what the model can learn. Build 50's list:
no exported deductibles, no license-clean side-effect source, few telehealth visits, no open phone dataset that
follows people forward to see who falls. A known gap becomes a wording limit ("flags risk", not "predicts").

---

## 4. Generate and convert — freeze first

This step cost the most when done wrong. Build 50 generated half its batches, then improved the converter,
and had to regenerate about 61 of 80 batches (~2.3 hours, ~$3). Avoid it:

1. **Finish and test the converter on one small batch first**, with every field every task needs (including
   cost files, extra history, noise). Only then generate at scale.
2. **Stamp a `converter_version`** in every shard manifest: a content hash of the converter files and generator
   settings. The full training script refuses to start unless every batch carries the final version.
3. **Fixed seeds per batch** (and a region/state per batch), so any batch can be regenerated into the same
   people. Hold out one region entirely for testing.
4. **Idempotent runner**: skip a batch that has a manifest; delete raw files after conversion (raw is ~200 GB per
   million people, shards ~13 GB).
5. **Stale batches**: move to `old/`, regenerate with the same seeds, verify every batch, and delete `old/` only
   after everything passes.
6. **Realistic messiness** (a noise layer): typos, abbreviations, unit variants, look-alike names, near-duplicate
   people and providers, wrong roles. This gives the model hard negatives for "same thing" and oddity tasks.

Run generation in `tmux` with a log line per batch, and a watcher that waits for a final `VERIFIED` line.

---

## 5. Smoke run and ablations (small, cheap, honest)

Before the full run, train on a few batches (build 50: ~9,000 people, 1 epoch, ~3 minutes) while generation
keeps running at low priority (`nice`). Report, per task:

- the model's score and **the plain rule's score side by side** (AUC/AP for binary and ranking, median error
  for money, MRR for search ordering);
- calibration error before and after calibration;
- how many people have labels (a task with ~29k labelled people out of 1M will be weak, and regenerating won't
  fix it).

**Any new input is an ablation.** Run baseline, +A, +B, +both on the same data and seeds; turn on by default only
what clearly helps without hurting other tasks. That way adding an input is one measured decision, not a reason
to keep retraining.

---

## 6. The full run

- One command, after the data is `VERIFIED` (build 50: `run_full.sh <shards> <out> <epochs>`, 10 epochs,
  ~1.5–2 hours, ~$2–2.60 on one A10).
- The trainer sets, per task and per item: calibration and a **threshold**. `null` means **never show**. A task
  that didn't beat its rule gets `null` and stays silent in the app.
- Copy results back, check them, then **terminate the machine** (don't just stop it) and report the total cost.

---

## 7. Export and parity (where silent bugs live)

The export is one `.pgw` file (build 50: 192k parameters, 415 KB) whose header is the contract: vocabulary,
head list (name, type, inputs, outputs, item embeddings, z-scaling, calibration, thresholds, facts), input
recipes, and `model` = {version, trained_at, converter_version, code hash}.

Three checks, all required:

1. **Parity**: the device runtime and the trainer give the same outputs on the same inputs (`.ref.json`;
   build 50's worst difference was 1.6e-5 against a 1e-3 bar).
2. **Feature parity**: the device computes the same *inputs* from a real graph as the trainer did from the
   data. Build 50 found the device was feeding **zeros** for age, insurance and lab values, and reading outputs
   in the **wrong units** (log-dollars and log-days need `expm1`). Parity on fixed inputs would never catch this.
3. **Gate semantics**: a `null` threshold must mean never show. Build 50's first runtime treated `null` as 0.5,
   which would have shown predictions the trainer had marked unsafe.

Speed budget: measure on the slowest device you support (build 50 on a Mac: ~42 ms full pass on a 2,000-node
graph, ~0.1 ms per head). If you can't test an old phone, say the number is an estimate.

---

## 8. Ship

- Bundle the `.pgw` as an asset; newer models can arrive as an over-the-air update, loaded only after a SHA
  check, with fallback to the last good model.
- Every suggestion stores the model version that made it, so a bad version can be rolled back.
- Every suggestion carries a short **"because …"** from the links and facts that drove it.
- Bulk "accept all" never includes anything that changes medicines (or the domain's equivalent), and bulk answers
  weigh less (0.3) than single taps (1.0) when the device learns.

---

## 9. Tune after launch (on the device, nothing leaves it)

- **Personal layer**: after about 8 weighted Yes/No answers the device adjusts rankings for that person.
- **Personal baselines**: each person's own normal for repeated measurements, so changes are judged against
  them, not a population average.
- **Scoreboard**: per task, shown / accepted / rejected / accuracy over 90 days, from the person's own answers.
  It is the only real-world accuracy number you get; use it to decide which tasks to switch off or retrain.

---

## 10. The database (SQLite) settings that matter

| Setting | Why |
|---|---|
| SQLCipher encryption, `secure_delete = ON` | never weaken these for speed |
| `journal_mode = WAL`, `synchronous = NORMAL` | fast, safe writes |
| `foreign_keys = ON`, `busy_timeout = 5000` | integrity, no lock errors |
| `PRAGMA optimize` at open (`0x10002`), after imports, when backgrounded | query plans keep up as the graph grows |
| Indexes on links by (scope, src, rel) and (scope, dst, rel), excluding rejected | graph walks become lookups |
| `cache_size = -8000` | hot graph in memory, room left for an on-device LLM |
| `journal_size_limit = 4194304` | the write log doesn't creep |
| `auto_vacuum = INCREMENTAL` + idle `incremental_vacuum` | space comes back after deletes, no long pause |
| FTS5 porter table + a trigram table | word search plus partial and misspelled matches |
| `STRICT` on new tables | wrong value types are refused |
| Weekly `quick_check` in idle time | a damaged file is caught early; keep a backup and say so plainly |

---

## 11. Side models that aren't the graph model

Small, purpose-built models often beat a big general one on the device:

- **Question router** (which feature should answer): a fastText-style classifier, ~1 MB, ~30 µs per question,
  trained in ~40 s on ~32k synthetic questions in three languages. Emergency rules always run first; the router
  stays out when they fire. Retrain whenever features are added.
- **Rules + a bench** for reading documents: build a synthetic test set (with a "SYNTHETIC" banner on every
  page), measure per layout and per photo quality, and fix rules before reaching for a model.

---

## 12. Cost and time (build 50, for planning)

| Step | Time | Cost (A10, $1.29/h) |
|---|---|---|
| Generate + convert 1M people (80 batches) | ~4 h | ~$5 |
| Regenerate stale batches (avoidable, see §4) | ~2.3 h | ~$3 |
| Smoke runs and ablations | minutes each, during generation | — |
| Full training, 10 epochs | ~1.5–2 h | ~$2–2.60 |
| **Total** | | **~$12–14** |

---

## 13. Checklist

- [ ] Task table filled (§1); rules-vs-model decided for each
- [ ] Schema has codes, dated links, negative facts (§2)
- [ ] Every data source licensed, approved, recorded; gaps written down (§3)
- [ ] Converter tested on one batch, frozen, versioned; seeds fixed; holdout region (§4)
- [ ] Smoke run with plain-rule comparison; ablations for new inputs (§5)
- [ ] Full run only on `VERIFIED` data; thresholds set, `null` = never show (§6)
- [ ] Parity, feature parity and gate semantics all pass (§7)
- [ ] Model versioned, explained, rollback-able, updatable over the air (§8)
- [ ] Machine terminated, results copied, cost reported (§6)
- [ ] Scoreboard watched after launch (§9)

## 14. Lessons, in one line each

1. Freeze and version the converter before generating at scale.
2. Every new input is an ablation; keep only what wins.
3. Compare every task with a plain rule; silence beats a weak model.
4. `null` threshold means never show — test it.
5. Check the device's *inputs*, not just its math.
6. Synthetic data teaches only what the generator simulates; write the gaps down.
7. Measure rules first; some tasks need no model.
8. Safety rules run before and outside the model, always.
9. Bulk answers teach less than single taps, and never touch high-risk changes.
10. Terminate rented machines the moment results are safe.

## After the full run: what we learned

- **Look at sentences, not only scores.** Run the finished model on a few realistic, messy records and read every line
  it would show. High scores on tidy synthetic data hid wrong suggestions that took five minutes of reading to see.
- **Let rules pick the menu, let the model rank it.** Anything that must never be said is a rule outside the model.
- **An unknown input is not its default.** If training filled a missing value with a typical one, switch off every
  suggestion that leans on it when the app does not have it.
- **One threshold per kind.** A shared one hides a weak kind behind a strong one (99% and 90% averaged to 95%).
- **Turn off what loses to a simple guess**, item by item, from the evaluation file.
- Copy results and a small data slice, check their checksums, then end the rented machine. Build 50: 10.9 h, $14.05.
