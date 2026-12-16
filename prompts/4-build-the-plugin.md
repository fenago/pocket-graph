# Prompt 4: build the plug-in

Run this in a coding agent, inside this repository, after `bun run new` has written `my-app/`.

````text
Build the PocketGraph plug-in for my app.

Read first: README.md, examples/garden.ts, src/core/plugin.ts, src/derive/types.ts, and my-app/schema.ts, my-app/spec.json, my-app/questions.json.

My app's tables (or JSON) look like this:
<PASTE YOUR TABLES, OR A FEW MADE-UP ROWS OF EACH>

Write my-app/plugin.ts:
- records(): one record for every row, with a one-line text a person would understand, its date, and sensitive: true for anything private.
- thingKey(): the stable identity each row belongs to. Use a standard code when there is one, otherwise a folded name. Return null for events.
- edges(): every link in the schema that the rows support. Get a row's thing with ctx.thingOf(ref), never by rebuilding its key, so a person's merges and splits keep working. Every link with proof "required" quotes the exact words.

Rules:
- My rows stay the source of truth. The graph is always rebuilt from them.
- Never invent a link. If the rows do not say it, leave it out and tell me.
- Do not add a kind or a link that is not in the schema. If one is missing, stop and ask me.
- Made-up data only in tests and examples.

Then write my-app/plugin-selftest.ts with made-up rows. It must check that:
1. the graph builds with the schema check on and nothing refused,
2. building twice changes nothing,
3. at least five of my questions in my-app/questions.json, rewritten for these rows, get the right answer,
4. a merge survives a rebuild, and undo reverses it,
5. a question asked with audience "cloud" never returns a sensitive row.

Run it, fix what fails, and show me the output.
````
