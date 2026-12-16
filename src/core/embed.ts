/**
 * pocket-graph: the embedder contract (docs/design.md §7a). Optional: with no embedder,
 * search uses words, names and links only. Shape-compatible with the knowledge base's `KbEmbedder`
 * (src/lib/kb/write.ts), so the phone's EmbeddingGemma wrapper plugs in unchanged.
 */
export interface Embedder {
  /** Model id; stored with every vector. Vectors of different models are never compared. */
  readonly model: string;
  /** Numbers per vector after fitting (256 in the app today). */
  readonly dim: number;
  /** Vectors for passages (document task), normalized, in the same order. */
  embedDocs(texts: string[]): Promise<Float32Array[]>;
  /** The vector of a question (query task), normalized. */
  embedQuery(text: string): Promise<Float32Array>;
}

/** A vector match: the passage or node ref and its cosine score. */
export type VectorHit = { ref: string; score: number };
