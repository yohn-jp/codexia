import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { type ModuleActionContext, NATIVE_OPERATION_TEXT } from '@codexia/contracts';
import { CoreStore } from '@codexia/core';
import type {
  ChangeSet,
  ChangeSetOperation,
  DocumentId,
  EvidenceId,
  KnowledgeNodeId,
  Persistence,
  PersistenceReader,
  ProjectId,
} from '@codexia/persistence-contracts';
import { createPostgresPersistence, initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import { httpContract } from './http-contract.js';
import { createNativeKnowledgeActions } from './native-knowledge-actions.js';
import {
  applyNativeChangeSet,
  approveNativeChangeSet,
  getNativeChangeSet,
  getNativeEvidenceAnchor,
  listNativeEvidenceForDocument,
  listNativeKnowledgeNodes,
  NativeKnowledgeServiceError,
  proposeNativeKnowledgeChange,
  readNativeKnowledge,
  rejectNativeChangeSet,
} from './native-knowledge-service.js';
import { handlePersistenceOperation } from './persistence-routes.js';

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL ?? 'postgres://codexia:codexia@127.0.0.1:55440/codexia_test';
let persistence = createPostgresPersistence(connectionString);
before(() => initializeFreshPostgresSchema(connectionString));
after(() => persistence.close());

async function project(title: string) {
  return persistence.transaction(tx => tx.createProject({ title: `${title}-${randomUUID()}` }));
}
type NodeOperation = Extract<ChangeSetOperation, { type: 'knowledge.node.save' }>;
function nodeOperation(projectId: ProjectId, name: string, id = randomUUID() as KnowledgeNodeId): NodeOperation {
  return {
    type: 'knowledge.node.save',
    command: { projectId, id, type: 'person', name, attributes: {}, status: 'proposed', expectedVersion: null },
  };
}

test('Knowledge browse cursors round trip the longest legal names with filter, project and version binding', async () => {
  const p = await project('knowledge-cursor');
  const names = ['A' + '\u0001'.repeat(511), '𠮷'.repeat(512)];
  for (const name of names) {
    const query = Array.from(name).slice(0, 64).join('');
    const ids = [randomUUID(), randomUUID()] as KnowledgeNodeId[];
    await persistence.transaction(async tx => {
      for (const id of ids) await tx.saveKnowledgeNode(nodeOperation(p.id, name, id).command);
    });
    const page = await listNativeKnowledgeNodes(persistence, p.id, { query, limit: 1 });
    assert.equal(page.nodes.length, 1);
    assert.ok(page.nextCursor && page.nextCursor.length <= 4096);
    const next = await listNativeKnowledgeNodes(persistence, p.id, {
      query,
      limit: 1,
      cursor: page.nextCursor,
      projectVersion: page.projectVersion,
    });
    assert.deepEqual(new Set([...page.nodes, ...next.nodes].map(node => node.id)), new Set(ids));
    assert.equal(next.nextCursor, null);
    await assert.rejects(listNativeKnowledgeNodes(persistence, p.id, { query: 'changed', cursor: page.nextCursor }), {
      code: 'invalid_cursor',
    });
    await assert.rejects(
      listNativeKnowledgeNodes(persistence, p.id, { query, cursor: page.nextCursor, projectVersion: page.projectVersion + 1 }),
      { code: 'invalid_cursor' },
    );
    await assert.rejects(listNativeKnowledgeNodes(persistence, randomUUID() as ProjectId, { query, cursor: page.nextCursor }), {
      code: 'invalid_cursor',
    });
  }
});

test('only author review reads include private Publishing ChangeSets and receipts', async () => {
  const p = await project('private-publishing-review');
  const ordinary = await proposeNativeKnowledgeChange({
    persistence,
    projectId: p.id,
    projectVersion: p.version,
    actorId: 'reviewer',
    idempotencyKey: 'ordinary',
    operations: [nodeOperation(p.id, 'Visible character')],
  });
  const share = {
    version: 1,
    grantVersion: 1,
    revocationVersion: 0,
    id: 'private-review-grant',
    label: 'Private proofreading',
    tokenHash: createHash('sha256').update('test share descriptor').digest('hex'),
    scope: { kind: 'chapter', id: 'proofreading-chapter' },
    createdAt: '2026-04-01T10:00:00.000Z',
    expiresAt: '2026-04-02T10:00:00.000Z',
  };
  const identity = JSON.stringify(['publishing', 'share-grants']);
  const privateReview = await persistence.transaction(tx =>
    tx.createChangeSet({
      projectId: p.id,
      authorId: 'reviewer',
      idempotencyKey: 'publishing-share',
      operations: [
        {
          type: 'module.record.save',
          command: {
            projectId: p.id,
            moduleId: 'publishing',
            key: 'share-grants',
            value: { version: 1, grants: [share] },
            expectedVersion: null,
          },
        },
      ],
      readSet: [{ resource: 'module_record', id: identity, expectedVersion: null }],
      writeSet: [{ resource: 'module_record', id: identity }],
      provenance: { source: 'publishing.native', actorId: 'reviewer', details: { projectVersion: p.version } },
    }),
  );
  const approved = await approveNativeChangeSet(persistence, p.id, privateReview.changeSet.id, 1, 'reviewer');
  await applyNativeChangeSet(persistence, p.id, approved.id, approved.version);

  const route = (changeSetId: string | undefined, canReviewPrivateChangeSets: boolean) =>
    handlePersistenceOperation(changeSetId ? 'persistence_changeset_get' : 'persistence_changesets_get', {
      persistence,
      params: { projectId: p.id, ...(changeSetId ? { changeSetId } : {}) },
      query: new URLSearchParams('limit=1'),
      body: null,
      requestHeaders: {},
      canReviewPrivateChangeSets,
      async requireAuthor() {
        assert.fail("GET must use the host's verified review permission");
      },
    });
  const externalList = await route(undefined, false);
  assert.equal(externalList?.status, 200);
  assert.deepEqual(
    (externalList.body as { changeSets: Array<{ id: string }> }).changeSets.map(set => set.id),
    [ordinary.changeSet.id],
  );
  assert.equal((await route(approved.id, false))?.status, 404);
  assert.equal((await route(ordinary.changeSet.id, false))?.status, 200);

  const authorList = await route(undefined, true);
  assert.equal(authorList?.status, 200);
  assert.deepEqual(
    (authorList.body as { changeSets: Array<{ id: string }> }).changeSets.map(set => set.id),
    [approved.id],
  );
  const authorDetail = await route(approved.id, true);
  assert.equal(authorDetail?.status, 200);
  assert.match(JSON.stringify((authorDetail.body as { receipt: unknown }).receipt), /Private proofreading/);

  const port = { persistence, projectId: p.id, actorId: 'reviewer', canReviewPrivateChangeSets: true, authorizeProposal: async () => {} };
  const actions = createNativeKnowledgeActions({ ...port, origin: 'external-agent' });
  const unusedAccess = async () => assert.fail('review reads do not use other module capabilities');
  const context: ModuleActionContext = {
    projectId: p.id,
    reader: await new CoreStore({ persistence }).reader(p.id),
    signal: new AbortController().signal,
    invoke: unusedAccess,
    listActions: unusedAccess,
    linkedReader: unusedAccess,
    propose: unusedAccess,
    runJob: unusedAccess,
  };
  const relevant = actions.find(action => action.id === 'core.changesets.list');
  assert.ok(relevant);
  const externalActionList = await relevant.invoke({ limit: 1 }, context);
  assert.ok(externalActionList.ok);
  assert.deepEqual(
    (externalActionList.data as { changeSets: Array<{ id: string }> }).changeSets.map(set => set.id),
    [ordinary.changeSet.id],
  );
  assert.equal((externalActionList.data as { hasMore: boolean }).hasMore, false);
  const nextPage = await relevant.invoke({ limit: 1, offset: 1 }, context);
  assert.ok(nextPage.ok);
  assert.deepEqual(nextPage.data, { current: true, changeSets: [], hasMore: false });
  const ownerActionList = createNativeKnowledgeActions({ ...port, origin: 'author' }).find(action => action.id === 'core.changesets.list');
  assert.ok(ownerActionList);
  const firstPage = await ownerActionList.invoke({ limit: 1 }, context);
  const secondPage = await ownerActionList.invoke({ limit: 1, offset: 1 }, context);
  assert.ok(firstPage.ok && secondPage.ok);
  assert.equal((firstPage.data as { hasMore: boolean }).hasMore, true);
  assert.notDeepEqual((firstPage.data as { changeSets: unknown }).changeSets, (secondPage.data as { changeSets: unknown }).changeSets);
  const get = actions.find(action => action.id === 'core.changeset.get');
  assert.ok(get);
  const externalActionDetail = await get.invoke({ changeSetId: approved.id }, context);
  assert.ok(externalActionDetail.ok);
  assert.equal(externalActionDetail.data, null);
  const authorGet = createNativeKnowledgeActions({ ...port, origin: 'author' }).find(action => action.id === 'core.changeset.get');
  assert.ok(authorGet);
  const authorActionDetail = await authorGet.invoke({ changeSetId: approved.id }, context);
  assert.ok(authorActionDetail.ok);
  assert.match(JSON.stringify((authorActionDetail.data as { receipt: unknown }).receipt), /Private proofreading/);
});

test('native proposals stay noncanonical until approval, apply atomically, and retain durable receipts', async () => {
  const p = await project('native-proposal');
  const operation = nodeOperation(p.id, 'Luna');
  const submitted = await proposeNativeKnowledgeChange({
    persistence,
    projectId: p.id,
    projectVersion: p.version,
    actorId: 'reviewer',
    origin: 'external-agent',
    idempotencyKey: 'native-create-1',
    operations: [operation],
  });
  assert.equal(submitted.changeSet.provenance.details.origin, 'external-agent');
  const replay = await proposeNativeKnowledgeChange({
    persistence,
    projectId: p.id,
    projectVersion: p.version,
    actorId: 'reviewer',
    origin: 'external-agent',
    idempotencyKey: 'native-create-1',
    operations: [operation],
  });
  assert.equal(replay.replayed, true);
  assert.equal(await persistence.read(reader => reader.getKnowledgeNode(p.id, operation.command.id)), undefined);
  const approved = await approveNativeChangeSet(persistence, p.id, submitted.changeSet.id, submitted.changeSet.version, 'author');
  const applied = await applyNativeChangeSet(persistence, p.id, approved.id, approved.version);
  assert.equal(applied.changeSet.status, 'applied');
  assert.equal((await persistence.read(reader => reader.getKnowledgeNode(p.id, operation.command.id)))?.name, 'Luna');
  assert.equal((await applyNativeChangeSet(persistence, p.id, approved.id, approved.version)).replayed, true);
  const replayAfterApply = await proposeNativeKnowledgeChange({
    persistence,
    projectId: p.id,
    projectVersion: p.version,
    actorId: 'reviewer',
    origin: 'external-agent',
    idempotencyKey: 'native-create-1',
    operations: [operation],
  });
  assert.equal(replayAfterApply.replayed, true);
  assert.equal(replayAfterApply.changeSet.id, submitted.changeSet.id);
  assert.equal(replayAfterApply.changeSet.status, 'applied');
  const prior = persistence;
  await prior.close();
  persistence = createPostgresPersistence(connectionString);
  const durable = await getNativeChangeSet(persistence, p.id, approved.id);
  assert.equal(durable?.receipt?.changeSet.status, 'applied');
  assert.equal(durable?.receipt?.results.length, 1);
});

test('native proposal action replays the original PostgreSQL record under a newer reader', async () => {
  const p = await project('native-action-replay');
  const core = new CoreStore({ persistence });
  const unusedAccess = async () => assert.fail('native proposal does not use other module capabilities');
  const context: ModuleActionContext = {
    projectId: p.id,
    reader: await core.reader(p.id),
    signal: new AbortController().signal,
    invoke: unusedAccess,
    listActions: unusedAccess,
    linkedReader: unusedAccess,
    propose: unusedAccess,
    runJob: unusedAccess,
  };
  const actions = createNativeKnowledgeActions({
    persistence,
    projectId: p.id,
    actorId: 'external-proposer',
    origin: 'external-agent',
    authorizeProposal: async () => {},
  });
  const action = actions.find(action => action.id === 'core.knowledge.propose');
  assert.ok(action);
  const operation = nodeOperation(p.id, 'Original proposal');
  const request = { projectVersion: context.reader.snapshot.projectVersion, idempotencyKey: 'action-replay', operations: [operation] };
  const original = await action.invoke(request, context);
  assert.ok(original.ok);
  const submitted = original.data as { changeSet: ChangeSet; replayed: boolean };
  assert.equal(submitted.replayed, false);
  assert.equal(submitted.changeSet.status, 'proposed');
  assert.equal(submitted.changeSet.provenance.details.projectVersion, p.version);

  const updated = await persistence.transaction(tx =>
    tx.updateProject({ projectId: p.id, expectedVersion: p.version, title: 'Intervening edit' }),
  );
  const newer = { ...context, reader: await core.reader(p.id) };
  assert.ok(updated.version > request.projectVersion);
  assert.equal(newer.reader.snapshot.projectVersion, updated.version);

  const replay = await action.invoke(request, newer);
  assert.ok(replay.ok, replay.ok ? undefined : replay.error.code);
  assert.deepEqual(replay.snapshot, newer.reader.snapshot);
  assert.deepEqual(replay.data, { changeSet: submitted.changeSet, replayed: true });

  const changed = await action.invoke(
    {
      ...request,
      operations: [{ ...operation, command: { ...operation.command, name: 'Changed proposal' } }],
    },
    newer,
  );
  assert.ok(!changed.ok);
  assert.equal(changed.error.code, 'idempotency_conflict');
  assert.deepEqual(await persistence.read(reader => reader.listChangeSets(p.id)), [submitted.changeSet]);
  assert.equal(await persistence.read(reader => reader.getKnowledgeNode(p.id, operation.command.id)), undefined);
});

test('native proposals accept exactly the operation count and UTF-8 JSON byte bounds', async () => {
  const schema = httpContract.schemas.find(({ $id }) => $id === 'urn:codexia:http-contract:NativeOperationText');
  assert.ok(schema);
  assert.deepEqual({ minLength: schema.minLength, maxLength: schema.maxLength, pattern: schema.pattern }, NATIVE_OPERATION_TEXT);
  const p = await project('native-bounds');
  const propose = (idempotencyKey: string, operations: ChangeSetOperation[]) =>
    proposeNativeKnowledgeChange({
      persistence,
      projectId: p.id,
      projectVersion: p.version,
      actorId: 'actor',
      idempotencyKey,
      operations,
    });
  const nodes = (count: number) => Array.from({ length: count }, (_, index) => nodeOperation(p.id, `node-${index}`));
  // Japanese is three bytes per character, so the byte bound differs from the string length.
  const sized = (bytes: number) => {
    const operation = nodeOperation(p.id, 'sized');
    operation.command.attributes = { note: 'あ' };
    operation.command.attributes.note += 'a'.repeat(bytes - Buffer.byteLength(JSON.stringify([operation]), 'utf8'));
    return [operation];
  };
  await assert.doesNotReject(propose('count-limit', nodes(50)));
  await assert.rejects(propose('count-over', nodes(51)), NativeKnowledgeServiceError);
  await assert.doesNotReject(propose('bytes-limit', sized(256_000)));
  await assert.rejects(propose('bytes-over', sized(256_001)), NativeKnowledgeServiceError);
  await assert.doesNotReject(propose('text-limit', [nodeOperation(p.id, '𠮷'.repeat(512))]));
  await assert.rejects(propose('text-over', [nodeOperation(p.id, '𠮷'.repeat(513))]), NativeKnowledgeServiceError);
  await assert.rejects(propose('text-blank', [nodeOperation(p.id, ' \t\n')]), NativeKnowledgeServiceError);
});

test('native snapshot scope, rollback, rejection, and stale source fences fail closed', async () => {
  const p = await project('native-stale');
  const foreign = await project('native-foreign');
  await assert.rejects(
    readNativeKnowledge(persistence, p.id, p.version + 1, async () => true),
    NativeKnowledgeServiceError,
  );
  await assert.rejects(
    proposeNativeKnowledgeChange({
      persistence,
      projectId: p.id,
      projectVersion: p.version,
      actorId: 'actor',
      idempotencyKey: 'mixed-project',
      operations: [nodeOperation(foreign.id, 'foreign')],
    }),
    NativeKnowledgeServiceError,
  );
  const forged = {
    ...nodeOperation(p.id, 'forged'),
    command: { ...nodeOperation(p.id, 'forged').command, authorId: 'attacker' },
  } as unknown as ChangeSetOperation;
  await assert.rejects(
    proposeNativeKnowledgeChange({
      persistence,
      projectId: p.id,
      projectVersion: p.version,
      actorId: 'actor',
      idempotencyKey: 'forged-actor',
      operations: [forged],
    }),
    NativeKnowledgeServiceError,
  );

  const rejected = await proposeNativeKnowledgeChange({
    persistence,
    projectId: p.id,
    projectVersion: p.version,
    actorId: 'actor',
    idempotencyKey: 'reject-me',
    operations: [nodeOperation(p.id, 'rejected')],
  });
  await rejectNativeChangeSet(persistence, p.id, rejected.changeSet.id, rejected.changeSet.version, 'author');
  assert.equal(
    await persistence.read(reader => reader.getKnowledgeNode(p.id, (rejected.changeSet.operations[0] as NodeOperation).command.id)),
    undefined,
  );

  const rollbackNode = nodeOperation(p.id, 'must-rollback');
  const source = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: p.id,
      kind: 'scene',
      title: 'Evidence',
      orderKey: '1',
      markdown: 'e',
      authorId: 'author',
      idempotencyKey: 'rollback-document',
    }),
  );
  const evidenceId = randomUUID() as import('@codexia/persistence-contracts').EvidenceId;
  await persistence.transaction(tx =>
    tx.saveEvidenceAnchor({
      projectId: p.id,
      id: evidenceId,
      documentId: source.document.id,
      revisionId: source.revision.id,
      fromUtf16: 0,
      toUtf16: 1,
      quoteSha256: createHash('sha256').update('e').digest('hex'),
      status: 'proposed',
      expectedVersion: null,
    }),
  );
  const current = await persistence.read(reader => reader.getProject(p.id));
  assert.ok(current);
  const badLink: ChangeSetOperation = {
    type: 'evidence.mention.save',
    command: {
      projectId: p.id,
      evidenceId,
      nodeId: randomUUID() as KnowledgeNodeId,
      status: 'proposed',
      source: 'external',
      confidence: null,
      extractorVersion: null,
    },
  };
  await assert.rejects(
    proposeNativeKnowledgeChange({
      persistence,
      projectId: p.id,
      projectVersion: current.version,
      actorId: 'actor',
      idempotencyKey: 'bad-link',
      operations: [rollbackNode, badLink],
    }),
  );
  const aliasCommand = {
    projectId: p.id,
    nodeId: rollbackNode.command.id,
    surface: 'same',
    normalized: 'same',
    scope: null,
    status: 'confirmed' as const,
  };
  const aliases: ChangeSetOperation[] = [1, 2].map(() => ({
    type: 'knowledge.alias.save' as const,
    command: { ...aliasCommand, id: randomUUID() as import('@codexia/persistence-contracts').KnowledgeAliasId },
  }));
  const rollback = await proposeNativeKnowledgeChange({
    persistence,
    projectId: p.id,
    projectVersion: current.version,
    actorId: 'actor',
    idempotencyKey: 'rollback',
    operations: [rollbackNode, ...aliases],
  });
  const approved = await approveNativeChangeSet(persistence, p.id, rollback.changeSet.id, rollback.changeSet.version, 'author');
  await assert.rejects(applyNativeChangeSet(persistence, p.id, approved.id, approved.version));
  assert.equal(await persistence.read(reader => reader.getKnowledgeNode(p.id, rollbackNode.command.id)), undefined);

  const beforeStale = await persistence.read(reader => reader.getProject(p.id));
  assert.ok(beforeStale);
  const stale = await proposeNativeKnowledgeChange({
    persistence,
    projectId: p.id,
    projectVersion: beforeStale.version,
    actorId: 'actor',
    idempotencyKey: 'stale',
    operations: [nodeOperation(p.id, 'stale')],
  });
  await persistence.transaction(tx =>
    tx.saveKnowledgeNode({
      projectId: p.id,
      id: randomUUID() as KnowledgeNodeId,
      type: 'person',
      name: 'intervening',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    }),
  );
  await assert.rejects(approveNativeChangeSet(persistence, p.id, stale.changeSet.id, stale.changeSet.version, 'author'), {
    code: 'conflict',
  });
  assert.equal((await persistence.read(reader => reader.getChangeSet(p.id, stale.changeSet.id)))?.status, 'proposed');
  const rejectedStale = await rejectNativeChangeSet(persistence, p.id, stale.changeSet.id, stale.changeSet.version, 'author');
  assert.equal(rejectedStale.status, 'rejected');
  assert.equal(
    await persistence.read(reader => reader.getKnowledgeNode(p.id, (stale.changeSet.operations[0] as NodeOperation).command.id)),
    undefined,
  );
});

