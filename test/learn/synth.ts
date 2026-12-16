/**
 * A made-up, phone-sized graph for the learn tests: records, things, a person, visits, doctors, and passages naming
 * two records. No real data. Copied from the source, words included (see learn-selftest.ts).
 */
import type { LearnGraph, LEdge, LNode } from '../../src/learn/features';

/** The same graph after one record is added (linked to the person and to its thing): the everyday change. */
export function withOneRecord(g: LearnGraph): LearnGraph {
  const like = g.nodes.find((n, i) => i > g.nodes.length / 4 && n.layer === 'record' && g.edges.some((e) => e.a === n.id && e.rel === 'is'));
  const person = g.nodes.find((n) => n.kind === 'person');
  if (!like || !person) return g;
  const is = g.edges.find((e) => e.a === like.id && e.rel === 'is')!;
  return {
    ...g,
    nodes: [...g.nodes, { ...like, id: 'added', key: 'added:1', h: 'added' }],
    edges: [...g.edges, { ...is, id: 'added:is', a: 'added' }, { id: 'added:me', a: person.id, rel: 'mentions', b: 'added', origin: 'rule:x', sensitive: false }],
  };
}

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const day = (base: number, plus: number) => new Date(Date.UTC(2024, 0, 1) + (base + plus) * 86_400_000).toISOString().slice(0, 10);

/** A synthetic phone-shaped graph of about `nodes` nodes. */
export function syntheticGraph(o: { nodes?: number; seed?: number; scope?: string } = {}): LearnGraph {
  const r = rng(o.seed ?? 7);
  const want = o.nodes ?? 60;
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const nodes: LNode[] = [];
  const edges: LEdge[] = [];
  const passages: LearnGraph['passages'] = [];
  const mentions: LearnGraph['mentions'] = [];
  const node = (layer: string, kind: string, name: string, extra: Partial<LNode> = {}): LNode => {
    const n: LNode = { id: `${layer[0]}:${kind}:${nodes.length}`, layer, kind, key: `${kind}:${nodes.length}`, name, code_system: null, code: null, first_on: null, last_on: null, ended: null, sensitive: false, suggested: false, props: null, h: `h${nodes.length}`, ...extra };
    nodes.push(n);
    return n;
  };
  const edge = (a: LNode, rel: string, b: LNode, origin = 'record:x') => edges.push({ id: `e${edges.length}`, a: a.id, rel, b: b.id, origin, sensitive: false, h: `eh${edges.length}` });
  const person = node('thing', 'person', 'Me');
  const things: Record<string, LNode[]> = {};
  const NAMES: Record<string, string[]> = {
    condition: ['High blood pressure', 'Type 2 diabetes', 'Asthma', 'Back pain', 'Migraine'],
    symptom: ['Headache', 'Cough', 'Dizziness', 'Tiredness'],
    medicine: ['Lisinopril', 'Metformin', 'Albuterol', 'Ibuprofen', 'Atorvastatin'],
    doctor: ['Dr. Anita Patel', 'Dr. A. Patel', 'Dr. Ruiz', 'Dr. Chen'],
    lab_test: ['Hemoglobin A1c', 'Cholesterol in LDL', 'TSH'],
    pharmacy: ['Corner Pharmacy'],
  };
  for (const [k, ns] of Object.entries(NAMES)) things[k] = ns.map((nm) => node('thing', k, nm, { first_on: day(0, Math.floor(r() * 600)) }));
  const LOINC: Record<string, string> = { 'Hemoglobin A1c': '4548-4', 'Cholesterol in LDL': '18262-6', TSH: '3016-3' };
  for (const t of things.lab_test) Object.assign(t, { code_system: 'loinc', code: LOINC[t.name ?? ''] });
  edge(node('thing', 'coverage', 'Blue Cross PPO'), 'mentions', person);
  // blood pressure above goal lately (helped_reach_goal), from the vitals the phone saves
  for (let k = 0; k < 4; k++) {
    const v = node('record', 'vital', `Systolic blood pressure: ${150 - k} mm[Hg]`, { first_on: day(0, 600 + k * 20) });
    edge(person, 'mentions', v, 'rule:x');
    edge(person, 'mentions', node('record', 'vital', `Diastolic blood pressure: ${92 - k} mm[Hg]`, { first_on: day(0, 600 + k * 20) }), 'rule:x');
  }
  const kinds = ['medicine', 'condition', 'symptom', 'visit', 'lab_result', 'doctor'];
  let seq = 0;
  while (nodes.length < want) {
    const k = pick(kinds);
    const first = Math.floor(r() * 700);
    if (k === 'visit') {
      const v = node('record', 'visit', `Visit ${seq++}`, { first_on: day(0, first) });
      edge(v, 'with', pick(things.doctor));
      // a visit note naming a medicine and a condition: a passage (the person-level reason)
      const med = pick(things.medicine);
      const cond = pick(things.condition);
      const p = { id: `p${passages.length}`, source_id: v.id, sensitive: false, text: `Start ${med.name} for ${cond.name}.`, on_date: day(0, first) };
      passages.push(p);
      mentions.push({ node_id: med.id, passage_id: p.id }, { node_id: cond.id, passage_id: p.id });
      continue;
    }
    if (k === 'doctor') continue;
    const kind = k === 'lab_result' ? 'lab_result' : k;
    const thing = kind === 'lab_result' ? pick(things.lab_test) : pick(things[kind]);
    const rec = node('record', kind, thing.name, { first_on: day(0, first), last_on: day(0, first + Math.floor(r() * 90)), code: r() < 0.3 ? `c${Math.floor(r() * 5)}` : null, code_system: 'x', ended: kind !== 'lab_result' && r() < 0.2 ? day(0, first + 100) : null, props: kind === 'lab_result' ? { value: thing.name === 'Hemoglobin A1c' ? 6 + r() * 2 : 90 + r() * 60, unit: thing.name === 'Hemoglobin A1c' ? '%' : 'mg/dL' } : null });
    edge(rec, 'is', thing, 'rule:is');
    edge(person, 'mentions', rec, 'rule:x');
    if (kind === 'medicine' && r() < 0.5) edge(rec, 'prescribed by', pick(things.doctor));
    if (kind === 'medicine' && r() < 0.3) edge(rec, 'for', pick(nodes.filter((n) => n.layer === 'record' && n.kind === 'condition')) ?? thing, 'record:medications');
  }
  return { nodes, edges: edges.filter((e) => e.a !== e.b), passages, mentions };
}
