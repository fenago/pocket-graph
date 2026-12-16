# Prompt 5: read documents and answer questions

For a coding agent, after prompt 4.

````text
Add reading and answering to my PocketGraph app.

Read first: README.md, src/ground/, src/core/embed.ts, src/core/plan.ts, src/plan/execute.ts, src/query/sql-query.ts, my-app/plugin.ts.

Reading (documents, photos, speech):
- The model returns facts as JSON, each with the exact quote it came from.
- Check every fact in code before it is saved: the quote is really in the source (findQuote), the names are in the quote (nameIn), the numbers are in the quote (valueIn), and for links, groundLink passes.
- Save a checked fact as one of my app's rows, marked as a suggestion when the schema says an AI may only suggest. Never write to the pg_ tables directly.
- Tell the person what was found, what was left out and why.

Answering:
- Turn the question into typed steps (Plan) and run them with runPlan. Find things by name, follow links, filter by time, and use series() for trends. Do all math in code.
- Add word search over pg_fts, and meaning search over pg_vectors when an embedder is available. Combine the two lists by rank.
- Give the model only the passages and facts that were found, each with an id. It must cite the ids. Remove any sentence whose numbers are not in what it was given (groundedValues).
- When nothing is found, say so plainly.
- Use audience "cloud" whenever a cloud model will see the text, and "device" only for a model on the phone.

Write at least 20 real questions as tests, including ones with no answer, dates, "not" questions and misspellings. Show me the answers word for word, not only a pass count.
````
