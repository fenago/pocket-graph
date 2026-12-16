/** The starter prompts in prompts/ match the code, and each example design compiles. Run: bun test/prompts-selftest.ts */
import { readdirSync, readFileSync } from 'node:fs';
import { promptFiles } from '../bin/prompt-files';
import { compileSpec, parseSpec } from '../src/starter';

let bad = 0;
const ok = (c: boolean, m: string) => {
  if (!c) bad++;
  console.log(`${c ? '✓' : '✗'} ${m}`);
};
const at = (p: string) => new URL(`../${p}`, import.meta.url);
for (const [f, t] of Object.entries(promptFiles())) ok(readFileSync(at(`prompts/${f}`), 'utf8') === t, `prompts/${f} is up to date (else: bun run prompts)`);
for (const f of readdirSync(at('examples/specs'))) {
  const s = compileSpec(parseSpec(readFileSync(at(`examples/specs/${f}`), 'utf8')));
  ok(s.report.sampleViolations.length === 0 && s.questions.length > 0, `examples/specs/${f} compiles, with a clean sample and ${s.questions.length} questions`);
}
process.exit(bad ? 1 : 0);