test('existing alias upserts capture presence and replay unchanged after application', async () => {
  const p = await project('native-upsert');
  const node = nodeOperation(p.id, 'Alias node');
  const aliasId = randomUUID() as import('@codexia/persistence-contracts').KnowledgeAliasId;
  const alias: Extract<ChangeSetOperation, { type: 'knowledge.alias.save' }> = {
    type: 'knowledge.alias.save',
    command: { projectId: p.id, id: aliasId, nodeId: node.command.id, surface: 'old', normalized: 'old', scope: null, status: 'proposed' },
  };
  await persistence.transaction(async tx => {
    await tx.saveKnowledgeNode(node.command);
    await tx.saveKnowledgeAlias(alias.command);
  });
  const current = await persistence.read(reader => reader.getProject(p.id));
  assert.ok(current);
  const operation: ChangeSetOperation = { ...alias, command: { ...alias.command, surface: 'new', normalized: 'new' } };
  const request = {
    persistence,
    projectId: p.id,
    projectVersion: current.version,
    actorId: 'actor',
    idempotencyKey: 'update-alias',
    operations: [operation],
  };
  const proposal = await proposeNativeKnowledgeChange(request);
  assert.equal(proposal.changeSet.readSet.find(entry => entry.resource === 'knowledge_alias')?.expectedVersion, 1);
  const approved = await approveNativeChangeSet(persistence, p.id, proposal.changeSet.id, proposal.changeSet.version, 'author');
  await applyNativeChangeSet(persistence, p.id, approved.id, approved.version);
  assert.equal((await persistence.read(reader => reader.listKnowledgeAliases(p.id, node.command.id)))[0]?.surface, 'new');
  assert.equal((await proposeNativeKnowledgeChange(request)).replayed, true);
});

