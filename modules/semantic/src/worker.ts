import { hash, randomUUID } from 'node:crypto';
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertProjectPath, codePointLength, type JobRequest, type SnapshotId, snapshotKey } from '@codexia/contracts';
import { installWorkerHandler } from '@codexia/module-runtime';
import { parseRecord } from '@codexia/module-runtime/module-actions';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL_ID,
  EMBEDDING_MODEL_VERSION,
  RERANKER_MODEL_ID,
  RERANKER_MODEL_VERSION,
  SEMANTIC_MODULE_VERSION,
  type SemanticPassage,
  type SemanticPassageHit,
} from './contracts.js';
import { cosineSimilarityDense } from './cosine.js';
import { semanticIndexDirectory } from './index-storage.js';
import { MAX_QUERY_LENGTH } from './limits.js';
import { openVectorCollection, rankVectors, readVectors, verifyVectorMemberships, writeVectorCollection } from './vector-store.js';

// A derived index must be rebuilt when its stored passage projection changes.
const INDEX_FORMAT = 5;
const EMBEDDING_BATCH_SIZE = 32;
const RERANK_BATCH_SIZE = 8;
const MAX_PASSAGE_LENGTH = 1_000_000;
// The committed snapshot and one other, so that a request still reading the previous version keeps its index.
const RETAINED_SNAPSHOTS = 2;

interface SnapshotPassageReference {
  key: string;
  type?: string;
  name?: string;
  filePath?: string;
}

interface SnapshotMembership {
  snapshot: SnapshotId;
  passages: Array<{ entityId: string; sceneId: string; sentenceIndex: number; text: string; reference: SnapshotPassageReference }>;
  updatedAt: string;
}

interface IndexStore {
  format: number;
  model: string;
  modelVersion: string;
  dimensions: number;
  snapshots: Record<string, SnapshotMembership>;
  generation?: string;
}

interface IndexBuild {
  store: IndexStore;
  snapshotKey: string;
  snapshot: SnapshotId;
  cacheFile: string;
  vectors: Map<string, Float32Array>;
  reusableKeys: Set<string>;
  liveLocations: Set<string>;
  snapshotPassages: Map<string, SnapshotMembership['passages'][number]>;
  scanned: number;
  embedded: number;
  reused: number;
}

interface FeatureTensor {
  tolist?: () => number[][] | number[];
  data?: ArrayLike<number>;
}
type FeaturePipeline = (
  text: string | string[],
  options?: { pooling?: string; normalize?: boolean },
) => Promise<FeatureTensor | number[][] | Float32Array>;
type ScorePipeline = (input: unknown) => Promise<{ logits: { data: ArrayLike<number> } }>;

const builds = new Map<string, IndexBuild>();
let extractorPromise: Promise<FeaturePipeline> | null = null;
let tokenizerPromise: Promise<(text: string[], options: unknown) => unknown> | null = null;
let rerankerPromise: Promise<ScorePipeline> | null = null;

function errorWithCode(code: string, message: string, cause?: unknown): Error {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code });
}

function assertRequest(request: JobRequest, signal: AbortSignal): void {
  if (request.module !== 'semantic' || request.moduleVersion !== SEMANTIC_MODULE_VERSION) {
    throw errorWithCode('unsupported_semantic_version', 'Unsupported semantic module identity');
  }
  if (request.task === 'semantic.rerank') {
    if (request.model !== RERANKER_MODEL_ID || request.modelVersion !== RERANKER_MODEL_VERSION) {
      throw errorWithCode('unsupported_semantic_model', 'Unsupported semantic reranker model identity');
    }
  } else if (request.model !== EMBEDDING_MODEL_ID || request.modelVersion !== EMBEDDING_MODEL_VERSION) {
    throw errorWithCode('unsupported_semantic_model', 'Unsupported semantic embedding model identity');
  }
  if (signal.aborted) throw errorWithCode('job_cancelled', 'Semantic worker request was cancelled');
}

function stableKey(entityId: string, sentenceIndex: number): string {
  return JSON.stringify([entityId, sentenceIndex]);
}

function vectorKey(entityId: string, sentenceIndex: number, text: string): string {
  return safePathPart(JSON.stringify([entityId, sentenceIndex, text]));
}

function safePathPart(value: string): string {
  return hash('sha256', value, 'hex');
}

