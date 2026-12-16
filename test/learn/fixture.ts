/**
 * Tiny synthetic .pgw files and graphs for the learn runtime's tests and bench (no training, no real data).
 *
 *   makeModel({ d, bases, layers, seed, heads })  → .pgw bytes with random weights in the trainer's tensor layout
 *   makeGraph({ nodes, seed })                   → a LearnGraph shaped like a phone graph (records, things, a person,
 *                                                   visits, doctors, passages naming two records)
 *
 * The vocabulary is the one the source's trainer exports use; to the runtime it is only data.
 */
import type { HeadSpec, PgwHeader } from '../../src/learn/types';
import { writePgw } from '../../src/learn/weights';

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

export const KINDS = ['person', 'condition', 'symptom', 'family_history', 'medicine', 'supplement', 'doctor', 'visit', 'lab_result', 'lab_test', 'pharmacy', 'seller', 'fact', 'order'];
export const RELS = ['is', 'came from', 'mentions', 'prescribed by', 'from visit', 'with', 'filled at', 'for', 'visit for', 'test for', 'ordered', 'switched to', 'side effect of'];
export const FAMILIES: Record<string, number> = { is: 0, 'came from': 1, 'from visit': 1, for: 2, 'visit for': 2, 'test for': 2, 'side effect of': 2, 'prescribed by': 3, with: 3, 'filled at': 3, ordered: 3, mentions: 4 };
export const LINK_RELS = ['for', 'visit for', 'test for'];
export const FEAT_NAMES = ['layer:record', 'layer:thing', 'layer:source', 'layer:other', 'state:current', 'state:past', 'state:mentioned', 'origin:record', 'origin:rule', 'origin:other', 'suggested', 'has_code', ...Array.from({ length: 8 }, (_, i) => `deg:${i}`), 't:first', 't:last', 't:span', 't:ended'];
export const VEC_DIM = 8;

export type FixtureOpts = { d?: number; bases?: number; layers?: number; seed?: number; heads?: HeadSpec[]; thresholds?: PgwHeader['thresholds']; rerank?: boolean; scale?: number; v2?: { code_hash?: boolean; edge_time?: boolean } };

/** v2 inputs (gnn-build-50.md "v2 inputs"): answer rels and the none facts, always on in a v2 file. */
export const NEG = ['rejected_same', 'rejected_link'];
export const CODE_SYSTEMS = ['rxnorm', 'loinc', 'snomed', 'icd10', 'cvx', 'npi'];
export const NONE_FEATS = ['none:allergies', 'none:medicines', 'none:conditions'];
const relsOf = (o: FixtureOpts) => (o.v2 ? [...RELS, ...NEG] : RELS);
const featsOf = (o: FixtureOpts) => (o.v2 ? [...FEAT_NAMES, ...NONE_FEATS] : FEAT_NAMES);

const PCTX = ['age_100', 'sex_f', 'payer:none_or_unknown', 'payer:medicare', 'payer:medicaid', 'payer:dual', 'payer:private', 'log_meds', 'log_conditions', 'log_visits', 'log_labs'];
const PAY6 = ['payer:none_or_unknown', 'payer:medicare', 'payer:medicaid', 'payer:dual', 'payer:private', 'age_100'];
const MEDF = ['payer:none_or_unknown', 'payer:medicare', 'payer:medicaid', 'payer:dual', 'payer:private', 'days_on_medicine', 'brand_name'];
const CAL = { a: 1, b: 50 };

/**
 * All 14 declared heads in the trainer's shapes (train/tasks.py HEADS, export.py heads_header): names, inputs, facts,
 * outputs and scales as in the real export, with small hidden layers. Calibration b = 50 makes every probability ~1,
 * so the gates and wording are what is tested. One sensitive lab item (hiv_test) tests the Home filter, and
 * `lipid_panel` carries a null threshold (never show).
 */