test('authenticated persistence routes expose the native ChangeSet review lifecycle', async () => {
  const p = await project('native-route');
  const operation = nodeOperation(p.id, 'Route node');
  const base = {
    persistence,
    requestHeaders: { 'idempotency-key': 'route-change' },
    async requireAuthor() {
      return 'authenticated-author';
    },
  };
  const created = await handlePersistenceOperation('persistence_changesets_post', {
    ...base,
    params: { projectId: p.id },
    query: new URLSearchParams(),
    body: { projectVersion: p.version, operations: [operation] },
  });
  assert.equal(created?.status, 201);
  const changeSet = (created.body as { changeSet: { id: string; version: number } }).changeSet;
  const listed = await handlePersistenceOperation('persistence_changesets_get', {
    ...base,
    params: { projectId: p.id },
    query: new URLSearchParams(),
    body: null,
  });
  assert.ok((listed.body as { changeSets: readonly { id: string }[] }).changeSets.some(item => item.id === changeSet.id));
  const approved = await handlePersistenceOperation('persistence_changeset_approve_post', {
    ...base,
    params: { projectId: p.id, changeSetId: changeSet.id },
    query: new URLSearchParams(),
    body: { expectedVersion: changeSet.version },
  });
  const approvedSet = (approved.body as { changeSet: { version: number } }).changeSet;
  const applied = await handlePersistenceOperation('persistence_changeset_apply_post', {
    ...base,
    params: { projectId: p.id, changeSetId: changeSet.id },
    query: new URLSearchParams(),
    body: { expectedVersion: approvedSet.version },
  });
  assert.equal((applied.body as { changeSet: { status: string } }).changeSet.status, 'applied');
  const fetched = await handlePersistenceOperation('persistence_changeset_get', {
    ...base,
    params: { projectId: p.id, changeSetId: changeSet.id },
    query: new URLSearchParams(),
    body: null,
  });
  assert.equal((fetched.body as { receipt: { results: readonly unknown[] } }).receipt.results.length, 1);
});

