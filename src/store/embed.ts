/**
 * pocket-graph: meaning vectors for passages (docs/design.md §1a pg_vectors). Kept per passage text
 * (`src_hash:n`), so a rebuild never embeds again; vectors of passages that are gone are removed.
 */
import type { Embedder } from '../core/embed';
import type { Sql } from '../core/sql';
import { vectorGen } from './store';

const passageDoc = (title: string, text: string) => `title: ${title.replace(/\|/g, '/') || 'none'} | text: ${text.slice(0, 1500)}`;

/** Vectors for every passage of a scope that has none for this model (or an old one). Returns how many were made. */
export async function embedPassages(
  sql: Sql,
  scope: string,
  embedder: Embedder,
  opts: { batch?: number; onProgress?: (done: number, total: number) => void; stop?: () => boolean } = {},
): Promise<number> {
  const rows = await sql.all<{ id: string; text: string; title: string; h: string | null; cur: string | null }>(
    `SELECT p.id, p.text, s.name AS title, p.src_hash || ':' || p.n AS h, v.text_hash AS cur
       FROM pg_passages p JOIN pg_nodes s ON s.id = p.source_node
       LEFT JOIN pg_vectors v ON v.ref = p.id AND v.model = ?
      WHERE p.scope = ?`,
    embedder.model,
    scope,
  );
  const todo = rows.filter((r) => r.cur !== r.h);
  const batch = opts.batch ?? 16;
  let done = 0;
  for (let i = 0; i < todo.length; i += batch) {
    if (opts.stop?.()) break;
    const part = todo.slice(i, i + batch);
    const vecs = await embedder.embedDocs(part.map((r) => passageDoc(r.title, r.text)));
    await sql.tx(async () => {
      for (let j = 0; j < part.length; j++) {
        const v = vecs[j];
        await sql.run('INSERT OR REPLACE INTO pg_vectors (ref, scope, model, dim, text_hash, vec) VALUES (?,?,?,?,?,?)', part[j].id, scope, embedder.model, v.length, part[j].h ?? '', new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      }
    });
    vectorGen.n++;
    done += part.length;
    opts.onProgress?.(done, todo.length);
  }
  // Vectors of passages that no longer exist.
  await sql.run('DELETE FROM pg_vectors WHERE scope = ? AND ref NOT IN (SELECT id FROM pg_passages WHERE scope = ?)', scope, scope);
  vectorGen.n++;
  return done;
}
