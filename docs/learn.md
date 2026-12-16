# @pocket-graph/learn: a small graph model that suggests, on the phone

> Start with [playbook.md](playbook.md): the whole process for a new use case, from framing tasks to tuning after launch.

Status: design, December 15, 2026. Optional package of pocket-graph. Nothing here is built yet.
Examples use the made-up **field-notes** domain (people, places, plants, trips, notes, sightings) that the rest of
pocket-graph uses. Synthetic data only.

## 1. What it is

`@pocket-graph/learn` adds a learned model to a pocket-graph app. The model is a small **graph neural network**
(GNN): it reads the shape of one person's graph (which things link to which, by what kind of link, with which names
and dates) and gives four kinds of output:

| Task | Field-notes example | Where it goes |
|---|---|---|
| **Suggested links** | "Was this sighting at Willow Pond? Both are in your June 3 note." | a suggestion in the app's review list |
| **Same thing** | "Are 'Old Mill Trail' and 'Mill trail (old)' the same place?" | a merge / split question |
| **Oddities** | "This link looks unusual: a desert plant sighted at a lake." | the graph check |
| **Re-rank** | better order for search results | search, no new screen |

It is an **optional** package: pocket-graph works fully without it. It has **zero runtime dependencies** and makes no
network calls, like the core.

Rules that never change:

1. **Outputs are suggestions.** The model never writes a confirmed edge, never creates a node, never edits a row. Each
   output becomes a `Suggestion` that the person answers through the existing decisions flow.
2. **Every suggestion carries a reason from the person's own graph** (a passage naming both ends, a shared trip, a
   close date, nearly equal names). The app's plug-in turns reasons into plain words. A suggestion with no
   person-level reason is dropped.
3. **Inference and personal learning run on the device.** Nothing about the person's graph or answers leaves it.
4. **Training never uses a person's data** unless the app's own domain and consent rules allow it (see §7); the
   default pipeline trains on synthetic and public data only.

## 2. The pipeline

```mermaid
flowchart LR
  subgraph Off["Off the device: TrainingKit"]
    G[Synthetic generator<br/>or public data] --> R[Rows in the app's own tables]
    R --> D["derive with the app's own plug-in<br/>(pocket-graph core)"]
    D --> F["features.ts (same file the device runs)"]
    F --> SH[(Shards: graph + features + labels)]
    SH --> T[Train: PyTorch Geometric]
    T --> X[Export .pgw<br/>+ .tflite twin]
    X --> P{Parity + tests}
  end
  P --> A[Weights file in the app]
  subgraph Dev["On the device"]
    A --> L[Learner runtime<br/>plain TypeScript]
    GR[(pocket-graph)] --> L
    L --> GATE[Plug-in gates + reasons]
    GATE --> SUG[(Suggestions)]
    SUG --> UI[Review list]
    UI --> DEC[(Decisions)]
    DEC --> PERS[Personal layer]
    PERS --> L
  end
```

1. **Data.** A seeded synthetic generator (or a public dataset) produces rows **in the app's own table shapes**.
2. **Derive.** The rows go through **the app's own `GraphPlugin`** and pocket-graph's derive, the same code the
   device runs. A training graph is therefore exactly a device graph. There is no second mapping anywhere.
3. **Features.** `learn/features.ts` (TypeScript) computes node and pair features during conversion and writes them
   next to the graph. The trainer reads them and never recomputes them, so training and device features can't drift.
4. **Labels.** The generator hides some true links, creates known duplicates and corrupts a few edges, and records
   all three as labels.
5. **Train** (Python, PyTorch Geometric) with all heads at once.
6. **Export** a `.pgw` weights file (a JSON header with names and shapes, then float16 numbers) and a `.tflite` twin of
   the dense parts with `litert-torch` (the renamed `ai-edge-torch`). A parity test compares PyTorch, `.pgw` in
   TypeScript, and `.tflite`.
7. **Run on the device**: the `Learner` runtime in plain TypeScript computes node vectors after each rebuild and
   scores candidate pairs.
8. **Adapt on the device**: the person's answers fit a small personal layer (§5).

### Why plain TypeScript at run time

A person's graph has a different number of nodes and edges every time. Message passing over it is a few small
matrix products over neighbor lists, which is simple with typed arrays and awkward in a fixed-shape model file. Plain
TypeScript needs no native module, runs the same in tests (bun) and on both phone platforms, and keeps the package
free of imports. The `.tflite` twin is kept for apps that need a native accelerator; an app can supply its own
`Runner` for it (§3c).

## 3. APIs

### 3a. TrainingKit (outside the app; Python plus one TypeScript CLI)

