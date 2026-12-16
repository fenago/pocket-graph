/**
 * From plain words to a working graph design.
 *
 *   bun run new "An app that ..."                                  prints the prompt to paste into any model
 *   bun run new "An app that ..." --model gemma4:e4b               asks a model on this computer (Ollama by default)
 *   bun run new --spec my-spec.json                                uses a design you already have
 *
 *   --out DIR    where to write (default: my-app)
 *   --url URL    an OpenAI-compatible server (default http://127.0.0.1:11434/v1). A key, if it needs one, is read
 *                from POCKET_GRAPH_API_KEY, never from the command line.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileSpec, normalizeSpec, parseSpec, specPrompt, startSchema, StarterSpecError, type Starter } from '../src/starter';

const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith('--')) stop(`--${n} needs a value.`);
  args.splice(i, 2);
  return v;
};
function stop(msg: string): never {
  console.error(msg);
  process.exit(1);
}

const specFile = opt('spec');
const model = opt('model');
const url = (opt('url') ?? 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
const out = opt('out') ?? 'my-app';
const description = args.join(' ').trim();

async function ask(prompt: string): Promise<string> {
  const k = process.env.POCKET_GRAPH_API_KEY;
  const r = await fetch(`${url}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(k ? { authorization: `Bearer ${k}` } : {}) },
    body: JSON.stringify({ model, temperature: 0, messages: [{ role: 'user', content: prompt }] }),
  }).catch(() => stop(`Nothing answered at ${url}. Is the model server running?`));
  if (!r.ok) stop(`The model server answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return ((await r.json()) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content ?? '';
}

async function design(): Promise<Starter> {
  if (specFile) {
    if (!existsSync(specFile)) stop(`No file at ${specFile}.`);
    const { spec, fixes } = normalizeSpec(parseSpec(readFileSync(specFile, 'utf8')));
    for (const f of fixes) console.log(`fixed: ${f}`);
    return compileSpec(spec);
  }
  if (!description) stop('Describe your app in quotes, or pass --spec FILE. See prompts/README.md.');
  if (!model) {
    console.log(specPrompt({ description }));
    console.error('\nPaste the text above into any AI model, save its JSON answer as my-spec.json, then run:\n  bun run new --spec my-spec.json');
    process.exit(0);
  }
  console.log(`Asking ${model}. This can take a few minutes on a laptop.`);
  return (await startSchema({ description, ask })).starter;
}

try {
  const s = await design();
  if (existsSync(join(out, 'schema.ts'))) stop(`${out}/ already has a design. Choose another folder with --out.`);
  mkdirSync(out, { recursive: true });
  const write = (f: string, t: string) => writeFileSync(join(out, f), t);
  write('schema.ts', s.code);
  write('spec.json', `${JSON.stringify(s.spec, null, 2)}\n`);
  write('sample.json', `${JSON.stringify(s.sample, null, 2)}\n`);
  write('questions.json', `${JSON.stringify(s.questions, null, 2)}\n`);
  for (const w of s.report.warnings) console.log(`note: ${w}`);
  console.log(`\n${s.spec.app}: ${s.spec.kinds.length} kinds of things, ${s.spec.rels.length} kinds of links, ${s.questions.length} test questions.
Wrote ${out}/
  schema.ts        your schema, ready to import
  spec.json        the design (edit it and run this again with --spec)
  sample.json      a small made-up graph that passes the schema
  questions.json   test questions, each with its query and the right answer
Next: prompts/4-build-the-plugin.md`);
} catch (e) {
  if (!(e instanceof StarterSpecError)) throw e;
  stop(`The design has problems:\n${e.problems.map((p) => `  - ${p}`).join('\n')}\nPaste them into prompts/3-repair.md.`);
}