test('author review feed joins both durable proposal authorities and keeps their receipts distinct', async () => {
  const p = await project('author-review-feed');
  const legacyReceipt = { operationId: 'legacy-op', generation: 0, projectVersion: p.version, revisions: [] };
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: p.id,
      moduleId: 'core.authority.proposals',
      key: 'proposal:legacy',
      value: {
        proposal: { id: 'legacy', snapshot: { projectId: p.id, projectVersion: p.version }, operations: [], source: 'module' },
        state: 'partially_approved',
        approvedOperationIds: ['legacy-op'],
        applications: [legacyReceipt],
        appliedOperationIds: [],
        stale: false,
      },
      expectedVersion: null,
    }),
  );
  const created = await proposeNativeKnowledgeChange({
    persistence,
    projectId: p.id,
    projectVersion: p.version,
    actorId: 'author',
    idempotencyKey: 'feed-native',
    operations: [nodeOperation(p.id, 'Feed node')],
  });
  const authCalls: string[] = [];
  const response = await handlePersistenceOperation('persistence_review_feed_get', {
    persistence,
    params: { projectId: p.id },
    query: new URLSearchParams(`limit=20`),
    body: null,
    requestHeaders: {},
    async requireAuthor() {
      authCalls.push('author');
      return 'author';
    },
  });
  assert.deepEqual(authCalls, ['author'], 'the unified feed is restricted to authenticated authors');
  const items = (response.body as { items: Array<Record<string, unknown>> }).items;
  assert.deepEqual(items.map(item => item.kind).sort(), ['core-proposal', 'native-change-set']);
  const legacy = items.find(item => item.kind === 'core-proposal');
  assert.ok(legacy);
  assert.equal(legacy.state, 'partially_approved');
  assert.equal((legacy.receipts as unknown[]).length, 1);
  const native = items.find(item => item.kind === 'native-change-set');
  assert.ok(native);
  assert.equal(native.state, 'proposed');
  assert.equal(native.approvalModel, 'whole-change-set');
  assert.equal(native.applicationModel, 'transaction');
  assert.equal(native.receipt, null);
  assert.equal((native.changeSet as { id: string }).id, created.changeSet.id);
});

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

