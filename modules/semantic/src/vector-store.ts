import { createHash } from 'node:crypto';
import {
  type ZVecCollection,
  ZVecCollectionSchema,
  ZVecCreateAndOpen,
  ZVecDataType,
  type ZVecDoc,
  ZVecIndexType,
  ZVecMetricType,
  ZVecOpen,
  ZVecQuantizeType,
} from '@zvec/zvec';
import { EMBEDDING_DIMENSIONS } from './contracts.js';

const BATCH_SIZE = 512;
// Bound filter parsing separately from the number of FP32 vectors returned across the native boundary.
const FILTER_BATCH_SIZE = 4096;
const DISTANCE_TOLERANCE = 1e-6;

interface VectorMembership {
  key: string;
  versions: string[];
}

function stale(): Error {
  return Object.assign(new Error('Semantic index has missing or mismatched passage vectors; rebuild the index'), {
    code: 'semantic_index_stale',
  });
}

function requireVector(row: ZVecDoc | undefined, key: string, dimensions: number): Float32Array {
  const vector = row?.vectors.embedding;
  if (
    !row ||
    row.id !== key ||
    row.fields.key !== key ||
    !(vector instanceof Float32Array || Array.isArray(vector)) ||
    vector.length !== dimensions ||
    !vector.every(Number.isFinite)
  )
    throw stale();
  return Float32Array.from(vector);
}

export function readVectors(collection: ZVecCollection, keys: string[], dimensions: number, version?: string): Map<string, Float32Array> {
  const result = new Map<string, Float32Array>();
  for (let offset = 0; offset < keys.length; offset += BATCH_SIZE) {
    const batch = keys.slice(offset, offset + BATCH_SIZE);
    const found = collection.fetchSync(batch);
    for (const key of batch) {
      const row = found[key];
      const vector = requireVector(row, key, dimensions);
      if (version !== undefined && row?.fields.firstVersion !== version && row?.fields.secondVersion !== version) throw stale();
      result.set(key, vector);
    }
  }
  return result;
}

export function openVectorCollection(directory: string, expectedCount: number, dimensions = EMBEDDING_DIMENSIONS): ZVecCollection {
  const collection = ZVecOpen(directory, { readOnly: true });
  try {
    const { dataType, dimension, indexParams } = collection.schema.vector('embedding');
    if (
      dataType !== ZVecDataType.VECTOR_FP32 ||
      dimension !== dimensions ||
      indexParams?.indexType !== ZVecIndexType.FLAT ||
      indexParams.metricType !== ZVecMetricType.COSINE ||
      (indexParams.quantizeType ?? ZVecQuantizeType.UNDEFINED) !== ZVecQuantizeType.UNDEFINED ||
      collection.stats.docCount !== expectedCount ||
      collection.stats.indexCompleteness.embedding !== 1
    )
      throw stale();
    return collection;
  } catch {
    collection.closeSync();
    throw stale();
  }
}

function vectorDigest(vector: Float32Array): string {
  return createHash('sha256')
    .update(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength))
    .digest('hex');
}

/** Write a new, unpublished collection. The caller owns publication and disposal. */
export async function writeVectorCollection(
  directory: string,
  dimensions: number,
  rows: VectorMembership[],
  previousDirectory: string | undefined,
  newVectors: Map<string, Float32Array>,
  signal: AbortSignal,
): Promise<void> {
  const digests = new Map<string, string>();
  const previous = previousDirectory === undefined ? undefined : ZVecOpen(previousDirectory, { readOnly: true });
  try {
    const schema = new ZVecCollectionSchema({
      name: 'semantic',
      fields: [
        { name: 'key', dataType: ZVecDataType.STRING, indexParams: { indexType: ZVecIndexType.INVERT } },
        { name: 'firstVersion', dataType: ZVecDataType.STRING, indexParams: { indexType: ZVecIndexType.INVERT } },
        { name: 'secondVersion', dataType: ZVecDataType.STRING, indexParams: { indexType: ZVecIndexType.INVERT } },
      ],
      vectors: {
        name: 'embedding',
        dataType: ZVecDataType.VECTOR_FP32,
        dimension: dimensions,
        indexParams: { indexType: ZVecIndexType.FLAT, metricType: ZVecMetricType.COSINE },
      },
    });
    const candidate = ZVecCreateAndOpen(directory, schema);
    try {
      for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
        signal.throwIfAborted();
        const batch = rows.slice(offset, offset + BATCH_SIZE);
        const reusedKeys = batch.filter(row => !newVectors.has(row.key)).map(row => row.key);
        if (reusedKeys.length && !previous) throw stale();
        const reused = previous && readVectors(previous, reusedKeys, dimensions);
        const statuses = candidate.insertSync(
          batch.map(row => {
            const vector = newVectors.get(row.key) ?? reused?.get(row.key);
            if (!vector || vector.length !== dimensions || !vector.every(Number.isFinite)) throw stale();
            digests.set(row.key, vectorDigest(vector));
            return {
              id: row.key,
              fields: { key: row.key, firstVersion: row.versions[0] ?? '', secondVersion: row.versions[1] ?? '' },
              vectors: { embedding: vector },
            };
          }),
        );
        if (statuses.length !== batch.length || statuses.some(status => !status.ok)) throw stale();
        // Yield between bounded batches so a cancellation can be delivered.
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      signal.throwIfAborted();
      candidate.optimizeSync();
    } finally {
      candidate.closeSync();
    }
  } finally {
    previous?.closeSync();
  }
  const verified = openVectorCollection(directory, rows.length, dimensions);
  try {
    await verifyVectorMemberships(verified, rows, dimensions, signal, digests);
  } finally {
    verified.closeSync();
  }
}