function cacheFileFor(cacheDirectory: string, projectId: string): string {
  const modelPart = safePathPart(`${EMBEDDING_MODEL_ID}@${EMBEDDING_MODEL_VERSION}`).slice(0, 24);
  const repositoryPart = safePathPart(projectId);
  return path.join(semanticIndexDirectory(cacheDirectory), `${repositoryPart}-${modelPart}.json`);
}

function emptyStore(): IndexStore {
  return {
    format: INDEX_FORMAT,
    model: EMBEDDING_MODEL_ID,
    modelVersion: EMBEDDING_MODEL_VERSION,
    dimensions: EMBEDDING_DIMENSIONS,
    snapshots: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function validSnapshotId(value: unknown, projectId: string): value is SnapshotId {
  return isRecord(value) && value.projectId === projectId && isNonNegativeSafeInteger(value.projectVersion);
}

function validSnapshotPassage(value: unknown): value is SnapshotMembership['passages'][number] {
  if (!isRecord(value)) return false;
  const { entityId, sentenceIndex, text } = value;
  if (
    typeof entityId !== 'string' ||
    !entityId ||
    value.sceneId !== entityId ||
    !isNonNegativeSafeInteger(sentenceIndex) ||
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > MAX_PASSAGE_LENGTH ||
    !isRecord(value.reference)
  ) {
    return false;
  }
  const reference = value.reference;
  if (
    typeof reference.key !== 'string' ||
    reference.key !== vectorKey(entityId, sentenceIndex, text) ||
    (reference.type !== undefined && typeof reference.type !== 'string') ||
    (reference.name !== undefined && typeof reference.name !== 'string') ||
    (reference.filePath !== undefined && typeof reference.filePath !== 'string')
  )
    return false;
  return true;
}

function validIndexStore(value: unknown, projectId: string, keys: Set<string>): value is IndexStore {
  if (
    !isRecord(value) ||
    value.format !== INDEX_FORMAT ||
    value.model !== EMBEDDING_MODEL_ID ||
    value.modelVersion !== EMBEDDING_MODEL_VERSION ||
    value.dimensions !== EMBEDDING_DIMENSIONS ||
    !isRecord(value.snapshots) ||
    Object.hasOwn(value, 'passages') ||
    typeof value.generation !== 'string' ||
    !/^[a-f0-9-]{36}$/u.test(value.generation) ||
    Object.keys(value.snapshots).length > RETAINED_SNAPSHOTS
  )
    return false;

  for (const [key, rawMembership] of Object.entries(value.snapshots)) {
    if (
      !isRecord(rawMembership) ||
      !validSnapshotId(rawMembership.snapshot, projectId) ||
      key !== snapshotKey(rawMembership.snapshot) ||
      !Array.isArray(rawMembership.passages) ||
      typeof rawMembership.updatedAt !== 'string' ||
      !Number.isFinite(Date.parse(rawMembership.updatedAt)) ||
      new Date(rawMembership.updatedAt).toISOString() !== rawMembership.updatedAt
    ) {
      return false;
    }
    const locations = new Set<string>();
    for (const rawPassage of rawMembership.passages) {
      if (!validSnapshotPassage(rawPassage)) return false;
      const location = stableKey(rawPassage.entityId, rawPassage.sentenceIndex);
      if (locations.has(location)) return false;
      locations.add(location);
      keys.add(rawPassage.reference.key);
    }
  }

  return true;
}

function collectionPath(cacheFile: string, generation: string): string {
  return `${cacheFile}.${generation}.zvec`;
}

function vectorMemberships(snapshots: IndexStore['snapshots']): Array<{ key: string; versions: string[] }> {
  const keys = new Map<string, string[]>();
  for (const membership of Object.values(snapshots)) {
    for (const passage of membership.passages) {
      let versions = keys.get(passage.reference.key);
      if (!versions) {
        versions = [];
        keys.set(passage.reference.key, versions);
      }
      versions.push(String(membership.snapshot.projectVersion));
    }
  }
  return [...keys].map(([key, versions]) => ({ key, versions }));
}

async function openStore(cacheFile: string, projectId: string) {
  try {
    const parsed = JSON.parse(await readFile(cacheFile, 'utf8')) as unknown;
    const keys = new Set<string>();
    if (validIndexStore(parsed, projectId, keys) && parsed.generation) {
      const count = keys.size;
      keys.clear();
      return { store: parsed, collection: openVectorCollection(collectionPath(cacheFile, parsed.generation), count) };
    }
  } catch {
    // A missing or invalid published marker/collection is rebuildable, not authoritative data.
  }
  return { store: emptyStore(), collection: undefined };
}

async function loadStore(cacheFile: string, projectId: string, verifySignal?: AbortSignal): Promise<IndexStore> {
  try {
    const { store, collection } = await openStore(cacheFile, projectId);
    try {
      verifySignal?.throwIfAborted();
      if (collection && verifySignal)
        await verifyVectorMemberships(collection, vectorMemberships(store.snapshots), EMBEDDING_DIMENSIONS, verifySignal);
    } finally {
      collection?.closeSync();
    }
    return store;
  } catch {
    verifySignal?.throwIfAborted();
    return emptyStore();
  }
}

async function saveStore(
  cacheFile: string,
  previous: IndexStore,
  snapshots: IndexStore['snapshots'],
  vectors: Map<string, Float32Array>,
  signal: AbortSignal,
): Promise<void> {
  const directory = path.dirname(cacheFile);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const generation = randomUUID();
  const candidate = collectionPath(cacheFile, generation);
  const staging = `${cacheFile}.${generation}.tmp`;
  try {
    await writeVectorCollection(
      candidate,
      EMBEDDING_DIMENSIONS,
      vectorMemberships(snapshots),
      previous.generation ? collectionPath(cacheFile, previous.generation) : undefined,
      vectors,
      signal,
    );
    signal.throwIfAborted();
    await writeFile(staging, `${JSON.stringify({ ...previous, generation, snapshots })}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    signal.throwIfAborted();
    await rename(staging, cacheFile);
  } catch (error) {
    await rm(staging, { force: true }).catch(() => undefined);
    await rm(candidate, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  // Only a successful publication can reclaim old and interrupted candidates. A cleanup failure
  // must not misreport the committed snapshot as failed; the next commit attempts cleanup again.
  const prefix = `${path.basename(cacheFile)}.`;
  for (const filename of await readdir(directory).catch(() => [])) {
    if (!filename.startsWith(prefix) || filename === path.basename(candidate)) continue;
    if (!/^[a-f0-9-]{36}\.(?:zvec|tmp)$/u.test(filename.slice(prefix.length))) continue;
    await rm(path.join(directory, filename), { recursive: true, force: true }).catch(() => undefined);
  }
}

function validatePassage(value: unknown): SemanticPassage {
  const item = parseRecord(value, 'passage', 'invalid_semantic_input');
  if (
    typeof item.entityId !== 'string' ||
    !item.entityId ||
    typeof item.sceneId !== 'string' ||
    item.sceneId !== item.entityId ||
    !Number.isSafeInteger(item.sentenceIndex) ||
    (item.sentenceIndex as number) < 0 ||
    typeof item.text !== 'string' ||
    !item.text.trim() ||
    item.text.length > MAX_PASSAGE_LENGTH
  ) {
    throw errorWithCode('invalid_semantic_passage', 'Passage identity, sentence index, or text is invalid');
  }
  return {
    entityId: item.entityId,
    sceneId: item.sceneId,
    sentenceIndex: item.sentenceIndex as number,
    text: item.text,
    ...(typeof item.type === 'string' ? { type: item.type } : {}),
    ...(typeof item.name === 'string' ? { name: item.name } : {}),
    ...(typeof item.filePath === 'string' ? { filePath: item.filePath } : {}),
  };
}

async function getFeatureExtractor(cacheDirectory: string): Promise<FeaturePipeline> {
  if (!extractorPromise) {
    extractorPromise = (async () => {
      try {
        const transformers = await import('@huggingface/transformers');
        transformers.env.cacheDir = path.join(path.resolve(cacheDirectory), 'semantic', 'models');
        transformers.env.allowLocalModels = true;
        const extractor = await transformers.pipeline('feature-extraction', EMBEDDING_MODEL_ID, {
          revision: EMBEDDING_MODEL_VERSION,
        });
        return extractor as unknown as FeaturePipeline;
      } catch (error) {
        extractorPromise = null;
        throw errorWithCode(
          'semantic_model_unavailable',
          `Could not load ${EMBEDDING_MODEL_ID}@${EMBEDDING_MODEL_VERSION}: ${error instanceof Error ? error.message : String(error)}`,
          error,
        );
      }
    })();
  }
  return extractorPromise;
}

function vectorsFrom(output: FeatureTensor | number[][] | Float32Array, count: number): number[][] {
  if (output instanceof Float32Array) {
    if (count === 1) return [Array.from(output)];
    const rows: number[][] = [];
    for (let i = 0; i < count; i++) rows.push(Array.from(output.slice(i * EMBEDDING_DIMENSIONS, (i + 1) * EMBEDDING_DIMENSIONS)));
    return rows;
  }
  const tolist = (output as FeatureTensor).tolist;
  const list = typeof tolist === 'function' ? tolist.call(output) : (output as number[][]);
  if (!Array.isArray(list)) throw errorWithCode('semantic_invalid_model_output', 'Embedding model returned an unsupported tensor');
  if (list.length > 0 && typeof list[0] === 'number') return [list as number[]];
  return list as number[][];
}

async function embedPassages(texts: readonly string[], cacheDirectory: string, signal: AbortSignal): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (signal.aborted) throw errorWithCode('job_cancelled', 'Semantic embedding was cancelled');
  const extractor = await getFeatureExtractor(cacheDirectory);
  // Preserve the actual source behavior: createOnnxEmbedder prefixes every text, including queries, as passage.
  const output = await extractor(
    texts.map(text => `passage: ${text}`),
    { pooling: 'mean', normalize: true },
  );
  if (signal.aborted) throw errorWithCode('job_cancelled', 'Semantic embedding was cancelled');
  const vectors = vectorsFrom(output, texts.length);
  if (
    vectors.length !== texts.length ||
    vectors.some(vector => vector.length !== EMBEDDING_DIMENSIONS || vector.some(value => !Number.isFinite(value)))
  ) {
    throw errorWithCode(
      'semantic_invalid_model_output',
      `Embedding model must return ${texts.length} finite ${EMBEDDING_DIMENSIONS}-dimensional vectors`,
    );
  }
  return vectors;
}

async function beginIndex(
  request: JobRequest,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ scanned: number; reused: number }> {
  if (
    typeof input.cacheDirectory !== 'string' ||
    typeof input.indexId !== 'string' ||
    input.key !== snapshotKey(request.snapshot) ||
    typeof input.total !== 'number' ||
    !Number.isSafeInteger(input.total) ||
    input.total < 0
  ) {
    throw errorWithCode('invalid_semantic_index_request', 'Index begin request is invalid');
  }
  const cacheFile = cacheFileFor(input.cacheDirectory, request.snapshot.projectId);
  const store = await loadStore(cacheFile, request.snapshot.projectId, signal);
  const build: IndexBuild = {
    store,
    snapshotKey: input.key,
    snapshot: request.snapshot,
    cacheFile,
    vectors: new Map(),
    reusableKeys: new Set(vectorMemberships(store.snapshots).map(row => row.key)),
    liveLocations: new Set(),
    snapshotPassages: new Map(),
    scanned: input.total,
    embedded: 0,
    reused: 0,
  };
  builds.set(input.indexId, build);
  return { scanned: build.scanned, reused: 0 };
}

async function indexBatch(input: Record<string, unknown>, signal: AbortSignal): Promise<{ embedded: number; reused: number }> {
  if (typeof input.indexId !== 'string' || !Array.isArray(input.passages))
    throw errorWithCode('invalid_semantic_index_request', 'Index batch request is invalid');
  const build = builds.get(input.indexId);
  if (!build) throw errorWithCode('semantic_index_build_missing', 'Index build session expired');
  const passages = input.passages.map(validatePassage);
  const pending: Array<{ key: string; passage: SemanticPassage }> = [];
  for (const passage of passages) {
    if (signal.aborted) throw errorWithCode('job_cancelled', 'Semantic index rebuild was cancelled');
    const location = stableKey(passage.entityId, passage.sentenceIndex);
    if (build.liveLocations.has(location))
      throw errorWithCode('duplicate_semantic_passage', `Duplicate passage key: ${passage.entityId}:${passage.sentenceIndex}`);
    build.liveLocations.add(location);
    const key = vectorKey(passage.entityId, passage.sentenceIndex, passage.text);
    build.snapshotPassages.set(location, {
      entityId: passage.entityId,
      sceneId: passage.sceneId,
      sentenceIndex: passage.sentenceIndex,
      text: passage.text,
      reference: {
        key,
        ...(passage.type ? { type: passage.type } : {}),
        ...(passage.name ? { name: passage.name } : {}),
        ...(passage.filePath ? { filePath: passage.filePath } : {}),
      },
    });
    if (build.reusableKeys.has(key)) build.reused++;
    else pending.push({ key, passage });
  }
  for (let offset = 0; offset < pending.length; offset += EMBEDDING_BATCH_SIZE) {
    if (signal.aborted) throw errorWithCode('job_cancelled', 'Semantic index rebuild was cancelled');
    const batch = pending.slice(offset, offset + EMBEDDING_BATCH_SIZE);
    const vectors = await embedPassages(
      batch.map(entry => entry.passage.text),
      String(input.cacheDirectory),
      signal,
    );
    for (const [index, entry] of batch.entries()) {
      const embedding = vectors[index];
      if (!embedding) throw errorWithCode('semantic_invalid_model_output', 'Embedding model returned fewer vectors than passages');
      build.vectors.set(entry.key, Float32Array.from(embedding));
    }
    build.embedded += batch.length;
  }
  return { embedded: pending.length, reused: passages.length - pending.length };
}

function abortIndex(input: Record<string, unknown>): { aborted: boolean } {
  if (typeof input.indexId !== 'string') throw errorWithCode('invalid_semantic_index_request', 'Index abort request is invalid');
  return { aborted: builds.delete(input.indexId) };
}

async function commitIndex(
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ scanned: number; embedded: number; reused: number; removed: number }> {
  if (typeof input.indexId !== 'string') throw errorWithCode('invalid_semantic_index_request', 'Index commit request is invalid');
  const build = builds.get(input.indexId);
  if (!build) throw errorWithCode('semantic_index_build_missing', 'Index build session expired');
  try {
    if (build.snapshotPassages.size !== build.scanned || build.embedded + build.reused !== build.scanned)
      throw errorWithCode('invalid_semantic_index_request', 'Index build is incomplete');
    const previous = build.store.snapshots[build.snapshotKey]?.passages ?? [];
    const removed = previous.filter(passage => !build.liveLocations.has(stableKey(passage.entityId, passage.sentenceIndex))).length;
    const others = Object.entries(build.store.snapshots)
      .filter(([key]) => key !== build.snapshotKey)
      .sort(([, a], [, b]) => b.snapshot.projectVersion - a.snapshot.projectVersion)
      .slice(0, RETAINED_SNAPSHOTS - 1);
    const committed: SnapshotMembership = {
      snapshot: build.snapshot,
      passages: [...build.snapshotPassages.values()],
      updatedAt: new Date().toISOString(),
    };
    const snapshots = Object.fromEntries([...others, [build.snapshotKey, committed]]);
    await saveStore(build.cacheFile, build.store, snapshots, build.vectors, signal);
    return { scanned: build.scanned, embedded: build.embedded, reused: build.reused, removed };
  } finally {
    builds.delete(input.indexId);
  }
}

async function nearest(request: JobRequest, input: Record<string, unknown>, signal: AbortSignal): Promise<{ hits: SemanticPassageHit[] }> {
  if (
    typeof input.cacheDirectory !== 'string' ||
    input.key !== snapshotKey(request.snapshot) ||
    typeof input.query !== 'string' ||
    !Number.isSafeInteger(input.limit) ||
    (input.limit as number) < 1 ||
    (input.limit as number) > 100 ||
    !Array.isArray(input.excludeSceneIds) ||
    input.excludeSceneIds.some(id => typeof id !== 'string') ||
    (input.scope !== undefined && typeof input.scope !== 'string')
  ) {
    throw errorWithCode('invalid_semantic_query', 'Nearest search request is invalid');
  }
  const scope = typeof input.scope === 'string' ? input.scope : undefined;
  if (scope !== undefined) assertProjectPath(scope);
  if (!input.query.trim()) return { hits: [] };
  const cacheFile = cacheFileFor(input.cacheDirectory, request.snapshot.projectId);
  const { store, collection } = await openStore(cacheFile, request.snapshot.projectId);
  try {
    const membership = store.snapshots[input.key];
    if (!membership || !collection)
      throw errorWithCode('semantic_index_missing', 'No semantic passage index exists for this snapshot; rebuild the index first');
    const vectors = await embedPassages([input.query], input.cacheDirectory, signal);
    const query = vectors[0];
    if (!query) throw errorWithCode('semantic_invalid_model_output', 'Embedding model returned no query vector');
    const excluded = new Set(input.excludeSceneIds as string[]);
    const eligible = new Map<string, SnapshotMembership['passages'][number]>();
    for (const passage of membership.passages) {
      if (excluded.has(passage.sceneId)) continue;
      if (scope !== undefined && !(passage.reference.filePath === scope || passage.reference.filePath?.startsWith(`${scope}/`))) continue;
      eligible.set(passage.reference.key, passage);
    }
    const hits: SemanticPassageHit[] = [];
    for (const { key, embedding } of rankVectors(
      collection,
      Float32Array.from(query),
      String(request.snapshot.projectVersion),
      eligible,
      membership.passages.length,
      input.limit as number,
    )) {
      signal.throwIfAborted();
      const passage = eligible.get(key);
      if (!passage) throw errorWithCode('semantic_index_stale', 'Unexpected vector identity');
      hits.push({
        entityId: passage.entityId,
        sceneId: passage.sceneId,
        sentenceIndex: passage.sentenceIndex,
        text: passage.text,
        score: cosineSimilarityDense(query, embedding),
        ...(passage.reference.type ? { type: passage.reference.type } : {}),
        ...(passage.reference.name ? { name: passage.reference.name } : {}),
        ...(passage.reference.filePath ? { filePath: passage.reference.filePath } : {}),
      });
    }
    hits.sort((a, b) => b.score - a.score || a.entityId.localeCompare(b.entityId) || a.sentenceIndex - b.sentenceIndex);
    return { hits: hits.slice(0, input.limit as number) };
  } finally {
    collection?.closeSync();
  }
}

async function contradictionPairs(
  request: JobRequest,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{
  pairs: Array<{
    entityId: string;
    evidenceA: { sceneId: string; sentenceIndex: number; text: string };
    evidenceB: { sceneId: string; sentenceIndex: number; text: string };
    score: number;
  }>;
}> {
  if (
    typeof input.cacheDirectory !== 'string' ||
    input.key !== snapshotKey(request.snapshot) ||
    !Array.isArray(input.groups) ||
    typeof input.minimum !== 'number' ||
    typeof input.maximum !== 'number' ||
    input.minimum > input.maximum
  ) {
    throw errorWithCode('invalid_contradiction_pair_request', 'Contradiction pair request is invalid');
  }
  const cacheFile = cacheFileFor(input.cacheDirectory, request.snapshot.projectId);
  const { store, collection } = await openStore(cacheFile, request.snapshot.projectId);
  try {
    const membership = store.snapshots[input.key];
    if (!membership || !collection) throw errorWithCode('semantic_index_missing', 'No semantic passage index exists for this snapshot');
    const memberByLocation = new Map(membership.passages.map(passage => [stableKey(passage.entityId, passage.sentenceIndex), passage]));
    const output: Array<{
      entityId: string;
      evidenceA: { sceneId: string; sentenceIndex: number; text: string };
      evidenceB: { sceneId: string; sentenceIndex: number; text: string };
      score: number;
    }> = [];
    for (const groupValue of input.groups) {
      if (signal.aborted) throw errorWithCode('job_cancelled', 'Contradiction candidate generation was cancelled');
      const group = parseRecord(groupValue, 'mention group', 'invalid_semantic_input');
      if (typeof group.entityId !== 'string' || !group.entityId || !Array.isArray(group.anchors))
        throw errorWithCode('invalid_contradiction_pair_request', 'Mention group is invalid');
      // The source collector writes each scene+sentence key into a Map; the last duplicate wins.
      const unique = new Map<string, { sceneId: string; sentenceIndex: number }>();
      for (const value of group.anchors) {
        const anchor = parseRecord(value, 'mention anchor', 'invalid_semantic_input');
        if (typeof anchor.sceneId !== 'string' || !Number.isSafeInteger(anchor.sentenceIndex) || (anchor.sentenceIndex as number) < 0)
          continue;
        unique.set(`${anchor.sceneId}:${anchor.sentenceIndex}`, { sceneId: anchor.sceneId, sentenceIndex: anchor.sentenceIndex as number });
      }
      const items: Array<{ sceneId: string; sentenceIndex: number; text: string; embedding: Float32Array }> = [];
      for (const anchor of unique.values()) {
        const passage = memberByLocation.get(stableKey(anchor.sceneId, anchor.sentenceIndex));
        if (!passage) continue;
        const vector = readVectors(collection, [passage.reference.key], EMBEDDING_DIMENSIONS, String(request.snapshot.projectVersion)).get(
          passage.reference.key,
        );
        if (!vector) throw errorWithCode('semantic_index_stale', 'Unexpected vector identity');
        items.push({
          sceneId: anchor.sceneId,
          sentenceIndex: anchor.sentenceIndex,
          text: passage.text,
          embedding: vector,
        });
      }
      for (const [left, a] of items.entries())
        for (const b of items.slice(left + 1)) {
          if (a.sceneId === b.sceneId && a.sentenceIndex === b.sentenceIndex) continue;
          const score = cosineSimilarityDense(a.embedding, b.embedding);
          if (score < (input.minimum as number) || score >= (input.maximum as number)) continue;
          output.push({
            entityId: group.entityId,
            evidenceA: { sceneId: a.sceneId, sentenceIndex: a.sentenceIndex, text: a.text },
            evidenceB: { sceneId: b.sceneId, sentenceIndex: b.sentenceIndex, text: b.text },
            score,
          });
        }
    }
    return { pairs: output };
  } finally {
    collection?.closeSync();
  }
}

async function getReranker(cacheDirectory: string): Promise<ScorePipeline> {
  if (!rerankerPromise) {
    rerankerPromise = (async () => {
      try {
        const transformers = await import('@huggingface/transformers');
        const modelCache = path.join(path.resolve(cacheDirectory), 'semantic', 'models');
        transformers.env.cacheDir = modelCache;
        transformers.env.allowLocalModels = true;
        // Acceptance is isolated from the network: surface exact missing model artifacts.
        if (process.env.CODEXIA_MODEL_ACCEPTANCE_DIAGNOSTICS === '1') transformers.env.allowRemoteModels = false;
        // Transformers.js v4 probes tokenizer metadata without forwarding the pinned
        // revision. A complete cached snapshot must therefore be opened by its
        // exact local path, not by a model ID that may query the moving Hub HEAD.
        const pinnedDirectory = path.join(modelCache, RERANKER_MODEL_ID, RERANKER_MODEL_VERSION);
        const requiredFiles = ['config.json', 'tokenizer_config.json', 'tokenizer.json', 'onnx/model.onnx', 'onnx/model.onnx_data'];
        const availability = await Promise.all(
          requiredFiles.map(async filename => {
            try {
              await access(path.join(pinnedDirectory, filename));
              return true;
            } catch {
              return false;
            }
          }),
        );
        const cachedSnapshotReady = availability.every(Boolean);
        const modelSource = cachedSnapshotReady ? pinnedDirectory : RERANKER_MODEL_ID;
        const sourceOptions = cachedSnapshotReady ? { local_files_only: true } : { revision: RERANKER_MODEL_VERSION };
        const [tokenizer, model] = await Promise.all([
          transformers.AutoTokenizer.from_pretrained(modelSource, sourceOptions),
          transformers.AutoModelForSequenceClassification.from_pretrained(modelSource, {
            ...sourceOptions,
            dtype: 'fp32',
            use_external_data_format: true,
          }),
        ]);
        tokenizerPromise = Promise.resolve(tokenizer as unknown as (text: string[], options: unknown) => unknown);
        return async input => (await model(input as never)) as unknown as { logits: { data: ArrayLike<number> } };
      } catch (error) {
        if (process.env.CODEXIA_MODEL_ACCEPTANCE_DIAGNOSTICS === '1') {
          console.error('[model-acceptance] BGE model load:', error instanceof Error ? (error.stack ?? error.message) : String(error));
        }
        rerankerPromise = null;
        throw errorWithCode(
          'semantic_reranker_unavailable',
          `Could not load ${RERANKER_MODEL_ID}@${RERANKER_MODEL_VERSION}: ${error instanceof Error ? error.message : String(error)}`,
          error,
        );
      }
    })();
  }
  return rerankerPromise;
}

async function rerank(query: string, texts: unknown, cacheDirectory: string, signal: AbortSignal): Promise<{ scores: number[] }> {
  if (
    !Array.isArray(texts) ||
    texts.length > 30 ||
    texts.some(text => typeof text !== 'string' || text.length > MAX_PASSAGE_LENGTH) ||
    codePointLength(query) > MAX_QUERY_LENGTH
  ) {
    throw errorWithCode('invalid_rerank_input', 'Rerank request is outside the configured bounds');
  }
  if (texts.length === 0) return { scores: [] };
  const model = await getReranker(cacheDirectory);
  if (!tokenizerPromise) throw errorWithCode('semantic_reranker_unavailable', 'Reranker tokenizer was not initialized');
  const tokenizer = await tokenizerPromise;
  const scores: number[] = [];
  for (let offset = 0; offset < texts.length; offset += RERANK_BATCH_SIZE) {
    if (signal.aborted) throw errorWithCode('job_cancelled', 'Semantic reranking was cancelled');
    const batch = texts.slice(offset, offset + RERANK_BATCH_SIZE) as string[];
    const input = tokenizer(
      batch.map(() => query),
      { text_pair: batch, padding: true, truncation: true },
    );
    const output = await model(input);
    const logits = output.logits.data;
    const perDoc = logits.length / batch.length;
    if (!Number.isInteger(perDoc) || perDoc < 1) throw errorWithCode('semantic_invalid_model_output', 'Reranker returned malformed logits');
    for (let index = 0; index < batch.length; index++) {
      const score = 1 / (1 + Math.exp(-Number(logits[index * perDoc])));
      if (!Number.isFinite(score)) throw errorWithCode('semantic_invalid_model_output', 'Reranker returned a non-finite score');
      scores.push(score);
    }
  }
  return { scores };
}

async function status(input: Record<string, unknown>, request: JobRequest): Promise<unknown> {
  if (typeof input.cacheDirectory !== 'string')
    throw errorWithCode('invalid_semantic_status_request', 'Status request has no cache directory');
  const cacheFile = cacheFileFor(input.cacheDirectory, request.snapshot.projectId);
  const store = await loadStore(cacheFile, request.snapshot.projectId);
  if (input.key !== snapshotKey(request.snapshot))
    throw errorWithCode('invalid_semantic_status_request', 'Status request has no matching snapshot key');
  const key = input.key;
  const membership = store.snapshots[key];
  return {
    indexAvailable: Boolean(membership),
    passageCount: membership?.passages.length ?? 0,
    modelLoaded: Boolean(extractorPromise),
    rerankerLoaded: Boolean(rerankerPromise),
    indexUpdatedAt: membership?.updatedAt ?? null,
  };
}

installWorkerHandler<unknown, unknown>(async (request: JobRequest, signal) => {
  assertRequest(request, signal);
  const input = parseRecord(request.input, 'worker input', 'invalid_semantic_input');
  try {
    if (request.task === 'semantic.index.begin') return await beginIndex(request, input, signal);
    if (request.task === 'semantic.index.batch') return await indexBatch(input, signal);
    if (request.task === 'semantic.index.commit') return await commitIndex(input, signal);
    if (request.task === 'semantic.index.abort') return abortIndex(input);
    if (request.task === 'semantic.nearest') return await nearest(request, input, signal);
    if (request.task === 'semantic.contradiction-pairs') return await contradictionPairs(request, input, signal);
    if (request.task === 'semantic.embed') {
      if (
        typeof input.cacheDirectory !== 'string' ||
        !Array.isArray(input.texts) ||
        input.texts.length > 32 ||
        input.texts.some(text => typeof text !== 'string' || text.length > MAX_PASSAGE_LENGTH)
      ) {
        throw errorWithCode('invalid_semantic_texts', 'Embedding request is invalid');
      }
      return { vectors: await embedPassages(input.texts as string[], input.cacheDirectory, signal) };
    }
    if (request.task === 'semantic.rerank') {
      if (typeof input.cacheDirectory !== 'string' || typeof input.query !== 'string')
        throw errorWithCode('invalid_rerank_input', 'Rerank request is invalid');
      return await rerank(input.query, input.texts, input.cacheDirectory, signal);
    }
    if (request.task === 'semantic.status') return await status(input, request);
    throw errorWithCode('unsupported_semantic_task', `Unsupported semantic worker task: ${request.task}`);
  } catch (error) {
    if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') throw error;
    throw errorWithCode('semantic_worker_failed', error instanceof Error ? error.message : String(error), error);
  }
});
