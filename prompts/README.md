# Starter prompts

Seven prompts that take you from an idea to a working PocketGraph app. Use any AI model for 1 to 3. Use a coding agent (Claude Code, Codex, Cursor) inside this repository for 4 to 7.

| # | Prompt | You get |
|---|---|---|
| 1 | [Interview](1-interview.md) | Answers to the 12 questions that shape a graph |
| 2 | [Graph design](2-spec.md) | Every vertex, edge, field, piece of metadata and test question, as JSON |
| 3 | [Repair](3-repair.md) | A fixed design, when the checker refuses one |
| 4 | [Build the plug-in](4-build-the-plugin.md) | Your app's rows turned into the graph, with tests |
| 5 | [Read documents and answer questions](5-read-and-answer.md) | Gemma 4 pulling facts out of text, and answers that cite them |
| 6 | [Find or make training data](6-find-training-data.md) | A list of data sources with licenses, and a plan for the gaps |
| 7 | [Plan the graph neural network](7-plan-the-gnn.md) | What to predict, the plain rule each prediction must beat, and how to train |

**Faster:** `bun run new "what my app does" --model gemma4:e4b` runs 1 to 3 for you with a model on your own computer.

Prompts 1 to 3 are written by the library itself (`bun run prompts`), so they always match the checker.
