/** PocketGraph: the whole engine in one import. Each part is also its own path, like `pocket-graph/query`. */
export * from './core';
export { defineSchema, checkDerived, SchemaDefinitionError, SchemaViolationError } from './schema';
export { graphStore, syncGraph, embedPassages } from './store';
export { createGraphQuery, QUERY_INDEXES, propIndexes } from './query';
export { createDecisions } from './decisions';
export { createHistory, whyOf } from './history';
export { runPlan, executePlan } from './plan';
export { refreshGroups, listGroups, groupText } from './groups';
export { startSchema, compileSpec } from './starter';
export type { DeriveCtxX, DeriveOpts, PluginX } from './derive/types';
