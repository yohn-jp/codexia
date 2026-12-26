import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ZVecCollectionSchema, ZVecCreateAndOpen, ZVecDataType, ZVecIndexType, ZVecMetricType } from '@zvec/zvec';
import { openVectorCollection, rankVectors, readVectors, writeVectorCollection } from './vector-store.js';

const vector = (x: number, y = 0) => Float32Array.from([x, y, ...new Array<number>(382).fill(0)]);
const eligible = (keys: string[]) => new Map(keys.map(id => [id, true]));
const key = (n: number) => n.toString(16).padStart(64, '0');

test('native shared vectors survive replacement, rank only selected membership, and keep every cutoff tie', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'semantic-vector-store-'));
  try {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const rows = Array.from({ length: 605 }, (_, i) => ({ key: key(i), versions: ['1'] }));
    await writeVectorCollection(first, 384, rows, undefined, new Map(rows.map(row => [row.key, vector(1)])), new AbortController().signal);
    const next = rows.slice(1).map(row => ({ key: row.key, versions: ['1', '2'] }));
    next.push({ key: key(606), versions: ['2'] });
    await writeVectorCollection(second, 384, next, first, new Map([[key(606), vector(0, 1)]]), new AbortController().signal);
    const db = openVectorCollection(second, next.length);
    try {
      assert.deepEqual(readVectors(db, [key(1)], 384).get(key(1)), vector(1));
      assert.throws(() => readVectors(db, [key(0)], 384), /missing or mismatched/u);
      const candidates = rankVectors(db, vector(1), '2', eligible(next.map(row => row.key)), next.length, 1);
      assert.equal(candidates.length, 604, 'all equal-score vectors crossing the cutoff must be returned for stable tie-breaking');
      const scopedTies = rankVectors(db, vector(1), '2', eligible(next.slice(1).map(row => row.key)), next.length, 1);
      assert.deepEqual(new Set(scopedTies.map(row => row.key)), new Set(rows.slice(2).map(row => row.key)));
      const subset = rankVectors(db, vector(1), '2', eligible([key(606)]), next.length, 1);
      assert.deepEqual(
        subset.map(row => row.key),
        [key(606)],
      );
    } finally {
      db.closeSync();
    }
    const signs = path.join(root, 'signs');
    const signsRows = [0, 1, 2].map(n => ({ key: key(n), versions: ['2'] }));
    await writeVectorCollection(
      signs,
      384,
      signsRows,
      undefined,
      new Map([
        [key(0), vector(0)],
        [key(1), vector(1)],
        [key(2), vector(-1)],
      ]),
      new AbortController().signal,
    );
    const signsDb = openVectorCollection(signs, signsRows.length);
    try {
      assert.deepEqual(
        rankVectors(signsDb, vector(1), '2', eligible(signsRows.map(row => row.key)), signsRows.length, 3).map(row => row.key),
        [key(1), key(0), key(2)],
      );
      assert.equal(rankVectors(signsDb, vector(0), '2', eligible(signsRows.map(row => row.key)), signsRows.length, 1).length, 3);
    } finally {
      signsDb.closeSync();
    }
    const prior = openVectorCollection(first, rows.length);
    prior.closeSync();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a same-count collection with a different vector metric or index is not an exact cosine cache', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'semantic-vector-schema-'));
  try {
    for (const [name, indexParams] of [
      ['inner-product', { indexType: ZVecIndexType.FLAT, metricType: ZVecMetricType.IP }],
      ['approximate', { indexType: ZVecIndexType.HNSW, metricType: ZVecMetricType.COSINE }],
    ] as const) {
      const directory = path.join(root, name);
      const collection = ZVecCreateAndOpen(
        directory,
        new ZVecCollectionSchema({
          name: 'semantic',
          fields: [{ name: 'key', dataType: ZVecDataType.STRING }],
          vectors: { name: 'embedding', dataType: ZVecDataType.VECTOR_FP32, dimension: 384, indexParams },
        }),
      );
      try {
        assert.equal(collection.insertSync({ id: key(1), fields: { key: key(1) }, vectors: { embedding: vector(1) } }).ok, true);
        collection.optimizeSync();
        assert.equal(collection.stats.docCount, 1);
        assert.equal(collection.stats.indexCompleteness.embedding, 1);
      } finally {
        collection.closeSync();
      }
      assert.throws(() => openVectorCollection(directory, 1), /missing or mismatched/u);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
