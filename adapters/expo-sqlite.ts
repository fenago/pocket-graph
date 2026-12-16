/**
 * pocket-graph's Sql over expo-sqlite (docs/design.md WP1). The same shape kb/phone.ts uses today, so the
 * WP6 switch is a one-line change there.
 *
 * - `all`/`run`/`exec` are expo-sqlite's getAllAsync / runAsync / execAsync.
 * - Writes go through `serialize` (the app's records write queue, repo/base `transaction`) so the graph's
 *   writes and the records' own writes never open a transaction inside each other. Without one, each write
 *   or `tx` runs in `db.withTransactionAsync`.
 * - `tx` nests: a write inside a running `tx` joins it (the store batches many rows in one transaction).
 */
import type { Bind, Sql } from '../src/core/sql';

/** The part of expo-sqlite's SQLiteDatabase this adapter needs. */
export type ExpoDb = {
  getAllAsync<T>(source: string, ...params: Bind[]): Promise<T[]>;
  runAsync(source: string, ...params: Bind[]): Promise<unknown>;
  execAsync(source: string): Promise<void>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
};

export function expoSql(db: ExpoDb, serialize?: <T>(f: () => Promise<T>) => Promise<T>): Sql {
  let depth = 0;
  const queue =
    serialize ??
    (<T>(f: () => Promise<T>) => {
      let out: T;
      return db.withTransactionAsync(async () => void (out = await f())).then(() => out);
    });
  const one = <T>(f: () => Promise<T>) => (depth ? f() : queue(f));
  return {
    all: <T>(q: string, ...p: Bind[]) => db.getAllAsync<T>(q, ...p),
    run: (q, ...p) => one(async () => void (await db.runAsync(q, ...p))),
    exec: (q) => one(() => db.execAsync(q)),
    tx: (f) =>
      one(async () => {
        depth++;
        try {
          await f();
        } finally {
          depth--;
        }
      }),
  };
}
