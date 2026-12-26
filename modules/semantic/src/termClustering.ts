import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { SnapshotId } from '@codexia/contracts';
import { type CandidateTerm, shouldClusterByString, UnionFind } from '@codexia/module-nlp';
import type { SemanticEmbeddingCapability } from './contracts.js';
import { cosineSimilarityDense } from './cosine.js';

export interface TermCluster {
  canonical: string;
  variants: string[];
  semanticOnly?: boolean;
}

export const EMBEDDING_SIMILARITY_THRESHOLD = 0.976;
/** ペア走査をこの件数ごとに区切り、イベントループと中止要求を処理する。 */
const PAIRS_PER_TURN = 4096;

export interface ClusterSimilarTermsOptions {
  useEmbedding?: boolean;
  embedding?: SemanticEmbeddingCapability;
  snapshot?: SnapshotId;
  signal?: AbortSignal;
}

function shouldCluster(a: CandidateTerm, b: CandidateTerm): boolean {
  if (a.reading !== null && b.reading !== null && a.reading === b.reading) return true;
  return shouldClusterByString(a.term, b.term);
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Term clustering was cancelled'), { code: 'job_cancelled' });
}

/** 全ペアを保持せずに走査する。区切りごとに制御を返し、中止されていれば完了させない。 */
async function forEachPair(length: number, signal: AbortSignal | undefined, visit: (i: number, j: number) => void): Promise<void> {
  let visited = 0;
  throwIfCancelled(signal);
  for (let i = 0; i < length; i++) {
    for (let j = i + 1; j < length; j++) {
      visit(i, j);
      if (++visited % PAIRS_PER_TURN === 0) {
        await yieldToEventLoop();
        throwIfCancelled(signal);
      }
    }
  }
}

async function buildEmbeddingCache(
  candidates: CandidateTerm[],
  options: ClusterSimilarTermsOptions,
): Promise<Map<number, Float32Array> | null> {
  if (!options.embedding || !options.snapshot || !options.signal) return null;
  const vectors = new Map<number, Float32Array>();
  try {
    for (let offset = 0; offset < candidates.length; offset += 32) {
      throwIfCancelled(options.signal);
      const batch = candidates.slice(offset, offset + 32);
      const result = await options.embedding.embed(
        batch.map(candidate => candidate.term),
        options.snapshot,
        options.signal,
      );
      if (result.vectors.length !== batch.length) return null;
      for (const [index, vector] of result.vectors.entries()) vectors.set(offset + index, Float32Array.from(vector));
    }
    return vectors;
  } catch (error) {
    if (options.signal.aborted) throw error;
    // Source behavior: one embedding failure disables all semantic-only merges.
    return null;
  }
}

/** Port of source `clusterSimilarTerms`; semantic similarity stays explicitly opt-in. */
export async function clusterSimilarTerms(candidates: CandidateTerm[], options: ClusterSimilarTermsOptions = {}): Promise<TermCluster[]> {
  if (candidates.length === 0) return [];
  const union = new UnionFind();
  const semanticEdges = new Set<number>();
  const clusterable = (i: number, j: number) => {
    const left = candidates[i];
    const right = candidates[j];
    return left !== undefined && right !== undefined && shouldCluster(left, right);
  };
  await forEachPair(candidates.length, options.signal, (i, j) => {
    if (clusterable(i, j)) union.union(i, j);
  });
  if (options.useEmbedding) {
    const cache = await buildEmbeddingCache(candidates, options);
    if (cache)
      await forEachPair(candidates.length, options.signal, (i, j) => {
        const left = cache.get(i);
        const right = cache.get(j);
        if (left && right && !clusterable(i, j) && cosineSimilarityDense(left, right) >= EMBEDDING_SIMILARITY_THRESHOLD) {
          union.union(i, j);
          semanticEdges.add(i);
        }
      });
  }
  throwIfCancelled(options.signal);
  const clusters = new Map<number, number[]>();
  for (let index = 0; index < candidates.length; index++) {
    const root = union.find(index);
    const indices = clusters.get(root) ?? [];
    indices.push(index);
    clusters.set(root, indices);
  }
  const semanticRoots = new Set<number>();
  for (const index of semanticEdges) semanticRoots.add(union.find(index));
  const result: TermCluster[] = [];
  for (const [root, indices] of clusters) {
    if (indices.length < 2) continue;
    const [firstIndex, ...rest] = indices;
    let current = firstIndex === undefined ? undefined : candidates[firstIndex];
    if (firstIndex === undefined || !current) continue;
    let canonical = firstIndex;
    for (const index of rest) {
      const candidate = candidates[index];
      if (!candidate) continue;
      if (
        candidate.occurrenceCount > current.occurrenceCount ||
        (candidate.occurrenceCount === current.occurrenceCount && candidate.sourceEntityIds.length > current.sourceEntityIds.length) ||
        (candidate.occurrenceCount === current.occurrenceCount &&
          candidate.sourceEntityIds.length === current.sourceEntityIds.length &&
          candidate.term.length < current.term.length)
      ) {
        canonical = index;
        current = candidate;
      }
    }
    const cluster: TermCluster = {
      canonical: current.term,
      variants: indices
        .filter(index => index !== canonical)
        .flatMap(index => {
          const variant = candidates[index];
          return variant ? [variant.term] : [];
        }),
    };
    if (semanticRoots.has(root)) cluster.semanticOnly = true;
    result.push(cluster);
  }
  return result;
}
