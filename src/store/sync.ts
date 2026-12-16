/**
 * pocket-graph: bring one scope's stored graph up to date with the app's rows (docs/design.md §1b): derive
 * (reusing the names found last time, from memory or from the database), then save only what changed. A save
 * that was cut short is redone in full.
 */
import { deriveAsync } from '../derive/derive';
import type { DeriveCache, DeriveOpts, DeriveOut, PluginX } from '../derive/types';
import type { SaveResult } from '../core/store';
import type { ChangeCause } from '../core/history';
import type { SqlGraphStore } from './store';
import { keepsBodies } from '../history/log';

export type SyncStep = { phase: 'building' | 'saving' | 'done'; done: number; total: number };
export type SyncResult = DeriveOut & { write: SaveResult; buildMs: number; writeMs: number; full: boolean };

export async function syncGraph<Rows>(
  store: SqlGraphStore,
  plugin: PluginX<Rows>,
  rows: Rows,
  scope: string,
  o: Omit<DeriveOpts, 'cache'> & {
    sig?: string;
    cache?: DeriveCache | null;
    full?: boolean;
    cause?: ChangeCause;
    tick?: () => Promise<void>;
    sliceMs?: number;
    onProgress?: (s: SyncStep) => void;
  } = {},
): Promise<SyncResult> {
  await store.ensure();
  const meta = await store.meta(scope);
  const full = !!o.full || !meta || meta.state !== 'ok';
  const t0 = Date.now();
  const cache = full ? null : (o.cache ?? (meta?.name_sig ? await store.loadFound(scope, meta.name_sig, { tick: o.tick, sliceMs: o.sliceMs }) : null));
  const cause: ChangeCause = o.cause ?? `run:build-${scope}-${Date.now().toString(36)}`;
  const out = await deriveAsync(plugin, rows, scope, {
    ...o,
    cache,
    run_id: o.run_id ?? (cause.startsWith('run:') ? cause.slice(4) : null),
    onProgress: (x) => o.onProgress?.({ phase: 'building', ...x }),
  });
  const buildMs = Date.now() - t0;
  const decisions_seq = Math.max(0, ...(o.decisions ?? []).map((d) => d.seq));
  const write = await store.save(out.graph, {
    meta: { scope, sig: o.sig ?? '', decisions_seq, schema_rev: o.schema?.schema.rev ?? plugin.schema.rev, name_sig: out.cache.nameSig },
    cause,
    // A plain rebuild ('build' run) logs ids only; a decision, reader or import keeps before/after (undo).
    withValues: await keepsBodies(store.sql, cause),
    full,
    tick: o.tick,
    sliceMs: o.sliceMs,
    onProgress: (done, total) => o.onProgress?.({ phase: 'saving', done, total }),
  });
  o.onProgress?.({ phase: 'done', done: out.graph.nodes.length, total: out.graph.nodes.length });
  return { ...out, write, buildMs, writeMs: write.ms, full: write.full };
}
