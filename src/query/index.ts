/** pocket-graph query layer (docs/design.md §2). */
export { SqlGraphQuery, createGraphQuery, REL_IS, DEFAULT_REL_COST, FRONTIER_MAX, MATCH_LIMIT } from './sql-query';
export type { NodePassage, PassageQuery, PassagesOfOpts, QueryOptions, RecordRow, RecordRowsOpts } from './sql-query';
export { QUERY_INDEXES, propIndexes } from './rows';
export { buildSeries, rangeOf, slopePerYear, downsample, SERIES_CHART_POINTS } from './series';
export { edgeIn, nodeIn, dayMs } from './time';
export { thingCard } from './card';
export type { CardLink, CardOpts, CardPeer, ThingCard } from './card';
export { between, inOrder, loadWeb, onTop, rank, under, webOf } from './recipes';
export type { Between, BetweenOpts, Order, RankOpts, Reached, Web, WebLink, WebOpts } from './recipes';