/** Validate reuse on a rebuild, not on every query. Candidate publication also checks written vector values. */
export async function verifyVectorMemberships(
  collection: ZVecCollection,
  rows: VectorMembership[],
  dimensions: number,
  signal: AbortSignal,
  digests?: Map<string, string>,
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
    signal.throwIfAborted();
    const batch = rows.slice(offset, offset + BATCH_SIZE);
    const found = collection.fetchSync(batch.map(row => row.key));
    for (const row of batch) {
      const doc = found[row.key];
      const vector = requireVector(doc, row.key, dimensions);
      if (digests && vectorDigest(vector) !== digests.get(row.key)) throw stale();
      if (doc?.fields.firstVersion !== (row.versions[0] ?? '') || doc.fields.secondVersion !== (row.versions[1] ?? '')) throw stale();
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

/** Return native FLAT candidates including cutoff ties; callers apply the product's stable tie-break. */
export function rankVectors(
  collection: ZVecCollection,
  query: Float32Array,
  version: string,
  eligible: ReadonlyMap<string, unknown>,
  membershipCount: number,
  limit: number,
): Array<{ key: string; embedding: Float32Array }> {
  if (!eligible.size) return [];
  if (!/^\d+$/u.test(version)) throw stale();
  const membershipFilter = `(firstVersion = '${version}' OR secondVersion = '${version}')`;
  function queryBatch(filter: string, count: number, maximum: number): ZVecDoc[] | undefined {
    let topk = Math.min(count, limit + 1);
    while (true) {
      const docs = collection.querySync({
        fieldName: 'embedding',
        vector: query,
        filter,
        topk,
        includeVector: true,
        outputFields: ['key'],
      });
      if (
        docs.length !== topk ||
        new Set(docs.map(doc => doc.id)).size !== docs.length ||
        docs.some(
          (doc, index) =>
            !eligible.has(doc.id) || !Number.isFinite(doc.score) || (index > 0 && doc.score < (docs[index - 1]?.score ?? -Infinity)),
        )
      )
        throw stale();
      const cutoff = docs[limit - 1]?.score;
      if (topk === count || cutoff === undefined || (docs.at(-1)?.score ?? Infinity) - cutoff > DISTANCE_TOLERANCE)
        return docs.filter((doc, index) => index < limit || cutoff === undefined || doc.score - cutoff <= DISTANCE_TOLERANCE);
      if (topk >= maximum) return undefined;
      topk = Math.min(count, topk * 2, maximum);
    }
  }
  // Unfiltered snapshot searches use a single native membership filter. Scoped searches
  // use bounded lists of already validated vector identities, never interpolate paths.
  const all = eligible.size === membershipCount;
  let docs = all ? queryBatch(membershipFilter, membershipCount, BATCH_SIZE) : undefined;
  if (!docs) {
    docs = [];
    const keys = [...eligible.keys()];
    if (keys.some(key => !/^[a-f0-9]{64}$/u.test(key))) throw stale();
    const queryKeys = (batch: string[]) =>
      queryBatch(`${membershipFilter} AND key IN (${batch.map(key => `'${key}'`).join(',')})`, batch.length, BATCH_SIZE);
    // If the full snapshot already hit the tie bound, go straight to exhaustive bounded batches.
    const width = all ? BATCH_SIZE : FILTER_BATCH_SIZE;
    for (let offset = 0; offset < keys.length; offset += width) {
      const batch = keys.slice(offset, offset + width);
      const found = queryKeys(batch);
      if (found) docs.push(...found);
      else
        for (let i = 0; i < batch.length; i += BATCH_SIZE) {
          const tied = queryKeys(batch.slice(i, i + BATCH_SIZE));
          if (!tied) throw stale();
          docs.push(...tied);
        }
    }
  }
  return docs.map(doc => ({ key: doc.id, embedding: requireVector(doc, doc.id, query.length) }));
}
