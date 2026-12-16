/**
 * @pocket-graph/learn: the runtime's types (docs/learn.md §3b).
 *
 * Generic: nothing here knows the app's domain. Kinds, rels, head names and item names are plain strings that
 * come from the weights file's header. Files under learn/ import only pocket-graph.
 *
 * The frozen contract types (`ReasonPart`, `LearnedSuggestion`, `PersonalState`, `LearnHead`) are written as
 * docs/learn.md §3b names them; when core/learn.ts (package L0) lands they move there and this file re-exports.
 */
import type { IsoDay } from '../core/model';

/** One piece of evidence from the person's own graph. The app's plug-in turns these into plain words. */
export type ReasonPart =
  | { t: 'passage'; passage_id: string; quote: string }
  | { t: 'shared'; via: string; rel: string }
  | { t: 'time'; a_on: IsoDay; b_on: IsoDay }
  | { t: 'name'; a: string; b: string };

/** The four graph heads of docs/learn.md, plus any named head the weights file declares. */
export type LearnHead = 'link' | 'same' | 'odd' | 'rerank' | (string & {});

/** What a learner proposes (`what`: a new edge, two things that may be one, or an existing edge that looks wrong). */
export type LearnedSuggestion = {
  what: 'edge' | 'same' | 'odd';
  a_key: string;
  rel: string | null;
  b_key: string | null;
  /** Calibrated 0..1, after the personal layer. */
  score: number;
  /** The shipped model's score, before the personal layer. */
  base: number;
  reasons: ReasonPart[];
  /** Node ids of the two ends (for the app's gates and words; never stored). */
  a_id: string;
  b_id: string | null;
};

export type PersonalState = {
  scope: string;
  learner: string;
  /** How many answers the layer was fitted from (all heads). */
  answers: number;
  byHead: Record<string, { pos: number; neg: number }>;
};

// ---------- the weights file ----------

/** One tensor of the payload: name, shape, offset in elements. */
export type TensorInfo = { name: string; shape: number[]; offset: number; n: number };

export type HeadType = 'binary' | 'ranking' | 'regression' | 'pairwise';
/** What one evaluation of a head is about. */
export type HeadOn = 'person' | 'node' | 'pair';
/** Parts of a head's input vector, concatenated in order. */
export type InputPart = 'person' | 'pool' | 'h' | 'h_a' | 'h_b' | 'abs_diff' | 'prod' | 'feat' | 'item' | 'item_onehot' | 'facts';
export type OutputKind = 'logit' | 'value' | 'log_std' | 'q_lo' | 'q_hi';
export type OutputSpec = { name: string; kind: OutputKind; scale?: [number, number] };
export type Calib = { a: number; b: number };

/**
 * A head the header declares (`header.heads[]`). Generic: an MLP over a declared input, read by type.
 * The legacy graph heads (link, same, odd, rerank) are recognised by their tensor names and need no entry.
 */
export type HeadSpec = {
  name: string;
  type: HeadType;
  on: HeadOn;
  kinds?: string[];
  a_kinds?: string[];
  b_kinds?: string[];
  input: InputPart[];
  /** Tensor prefix of an nn.Sequential (`<mlp>.<i>.weight`). */
  mlp: string;
  items?: string[];
  /** Tensor [n_items, k]: when given, the MLP runs once per item with the item's row as the `item` input. */
  item_emb?: string;
  outputs?: OutputSpec[];
  /** Interval half-width in standard deviations for `log_std` outputs (default 1.2816: an 80% interval). */
  z?: number;
  scale?: Record<string, [number, number]>;
  calibration?: Calib | Record<string, Calib>;
  /** A number, or per item; null (for the head or an item) = never show. */
  thresholds?: number | null | Record<string, number | null>;
  /** 'softmax': the items are one choice (order by logit). */
  norm?: string;
  facts?: string[];
  trained?: boolean;
};

/** v2 model stamp (header.model). */
export type ModelStamp = { name: string; version: string; trained_at?: string; git_head?: string; train_code_sha256?: string; cfg?: Record<string, unknown>; [k: string]: unknown };

/** The model's name, from a v1 string or a v2 stamp. */
export const modelName = (h: Pick<PgwHeader, 'model'>): string => (typeof h.model === 'string' ? h.model : String(h.model?.name ?? ''));
/** The model's version (the v2 stamp's, else the header's). */
export const modelVersion = (h: Pick<PgwHeader, 'model' | 'version'>): string => (typeof h.model === 'object' && h.model?.version ? String(h.model.version) : String(h.version ?? ''));

/** The parsed header (only the fields the runtime reads are typed; the rest is kept as is). */
export type PgwHeader = {
  format: string;
  dtype: 'float16' | 'float32';
  /** v1: the model name; v2: the model stamp object (`modelName` / `modelVersion` read both). */
  model: string | ModelStamp;
  version: string;
  schema_rev?: string;
  cfg: { d: number; bases: number; layers: number; [k: string]: unknown };
  vocab: {
    kinds: string[];
    rels: string[];
    n_rel: number;
    rel_other?: number;
    families: Record<string, number>;
    family_other?: number;
    link_rels?: string[];
    link_src?: Record<string, string[]>;
    link_dst?: string[];
    /** Destination kinds per link rel (overrides link_dst). */
    link_dst_by?: Record<string, string[]>;
    /** The code system that names one real-world thing (the same-thing head's same_id fact). */
    id_system?: string;
    same_kinds?: string[];
    same_gated_off?: string[];
    embedders?: string[];
    vec_dim?: number;
    shared_kinds?: string[];
    /** v2 negative evidence: rels of the person's own No / Different answers (message edges only). */
    neg_rels?: string[];
  };
  features: { node: string[]; link_pair?: string[]; same_pair?: string[]; today?: string; [k: string]: unknown };
  heads_trained?: Record<string, boolean>;
  heads?: HeadSpec[];
  /** Per relation / head; numbers in 0..1 (the trainer sets them on held-out people). */
  thresholds?: Record<string, unknown> | null;
  tensors: TensorInfo[];
  payload_sha256?: string;
  [k: string]: unknown;
};

/** A loaded model: header plus every tensor as float32. */
export type Weights = {
  header: PgwHeader;
  t: Map<string, { shape: number[]; data: Float32Array }>;
  /** `<model>@<version>`: the learner id and the Suggestion origin's model part. */
  id: string;
  /** Head specs, the legacy ones synthesised from tensor names. */
  heads: HeadSpec[];
  graphHeads: { link: boolean; same: boolean; odd: boolean; rerank: boolean };
};