```bash
# 1. Turn rows into shards with the app's own plug-in (TypeScript, bun):
bunx pocket-graph-learn shards --plugin ./src/field-notes-plugin.ts --rows ./gen-out/ --out ./shards/ --per-shard 10000

# 2. Train, export, check (Python):
pip install pocket-graph-learn
pgl train  --config learn.yaml --shards ./shards/ --out ./runs/r1/
pgl export --run ./runs/r1/ --pgw field-notes-gnn.pgw --tflite field-notes-gnn.tflite
pgl parity --run ./runs/r1/ --pgw field-notes-gnn.pgw --runtime "bun pgl-parity.ts"
pgl eval   --run ./runs/r1/ --shards ./heldout/ --report report.json
```

`learn.yaml` names the heads, the relations each head may score (only relations the app's schema marks
`aiMay: 'suggest'`), the candidate rules, hidden size, thresholds target (e.g. precision 0.9 at the suggest
threshold, set per relation on held-out data), and optional pre-training data.

Python API, for custom work:

```python
import pg_learn as pgl
ds = pgl.Shards("./shards/", schema_rev="fn-3")        # refuses shards from another schema revision
model = pgl.GraphModel(ds.spec, hidden=48, layers=2, bases=4,
                       heads=["link", "same", "odd", "rerank"])
run = pgl.train(model, ds, epochs=20, device="mps")     # "cpu", "cuda" also fine
pgl.calibrate(run, ds.heldout, target_precision=0.9)
pgl.export_pgw(run, "field-notes-gnn.pgw"); pgl.export_tflite(run, "field-notes-gnn.tflite")
```

### 3b. Runtime contracts (TypeScript, `core/learn.ts`, frozen like the other contracts)

```ts
/** One piece of evidence from the person's own graph. The plug-in turns these into plain words. */
export type ReasonPart =
  | { t: 'passage'; passage_id: string; quote: string }   // a passage names both ends
  | { t: 'shared'; via: string; rel: string }              // both link to the same node (a trip, a person)
  | { t: 'time'; a_on: IsoDay; b_on: IsoDay }              // close in time
  | { t: 'name'; a: string; b: string };                   // nearly the same name

export type LearnHead = 'link' | 'same' | 'odd' | 'rerank';

/** What a learner proposes. The core stores it as a Suggestion (origin `ai:<learner id>`). */
export type LearnedSuggestion = {
  what: 'edge' | 'same' | 'odd';
  a_key: string; rel: string | null; b_key: string | null;   // 'odd' may point at one edge or node
  score: number;                                             // calibrated, 0..1
  reasons: ReasonPart[];                                     // at least one, or it is dropped
};

/** The model the app ships, run on the device. */
export interface Learner {
  readonly id: string;                         // 'field-notes-gnn@1.0'; also the Suggestion origin
  readonly heads: readonly LearnHead[];
  load(weights: ArrayBuffer): void;            // the app reads the file; the package never touches files
  /** Node vectors for a scope. After a change only what it reaches is computed (gnn.ts updateEncode), with `tick` between slices of about 5 ms. */
  refresh(scope: string, o?: { tick?: () => Promise<void> }): Promise<{ computed: number; ms: number }>;
  /** Score candidates and return what passes the thresholds and the plug-in's gates. */
  suggest(scope: string, o?: { limit?: number; heads?: LearnHead[] }): Promise<LearnedSuggestion[]>;
  /** Re-order search candidates (ids from the core's fusion search). */
  rerank(scope: string, q: { vector: Float32Array | null; words: string }, ids: string[]): Promise<string[]>;
  /** Refit the personal layer from the scope's decisions (the truth); returns the new state. */
  adapt(scope: string): Promise<PersonalState>;
  /** Forget the personal layer (decisions stay). */
  resetPersonal(scope: string): Promise<void>;
}

export type PersonalState = { scope: string; learner: string; answers: number; byHead: Record<LearnHead, { pos: number; neg: number }> };

/** The app's side: which suggestions may be shown, and in what words. Pure functions. */
export interface LearnPlugin {
  /** Relations each head may score (a subset of the schema's aiMay rels). */
  rels: Partial<Record<LearnHead, readonly string[]>>;
  /** Kinds whose nodes are left out of the model's input entirely (e.g. anything the app marks sensitive). */
  hide(n: GNode): boolean;
  /** Last word on a suggestion: false drops it. Runs after the model, so the model can't get around it. */
  allow(s: LearnedSuggestion, q: GraphQuery): boolean;
  /** The plain question and reason line, from templates (never free model text). */
  words(s: LearnedSuggestion, lang: string): { question: string; why: string[] };
}
```

The core's `Suggestion` type grows to carry `what`, `score` and `reasons`, with `passage_id` and `quote` nullable
(a passage reason fills them). Answers are the existing decisions: `confirm` / `reject` for links, `merge` / `split`
for same-thing, `edge_remove` or `confirm` for oddities. No new decision kinds.

Relations whose schema says `proof: 'required'` are suggested only with a passage reason.

### 3c. Runners

The default runner is the TypeScript one. An app that needs native speed can pass
`createLearner({ runner })` where `runner` implements `forward(block): Promise<Float32Array>` over the `.tflite` twin
(for example through a React Native TFLite module in an adapter package outside the core). Parity tests must pass
for any runner.

