/**
 * pocket-graph core: the contracts every lane codes against (docs/design.md §10, WP0).
 * Generic: nothing here knows the app's domain. Files under src import only each other;
 * test/contracts-selftest.ts fails the build otherwise.
 */
export * from './sql';
export * from './model';
export * from './schema';
export * from './decisions';
export * from './history';
export * from './query';
export * from './plan';
export * from './embed';
export * from './store';
export * from './plugin';