export function allHeads(d: number): { specs: HeadSpec[]; shapes: Record<string, number[]> } {
  const specs: HeadSpec[] = [
    { name: 'missing_labs', type: 'ranking', on: 'person', input: ['person', 'pool', 'facts'], mlp: 'heads.missing_labs', items: ['a1c', 'lipid_panel', 'hiv_test', 'tsh'], outputs: [{ name: 'p', kind: 'logit' }], facts: PCTX, calibration: CAL, thresholds: { a1c: 0, lipid_panel: null, hiv_test: 0, tsh: 0 } },
    { name: 'lab_trajectory', type: 'regression', on: 'person', input: ['person', 'pool', 'item', 'facts'], mlp: 'heads.lab_trajectory', items: ['a1c', 'ldl', 'egfr', 'creatinine', 'systolic_bp', 'diastolic_bp'], item_emb: 'heads.lab_trajectory_items.weight', outputs: [{ name: 'next_z', kind: 'value' }, { name: 'log_std', kind: 'log_std' }], z: 1.2816, scale: { a1c: [6, 1.2], ldl: [110, 35], egfr: [80, 25], creatinine: [1, 0.4], systolic_bp: [125, 15], diastolic_bp: [80, 10] }, facts: ['last_z', 'days_since_last', 'slope_z', 'has_slope', 'n_values', 'horizon', 'on_statin', 'on_glucose_med', 'on_ace_arb', 'on_bp_other'] },
    { name: 'next_care_step', type: 'ranking', on: 'person', input: ['person', 'pool', 'facts'], mlp: 'heads.next_care_step', items: ['flu_vaccine', 'dental_cleaning', 'depression_screening'], outputs: [{ name: 'p', kind: 'logit' }], facts: PCTX, calibration: CAL, thresholds: 0 },
    { name: 'er_visit_12m', type: 'binary', on: 'person', input: ['person', 'pool', 'facts'], mlp: 'heads.er_visit_12m', outputs: [{ name: 'p', kind: 'logit' }], facts: PCTX, calibration: CAL, thresholds: 0.5 },
    { name: 'early_risk_3y', type: 'binary', on: 'person', input: ['person', 'pool', 'facts'], mlp: 'heads.early_risk_3y', items: ['diabetes', 'kidney_disease', 'high_blood_pressure'], outputs: [{ name: 'p', kind: 'logit' }], facts: PCTX, calibration: CAL, thresholds: 0.5 },
    { name: 'medicine_savings', type: 'regression', on: 'node', kinds: ['medicine'], input: ['h', 'person', 'facts'], mlp: 'heads.medicine_savings', outputs: [{ name: 'oop_month', kind: 'value', scale: [3, 1.5] }, { name: 'big_savings', kind: 'logit' }], facts: MEDF, calibration: CAL, thresholds: 0.5 },
    { name: 'refill_gap', type: 'binary', on: 'node', kinds: ['medicine'], input: ['h', 'person', 'facts'], mlp: 'heads.refill_gap', outputs: [{ name: 'gap_90d', kind: 'logit' }, { name: 'days_to_gap', kind: 'value', scale: [0, 6] }], facts: MEDF, calibration: CAL, thresholds: 0.5 },
    { name: 'side_effect', type: 'pairwise', on: 'pair', a_kinds: ['medicine'], b_kinds: ['condition', 'symptom'], input: ['h_a', 'h_b', 'prod', 'facts'], mlp: 'heads.side_effect', outputs: [{ name: 'p', kind: 'logit' }], facts: ['days_after_start', 'b_is_symptom', 'comention', 'stated_reason'], calibration: CAL, thresholds: 0.5 },
    { name: 'cost_of_care', type: 'regression', on: 'person', input: ['person', 'pool', 'item', 'facts'], mlp: 'heads.cost_of_care', items: ['primary_care', 'urgent_care', 'er', 'telehealth', 'hospital_stay'], item_emb: 'heads.cost_of_care_items.weight', outputs: [{ name: 'log_cost', kind: 'value', scale: [4, 1.5] }, { name: 'log_std', kind: 'log_std', scale: [0, 1.5] }], z: 1.2816, facts: PAY6 },
    { name: 'next_question', type: 'ranking', on: 'person', input: ['person', 'pool', 'item', 'facts'], mlp: 'heads.next_question', items: ['a1c_result', 'blood_pressure', 'medicine_list', 'coverage'], item_emb: 'heads.next_question_items.weight', outputs: [{ name: 'value_of_info', kind: 'value' }], facts: PCTX },
    { name: 'repeat_too_soon', type: 'binary', on: 'node', kinds: ['lab_result'], input: ['h', 'person', 'facts'], mlp: 'heads.repeat_too_soon', outputs: [{ name: 'p', kind: 'logit' }], facts: ['log_days_since_same_test', 'has_earlier_same_test'], calibration: CAL, thresholds: 0.5 },
    { name: 'oop_year', type: 'regression', on: 'person', input: ['person', 'pool', 'facts'], mlp: 'heads.oop_year', outputs: [{ name: 'log_total', kind: 'value', scale: [6, 2] }, { name: 'log_std', kind: 'log_std', scale: [0, 2] }, { name: 'first_quarter_share', kind: 'value' }, { name: 'deductible_month', kind: 'value' }], z: 1.2816, facts: PAY6 },
    { name: 'helped_reach_goal', type: 'ranking', on: 'person', input: ['person', 'pool', 'item', 'facts'], mlp: 'heads.helped_reach_goal', items: ['more_visits', 'regular_refills', 'care_plan'], item_emb: 'heads.helped_reach_goal_items.weight', outputs: [{ name: 'p', kind: 'logit' }], facts: ['above_bp_goal', 'above_a1c_goal', 'last_sbp_z', 'last_a1c_z'], calibration: CAL, thresholds: 0 },
    { name: 'where_to_go', type: 'ranking', on: 'node', kinds: ['condition', 'symptom'], input: ['h', 'person', 'facts'], mlp: 'heads.where_to_go', items: ['primary_care', 'urgent_care', 'telehealth', 'er'], outputs: [{ name: 'p', kind: 'logit' }], norm: 'softmax', facts: PCTX },
  ];
  const H = 6;
  const inSize = (s: HeadSpec) =>
    s.input.reduce((a, p) => a + (p === 'item' ? 4 : p === 'item_onehot' ? (s.items?.length ?? 0) : p === 'feat' ? FEAT_NAMES.length : p === 'facts' ? (s.facts?.length ?? 0) : d), 0);
  const shapes: Record<string, number[]> = {};
  for (const s of specs) {
    const outs = s.outputs?.length ?? 1;
    const perItem = !!(s.item_emb || s.input.includes('item_onehot'));
    const out = s.items?.length && !perItem ? s.items.length * outs : outs;
    shapes[`${s.mlp}.0.weight`] = [H, inSize(s)];
    shapes[`${s.mlp}.0.bias`] = [H];
    shapes[`${s.mlp}.2.weight`] = [out, H];
    shapes[`${s.mlp}.2.bias`] = [out];
    if (s.item_emb) shapes[s.item_emb] = [s.items!.length, 4];
  }
  return { specs, shapes };
}