test('a document evidence list reuses its rows and Revision, and reads history only for a quote it cannot verify', async () => {
  const documentId = 'document';
  const calls: Record<string, number> = {};
  const revisions: Record<string, string> = { v1: '東京へ行く。', v2: '大阪へ行く。' };
  const anchor = (id: string, fromUtf16: number, toUtf16: number, quote: string) => ({
    id,
    documentId,
    revisionId: 'v2',
    fromUtf16,
    toUtf16,
    quoteSha256: sha(quote),
    status: 'confirmed',
  });
  const anchors = [
    ...Array.from({ length: 500 }, (_, index) => anchor(`current-${index}`, 0, 2, '大阪')),
    { ...anchor('removed', 0, 0, '東京'), status: 'orphaned' },
    { ...anchor('lost', 0, 0, '京都'), status: 'orphaned' },
    { ...anchor('late', 0, 0, '東京'), status: 'orphaned' },
  ];
  const reader = new Proxy(
    {
      getProject: async () => ({ version: 1 }),
      getDocument: async () => ({ headRevisionId: 'v2' }),
      getRevision: async (_project: string, _document: string, id: string) => ({ id, markdown: revisions[id] }),
      listDocumentEvidence: async () => anchors,
      getEvidenceAnchor: async (_project: string, id: string) => anchors.find(item => item.id === id),
      listEvidenceHistory: async (_project: string, id: string, limit: number) => {
        if (calls.getEvidenceAnchor) assert.equal(limit, 1, 'detail uses its requested history limit');
        // Arrives after the other past quote has been read and released.
        if (id === 'late') await new Promise(resolve => setImmediate(resolve));
        return id === 'lost' ? [] : [{ revisionId: 'v1', fromUtf16: 0, toUtf16: 2, status: 'proposed' }];
      },
      async *scanEvidenceLinkPages(_project: string, ids: string[]) {
        for (const id of ids) {
          yield { evidenceId: id, mentions: [{ nodeId: 'node' }], assertions: [{ assertionId: 'assertion' }] };
        }
      },
      getKnowledgeNode: async () => ({ id: 'node' }),
      getAssertion: async () => ({ id: 'assertion' }),
    },
    {
      get(target, name, receiver) {
        calls[String(name)] = (calls[String(name)] ?? 0) + 1;
        return Reflect.get(target, name, receiver);
      },
    },
  ) as unknown as PersistenceReader;
  const counted = { read: (read: (value: PersistenceReader) => unknown) => read(reader) } as unknown as Persistence;

  const result = await listNativeEvidenceForDocument(counted, 'project' as ProjectId, 'document' as DocumentId, undefined, 500);
  assert.ok(result);
  assert.deepEqual(
    result.anchors.map(view => view.anchor.id),
    anchors.map(item => item.id),
  );
  assert.equal(result.anchors[0]?.quote, '大阪');
  assert.equal(result.anchors[0]?.quoteSource?.historical, false);
  assert.equal(result.anchors[500]?.quote, '東京');
  assert.deepEqual([result.anchors[500]?.quoteSource?.revisionId, result.anchors[500]?.quoteSource?.historical], ['v1', true]);
  assert.equal(result.anchors[501]?.quoteSource, null);
  assert.equal(result.anchors[502]?.quote, '東京');
  // The selected v2 once for the whole list; the past v1 is read again because its body is not retained.
  assert.equal(calls.getRevision, 3);
  assert.equal(calls.listEvidenceHistory, 3);
  assert.equal(calls.getEvidenceAnchor, undefined);

  for (const [index, id] of [
    [0, 'current-0'],
    [500, 'removed'],
    [501, 'lost'],
  ] as const) {
    const detail = await getNativeEvidenceAnchor(counted, 'project' as ProjectId, id as EvidenceId, undefined, 1);
    assert.ok(detail);
    const { history, ...view } = detail;
    assert.deepEqual(view, result.anchors[index]);
    assert.equal(history.length, id === 'lost' ? 0 : 1);
  }
  assert.equal(calls.listEvidenceHistory, 6, 'one history read per detail, including historical quote fallback');
  assert.equal(calls.scanEvidenceLinkPages, 4, 'detail and list use the same bounded projection');
});

