# Design

How PocketGraph is put together, and why. The section numbers match the `§` references in the code.

| § | Part | Code |
|---|---|---|
| 1 | **Layers.** `record` (one of your app's rows), `source` (a long text), `thing` (the lasting thing that rows are about), `group`. Rows become records, records are matched to things by a stable key, then links are made. | `src/core/model.ts`, `src/derive/` |
| 2 | **Queries.** Neighbors, paths, patterns of up to 4 hops, "what was true on this day", number series, proof. Every call needs a scope and an audience. | `src/core/query.ts`, `src/query/` |
| 3 | **Schema.** Allowed kinds, links, cardinality, who may make a link, whether proof is needed. A bad item is refused (`throw`) or set aside (`quarantine`). | `src/schema/` |
| 4 | **Decisions.** Merge, split, rename, not mine, add, remove, fix, confirm, reject. Saved by stable key and applied inside every rebuild. Each one can be undone. | `src/decisions/` |
| 5 | **History.** Runs, a change log, "why is this here?", undo of a whole run. | `src/history/` |
| 6 | **Answers.** Typed plans for questions with several parts (6a), group summaries with a value check (6b), links read from text and checked against their quote (6c). | `src/plan/`, `src/groups/`, `src/ground/` |
| 7 | **Boundary.** The engine imports only itself, never opens a database, and makes no network calls. Adapters and your plug-in sit outside. | `test/contracts-selftest.ts` |

## The rules everything follows

1. **Your rows are the truth; the graph is worked out from them.** Delete the graph and it can be rebuilt. Only decisions, history, vectors and what the model learned are kept.
2. **If your rows can hold a fix, change the row.** Otherwise it is a decision.
3. **Every link knows where it came from.** An AI's link waits for the person to confirm it.
4. **Privacy fails closed.** `audience: 'cloud'` drops private rows in the query itself. There is no default.
5. **Math is done in code,** never by the language model.

## Tables

Everything is in `pg_*` tables inside your own SQLite file: `pg_nodes`, `pg_names`, `pg_edges`, `pg_proof`, `pg_passages`, `pg_mentions`, `pg_fts` (word search), `pg_vectors`, `pg_decisions`, `pg_changes`, `pg_runs`, `pg_quarantine`, `pg_meta`, plus `pg_groups` and `pg_group_text`. The full layout is in `src/store/ddl.ts`.

The longer original design, with the health examples it was first written for, is in [Super Health](https://github.com/fenago/superhealth/blob/0df606d6717bd65b393221532be8b6115b1c9f0b/docs/architecture/graph-db-v3.md).
