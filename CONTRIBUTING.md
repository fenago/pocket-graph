# Contributing

1. **Made-up data only.** No real people, records, names, keys, tokens or database files, in code, tests, docs or issues.
2. **No subject words in the engine.** `src/` knows nothing about health, learning or gardens. Subjects belong in plug-ins and examples. `test/contracts-selftest.ts` checks this.
3. **The engine imports only itself.** No React, no Expo, no network calls.
4. **Every change has a test.** Run `bun run typecheck` and `bun run test` before you open a pull request.
5. **Changed a starter prompt?** Run `bun run prompts`.