test('project audit records committed owner changes, deduplicates native revision receipts, and pages within one work', async () => {
  const p = await project('project-audit');
  const other = await project('project-audit-other');
  const invoke = (operation: string, params: Record<string, string>, body: unknown, query = new URLSearchParams()) =>
    handlePersistenceOperation(operation, {
      persistence,
      params,
      body,
      query,
      requestHeaders: {},
      requireAuthor: async () => 'verified-owner',
    });
  const title = await invoke('persistence_project_patch', { projectId: p.id }, { title: 'new title', expectedVersion: p.version });
  assert.equal(title.status, 200);
  const conflict = await invoke('persistence_project_patch', { projectId: p.id }, { title: 'stale title', expectedVersion: p.version });
  assert.equal(conflict.status, 409);
  const nodeId = randomUUID();
  assert.equal(
    (
      await invoke(
        'persistence_node_put',
        { projectId: p.id, nodeId },
        { type: 'person', name: '秘密の名前', attributes: {}, status: 'proposed', expectedVersion: null },
      )
    ).status,
    200,
  );
  assert.equal(
    (await invoke('persistence_project_patch', { projectId: other.id }, { title: 'other work', expectedVersion: other.version })).status,
    200,
  );
  const page = await invoke('persistence_project_audit_get', { projectId: p.id }, undefined, new URLSearchParams('limit=1'));
  assert.equal(page.status, 200);
  const first = page.body as {
    entries: Array<{
      id: string;
      operation: string;
      actorId: string;
      actorKind: string;
      proposer?: { actorId: string; clientId?: string };
      beforeVersion: number;
      afterVersion: number;
      targets: unknown;
    }>;
    nextCursor: string | null;
  };
  assert.equal(first.entries.length, 1);
  assert.equal(first.entries[0]?.actorId, 'verified-owner');
  assert.equal(first.entries[0]?.actorKind, 'owner');
  assert.equal(first.entries[0]?.operation, 'knowledge.node.save');
  assert.deepEqual(first.entries[0]?.targets, [{ resource: 'knowledge_node', id: nodeId }]);
  assert.equal(first.entries[0]?.beforeVersion, p.version + 1);
  assert.equal(first.entries[0]?.afterVersion, p.version + 2);
  assert.ok(first.nextCursor);
  assert.ok(!JSON.stringify(first).includes('秘密の名前'));
  const second = await invoke(
    'persistence_project_audit_get',
    { projectId: p.id },
    undefined,
    new URLSearchParams({ limit: '1', cursor: first.nextCursor }),
  );
  const secondBody = second.body as typeof first;
  assert.equal(secondBody.entries.length, 1);
  assert.equal(secondBody.entries[0]?.operation, 'project.update');
  assert.equal(secondBody.nextCursor, null);
  const createInput = {
    persistence,
    params: { projectId: p.id },
    body: { kind: 'scene', title: 'A', markdown: 'private manuscript' },
    query: new URLSearchParams(),
    requestHeaders: { 'idempotency-key': 'audit-document' },
    requireAuthor: async () => 'verified-owner',
  };
  const created = await handlePersistenceOperation('persistence_documents_post', createInput);
  assert.equal(created.status, 201);
  const replay = await handlePersistenceOperation('persistence_documents_post', createInput);
  assert.equal(replay.status, 201);
  const history = await invoke('persistence_project_audit_get', { projectId: p.id }, undefined);
  const records = history.body as typeof first;
  assert.equal(records.entries.length, 3);
  assert.equal(records.entries[0]?.operation, 'document.create');
  assert.equal(records.entries[0]?.actorKind, 'owner');
  assert.equal(records.entries[0]?.actorId, 'verified-owner');
  assert.equal(records.entries[0]?.beforeVersion, p.version + 2);
  assert.equal(records.entries[0]?.afterVersion, p.version + 3);
  assert.ok(!JSON.stringify(records).includes('private manuscript'));
  const denied = new Error('not authorized');
  await assert.rejects(
    handlePersistenceOperation('persistence_project_audit_get', {
      persistence,
      params: { projectId: p.id },
      query: new URLSearchParams(),
      body: undefined,
      requestHeaders: {},
      requireAuthor: async () => {
        throw denied;
      },
    }),
    error => error === denied,
  );
  const core = new CoreStore({ persistence });
  const pending = await core.proposeHierarchyCreate(
    p.id,
    { kind: 'volume', id: 'vol-audit', title: 'Volume' },
    {
      projectVersion: p.version + 3,
      actorId: 'external-agent',
      origin: 'external-agent',
      idempotencyKey: 'native-audit-volume',
    },
  );
  assert.equal(((await invoke('persistence_project_audit_get', { projectId: p.id }, undefined)).body as typeof first).entries.length, 3);
  const approved = await approveNativeChangeSet(persistence, p.id, pending.changeSet.id, pending.changeSet.version, 'verified-owner');
  const application = await applyNativeChangeSet(persistence, p.id, approved.id, approved.version);
  assert.equal(application.beforeProjectVersion, p.version + 3);
  assert.equal(application.afterProjectVersion, p.version + 4);
  const appliedRows = (await invoke('persistence_project_audit_get', { projectId: p.id }, undefined)).body as typeof first;
  assert.equal(appliedRows.entries.length, 4);
  assert.equal(appliedRows.entries[0]?.operation, 'document.create');
  assert.equal(appliedRows.entries[0]?.actorKind, 'owner');
  assert.deepEqual(appliedRows.entries[0]?.proposer, { actorId: 'external-agent' });
  assert.equal(appliedRows.entries[0]?.actorId, 'verified-owner');
  assert.equal(appliedRows.entries[0]?.beforeVersion, p.version + 3);
  assert.equal(appliedRows.entries[0]?.afterVersion, p.version + 4);
  assert.equal((await applyNativeChangeSet(persistence, p.id, approved.id, approved.version)).replayed, true);
  assert.equal(((await invoke('persistence_project_audit_get', { projectId: p.id }, undefined)).body as typeof first).entries.length, 4);
  const delegated = await core.proposeHierarchyCreate(
    p.id,
    { kind: 'volume', id: 'coauthor-vol-audit', title: 'Coauthor' },
    {
      projectVersion: p.version + 4,
      actorId: 'mcp:fixture-client:verified-owner',
      origin: 'external-agent',
      idempotencyKey: 'coauthor-audit-volume',
      coauthor: { subject: 'verified-owner', clientId: 'fixture-client', grantRevision: 2, assertActive: () => {} },
    },
  );
  assert.equal(delegated.changeSet.status, 'applied');
  const delegatedRows = (await invoke('persistence_project_audit_get', { projectId: p.id }, undefined))
    .body as import('@codexia/persistence-contracts').ProjectAuditPage;
  assert.equal(delegatedRows.entries.length, 5);
  assert.equal(delegatedRows.entries[0]?.actorKind, 'external-agent');
  assert.equal(delegatedRows.entries[0]?.actorId, 'verified-owner');
  assert.equal(delegatedRows.entries[0]?.clientId, 'fixture-client');
  assert.equal(delegatedRows.entries[0]?.afterVersion, p.version + 5);
  const snapshot = (await core.observe(p.id)).snapshot;
  const operation: import('@codexia/contracts').ChangeOperation = {
    id: randomUUID(),
    generation: 1,
    projectId: p.id,
    baseProjectVersion: snapshot.projectVersion,
    effect: 'metadata',
    reads: [],
    writes: [{ path: 'notes/audit.md', revision: null, content: 'private core notes' }],
    message: 'audit fixture',
  };
  const proposal = { id: randomUUID(), snapshot, source: 'author' as const, operations: [operation] };
  await core.propose(p.id, proposal, undefined, { subject: 'proposer-a', clientId: 'client-x' });
  await core.approve(p.id, { proposalId: proposal.id, operationIds: [operation.id], authorScope: 'verified-owner' });
  const receipt = await core.apply(p.id, operation);
  assert.ok(receipt.appliedAt);
  const coreRows = (await invoke('persistence_project_audit_get', { projectId: p.id }, undefined))
    .body as import('@codexia/persistence-contracts').ProjectAuditPage;
  assert.equal(coreRows.entries.length, 6);
  assert.equal(coreRows.entries[0]?.operation, 'core.proposal.apply');
  assert.equal(coreRows.entries[0]?.actorId, 'verified-owner');
  assert.equal(coreRows.entries[0]?.proposalId, proposal.id);
  assert.deepEqual(coreRows.entries[0]?.proposer, { actorId: 'proposer-a', clientId: 'client-x' });
  assert.ok(!JSON.stringify(coreRows).includes('private core notes'));
  // An untrusted idempotency key resembling an applied Core operation must not hide a verified owner edit.
  const separate = await handlePersistenceOperation('persistence_documents_post', {
    ...createInput,
    requestHeaders: { 'idempotency-key': `${receipt.operationDigest}:different-document` },
  });
  assert.equal(separate.status, 201);
  const finalRows = (await invoke('persistence_project_audit_get', { projectId: p.id }, undefined))
    .body as import('@codexia/persistence-contracts').ProjectAuditPage;
  assert.equal(finalRows.entries.length, 7);
  assert.equal(finalRows.entries[0]?.source, 'edit-operation');
  assert.equal(finalRows.entries[0]?.actorId, 'verified-owner');
  const createdProject = await invoke('persistence_projects_post', {}, { title: 'new audited work' });
  assert.equal(createdProject.status, 201);
  const newProjectId = (createdProject.body as { project: { id: string } }).project.id;
  const newProjectRows = (await invoke('persistence_project_audit_get', { projectId: newProjectId }, undefined))
    .body as import('@codexia/persistence-contracts').ProjectAuditPage;
  assert.equal(newProjectRows.entries.length, 1);
  assert.equal(newProjectRows.entries[0]?.operation, 'project.create');
  assert.equal(newProjectRows.entries[0]?.beforeVersion, null);
  assert.equal(newProjectRows.entries[0]?.afterVersion, 1);
  // Simulate a pre-audit Core receipt by removing only the new metadata from an actual applied document operation.
  const documentId = (created.body as { document: { id: string } }).document.id;
  const legacySnapshot = (await core.observe(p.id)).snapshot;
  const path = `documents/${documentId}.md`;
  const file = await (await core.reader(p.id, legacySnapshot)).read(path);
  assert.ok(file);
  const legacyOperation: import('@codexia/contracts').ChangeOperation = {
    id: randomUUID(),
    generation: 1,
    projectId: p.id,
    baseProjectVersion: legacySnapshot.projectVersion,
    effect: 'manuscript',
    reads: [{ path, revision: file.revision }],
    writes: [{ path, revision: file.revision, content: 'historical core save' }],
    message: 'legacy receipt fixture',
  };
  const legacyProposal = { id: randomUUID(), snapshot: legacySnapshot, source: 'author' as const, operations: [legacyOperation] };
  await core.propose(p.id, legacyProposal);
  await core.approve(p.id, { proposalId: legacyProposal.id, operationIds: [legacyOperation.id], authorScope: 'verified-owner' });
  await core.apply(p.id, legacyOperation);
  await persistence.transaction(async tx => {
    const record = await tx.getModuleRecord(p.id, 'core.authority.proposals', `proposal:${legacyProposal.id}`);
    assert.ok(record);
    const value = structuredClone(record.value);
    const applications = value.applications as import('@codexia/persistence-contracts').JsonObject[];
    for (const application of applications) {
      delete application.operationDigest;
      delete application.appliedAt;
      delete application.appliedBy;
      delete application.beforeProjectVersion;
    }
    await tx.saveModuleRecord({ projectId: p.id, moduleId: record.moduleId, key: record.key, value, expectedVersion: record.version });
  });
  const legacyRows = (await invoke('persistence_project_audit_get', { projectId: p.id }, undefined))
    .body as import('@codexia/persistence-contracts').ProjectAuditPage;
  assert.equal(legacyRows.entries.length, 9, 'legacy receipts without a persisted operation digest are not inferred or hidden');
  const uncertainEdits = legacyRows.entries.filter(row => row.source === 'edit-operation' && row.actorKind === 'unknown');
  assert.equal(uncertainEdits.length, 1, 'the legacy edit remains visible without guessing the actor or relation');
  const historical = legacyRows.entries.find(row => row.proposalId === legacyProposal.id);
  assert.equal(historical?.occurredAt, null);
  assert.equal(historical?.actorKind, 'unknown');
  assert.equal(historical?.proposer, undefined);
  assert.equal(legacyRows.entries.at(-1)?.id, historical?.id, 'unknown dates use a stable ordering, not mutable module updatedAt');
});
