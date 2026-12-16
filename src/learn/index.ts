/**
 * @pocket-graph/learn: a small graph model that suggests, on the device (docs/learn.md). Optional; zero
 * dependencies; no network; never opens files (the app passes the weights' bytes in).
 */
export * from './types';
export { loadPgw, writePgw, toHalf, sha256, tensor, thresholdOf } from './weights';
export { sigmoid, logit, linear, layerNorm, mlpOf, runMlp, type Mlp } from './tensor';
export { buildInput, fromCompact, nodeFeatures, linkFacts, sameFacts, dayNum, fold, editSim, type LearnGraph, type LNode, type LEdge, type ModelInput, type BuildOpts } from './features';
export { encode, encodeAll, updateEncode, lastLayer, msgEdges, type EncState } from './gnn';
export { linkLogits, sameLogits, rerankScores, runHead, readHead, poolOf, type HeadOut, type HeadRow } from './heads';
export { linkCandidates, sameCandidates, oddCandidates } from './candidates';
export { GraphLearner, createLearner, type LearnerOpts } from './infer';
export { labelsOf, fitLayer, applyLayer, viaOf, decisionRows, loadLayers, saveLayers, PERSONAL_DEFAULTS, type Label, type PersonalLayer, type PersonalOpts } from './personal';
export { LEARN_DDL, LEARN_TABLES, ensureLearn, dropLearn } from './ddl';
export { readGraph } from './read';
export { baseline, median, mad, BASELINE_DEFAULTS, type Reading, type BaselineOpts, type BaselineResult } from './baseline';
export { explainRow, neighboursOf, type Credit } from './explain';
export { compareVersions, checkModel, pickModel, type ModelCandidate, type ModelChoice, type ModelRejection } from './select';
export { scoreboard, answerOf, noteLog, readScoreboard, type LogRow, type LogKind, type Score, type HeadScore, type DecisionLike } from './score';