### 3d. Storage (in the app's database, through the `Sql` interface)

```sql
CREATE TABLE IF NOT EXISTS pg_learn (       -- the personal layer: a cache, refitted from pg_decisions
  scope TEXT NOT NULL, learner TEXT NOT NULL, head TEXT NOT NULL, rel TEXT NOT NULL DEFAULT '',
  params BLOB NOT NULL, n_pos INTEGER NOT NULL, n_neg INTEGER NOT NULL,
  decisions_seq INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, learner, head, rel));
CREATE TABLE IF NOT EXISTS pg_learn_vec (   -- node vectors, keyed by the node's content hash
  scope TEXT NOT NULL, learner TEXT NOT NULL, node_id TEXT NOT NULL, h TEXT NOT NULL, v BLOB NOT NULL,
  PRIMARY KEY (scope, learner, node_id));
```

`dropScope` removes both. Both are caches: deleting them loses nothing that can't be rebuilt.

## 4. The model (default recipe)

- Two layers of relation-aware GraphSAGE (mean per relation type, weights shared through basis decomposition),
  inductive, hidden 32-64, layer norm and residuals.
- Node features: kind (learned), layer, state, origin type, the node's name vector from the app's `Embedder`
  (projected; one projection per embedder model id; trained with name vectors dropped 30% of the time so it works
  with no embedder), degree per relation family, and time (first, last, span).
- Heads: per-relation diagonal link score plus a pair MLP (co-mention, days apart, shared neighbor, name
  similarity); same-thing MLP over vector difference and product plus string facts; oddity as leave-one-out link
  plausibility; re-rank MLP over question-to-node similarity, fusion score and hops.
- Candidates come from rules (co-mentioned, shared neighbor, close name vectors), so every candidate starts with a
  reason and the work stays small.
- Typical size: 150k-250k numbers, under 1 MB at float16.

## 5. Personal adaptation on the device

- **What changes:** per head and relation, a calibration (scale, shift) and a small logistic layer over the head's
  frozen inputs, pulled hard toward the shipped model. It starts after a minimum number of answers (default 8),
  may lower scores freely, may raise them only up to a cap, and can never pass a plug-in gate.
- **From which answers:** `confirm` (+), `reject` (−), `merge` (same +), `split` (same −), `edge_fix` (old −, new +),
  `edge_remove` of a derived edge (odd +), `confirm` of an oddity (odd −), `not_mine` (− for everything on that
  record). `undo` removes the label.
- **How:** `adapt(scope)` reads the scope's decisions, rebuilds the labels, and refits in well under a second. It
  runs after each decision batch, after an undo, and when a new model version loads.
- **Reset:** `resetPersonal(scope)`.

## 6. Privacy guarantees (stated in the README)

1. No network calls in the runtime (checked in CI, like the core).
2. The runtime reads only the graph it is given and the weights the app passes in. It never opens files.
3. Personal parameters are computed from the person's decisions on the device and stored in the app's own
   (encrypted, if the app encrypts) database. They are never exported by the package.
4. Nodes the plug-in hides are not part of the model's input at all.
5. No telemetry. Any "how often were suggestions right" count is shown to the person on the device only.
6. `dropScope` and `resetPersonal` forget everything the learner kept.

## 7. Training data: what is allowed

- **Synthetic first**: every example in this repo uses the field-notes generator.
- **Public data**: only with a license that allows training a model the app ships. Record each source, its license
  and the filter used in the model card.
- **People's own data**: never by default. An app whose domain and law allow it may train on consented, anonymized
  data on its own servers; that is the app's choice and responsibility, outside this package, and must be stated in
  its model card and privacy notice.

## 8. Repo layout

Inside an app before extraction (pocket-graph's phase 1):

```
src/core/learn.ts        contracts (frozen)
src/learn/               runtime: weights, tensor, features, gnn, heads, candidates, infer, personal, ddl
tools/pocket-graph-learn/                 Python TrainingKit (pyproject.toml, pg_learn/, tests/) + the shards CLI
```

In the public repo:

```
packages/learn/            @pocket-graph/learn (TypeScript runtime, zero deps)
packages/learn-tflite/     optional Runner over a React Native TFLite module (peer dependency)
kits/learn-py/             pip package pocket-graph-learn (TrainingKit)
examples/field-notes/learn/  generator settings, learn.yaml, a trained example model and its model card
```

## 9. Tests every learner must pass

- Parity: PyTorch vs `.pgw` runtime vs `.tflite` (max abs difference under 1e-3 on 1,000 generated graphs).
- Same graph: shards built by the CLI equal the device's derive (graph hashes).
- Incremental equals full: refreshing after a change equals refreshing from nothing.
- Gates: a plug-in that forbids a relation never sees it in `suggest`; hidden nodes never appear in any output.
- Decisions: confirm, reject, undo, reset change the personal layer exactly as §5 says; replaying decisions twice is a
  no-op.
- Budget: `refresh` at 1x and 30x of the field-notes generator, measured in the repo's benchmark.