export function header(o: FixtureOpts = {}): Omit<PgwHeader, 'tensors' | 'payload_sha256'> {
  const d = o.d ?? 8;
  return {
    format: 'pgw/1',
    dtype: 'float16',
    model: o.v2 ? { name: 'fixture-gnn', version: `t${o.seed ?? 1}`, cfg: { d, code_hash: !!o.v2.code_hash, edge_time: !!o.v2.edge_time } } : 'fixture-gnn',
    version: `t${o.seed ?? 1}`,
    cfg: { d, bases: o.bases ?? 2, layers: o.layers ?? 2, ...(o.v2 ? { code_hash: !!o.v2.code_hash, edge_time: !!o.v2.edge_time } : {}) },
    vocab: {
      kinds: KINDS,
      rels: relsOf(o),
      n_rel: relsOf(o).length + 1,
      rel_other: relsOf(o).length,
      ...(o.v2 ? { neg_rels: NEG } : {}),
      families: FAMILIES,
      family_other: 7,
      link_rels: LINK_RELS,
      link_src: { for: ['medicine', 'supplement'], 'visit for': ['visit'], 'test for': ['lab_result'] },
      link_dst: ['condition', 'symptom'],
      same_kinds: ['doctor', 'medicine', 'condition', 'lab_test'],
      same_gated_off: ['medicine', 'supplement'],
      embedders: ['fixture-embedder'],
      vec_dim: VEC_DIM,
      shared_kinds: ['doctor', 'visit'],
    },
    features: { node: featsOf(o), link_pair: ['comention', 'days_apart', 'days_missing', 'shared_doctor_visit', 'name_cos', 'has_name_cos'], same_pair: ['folded_equal', 'edit_sim', 'token_jaccard', 'same_code', 'same_npi', 'same_address', 'name_cos', 'has_name_cos'], today: '2026-12-15' },
    heads_trained: { link: true, same: true, odd: true, rerank: !!o.rerank },
    ...(o.v2 ? { v2_inputs: { code_hash: { on: !!o.v2.code_hash, buckets: 4096, code_systems: CODE_SYSTEMS }, edge_time: { on: !!o.v2.edge_time } } } : {}),
    heads: o.heads,
    thresholds: o.thresholds ?? { link: { for: { gated: 0, raw: 0 }, 'visit for': { gated: 0, raw: 0 }, 'test for': { gated: 0, raw: 0 } }, same: 0, odd: 0 },
  };
}

