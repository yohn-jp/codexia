import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { ChangeOperation, ChangeProposal } from '@codexia/contracts';
import { factDigest, reviewBasis } from '@codexia/contracts/fact-review';
import { CoreError, CoreStore } from '@codexia/core';
import type {
  ChangeSet,
  DocumentId,
  EvidenceId,
  JsonObject,
  KnowledgeNodeId,
  Persistence,
  PersistenceTransaction,
  ProjectId,
} from '@codexia/persistence-contracts';
import { createPostgresPersistence, initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import pg from 'pg';
import { generateOpenWorkZip } from './open-work-export.js';
import { handlePersistenceOperation } from './persistence-routes.js';
import { exportWorkArchive, importWorkArchive, parseWorkArchive } from './work-archive.js';

function required<T>(value: T): NonNullable<T> {
  assert.ok(value !== null && value !== undefined, 'fixture value is missing');
  return value;
}

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required for portable work integration tests');
const persistence = createPostgresPersistence(connectionString);
const core = new CoreStore({ persistence });
before(async () => {
  await initializeFreshPostgresSchema(connectionString);
});
after(() => persistence.close());

test('a portable work round trip reconstitutes manuscript, hierarchy, knowledge, evidence and author state', async () => {
  const projectId = randomUUID() as import('@codexia/persistence-contracts').ProjectId;
  const documentId = randomUUID() as DocumentId;
  const parentId = randomUUID() as DocumentId;
  const nodeId = randomUUID() as KnowledgeNodeId;
  const otherNodeId = randomUUID() as KnowledgeNodeId;
  const evidenceId = randomUUID() as EvidenceId;
  const aliasId = randomUUID() as import('@codexia/persistence-contracts').KnowledgeAliasId;
  const relationId = randomUUID() as import('@codexia/persistence-contracts').KnowledgeRelationId;
  const quote = '東京';
  const markdown = '序章 😀 東京の朝\n';
  await persistence.transaction(async tx => {
    await tx.createProject({ id: projectId, title: '日本語の作品', settings: { theme: 'night' } });
    await tx.createDocument({
      projectId,
      documentId: parentId,
      kind: 'chapter',
      title: '第一章',
      orderKey: '0001',
      markdown: '',
      authorId: 'owner',
      idempotencyKey: `fixture-parent-${parentId}`,
    });
    const scene = await tx.createDocument({
      projectId,
      documentId,
      parentId,
      kind: 'scene',
      title: '始まり',
      orderKey: '0002',
      markdown,
      authorId: 'owner',
      idempotencyKey: `fixture-scene-${documentId}`,
    });
    for (const [id, name] of [
      [nodeId, '東京'],
      [otherNodeId, '都市'],
    ] as const) {
      await tx.saveKnowledgeNode({
        projectId,
        id,
        name,
        type: 'place',
        attributes: { locale: 'ja' },
        status: 'confirmed',
        expectedVersion: null,
      });
    }
    await tx.saveKnowledgeAlias({
      projectId,
      id: aliasId,
      nodeId,
      surface: '東都',
      normalized: '東都',
      scope: null,
      status: 'confirmed',
    });
    await tx.saveKnowledgeRelation({
      projectId,
      id: relationId,
      sourceId: nodeId,
      targetId: otherNodeId,
      type: 'is-a',
      attributes: {},
      validity: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    const fromUtf16 = markdown.indexOf(quote);
    await tx.saveEvidenceAnchor({
      projectId,
      id: evidenceId,
      documentId,
      revisionId: scene.revision.id,
      fromUtf16,
      toUtf16: fromUtf16 + quote.length,
      quoteSha256: createHash('sha256').update(quote).digest('hex'),
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.saveMentionLink({
      projectId,
      evidenceId,
      nodeId,
      status: 'confirmed',
      source: 'author',
      confidence: null,
      extractorVersion: null,
    });
    const assertionId = randomUUID() as import('@codexia/persistence-contracts').AssertionId;
    await tx.saveAssertion({
      projectId,
      id: assertionId,
      proposition: { text: '東京は都市' },
      modality: 'stated',
      perspective: 'narrator',
      narrativeTime: {},
      confidence: 1,
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.linkAssertionEvidence({ projectId, assertionId, evidenceId, role: 'supports' });
    await tx.saveModuleRecord({
      projectId,
      moduleId: 'story',
      key: 'character-corrections',
      value: { editorNote: '保持' },
      expectedVersion: null,
    });
    await tx.saveModuleRecord({
      projectId,
      moduleId: 'assistant',
      key: 'settings',
      value: { provider: 'local', credentials: { apiKey: 'private-api-key' } },
      expectedVersion: null,
    });
    await tx.saveModuleRecord({
      projectId,
      moduleId: 'core.artifacts',
      key: 'meta/scriptorium/modules/publishing/share-grants.jsonl',
      value: { content: 'sensitive-grant' },
      expectedVersion: null,
    });
    await tx.saveModuleRecord({
      projectId,
      moduleId: 'core.authority.proposals',
      key: 'proposal:private',
      value: { draft: 'not portable' },
      expectedVersion: null,
    });
  });
  const archive = await exportWorkArchive(persistence, projectId);
  assert.equal(archive.format, 'codexia-work/v1');
  assert.equal(archive.documents.find(d => d.id === documentId)?.markdown, markdown);
  assert.equal(archive.knowledge.nodes.length, 2);
  assert.deepEqual(
    archive.knowledge.aliases.map(alias => [alias.id, alias.nodeId]),
    [[aliasId, nodeId]],
  );
  assert.deepEqual(
    archive.knowledge.relations.map(relation => [relation.id, relation.sourceId, relation.targetId]),
    [[relationId, nodeId, otherNodeId]],
  );
  assert.deepEqual(
    archive.evidence.anchors.map(anchor => anchor.id),
    [evidenceId],
  );
  assert.deepEqual(
    archive.evidence.mentions.map(mention => [mention.evidenceId, mention.nodeId]),
    [[evidenceId, nodeId]],
  );
  assert.deepEqual(
    archive.evidence.assertionEvidence.map(link => [link.evidenceId, link.role]),
    [[evidenceId, 'supports']],
  );
  assert.deepEqual(archive.evidence.unresolved, { anchors: [], mentions: [], assertionEvidence: [] });
  assert.equal(archive.moduleRecords.length, 1);
  assert.ok(archive.omittedRecords.some(item => item.includes('share-grants')));
  assert.equal(JSON.stringify(archive).includes('sensitive-grant'), false);
  assert.equal(JSON.stringify(archive).includes('not portable'), false);
  assert.equal(JSON.stringify(archive).includes('private-api-key'), false);
  assert.ok(archive.omittedRecords.some(item => item.includes('assistant:settings')));
  const result = await importWorkArchive(persistence, archive, 'owner');
  assert.equal(result.replayed, false);
  assert.notEqual(result.project.id, projectId);
  assert.deepEqual(
    result.project,
    await persistence.read(reader => reader.getProject(result.project.id)),
    'import response must expose the committed version',
  );
  const repeat = await importWorkArchive(persistence, archive, 'owner');
  assert.equal(repeat.replayed, true);
  assert.equal(repeat.project.id, result.project.id);
  const audit = await persistence.read(reader => reader.listProjectAudit(result.project.id, 100));
  assert.equal(audit.entries.length, 1, 'an imported work is one local operation, not one per imported revision');
  assert.equal(audit.entries[0]?.operation, 'project.import');
  assert.equal(audit.entries[0]?.actorId, 'owner');
  assert.equal(audit.entries[0]?.afterVersion, result.project.version);

  const restored = await exportWorkArchive(persistence, result.project.id);
  assert.equal(restored.project.title, archive.project.title);
  assert.deepEqual(restored.project.settings, archive.project.settings);
  assert.deepEqual(
    restored.documents.map(d => [d.id, d.parentId, d.kind, d.title, d.orderKey, d.markdown]),
    archive.documents.map(d => [d.id, d.parentId, d.kind, d.title, d.orderKey, d.markdown]),
  );
  assert.deepEqual(restored.knowledge, archive.knowledge);
  assert.deepEqual(restored.evidence.mentions, archive.evidence.mentions);
  assert.deepEqual(restored.evidence.assertionEvidence, archive.evidence.assertionEvidence);
  assert.equal(restored.evidence.anchors[0]?.id, evidenceId);
  assert.equal(restored.moduleRecords[0]?.value.editorNote, '保持');
});

test('a portable work round trip keeps confirmed links of a since-retired node', async () => {
  const projectId = randomUUID() as ProjectId;
  const nodeId = randomUUID() as KnowledgeNodeId;
  const evidenceId = randomUUID() as EvidenceId;
  const documentId = randomUUID() as DocumentId;
  await persistence.transaction(async tx => {
    await tx.createProject({ id: projectId, title: 'Retired history', settings: {} });
    const { revision } = await tx.createDocument({
      projectId,
      documentId,
      kind: 'scene',
      title: 'Scene',
      orderKey: '0001',
      markdown: 'ABC',
      authorId: 'owner',
      idempotencyKey: `fixture-retired-${documentId}`,
    });
    const node = { projectId, id: nodeId, type: 'place', name: 'Old', attributes: {} };
    await tx.saveKnowledgeNode({ ...node, status: 'confirmed', expectedVersion: null });
    await tx.saveKnowledgeAlias({
      projectId,
      id: randomUUID() as import('@codexia/persistence-contracts').KnowledgeAliasId,
      nodeId,
      surface: 'Older',
      normalized: 'older',
      scope: null,
      status: 'confirmed',
    });
    await tx.saveEvidenceAnchor({
      projectId,
      id: evidenceId,
      documentId,
      revisionId: revision.id,
      fromUtf16: 0,
      toUtf16: 1,
      quoteSha256: createHash('sha256').update('A').digest('hex'),
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.saveMentionLink({
      projectId,
      evidenceId,
      nodeId,
      status: 'confirmed',
      source: 'author',
      confidence: null,
      extractorVersion: null,
    });
    await tx.saveKnowledgeNode({ ...node, status: 'retired', expectedVersion: 1 });
  });
  const archive = await exportWorkArchive(persistence, projectId);
  const imported = await importWorkArchive(persistence, archive, 'owner');
  const copy = await exportWorkArchive(persistence, imported.project.id);
  assert.deepEqual(
    [copy.knowledge.nodes[0]?.status, copy.knowledge.aliases[0]?.status, copy.evidence.mentions[0]?.status],
    ['retired', 'confirmed', 'confirmed'],
  );
});

test('portable export rejects a real PostgreSQL work whose current manuscript bodies alone exceed 8 MiB', async () => {
  const MiB = 1024 * 1024;
  const markdown = '𠮷'.repeat(MiB / 4);
  const project = await persistence.transaction(async tx => {
    const project = await tx.createProject({ title: 'Large manuscript' });
    for (let index = 0; index < 9; index++)
      await tx.createDocument({
        projectId: project.id,
        kind: 'scene',
        title: `Scene ${index}`,
        orderKey: `000${index}`,
        markdown,
        authorId: 'owner',
        idempotencyKey: randomUUID(),
      });
    return project;
  });
  await assert.rejects(exportWorkArchive(persistence, project.id), { status: 413, code: 'WORK_ARCHIVE_TOO_LARGE' });
});

test('portable export stops when a retired source record has no current replacement', async () => {
  for (const [path, code] of [['meta/scriptorium/modules/publishing/episodes.yaml', 'PUBLISHING_MAINTENANCE_REQUIRED']] as const) {
    const project = await core.createProject({ title: `Retired only ${randomUUID()}` });
    await persistence.transaction(tx =>
      tx.saveModuleRecord({
        projectId: project.id,
        moduleId: 'core.artifacts',
        key: path,
        value: { content: 'old' },
        expectedVersion: null,
      }),
    );
    await assert.rejects(exportWorkArchive(persistence, project.id), { code });
    await assert.rejects(generateOpenWorkZip(persistence, project.id, new AbortController().signal), { code });
  }
});

test('portable import keeps deleted mapped hierarchy paths reserved in PostgreSQL', async () => {
  const source = await core.createProject({ title: `Archive reservation ${randomUUID()}` });
  const proposeCreation = async (projectId: ProjectId, input: Parameters<CoreStore['proposeHierarchyCreate']>[1]) => {
    const { snapshot } = await core.observe(projectId);
    return core.proposeHierarchyCreate(projectId, input, {
      projectVersion: snapshot.projectVersion,
      actorId: 'owner',
      idempotencyKey: randomUUID(),
    });
  };
  const approveAndApply = async (changeSet: ChangeSet) => {
    const approved = await persistence.transaction(tx =>
      tx.approveChangeSet({
        projectId: changeSet.projectId,
        changeSetId: changeSet.id,
        expectedVersion: changeSet.version,
        approvedBy: 'owner',
      }),
    );
    await persistence.transaction(tx =>
      tx.applyChangeSet({
        projectId: changeSet.projectId,
        changeSetId: changeSet.id,
        expectedVersion: approved.version,
      }),
    );
  };
  for (const input of [
    { kind: 'volume', id: 'reserve-volume', title: 'Volume' },
    { kind: 'chapter', id: 'reserve-chapter', title: 'Chapter', volumeId: 'reserve-volume' },
    {
      kind: 'scene',
      id: 'reserve-scene',
      title: 'Scene',
      volumeId: 'reserve-volume',
      chapterId: 'reserve-chapter',
      manuscriptBody: 'Retained text',
    },
  ] as const) {
    await approveAndApply((await proposeCreation(source.id, input)).changeSet);
  }

  const archive = await exportWorkArchive(persistence, source.id);
  const imported = await importWorkArchive(persistence, archive, 'owner');
  const { snapshot: deletionSnapshot } = await core.observe(imported.project.id);
  const { changeSet: deletion } = await core.proposeHierarchyDelete(
    imported.project.id,
    {
      kind: 'scene',
      id: 'reserve-scene',
      volumeId: 'reserve-volume',
      chapterId: 'reserve-chapter',
    },
    { projectVersion: deletionSnapshot.projectVersion, actorId: 'owner', idempotencyKey: randomUUID() },
  );
  await approveAndApply(deletion);

  await assert.rejects(
    proposeCreation(imported.project.id, {
      kind: 'scene',
      id: 'reserve-scene',
      title: 'Reused',
      volumeId: 'reserve-volume',
      chapterId: 'reserve-chapter',
    }),
    (error: unknown) => error instanceof CoreError && error.code === 'hierarchy_path_reserved',
  );
  const newScene = await proposeCreation(imported.project.id, {
    kind: 'scene',
    id: 'unused-scene',
    title: 'Unused path',
    volumeId: 'reserve-volume',
    chapterId: 'reserve-chapter',
  });
  await approveAndApply(newScene.changeSet);

  const sourceScene = required(archive.documents.find(document => document.kind === 'scene'));
  assert.ok(
    await persistence.read(reader =>
      reader.getRevision(
        source.id,
        sourceScene.id as DocumentId,
        sourceScene.revisionId as import('@codexia/persistence-contracts').RevisionId,
      ),
    ),
  );
  assert.equal(
    (await exportWorkArchive(persistence, imported.project.id)).documents.some(document => document.id === sourceScene.id),
    false,
  );
  assert.ok(
    await persistence
      .read(reader => reader.listDocuments(imported.project.id))
      .then(documents => documents.some(document => document.title === 'Unused path')),
  );

  // Exercise the transactional guard independently of proposal-time validation:
  // construct an approved hierarchy write and require apply to reject the retained mapping.
  const snapshot = (await core.observe(imported.project.id)).snapshot;
  const path = 'plot/volumes/reserve-volume/chapters/reserve-chapter/scenes/reserve-scene.yaml';
  const operation: ChangeOperation = {
    id: randomUUID(),
    generation: 0,
    projectId: imported.project.id,
    baseProjectVersion: snapshot.projectVersion,
    effect: 'structure',
    reads: [{ path, revision: null }],
    writes: [{ path, revision: null, content: 'id: reserve-scene\ntitle: Reused\n' }],
    message: 'Attempt reserved path',
  };
  const proposal: ChangeProposal = { id: randomUUID(), snapshot, operations: [operation], source: 'author' };
  await assert.rejects(
    core.propose(imported.project.id, proposal),
    (error: unknown) => error instanceof CoreError && error.code === 'hierarchy_path_reserved',
  );
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: imported.project.id,
      moduleId: 'core.authority.proposals',
      key: `proposal:${proposal.id}`,
      value: JSON.parse(
        JSON.stringify({
          proposal,
          state: 'approved',
          approvedOperationIds: [operation.id],
          approvedByOperationId: { [operation.id]: 'owner' },
          applications: [],
          appliedOperationIds: [],
          stale: false,
        }),
      ),
      expectedVersion: null,
    }),
  );
  await assert.rejects(
    core.apply(imported.project.id, operation),
    (error: unknown) => error instanceof CoreError && error.code === 'hierarchy_path_reserved',
  );
});

test('invalid imported references fail without creating a partial work', async () => {
  const projectId = randomUUID() as import('@codexia/persistence-contracts').ProjectId;
  const title = `Invalid archive source ${projectId}`;
  await persistence.transaction(tx => tx.createProject({ id: projectId, title }));
  const archive = await exportWorkArchive(persistence, projectId);
  const corrupt = structuredClone(archive);
  corrupt.documents.push({
    id: randomUUID(),
    parentId: randomUUID(),
    kind: 'scene',
    title: 'Broken',
    orderKey: '0',
    markdown: 'x',
    revisionId: randomUUID(),
  });
  await assert.rejects(importWorkArchive(persistence, corrupt, 'owner'), { status: 400, code: 'INVALID_WORK_ARCHIVE' });
  assert.equal((await exportWorkArchive(persistence, projectId)).documents.length, 0);
  const matchingWork = (await persistence.read(reader => required(reader.listProjectPage).call(reader, 200))).filter(
    project => project.title === title,
  );
  assert.deepEqual(
    matchingWork.map(project => project.id),
    [projectId],
    'a rejected import creates no partial copy',
  );
});

test('review decisions are checked against current evidence and survive a portable round trip with their history', async () => {
  const projectId = randomUUID() as ProjectId;
  const documentId = randomUUID() as DocumentId;
  const evidenceId = randomUUID() as EvidenceId;
  const assertionId = randomUUID() as import('@codexia/persistence-contracts').AssertionId;
  const quoteSha256 = createHash('sha256').update('王都', 'utf8').digest('hex');
  const proposition = { statement: '出生地：王都', fieldName: '出生地', fieldValue: '王都' };
  await persistence.transaction(async tx => {
    await tx.createProject({ id: projectId, title: 'Reviewed work', settings: {} });
    const { revision } = await tx.createDocument({
      projectId,
      documentId,
      kind: 'scene',
      title: 'Reviewed',
      orderKey: '0001',
      markdown: '王都で生まれた。',
      authorId: 'owner',
      idempotencyKey: `review-${documentId}`,
    });
    await tx.saveEvidenceAnchor({
      projectId,
      id: evidenceId,
      documentId,
      revisionId: revision.id,
      fromUtf16: 0,
      toUtf16: 2,
      quoteSha256,
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.saveAssertion({
      projectId,
      id: assertionId,
      proposition,
      modality: 'fact',
      perspective: 'author',
      narrativeTime: {},
      confidence: null,
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.linkAssertionEvidence({ projectId, assertionId, evidenceId, role: 'supports' });
  });
  const basis = reviewBasis(await factDigest(proposition), 'supports', { documentId, quoteSha256 });
  const record = (review: object, expectedVersion: number | null) =>
    handlePersistenceOperation('persistence_assertion_reviews_post', {
      persistence,
      params: { projectId, assertionId },
      query: new URLSearchParams(),
      body: { review: { evidenceId, basis, ...review }, expectedVersion },
      requestHeaders: {},
      requireAuthor: async () => 'owner',
    });
  const code = async (response: ReturnType<typeof record>) => (required(await response).body as { code?: string }).code;
  assert.equal(await code(record({ basis: 'invented', decision: 'keep' }, null)), 'FACT_REVIEW_STALE');
  assert.equal(await code(record({ evidenceId: randomUUID(), decision: 'keep' }, null)), 'FACT_REVIEW_STALE');
  assert.equal(required(await record({ decision: 'checked' }, null)).status, 201);
  // Another screen holding the older history may repeat the choice but not replace it.
  assert.equal(required(await record({ decision: 'checked' }, null)).status, 201);
  assert.equal(await code(record({ decision: 'revise' }, null)), 'FACT_REVIEW_CONFLICT');

  // Saving the assertion applies the same rule to the decisions it carries.
  const put = (saved: object, reviews: object[], expectedVersion: number) =>
    handlePersistenceOperation('persistence_assertion_put', {
      persistence,
      params: { projectId, assertionId },
      query: new URLSearchParams(),
      body: {
        proposition: saved,
        modality: 'fact',
        perspective: 'author',
        status: 'proposed',
        expectedVersion,
        reviews,
      },
      requestHeaders: {},
      requireAuthor: async () => 'owner',
    });
  const overwrite = { evidenceId, basis, decision: 'revise' };
  assert.equal(await code(put(proposition, [overwrite], 1)), 'FACT_REVIEW_CONFLICT');
  assert.equal(await code(put(proposition, [overwrite, overwrite], 1)), 'PERSISTENCE_VALIDATION');
  const next = { statement: '村', fieldName: '出生地', fieldValue: '村' };
  const nextBasis = reviewBasis(await factDigest(next), 'supports', { documentId, quoteSha256 });

  // A decision waits for a concurrent change of the value and is then judged against what was committed.
  const observer = new pg.Client({ connectionString });
  await observer.connect();
  let release!: () => void;
  const released = new Promise<void>(resolve => {
    release = resolve;
  });
  let changed!: () => void;
  const written = new Promise<void>(resolve => {
    changed = resolve;
  });
  const change = persistence.transaction(async tx => {
    await tx.saveAssertion({
      projectId,
      id: assertionId,
      proposition: { statement: '都', fieldName: '出生地', fieldValue: '都' },
      modality: 'fact',
      perspective: 'author',
      narrativeTime: {},
      confidence: null,
      status: 'proposed',
      expectedVersion: 1,
    });
    changed();
    await released;
  });
  try {
    await written;
    const late = code(record({ decision: 'checked' }, null));
    const deadline = Date.now() + 5000;
    while (!(await observer.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'")).rowCount) {
      assert.ok(Date.now() < deadline, 'the decision never waited for the writer lock');
    }
    release();
    assert.equal(await late, 'FACT_REVIEW_STALE');
  } finally {
    release();
    await change;
    await observer.end();
  }
  assert.equal(required(await put(next, [{ evidenceId, basis: nextBasis, decision: 'revise' }], 2)).status, 200);

  const archive = await exportWorkArchive(persistence, projectId);
  const stored = required(archive.moduleRecords.find(item => item.moduleId === 'core.fact-reviews'));
  const earlier = { evidenceId, basis: reviewBasis('0'.repeat(64), 'context', { documentId, quoteSha256 }), decision: 'revise' };
  (stored.value.reviews as object[]).push(earlier);
  const imported = await importWorkArchive(persistence, archive, 'owner');
  const restored = await exportWorkArchive(persistence, imported.project.id);
  assert.deepEqual(restored.moduleRecords, archive.moduleRecords);

  const withReviews = (key: string, reviews: object[]) => ({
    ...archive,
    moduleRecords: [{ moduleId: 'core.fact-reviews', key, value: { reviews } }],
  });
  for (const corrupt of [
    withReviews(randomUUID(), [earlier]),
    withReviews(assertionId, [{ ...earlier, evidenceId: randomUUID() }]),
    withReviews(assertionId, [{ ...earlier, basis: 'invented' }]),
    withReviews(assertionId, [{ ...earlier, decision: 'ignored' }]),
    withReviews(assertionId, Array(1001).fill(earlier)),
  ])
    assert.throws(() => parseWorkArchive(corrupt), { code: 'INVALID_WORK_ARCHIVE' });

  // A full history is reported, not truncated.
  await persistence.transaction(async tx => {
    const current = required(await tx.getModuleRecord(projectId, 'core.fact-reviews', assertionId));
    await tx.saveModuleRecord({
      projectId,
      moduleId: 'core.fact-reviews',
      key: assertionId,
      value: { reviews: Array(1000).fill(earlier) },
      expectedVersion: current.version,
    });
  });
  assert.equal(await code(record({ basis: nextBasis, decision: 'keep' }, null)), 'FACT_REVIEW_LIMIT');
});

test('the longest module key and artifact path round-trip, counted in code points and in UTF-16 units', async () => {
  const source = await core.createProject({ title: `Archive keys ${randomUUID()}` });
  const path = `notes/a${'𠮟'.repeat(507)}.md`;
  assert.equal(path.length, 1024);
  const records: { moduleId: string; key: string; value: JsonObject }[] = [
    { moduleId: 'core.artifacts', key: path, value: { content: '長いパスの本文', encoding: 'utf8' } },
    { moduleId: 'story', key: '𠮟'.repeat(1024), value: { note: '長いキーの記録' } },
  ];
  await persistence.transaction(async tx => {
    for (const record of records) await tx.saveModuleRecord({ projectId: source.id as ProjectId, ...record, expectedVersion: null });
  });
  const archive = await exportWorkArchive(persistence, source.id);
  const imported = await importWorkArchive(persistence, archive, 'owner');
  for (const { moduleId, key, value } of records) {
    const record = await persistence.read(reader => reader.getModuleRecord(imported.project.id, moduleId, key));
    assert.deepEqual(record?.value, value);
    // One more character is over either limit, although the path stays far below 1024 code points.
    const moduleRecords = [{ moduleId, key: `${key}𠮟`, value }];
    assert.throws(() => parseWorkArchive({ ...archive, moduleRecords }), { code: 'INVALID_WORK_ARCHIVE' });
  }
});

test('superseded evidence remains in an explicit unresolved archive section', async () => {
  const projectId = randomUUID() as import('@codexia/persistence-contracts').ProjectId;
  const documentId = randomUUID() as DocumentId;
  const evidenceId = randomUUID() as EvidenceId;
  await persistence.transaction(async tx => {
    await tx.createProject({ id: projectId, title: 'Evidence history' });
    const first = await tx.createDocument({
      projectId,
      documentId,
      kind: 'scene',
      title: 'Evidence',
      orderKey: '0',
      markdown: '猫',
      authorId: 'owner',
      idempotencyKey: `fixture-stale-first-${documentId}`,
    });
    await tx.saveEvidenceAnchor({
      projectId,
      id: evidenceId,
      documentId,
      revisionId: first.revision.id,
      fromUtf16: 0,
      toUtf16: 1,
      quoteSha256: createHash('sha256').update('猫').digest('hex'),
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.saveDocument({
      projectId,
      documentId,
      baseRevisionId: first.revision.id,
      changes: [{ fromUtf16: 0, toUtf16: 1, insert: '' }],
      resultingSha256: createHash('sha256').update('').digest('hex'),
      authorId: 'owner',
      clientId: 'test',
      idempotencyKey: `fixture-stale-second-${documentId}`,
    });
  });
  const archive = await exportWorkArchive(persistence, projectId);
  assert.equal(archive.evidence.anchors.length, 0);
  assert.equal(archive.evidence.unresolved.anchors.length, 1);
  const imported = await importWorkArchive(persistence, archive, 'owner');
  assert.equal(imported.unresolvedAnchors, 1);
  const again = await exportWorkArchive(persistence, imported.project.id);
  assert.equal(again.evidence.unresolved.anchors[0]?.id, evidenceId);
});
test('nested settings arrays never expose sensitive keys in the exported archive', async () => {
  const projectId = randomUUID() as import('@codexia/persistence-contracts').ProjectId;
  await persistence.transaction(tx =>
    tx.createProject({
      id: projectId,
      title: 'Nested settings',
      settings: {
        connections: [[{ apiKey: 'synthetic-secret', label: 'keep' }], { nested: [[{ password: 'synthetic-password', enabled: true }]] }],
        theme: 'night',
      },
    }),
  );
  const archive = await exportWorkArchive(persistence, projectId);
  assert.deepEqual(archive.project.settings, { connections: [[{ label: 'keep' }], { nested: [[{ enabled: true }]] }], theme: 'night' });
  assert.deepEqual(archive.omittedRecords, [
    'project.settings.connections[0][0].apiKey',
    'project.settings.connections[1].nested[0][0].password',
  ]);
  assert.doesNotMatch(JSON.stringify(archive), /synthetic-secret|synthetic-password/);
  const imported = await importWorkArchive(persistence, archive, 'owner');
  assert.deepEqual((await exportWorkArchive(persistence, imported.project.id)).project.settings, archive.project.settings);
});

test('evidence on a deleted document round trips as unresolved without restoring the document', async () => {
  const projectId = randomUUID() as import('@codexia/persistence-contracts').ProjectId;
  const documentId = randomUUID() as DocumentId;
  const evidenceId = randomUUID() as EvidenceId;
  const nodeId = randomUUID() as KnowledgeNodeId;
  const assertionId = randomUUID() as import('@codexia/persistence-contracts').AssertionId;
  await persistence.transaction(async tx => {
    await tx.createProject({ id: projectId, title: 'Deleted evidence source' });
    const created = await tx.createDocument({
      projectId,
      documentId,
      kind: 'scene',
      title: 'Deleted',
      orderKey: '0',
      markdown: '猫',
      authorId: 'owner',
      idempotencyKey: `deleted-evidence-${documentId}`,
    });
    await tx.saveKnowledgeNode({
      projectId,
      id: nodeId,
      type: 'animal',
      name: '猫',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.saveEvidenceAnchor({
      projectId,
      id: evidenceId,
      documentId,
      revisionId: created.revision.id,
      fromUtf16: 0,
      toUtf16: 1,
      quoteSha256: createHash('sha256').update('猫').digest('hex'),
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.saveMentionLink({
      projectId,
      evidenceId,
      nodeId,
      source: 'author',
      confidence: null,
      extractorVersion: null,
      status: 'confirmed',
    });
    await tx.saveAssertion({
      projectId,
      id: assertionId,
      proposition: { nodeId },
      modality: 'stated',
      perspective: 'author',
      narrativeTime: {},
      confidence: null,
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.linkAssertionEvidence({ projectId, assertionId, evidenceId, role: 'supports' });
    const doc = await tx.getDocument(projectId, documentId);
    assert.ok(doc);
    await tx.deleteDocument({ projectId, documentId, expectedVersion: doc.version });
  });
  const archive = await exportWorkArchive(persistence, projectId);
  assert.equal(archive.documents.length, 0);
  assert.equal(archive.evidence.anchors.length, 0);
  assert.deepEqual(
    archive.evidence.unresolved.anchors.map(a => [a.id, a.documentId]),
    [[evidenceId, documentId]],
  );
  assert.deepEqual(
    archive.evidence.unresolved.mentions.map(m => [m.evidenceId, m.nodeId]),
    [[evidenceId, nodeId]],
  );
  assert.deepEqual(archive.evidence.unresolved.assertionEvidence, [{ assertionId, evidenceId, role: 'supports' }]);
  const result = await importWorkArchive(persistence, archive, 'owner');
  const restored = await exportWorkArchive(persistence, result.project.id);
  assert.equal(restored.documents.length, 0);
  assert.deepEqual(restored.evidence.unresolved, archive.evidence.unresolved);
  assert.deepEqual(restored.evidence.assertions, archive.evidence.assertions);
});

test('unresolved evidence links require bundled anchors and graph records before import', async () => {
  const sourceId = randomUUID() as ProjectId;
  const title = `Unresolved link validation ${sourceId}`;
  await persistence.transaction(tx => tx.createProject({ id: sourceId, title }));
  const archive = await exportWorkArchive(persistence, sourceId);
  const anchorId = randomUUID() as EvidenceId;
  const nodeId = randomUUID() as KnowledgeNodeId;
  const assertionId = randomUUID() as import('@codexia/persistence-contracts').AssertionId;
  const unresolvedAnchor = {
    id: anchorId,
    documentId: randomUUID(),
    revisionId: randomUUID(),
    fromUtf16: 0,
    toUtf16: 1,
    quoteSha256: 'a'.repeat(64),
    status: 'orphaned' as const,
  };
  archive.evidence.unresolved.anchors.push(unresolvedAnchor);
  archive.evidence.unresolved.mentions.push({
    evidenceId: anchorId,
    nodeId,
    status: 'confirmed',
    source: 'author',
    confidence: null,
    extractorVersion: null,
  });
  archive.evidence.unresolved.assertionEvidence.push({ assertionId, evidenceId: anchorId, role: 'supports' });
  await assert.rejects(importWorkArchive(persistence, archive, 'owner'), { status: 400, code: 'INVALID_WORK_ARCHIVE' });
  const projects = await persistence.read(reader => required(reader.listProjectPage).call(reader, 200));
  assert.deepEqual(
    projects.filter(project => project.title === title).map(project => project.id),
    [sourceId],
  );

  archive.knowledge.nodes.push({ id: nodeId, type: 'place', name: '旧地点', attributes: {}, status: 'confirmed' });
  archive.evidence.assertions.push({
    id: assertionId,
    proposition: { text: '旧記録' },
    modality: 'stated',
    perspective: 'author',
    narrativeTime: {},
    confidence: null,
    status: 'confirmed',
  });
  const imported = await importWorkArchive(persistence, archive, 'owner');
  const restored = await exportWorkArchive(persistence, imported.project.id);
  assert.deepEqual(restored.evidence.unresolved.anchors, [unresolvedAnchor]);
  assert.deepEqual(restored.evidence.unresolved.mentions, archive.evidence.unresolved.mentions);
  assert.deepEqual(restored.evidence.unresolved.assertionEvidence, archive.evidence.unresolved.assertionEvidence);
});

test('overlapping identical portable import requests replay the committed project', { timeout: 15000 }, async () => {
  const sourceId = randomUUID() as ProjectId;
  await persistence.transaction(tx => tx.createProject({ id: sourceId, title: `Concurrent ${sourceId}` }));
  const archive = await exportWorkArchive(persistence, sourceId);
  let arrivals = 0;
  let release: () => void = () => {};
  const bothReadyToInsert = new Promise<void>(resolve => {
    release = resolve;
  });
  // Both independent PostgreSQL transactions complete their identity lookups
  // before either can attempt the INSERT.
  const overlapping: Persistence = {
    read: work => persistence.read(work),
    transaction: <T>(work: (tx: PersistenceTransaction) => Promise<T>) =>
      persistence.transaction(tx =>
        work(
          new Proxy(tx, {
            get(target, key, receiver) {
              if (key === 'createProject')
                return async (command: Parameters<PersistenceTransaction['createProject']>[0]) => {
                  assert.ok(command.id);
                  assert.equal(await target.getProject(command.id), undefined);
                  arrivals++;
                  if (arrivals === 2) release();
                  await bothReadyToInsert;
                  assert.equal(arrivals, 2);
                  return target.createProject(command);
                };
              const value = Reflect.get(target, key, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          }),
        ),
      ),
    close: async () => {},
  };
  const request = () =>
    handlePersistenceOperation('persistence_import_post', {
      persistence: overlapping,
      params: {},
      query: new URLSearchParams(),
      body: archive,
      requestHeaders: {},
      requireAuthor: async () => 'owner',
    });
  const timer = setTimeout(release, 5000);
  try {
    const responses = await Promise.all([request(), request()]);
    assert.equal(arrivals, 2);
    for (const response of responses) assert.equal(response?.status, 201);
    const results = responses.map(response => required(response).body as Awaited<ReturnType<typeof importWorkArchive>>);
    const [first, second] = [required(results[0]), required(results[1])];
    assert.equal(first.project.id, second.project.id);
    assert.deepEqual(results.map(result => result.replayed).sort(), [false, true]);
    assert.deepEqual(first.project, await persistence.read(reader => reader.getProject(first.project.id)));
    assert.deepEqual(second.project, first.project);
  } finally {
    clearTimeout(timer);
    release();
  }
});

test('a conflicting portable import receipt does not authorize replay or overwrite', async () => {
  const sourceId = randomUUID() as ProjectId;
  await persistence.transaction(tx => tx.createProject({ id: sourceId, title: `Receipt ${sourceId}` }));
  const archive = await exportWorkArchive(persistence, sourceId);
  const imported = await importWorkArchive(persistence, archive, 'owner');
  const original = await persistence.read(reader => reader.getModuleRecord(imported.project.id, 'core.portable.archive', 'import-receipt'));
  assert.ok(original);
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: imported.project.id,
      moduleId: 'core.portable.archive',
      key: 'import-receipt',
      value: { payloadSha256: 'different', archiveFormat: archive.format },
      expectedVersion: 1,
    }),
  );
  const before = await persistence.read(reader => reader.getProject(imported.project.id));
  await assert.rejects(importWorkArchive(persistence, archive, 'owner'), { status: 409, code: 'WORK_IMPORT_CONFLICT' });
  assert.deepEqual(await persistence.read(reader => reader.getProject(imported.project.id)), before);
  const corrupted = await persistence.read(reader =>
    reader.getModuleRecord(imported.project.id, 'core.portable.archive', 'import-receipt'),
  );
  assert.ok(corrupted);
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: imported.project.id,
      moduleId: 'core.portable.archive',
      key: 'import-receipt',
      value: { ...original.value, archiveFormat: 'wrong-format' },
      expectedVersion: corrupted.version,
    }),
  );
  await assert.rejects(importWorkArchive(persistence, archive, 'owner'), { status: 409, code: 'WORK_IMPORT_CONFLICT' });
});

test('vocabulary is saved only on approval, keeps its Revision and follows it into an imported work', async () => {
  const markdown = '彼は口を閉ざした。';
  const create = async (title: string) =>
    persistence.transaction(async tx => {
      const created = await tx.createProject({ title });
      const { document, revision } = await tx.createDocument({
        projectId: created.id,
        kind: 'scene',
        title: '沈黙',
        orderKey: '0001',
        markdown,
        authorId: 'owner',
        idempotencyKey: randomUUID(),
      });
      return { projectId: created.id, document, revision };
    });
  const { projectId, document, revision } = await create('語彙');
  const other = await create('別の作品');
  const options = async (idempotencyKey: string) => ({
    snapshot: (await core.status(projectId)) as import('@codexia/contracts').SnapshotId,
    actorId: 'owner',
    idempotencyKey,
  });
  const page = { offset: 0, limit: 100 };
  const source = { documentId: document.id, fromUtf16: 2, toUtf16: 8, quote: '口を閉ざした' };
  const save = { operation: 'save' as const, entry: { expression: '口を閉ざす', rating: 'like' as const, source } };
  const apply = async (changeSet: ChangeSet) => {
    const approved = await persistence.transaction(tx =>
      tx.approveChangeSet({ projectId, changeSetId: changeSet.id, expectedVersion: changeSet.version, approvedBy: 'owner' }),
    );
    await persistence.transaction(tx => tx.applyChangeSet({ projectId, changeSetId: approved.id, expectedVersion: approved.version }));
  };

  for (const [input, code] of [
    [{ ...source, quote: '口を開いた' }, 'vocabulary_quote_mismatch'],
    [{ ...source, documentId: other.document.id }, 'vocabulary_source_not_found'],
    // `slice` would cut an end past the text down to the same quote.
    [{ ...source, toUtf16: markdown.length + 5, quote: markdown.slice(2) }, 'vocabulary_quote_mismatch'],
  ] as const) {
    await assert.rejects(
      core.proposeVocabularyChange(
        projectId,
        { operation: 'save', entry: { expression: '口', source: input } },
        await options(randomUUID()),
      ),
      { code },
    );
  }

  // The limit counts code points, so 1000 astral characters are accepted.
  await core.proposeVocabularyChange(projectId, { operation: 'save', entry: { expression: '😀'.repeat(1000) } }, await options('astral'));
  const proposed = await core.proposeVocabularyChange(projectId, save, await options('save-1'));
  assert.equal((await core.listVocabulary(projectId, page)).total, 0, 'a proposal is not reflected before approval');
  await apply(proposed.changeSet);
  const replay = await core.proposeVocabularyChange(projectId, save, await options('save-1'));
  assert.equal(replay.replayed, true);
  await apply(
    (await core.proposeVocabularyChange(projectId, { operation: 'save', entry: { expression: '言葉を失う' } }, await options('save-2')))
      .changeSet,
  );

  const unchanged = await exportWorkArchive(persistence, projectId);
  for (const broken of [{ toUtf16: markdown.length + 1 }, { fromUtf16: 3 }]) {
    const tampered = structuredClone(unchanged);
    const record = required(tampered.moduleRecords.find(item => item.moduleId === 'vocabulary' && item.value.source));
    Object.assign(record.value.source as object, broken);
    await assert.rejects(importWorkArchive(persistence, tampered, 'owner'), { code: 'INVALID_WORK_ARCHIVE' });
  }
  const copied = await importWorkArchive(persistence, unchanged, 'owner');
  const copy = (await core.listVocabulary(copied.project.id, page)).entries.find(entry => entry.source);
  assert.equal(copy?.source?.state, 'current');
  assert.equal(copy?.source?.quote, '口を閉ざした');
  assert.notEqual(copy?.source?.revisionId, revision.id);

  // Corrupted durable records must never render a different quote, even if loaded from a prior backup.
  const entry = required((await core.listVocabulary(projectId, page)).entries.find(item => item.source));
  const pool = new pg.Pool({ connectionString });
  try {
    const record = required(await persistence.read(reader => reader.getModuleRecord(projectId, 'vocabulary', entry.id)));
    for (const invalid of [{ quoteSha256: '0'.repeat(64) }, { toUtf16: markdown.length + 1 }]) {
      await pool.query('UPDATE module_record SET value = $4::jsonb WHERE project_id=$1 AND module_id=$2 AND key=$3', [
        projectId,
        'vocabulary',
        entry.id,
        JSON.stringify({ ...record.value, source: { ...(record.value.source as JsonObject), ...invalid } }),
      ]);
      const observed = required((await core.listVocabulary(projectId, page)).entries.find(item => item.id === entry.id));
      assert.equal(observed.source?.state, 'unavailable');
      assert.equal(observed.source?.quote, undefined);
      assert.equal(observed.source?.before, undefined);
      assert.equal(observed.source?.after, undefined);
    }
    await pool.query('UPDATE module_record SET value = $4::jsonb WHERE project_id=$1 AND module_id=$2 AND key=$3', [
      projectId,
      'vocabulary',
      entry.id,
      JSON.stringify(record.value),
    ]);
  } finally {
    await pool.end();
  }

  await persistence.transaction(tx =>
    tx.saveDocument({
      projectId,
      documentId: document.id,
      baseRevisionId: revision.id,
      changes: [{ fromUtf16: 0, toUtf16: markdown.length, insert: '彼は黙った。' }],
      resultingSha256: createHash('sha256').update('彼は黙った。', 'utf8').digest('hex'),
      authorId: 'owner',
      clientId: 'test',
      idempotencyKey: randomUUID(),
    }),
  );
  const listed = await core.listVocabulary(projectId, page);
  assert.equal(listed.total, 2);
  const kept = required(listed.entries.find(entry => entry.source));
  assert.equal(kept.source?.state, 'previous');
  assert.equal(`${kept.source?.before}|${kept.source?.quote}|${kept.source?.after}`, '彼は|口を閉ざした|。');

  const rewritten = await importWorkArchive(persistence, await exportWorkArchive(persistence, projectId), 'owner');
  const orphan = (await core.listVocabulary(rewritten.project.id, page)).entries.find(entry => entry.source);
  assert.equal(orphan?.source?.state, 'unavailable', 'an earlier Revision is not re-anchored');
  assert.equal(orphan?.source?.quote, undefined);

  await apply(
    (await core.proposeVocabularyChange(projectId, { operation: 'remove', entryId: kept.id }, await options('remove-1'))).changeSet,
  );
  assert.equal((await core.listVocabulary(projectId, page)).total, 1);
});
