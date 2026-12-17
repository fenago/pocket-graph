# PocketGraph

**A graph database that lives on the phone.** It turns an app's own records into a graph of things and the links between them, keeps the proof behind every link, and answers questions about it, offline, inside one SQLite file.

![PocketGraph architecture: data is read by Gemma 4 or comes in already structured, becomes facts in PocketGraph, and is stored in SQLite on the device. Gemma 4 answers questions from the graph. A graph neural network is trained once, off the device, on made-up data.](docs/images/architecture.svg)

- **On the phone:** your data becomes facts in the graph. Questions are answered from the graph, with the source shown.
- **Off the phone, once:** you train a small graph neural network on made-up data and ship it inside the app as a file. The person's own data is never used for that training.

PocketGraph is the green box. It has no dependencies and makes no network calls. You bring the language model and the database file.

## Start in 5 minutes

You need [Git](https://git-scm.com) and [Bun](https://bun.sh) (`curl -fsSL https://bun.sh/install | bash`).

```bash
git clone https://github.com/fenago/pocket-graph.git
cd pocket-graph
bun install
bun run example
```

You should see a small garden log become a graph, answer four questions, and keep a correction through a rebuild:

```text
Built 13 points and 11 links.

What grows in the North Bed?    Ashbell, Fernwort
What grew there in June 2024?   Fernwort
How is its moisture changing?   38% to 27% over 3 readings
How do we know?                 "grows in North Bed"

Plants before the fix: Ash bell, Ashbell, Fernwort
After "same plant":    Ashbell, Fernwort
After a rebuild:       Ashbell, Fernwort
After undo:            Ash bell, Ashbell, Fernwort
```

Read how it works in [garden-plugin.ts](examples/garden-plugin.ts) (what the rows mean) and [garden.ts](examples/garden.ts) (asking and correcting). Run every test with `bun run test`.

### See it on a phone

<img src="docs/images/example-app.png" width="260" align="right" alt="The example app: a garden as a ball of linked dots, with the tapped plant's links and the words that prove them.">

```bash
cd examples/expo-app
npm install
npx expo start
```

Press `i` for the iOS simulator or `a` for Android. Turn the graph with a finger, tap a dot to see its links and their proof, and merge two spellings of one plant.

<br clear="right">

## Make one for your own app

### 1. Describe your app and get a graph design

You don't have to know graph databases. Describe the app in plain words, and the starter prompts give you every kind of thing (vertex), every kind of link (edge), their fields, the metadata, sample data and test questions.

**With a model on your computer** (this uses [Ollama](https://ollama.com); any OpenAI-compatible server works with `--url`):

```bash
bun run new "An app where a walker keeps notes on plants, where they grow, and who came along" --model gemma4:e4b
```

**With any chat model, by copy and paste:**

```bash
bun run new "An app where a walker keeps notes on plants, where they grow, and who came along"
```

That prints a prompt. Paste it into the model, save its JSON reply as `my-spec.json`, then:

```bash
bun run new --spec my-spec.json
```

**To see it work first,** use a design that ships with the project:

```bash
bun run new --spec examples/specs/field-notes.json
```

Each way writes `my-app/` with `schema.ts`, `spec.json`, `sample.json` and `questions.json`.

### 2. Use the starter prompts

| # | Prompt | You get |
|---|---|---|
| 1 | [Interview](prompts/1-interview.md) | Answers to the 12 questions that shape a graph |
| 2 | [Graph design](prompts/2-spec.md) | Every vertex, edge, field, piece of metadata and test question |
| 3 | [Repair](prompts/3-repair.md) | A fixed design, when the checker refuses one |
| 4 | [Build the plug-in](prompts/4-build-the-plugin.md) | Your app's rows turned into the graph, with tests |
| 5 | [Read documents and answer questions](prompts/5-read-and-answer.md) | Facts pulled from text, and answers that cite them |
| 6 | [Find or make training data](prompts/6-find-training-data.md) | Data sources with their licenses, and a plan for the gaps |
| 7 | [Plan the graph neural network](prompts/7-plan-the-gnn.md) | What to predict, and the plain rule each prediction must beat |

### 3. Write the plug-in

The plug-in is the only part you write. It says what your rows mean. Prompt 4 has a coding agent write it for you, or start from a copy of [garden-plugin.ts](examples/garden-plugin.ts):

| You write | It answers |
|---|---|
| `schema` | Which things exist, and which links are allowed? |
| `records(rows)` | What is each row, in one line? |
| `thingKey(record)` | Which lasting thing is this row about? |
| `edges(ctx)` | What is linked to what, and which words prove it? |

### 4. Put it in an Expo app

```bash
npx expo install expo-sqlite
npm install github:fenago/pocket-graph
```

```ts
import * as SQLite from 'expo-sqlite';
import { createGraphQuery, defineSchema, graphStore, syncGraph } from 'pocket-graph';
import { expoSql } from 'pocket-graph/adapters/expo-sqlite';
import { plugin, schema } from './my-app/plugin';

const db = await SQLite.openDatabaseAsync('app.db');
const sql = expoSql(db);

// After your rows change. Only what changed is written.
await syncGraph(graphStore(sql), plugin, rows, 'me', { schema: defineSchema(schema) });

const graph = createGraphQuery(sql);
const beds = await graph.nodes({ kind: 'bed', layer: 'thing' }, { scope: 'me', audience: 'device' });
```

To encrypt the file, turn on SQLCipher in the expo-sqlite config plugin and set the key before PocketGraph touches the database. For another SQLite library, implement the four methods in [src/core/sql.ts](src/core/sql.ts).

## What it does

| | |
|---|---|
| **Things, not just rows** | Two entries for the same plant become one thing, with every name it goes by. |
| **Links with proof** | Each link knows which row, rule, reader, person or AI made it, and the exact words behind it. |
| **Time** | "What was true last June?" Links start and end, and nothing old is overwritten. |
| **Corrections that stick** | Merge, split, rename, "not mine", add, remove, fix, confirm, reject. They survive every rebuild, and each can be undone. |
| **A checked schema** | A wrong link is refused before it is saved. An AI can be limited to suggestions, or kept out. |
| **Questions** | Neighbors, cheapest path, patterns up to 4 hops, trends over time, and plans for questions with several parts. |
| **Search tables** | Word search (FTS5) and meaning vectors are stored beside the graph. Bring any embedder, such as EmbeddingGemma 2. |
| **AI kept honest** | Checks in code that a quote is in the source, a name is in the quote, and every number in a summary was in its input. |
| **Summaries** | Groups (a year, a place) with a written summary that refreshes only when its members change. |
| **Privacy built in** | Every question says who will read the answer. `cloud` drops private rows inside the query. |
| **History** | "Why is this here?", a change log, and undo for a whole import. |
| **3D screens** | Ready-made React Native views you turn with a finger: web, layers and groups. |
| **Graph neural network** | A small model (under 0.5 MB in our first app) that suggests and ranks on the phone in plain TypeScript. It learns from the person's yes and no without sending anything anywhere. |

**Speed:** with 6,090 points on a Mac, 95% of calls took under 1 ms for neighbors and under 4 ms for a 2-hop pattern (`PG_BENCH=1 bun test/query-selftest.ts`). Phones are slower, so measure on yours.

## Train the graph neural network

Do this after the graph works. Start with the plain rules; a model is worth adding only if it beats them.

**Try the trainer.** It makes its own data, trains in about a minute on a laptop, and checks that the phone gives the same answers:

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r training/requirements.txt
bun training/make-data.ts && python training/train.py && bun training/check.ts
```

Then change [one file](training/example.ts) to make it yours. The guides:

1. **[Trainer](training/README.md):** the three steps, and how to load the model in an app.
2. **[Playbook](docs/playbook.md):** the whole process, from choosing what to predict to tuning after launch, with the mistakes we made.
3. **[Find data](docs/sources.md):** sources, licenses and generators, with [prompt 6](prompts/6-find-training-data.md).
4. **[Rent a GPU](docs/training-on-lambda.md):** step by step on Lambda, with prices and how to shut it down.
5. **[The model](docs/learn.md):** inputs, file format, and how it runs on the phone.

Our first real model had 14 predictions and learned from a million made-up people for about $14 of GPU time. Its [larger trainer](https://github.com/fenago/superhealth/tree/0df606d6717bd65b393221532be8b6115b1c9f0b/training/health-gnn/train) is public too.

## Find your way around

| Folder | What is in it |
|---|---|
| [`src/`](src) | The engine: `core` (types), `schema`, `derive`, `store`, `query`, `decisions`, `history`, `plan`, `groups`, `ground`, `learn`, `starter` |
| [`adapters/`](adapters) | expo-sqlite for phones, bun:sqlite for tests |
| [`views/`](views) | The 3D screens for React Native |
| [`training/`](training) | The graph neural network trainer |
| [`prompts/`](prompts) | The seven starter prompts |
| [`examples/`](examples) | The garden log, an Expo app, and three finished designs: field notes, home repairs, learning |
| [`docs/`](docs) | [Design](docs/design.md), [answering questions](docs/answering.md), [query recipes](docs/recipes.md), [a graph from free text](docs/free-text.md), [schema starter](docs/schema-starter.md), [playbook](docs/playbook.md), [a learning app, worked through](docs/learning-voyage.md), [3D views](docs/views.md) |
| [`test/`](test) | Every test, on made-up data |

## What it isn't

- **Not a server graph database.** It holds one person's graph, or a few, on their own device.
- **Not a query language.** You call typed functions.
- **Not a sync service.** Nothing leaves the device unless your app sends it.
- **Not a finished chat.** It finds and checks the facts. Your app runs the language model; [prompt 5](prompts/5-read-and-answer.md) builds that part.

## Status

Version 0.1, December 2026. The engine runs in [Super Health](https://github.com/fenago/superhealth), a health app in testing on iPhone. The Expo example was checked on the iOS simulator; Android has not been tested yet. Names and tables may still change before 1.0. It isn't on npm yet, so install it from GitHub.

## Contributing and license

Read [CONTRIBUTING.md](CONTRIBUTING.md) first: made-up data only, and no subject words in the engine. Report security problems [privately](SECURITY.md).

[Apache-2.0](LICENSE).