/** The trainer's tensor names and shapes (model.py HealthGNN state_dict), plus declared heads. */
export function shapes(o: FixtureOpts = {}): Record<string, number[]> {
  const d = o.d ?? 8;
  const B = o.bases ?? 2;
  const L = o.layers ?? 2;
  const nRel2 = 2 * (relsOf(o).length + 1);
  const s: Record<string, number[]> = {
    'kind.weight': [KINDS.length + 1, 16],
    ...(o.v2?.code_hash ? { 'code.weight': [4096, 16] } : {}),
    vproj: [1, VEC_DIM, 64],
    'inp.weight': [d, 16 + (o.v2?.code_hash ? 16 : 0) + featsOf(o).length + 64],
    'inp.bias': [d],
  };
  for (let l = 0; l < L; l++) {
    if (o.v2?.edge_time) {
      s[`layers.${l}.time.weight`] = [d, 5];
      s[`layers.${l}.time.bias`] = [d];
    }
    s[`layers.${l}.coef`] = [nRel2, B];
    s[`layers.${l}.basis`] = [B, d, d];
    s[`layers.${l}.self_w.weight`] = [d, d];
    s[`layers.${l}.self_w.bias`] = [d];
    s[`layers.${l}.norm.weight`] = [d];
    s[`layers.${l}.norm.bias`] = [d];
  }
  Object.assign(s, {
    link_diag: [LINK_RELS.length, d],
    'link_mlp.0.weight': [32, 6 + LINK_RELS.length],
    'link_mlp.0.bias': [32],
    'link_mlp.2.weight': [1, 32],
    'link_mlp.2.bias': [1],
    link_bias: [LINK_RELS.length],
    'same_mlp.0.weight': [64, 2 * d + 8],
    'same_mlp.0.bias': [64],
    'same_mlp.2.weight': [1, 64],
    'same_mlp.2.bias': [1],
    'rr_node.weight': [64, d],
    'rr_node.bias': [64],
    'rr_mlp.0.weight': [32, 6],
    'rr_mlp.0.bias': [32],
    'rr_mlp.2.weight': [1, 32],
    'rr_mlp.2.bias': [1],
  });
  if (o.heads) Object.assign(s, allHeads(d).shapes);
  return s;
}

/** Random weights (seeded), scaled like an initialised model; layer norms start at 1 / 0. */
export function makeModel(o: FixtureOpts = {}, set: Record<string, ArrayLike<number>> = {}): Uint8Array {
  const r = rng(o.seed ?? 1);
  const sc = o.scale ?? 1;
  const tensors = Object.entries(shapes(o)).map(([name, shape]) => {
    const n = shape.reduce((a, b) => a * b, 1);
    if (set[name]) return { name, shape, data: set[name] };
    const fan = shape.length > 1 ? shape[shape.length - 1] : 1;
    const data = new Float32Array(n);
    for (let i = 0; i < n; i++) data[i] = name.endsWith('norm.weight') ? 1 : name.endsWith('norm.bias') ? 0 : (sc * (r() * 2 - 1)) / Math.sqrt(fan);
    return { name, shape, data };
  });
  return writePgw(header(o), tensors);
}

export { syntheticGraph as makeGraph } from './synth';

