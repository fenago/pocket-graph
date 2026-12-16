/**
 * pocket-graph: planned steps for questions with several parts (docs/design.md §6a).
 *
 * The app's rules turn a parsed question into a `Plan` (no AI, a few ms). The core runs the plan on the query
 * layer and returns `Pins`: the same shape the app's search uses today for slot reservation (groups of passage
 * ids; the first usable id of each group is placed in the first hits). So moving search onto plans is one call.
 */
import type { Ask, GraphQuery, When } from './query';

/** An earlier step's result, by its index in `Plan.steps`. */
export type StepRef = number;

export type PlanStep =
  /** Find a thing by a name in the question. */
  | { op: 'thing'; name: string; kind?: readonly string[] }
  /** Nodes of these kinds one hop from an earlier step's nodes. pick: the first by day, the ones still true, or all. */
  | { op: 'neighbors'; of: StepRef; rel: readonly string[]; dir?: 'out' | 'in' | 'both'; kind?: readonly string[]; when?: When; pick?: 'first' | 'current' | 'all' }
  /** The node of this kind nearest the day of an earlier step (its first_on), e.g. the note written the day something started. */
  | { op: 'nearest'; of: StepRef; kind: readonly string[]; day: StepRef; which?: 'first_on' | 'ended' }
  /** An earlier step's thing as a series (both ends, highest, lowest). */
  | { op: 'series'; of: StepRef; when?: When }
  /** Passages of an earlier step's nodes: their own text first, then mentions, newest first. */
  | { op: 'passages'; of: StepRef; max: number };

export type Plan = {
  steps: PlanStep[];
  /** Steps whose passages each keep a place in the first hits, in this order. */
  pins: StepRef[];
};

/** Groups of passage ids; the first usable one of each group is placed. Identical to search.ts's `pins: string[][]`. */
export type Pins = string[][];

/** Runs a plan (lane WP7a implements `executePlan` in core/query/plan-exec.ts). */
export type ExecutePlan = (q: GraphQuery, plan: Plan, a: Ask) => Promise<Pins>;
