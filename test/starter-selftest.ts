/**
 * pocket-graph schema starter: recorded specs compile into working schemas, sample data and test questions.
 * Run: bun test/starter-selftest.ts
 *
 * No model is needed: the three recorded specs (field notes, home repair log, learning app) are compiled and
 * checked.
 */
import { edgeTrueOn, type DerivedGraph, type GNode } from '../src/core';
import { defineSchema } from '../src/schema';
import { checkDerived } from '../src/schema/check';
import {
  compileSpec,
  EXAMPLE_SPECS,
  FIELD_NOTES_SPEC,
  HOME_REPAIR_SPEC,
  INTERVIEW,
  LEARNING_SPEC,
  metaProblems,
  defaultMeta,
  normalizeSpec,
  MetaMergeError,
  META_GROUPS,
  negatedRel,
  parseSpec,
  repairPrompt,
  specPrompt,
  interviewPrompt,
  specProblems,
  startSchema,
  StarterSpecError,
  withStandardMeta,
  SPEC_JSON_SCHEMA,
  type StarterSpec,
  type TestQuestion,
} from '../src/starter';

declare const process: { exit(code: number): never; cwd(): string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { readdirSync, readFileSync } = require('node:fs') as {
  readdirSync: (d: string) => string[];
  readFileSync: (f: string, enc: 'utf8') => string;
};

let pass = 0;
let fail = 0;
const ok = (c: boolean, name: string) => (c ? pass++ : (fail++, console.log('✗', name)));
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** Run one test question against the sample in memory (a reference reading of the GraphQuery contract). */
function answer(g: DerivedGraph, q: TestQuestion): string[] {
  const visible = (x: { sensitive: boolean }) => q.audience === 'device' || !x.sensitive;
  const c = q.call;
  if (c.op === 'nodes') return g.nodes.filter((n) => n.kind === c.kind && visible(n)).map((n) => n.id);
  if (c.op === 'anchors') return q.expect.ids;
  if (c.op === 'path') {
    // Breadth-first over confirmed edges, both ways.
    const prev = new Map<string, string>([[c.from, '']]);
    let front = [c.from];
    for (let h = 0; h < c.maxHops && !prev.has(c.to); h++) {
      const next: string[] = [];
      for (const id of front)
        for (const e of g.edges) {
          if (e.suggested || e.rel.startsWith('not ')) continue;
          const o = e.a === id ? e.b : e.b === id ? e.a : null;
          if (o && !prev.has(o)) {
            prev.set(o, id);
            next.push(o);
          }
        }
      front = next;
    }
    if (!prev.has(c.to)) return [];
    const path: string[] = [];
    for (let x = c.to; x; x = prev.get(x)!) path.unshift(x);
    return path;
  }
  const hits: string[] = [];
  for (const e of g.edges) {
    if (e.rel !== c.rel || !visible(e)) continue;
    if (c.suggested != null && e.suggested !== c.suggested) continue;
    if (c.ended === 'exclude' && e.valid_until != null) continue;
    if (c.asOf && !edgeTrueOn(e, c.asOf)) continue;
    for (const id of c.ids) {
      if ((c.dir === 'out' || c.dir === 'both') && e.a === id) hits.push(e.b);
      if ((c.dir === 'in' || c.dir === 'both') && e.b === id) hits.push(e.a);
    }
  }
  return hits;
}
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

async function main() {
  // ---------- 1. every recorded spec compiles, and its sample and questions hold ----------
  for (const spec of EXAMPLE_SPECS) {
    const app = spec.app;
    const st = compileSpec(spec);
    ok(st.schema.name === app && st.schema.rev.endsWith('+m1'), `${app}: schema named, rev carries the metadata version`);
    ok(!!defineSchema(st.schema), `${app}: defineSchema accepts the merged schema on its own`);
    ok(st.report.warnings.length === 0, `${app}: no warnings (${st.report.warnings.join('; ')})`);

    // Standard metadata on every kind (minus what the spec skips), measure only on measurement kinds.
    for (const k of spec.kinds) {
      const props = st.schema.kinds[k.name].props ?? {};
      const skip = new Set(k.skipMeta ?? []);
      const want = ['certainty', 'polarity', 'status', 'subject', 'recorded_at', 'valid_from', 'valid_until', 'sensitivity', 'audience', 'lang', 'source_ref'];
      if (!skip.has('author')) want.push('author');
      ok(want.every((p) => props[p]), `${app}/${k.name}: standard props present`);
      ok(!!k.measurement === !!props.value && !!k.measurement === !!props.range_low && !!k.measurement === !!props.unit, `${app}/${k.name}: measure props only on measurement kinds`);
      for (const sys of (k.codes ?? []).slice(1)) ok(!!props[`code__${sys}`], `${app}/${k.name}: extra code system ${sys} has a prop`);
      ok(props.certainty?.enum?.join() === 'confirmed,suggested,suspected,possible,ruled_out' && props.status?.enum?.join() === 'active,provisional,resolved,inactive', `${app}/${k.name}: certainty and status lists`);
      for (const p of k.props ?? []) ok(!!props[p.name], `${app}/${k.name}: app prop ${p.name} kept`);
    }
    ok(!!st.schema.rels.supersedes && !!st.schema.rels['corrected by'], `${app}: correction rels added`);
    for (const r of spec.rels.filter((x) => x.negatable)) ok(!!st.schema.rels[negatedRel(r.name)] && !st.schema.rels[negatedRel(r.name)].card, `${app}: "${negatedRel(r.name)}" twin rel, no cardinality`);

    // Sample: passes the schema in throw mode, metadata agrees with core columns, deterministic.
    const g = st.sample;
    let threw = '';
    try {
      checkDerived(st.compiled, g, { onViolation: 'throw' });
    } catch (e) {
      threw = (e as Error).message;
    }
    ok(!threw, `${app}: sample passes the schema${threw ? `: ${threw}` : ''}`);
    ok(st.report.sampleViolations.length === 0 && st.report.metaProblems.length === 0, `${app}: no violations, no metadata problems (${st.report.metaProblems.slice(0, 3).join('; ')})`);
    ok(g.nodes.length >= spec.kinds.length * 2 && g.edges.length >= spec.rels.length, `${app}: sample has nodes of every kind and edges (${g.nodes.length} nodes, ${g.edges.length} edges)`);
    for (const k of spec.kinds) ok(g.nodes.some((n) => n.kind === k.name), `${app}: sample has a ${k.name}`);
    for (const r of spec.rels) ok(g.edges.some((e) => e.rel === r.name), `${app}: sample has a "${r.name}" edge`);
    ok(g.nodes.every((n) => n.props.certainty && n.props.polarity && n.props.status && n.props.lang), `${app}: every node carries its standard metadata`);
    ok(g.nodes.some((n) => n.state === 'past' && n.props.status === 'resolved'), `${app}: sample has history (a resolved node)`);
    ok(g.edges.some((e) => e.rel === 'supersedes'), `${app}: sample has a correction`);
    const proved = new Set(g.proofs.map((p) => p.edge_id));
    for (const e of g.edges) if (st.compiled.rel(e.rel)?.proof === 'required') ok(proved.has(e.id), `${app}: "${e.rel}" edge has its proof`);
    for (const p of g.proofs) ok(g.passages.some((x) => x.id === p.passage_id && x.text.includes(p.quote)), `${app}: proof quote is in its passage`);
    for (const e of g.edges.filter((x) => x.origin.startsWith('ai:'))) ok(e.suggested, `${app}: AI edges stay suggestions`);
    const sens = new Set([...(spec.privacy?.sensitiveKinds ?? []), ...spec.kinds.filter((k) => k.sensitive).map((k) => k.name)]);
    ok(g.nodes.every((n) => n.sensitive === sens.has(n.kind) && (n.props.sensitivity !== 'normal') === n.sensitive), `${app}: sensitive kinds are sensitive, and sensitivity agrees`);
    ok(g.edges.every((e) => e.sensitive === (g.nodes.find((n) => n.id === e.a)!.sensitive || g.nodes.find((n) => n.id === e.b)!.sensitive)), `${app}: edge sensitivity spreads from its ends`);
    for (const k of spec.kinds.filter((x) => x.measurement)) {
      const ms = g.nodes.filter((n) => n.kind === k.name).sort((a, b) => (a.first_on ?? '').localeCompare(b.first_on ?? ''));
      ok(ms.every((n) => typeof n.props.value === 'number' && n.props.unit === k.measurement!.unit), `${app}/${k.name}: measurements have value and unit`);
      ok(ms.some((n) => n.props.range_flag === 'above'), `${app}/${k.name}: one measurement is above its range`);
    }
    const again = compileSpec(clone(spec));
    ok(JSON.stringify(again.sample) === JSON.stringify(st.sample) && JSON.stringify(again.questions) === JSON.stringify(st.questions), `${app}: the same spec gives the same sample and questions`);

    // Questions: real ids, every shape that applies, and the expected answers are right.
    const ids = new Set(g.nodes.map((n) => n.id));
    const qs = st.questions;
    ok(qs.length >= spec.kinds.length + spec.rels.length, `${app}: enough questions (${qs.length})`);
    for (const q of qs) {
      ok(q.expect.ids.every((id) => ids.has(id)), `${app} ${q.id}: expected ids are sample ids`);
      if (q.call.op === 'neighbors') ok(q.call.ids.every((id) => ids.has(id)) && q.expect.ids.length > 0, `${app} ${q.id}: starts at sample ids and expects an answer`);
      if (q.call.op === 'path') ok(ids.has(q.call.from) && ids.has(q.call.to), `${app} ${q.id}: path ends are sample ids`);
      const got = answer(g, q);
      if (q.call.op === 'path') ok(got.length >= 2 && got.length <= q.expect.ids.length && got[0] === q.call.from && got[got.length - 1] === q.call.to, `${app} ${q.id}: a path is found (${q.text})`);
      else if (q.call.op !== 'anchors') ok(sameSet(got, q.expect.ids), `${app} ${q.id}: answer matches (${q.text}) got ${got.length}, want ${q.expect.ids.length}`);
      if (q.expect.count != null) ok(q.expect.count === q.expect.ids.length, `${app} ${q.id}: count = ids`);
    }
    const shapes = new Set(qs.map((q) => q.shape));
    for (const s of ['count', 'neighbors', 'inverse', 'path', 'authored'] as const) ok(shapes.has(s), `${app}: has a ${s} question`);
    if (spec.rels.some((r) => r.negatable)) ok(shapes.has('denied'), `${app}: has a denied question`);
    if (spec.rels.some((r) => r.aiMay === 'suggest')) ok(shapes.has('suggested'), `${app}: has a suggested question`);
    if (spec.rels.some((r) => r.temporal)) ok(shapes.has('as_of'), `${app}: has an as-of question`);
    if (spec.kinds.some((k) => k.measurement)) ok(shapes.has('measure'), `${app}: has a measure question`);
    if (sens.size) ok(qs.some((q) => q.shape === 'private' && q.audience === 'cloud' && answer(g, q).length === 0), `${app}: a cloud question sees no private nodes`);
    for (const q of spec.questions ?? []) ok(qs.some((x) => x.shape === 'authored' && x.text === q.text && x.expect.ids.length > 0), `${app}: authored question tied to sample ids: ${q.text}`);
    ok(st.code.includes('defineSchema(schema)') && st.code.includes(`"name": "${app}"`), `${app}: schema code is emitted`);
  }

  // Specs with no metadata groups chosen still compile; a subset only adds those groups.
  const few = compileSpec({ ...clone(FIELD_NOTES_SPEC), metadata: { groups: ['certainty', 'negation'] } });
  ok(!!few.schema.kinds.plant.props?.certainty && !few.schema.kinds.plant.props?.lang && !few.schema.rels.supersedes, 'a subset of metadata groups adds only those');
  ok(few.report.sampleViolations.length === 0 && few.report.metaProblems.length === 0, 'the subset sample still passes');
  ok(few.schema.rev !== compileSpec(FIELD_NOTES_SPEC).schema.rev, 'a metadata change changes the rev');

  // ---------- 2. bad specs are refused with clear problems ----------
  const bad = (name: string, mutate: (s: StarterSpec) => void, expect: RegExp) => {
    const s = clone(HOME_REPAIR_SPEC);
    mutate(s);
    const probs = specProblems(s).errors;
    let thrown: string[] = [];
    try {
      compileSpec(s);
    } catch (e) {
      thrown = e instanceof StarterSpecError ? e.problems : [`not a StarterSpecError: ${(e as Error).message}`];
    }
    ok(thrown.length > 0 && thrown.some((p) => expect.test(p)) && probs.some((p) => expect.test(p)), `bad spec refused: ${name} (${thrown.join(' | ') || 'not refused'})`);
  };
  bad('rel names an unknown kind', (s) => (s.rels[0].to = ['rooom']), /rels\[0\] "found in": to names unknown kind "rooom" \(known: room/);
  bad('AI may suggest but may not make', (s) => (s.rels[1].madeBy = ['record', 'decision']), /aiMay is "suggest" but madeBy does not include "ai"/);
  bad('a prop reuses a standard metadata name', (s) => s.kinds[1].props!.push({ name: 'certainty', type: 'string' }), /"certainty" is a standard metadata prop/);
  bad('a value prop instead of measurement', (s) => s.kinds[1].props!.push({ name: 'value', type: 'number' }), /set "measurement" on the kind instead/);
  bad('whileCurrent without temporal', (s) => delete s.rels[6].temporal, /whileCurrent needs temporal/);
  bad('a kind named twice', (s) => s.kinds.push(clone(s.kinds[0])), /kind name is used twice/);
  bad('a "not …" rel written by hand', (s) => s.rels.push({ name: 'not fixes', from: ['repair_job'], to: ['problem'], madeBy: ['decision'] }), /set negatable: true/);
  bad('an unknown layer', (s) => (s.kinds[0].layer = 'item' as never), /unknown layer "item"/);
  ok(specProblems({ ...clone(HOME_REPAIR_SPEC), questions: [{ text: 'x?', uses: ['repaired'] }] }).warnings.some((w) => /questions\[0\]: uses "repaired".*left out/.test(w)), 'a question using an unknown name is a warning, not an error');
  bad('measurement low above high', (s) => (s.kinds[6].measurement = { unit: 'USD', low: 9, high: 1 }), /measurement.low is above measurement.high/);
  bad('a closed list on a number', (s) => s.kinds[3].props!.push({ name: 'stars', type: 'number', enum: ['1', '2'] }), /enum needs type "string"/);
  bad('an unknown origin', (s) => (s.rels[0].madeBy = ['robot' as never]), /unknown origin "robot"/);
  bad('a standard correction rel redefined', (s) => s.rels.push({ name: 'supersedes', from: '*', to: '*', madeBy: ['decision'] }), /standard correction rel/);
  bad('symmetric with different ends', (s) => (s.rels[0].symmetric = true), /symmetric needs the same kinds/);
  bad('an unknown metadata group', (s) => (s.metadata = { groups: ['mood' as never] }), /unknown group "mood"/);
  bad('a bad app name', (s) => (s.app = 'Home Repair'), /kebab-case/);
  ok(specProblems(null).errors[0] === 'the spec must be a JSON object', 'a non-object spec is refused');
  ok(specProblems({ ...clone(FIELD_NOTES_SPEC), rels: [{ ...FIELD_NOTES_SPEC.rels[2], name: 'walked near', madeBy: ['record', 'ai'] }] }).warnings.some((w) => /never offer it/.test(w)), 'ai in madeBy without aiMay is a warning');

  // Standard metadata helpers.
  let clash = '';
  try {
    withStandardMeta({ name: 'x', rev: '1', kinds: { a: { layer: 'thing', props: { lang: { type: 'string' } } } }, rels: {} });
  } catch (e) {
    clash = e instanceof MetaMergeError ? e.problems.join() : 'wrong error';
  }
  ok(/prop "lang" is a standard metadata prop/.test(clash), 'withStandardMeta refuses a clashing prop');
  const n0 = compileSpec(FIELD_NOTES_SPEC).sample.nodes[0];
  const mis = (patch: Partial<GNode>, props: Record<string, string | number | boolean | null>) => metaProblems({ ...n0, ...patch, props: { ...n0.props, ...props } });
  ok(mis({ suggested: true }, { certainty: 'confirmed' }).length === 1, 'metaProblems: confirmed but suggested');
  ok(mis({ ended: '2025-01-01' }, { status: 'active' }).length >= 1, 'metaProblems: active but ended');
  ok(mis({}, { subject: 'related', subject_ref: null }).length === 1, 'metaProblems: related without a ref');
  ok(mis({ sensitive: !n0.sensitive }, {}).length === 1, 'metaProblems: sensitivity disagrees with sensitive');
  ok(mis({}, { lang: 'English' }).length === 1, 'metaProblems: lang must be BCP 47');
  ok(META_GROUPS.length === 12, 'twelve metadata groups');
  // A suspected item (a working guess the source has not checked) is never active.
  const allProps = compileSpec(FIELD_NOTES_SPEC).schema.kinds.plant.props!;
  const sus = defaultMeta({ props: allProps, verification: 'suspected' });
  ok(sus.certainty === 'suspected' && sus.status === 'provisional', 'defaultMeta: suspected → certainty suspected, status provisional');
  ok(defaultMeta({ props: allProps, verification: 'unverified' }).status === 'provisional' && defaultMeta({ props: allProps, verification: 'refuted' }).certainty === 'ruled_out', 'defaultMeta: unverified provisional, refuted ruled out');
  ok(defaultMeta({ props: allProps }).status === 'active' && defaultMeta({ props: allProps, verification: 'verified' }).certainty === 'confirmed', 'defaultMeta: verified stays active and confirmed');
  ok(mis({}, { certainty: 'suspected', status: 'active' }).some((x) => /cannot be active/.test(x)), 'metaProblems: suspected but active');
  ok(mis({}, { certainty: 'suspected', status: 'provisional' }).length === 0, 'metaProblems: suspected and provisional is fine');
  ok(compileSpec(FIELD_NOTES_SPEC).schema.kinds.plant.props!.certainty.enum!.includes('suspected'), 'certainty list has suspected');

  // ---------- 3. prompts and parsing ----------
  ok(parseSpec('Here you go:\n```json\n' + JSON.stringify(LEARNING_SPEC) + '\n```\nDone.').app === 'learning-voyage', 'parseSpec reads a fenced answer');
  let pe = '';
  try {
    parseSpec('{"app": "x", kinds: }');
  } catch (e) {
    pe = (e as StarterSpecError).problems?.[0] ?? '';
  }
  ok(/does not parse/.test(pe), 'parseSpec explains bad JSON');
  const sp = specPrompt({ description: 'A log of bread bakes.', answers: { what: 'bakes and starters' } });
  ok(sp.includes('bread bakes') && sp.includes('"field-notes"') && sp.includes('aiMay') && sp.includes('- what: bakes and starters') && !sp.includes('$schema'), 'specPrompt holds the description, answers, rules and example');
  ok(specPrompt({ description: 'x', jsonSchema: true }).includes('$schema'), 'specPrompt can include the JSON Schema');
  const ip = interviewPrompt('A log of bread bakes.');
  ok(INTERVIEW.every((q) => ip.includes(`- ${q.id}:`)) && INTERVIEW.length >= 10, 'interviewPrompt asks every question');
  ok(repairPrompt({ previous: '{}', problems: ['kinds: must be a non-empty list'] }).includes('- kinds: must be a non-empty list'), 'repairPrompt lists the problems');
  ok(SPEC_JSON_SCHEMA.required.join() === 'app,kinds,rels', 'JSON Schema requires app, kinds, rels');

  // normalizeSpec fixes only one-reading slips, and says so.
  const drift = { ...clone(HOME_REPAIR_SPEC), kinds: clone(HOME_REPAIR_SPEC.kinds), questions: ['Who fixed the sink?' as never, { text: 'What did it cost?', uses: ['cost_of'] }] };
  (drift.kinds[1].props![0] as { type: string }).type = 'date';
  delete (drift.kinds[3].props![0] as { type?: string }).type;
  drift.rels[4].name = 'cost_of';
  const nz = normalizeSpec(drift);
  ok(nz.fixes.length === 4 && nz.spec.questions![1].uses![0] === 'cost of' && specProblems(nz.spec).errors.length === 0, `normalizeSpec fixes type alias, missing type, rel underscores, bare question (${nz.fixes.join('; ')})`);
  ok(nz.spec.kinds[1].props![0].type === 'day' && nz.spec.rels[4].name === 'cost of' && nz.spec.questions![0].text === 'Who fixed the sink?', 'normalizeSpec results');
  const amb = clone(HOME_REPAIR_SPEC);
  amb.rels[0].to = ['tutor'];
  ok(normalizeSpec(amb).fixes.length === 0 && specProblems(normalizeSpec(amb).spec).errors.length === 1, 'normalizeSpec leaves an unknown kind for specProblems');

  // startSchema with a scripted model: a bad first answer is repaired.
  const answers = ['{"answers": {"what": "home repairs"}}', JSON.stringify({ ...HOME_REPAIR_SPEC, rels: [{ ...HOME_REPAIR_SPEC.rels[0], to: ['rooom'] }] }), '```json\n' + JSON.stringify(HOME_REPAIR_SPEC) + '\n```'];
  const prompts: string[] = [];
  const run = await startSchema({ description: 'Home repairs.', ask: async (p) => (prompts.push(p), answers.shift() ?? '') });
  ok(run.tries === 2 && run.answers.what === 'home repairs' && run.starter.schema.name === 'home-repair-log', 'startSchema: interview, bad spec, repair, compile');
  ok(prompts[2].includes('unknown kind "rooom"'), 'startSchema sends the problems back');
  let gaveUp = '';
  try {
    await startSchema({ description: 'x', answers: {}, ask: async () => 'no json here', repairs: 1 });
  } catch (e) {
    gaveUp = (e as Error).message;
  }
  ok(/no valid spec after 2 tries/.test(gaveUp), 'startSchema gives up with the last problems');

  // ---------- 4. boundary ----------
  const DOMAIN =
    /\b(patients?|diagnos\w*|medic\w*|medicines?|prescri\w*|pharmac\w*|doses?|loinc|rxnorm|npi|icd|snomed|fhir|hipaa|clinics?|doctors?|physicians?|hospitals?|insulin|metformin|a1c|glucose|cholesterol|blood|hiv|pregnan\w*|symptoms?|allerg\w*|vaccines?|diabet\w*|health)\b/i;
  const root = `${process.cwd()}/src`;
  const files = [...readdirSync(`${root}/starter`).map((f) => `${root}/starter/${f}`)];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    const w = src.match(DOMAIN);
    ok(!w, `${f.slice(root.length + 1)}: no app-domain words (found '${w?.[0]}')`);
    ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket/.test(src), `${f.slice(root.length + 1)}: no network`);
  }

  console.log(`${pass} passed, ${fail} failed`);

  if (fail) process.exit(1);
  console.log('✓ pocket-graph schema starter holds');
}

void main();
