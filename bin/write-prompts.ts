/**
 * Writes the starter prompts in prompts/ from the same code the library uses, so the two never drift apart.
 * Run: bun run prompts   (test/prompts-selftest.ts fails when a file is out of date)
 */
import { writeFileSync } from 'node:fs';
import { promptFiles } from './prompt-files';

for (const [name, text] of Object.entries(promptFiles())) writeFileSync(new URL(`../prompts/${name}`, import.meta.url), text);
console.log('Wrote prompts/.');
