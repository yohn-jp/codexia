import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { ChangeOperation, ChangeProposal, SnapshotId } from '@codexia/contracts';
import { orderKeyAt } from '@codexia/contracts';
import { NATIVE_DOCUMENT_PATH } from '@codexia/contracts/manuscript';
import { type ChangeSet, type EvidenceId, PersistenceError, type ProjectId } from '@codexia/persistence-contracts';
import { createPostgresPersistence, initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import YAML from 'yaml';
import { CoreError, CoreStore } from './index.js';
import { manuscriptBody } from './snapshot-index.js';

function present<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL;
if (!connectionString) throw new Error('CODEXIA_TEST_DATABASE_URL is required for Core PostgreSQL integration tests');
const persistence = createPostgresPersistence(connectionString),
  core = new CoreStore({ persistence });
before(() => initializeFreshPostgresSchema(connectionString));
after(() => persistence.close());
async function sceneBody(projectId: string, sceneId: string) {
  return manuscriptBody((await core.readSceneSnapshot(projectId, sceneId)).document.content);
}
async function project() {
  return core.createProject({ title: `Core ${randomUUID()}` });
}
async function accept(projectId: string, operation: ChangeOperation, snapshot?: SnapshotId) {
  const proposal: ChangeProposal = {
    id: randomUUID(),
    snapshot: snapshot ?? { projectId, projectVersion: operation.baseProjectVersion },
    source: 'author',
    operations: [operation],
  };
  await core.propose(projectId, proposal);
  await core.approve(projectId, { proposalId: proposal.id, operationIds: [operation.id], authorScope: 'author' });
  return core.apply(projectId, operation);
}
async function approve(projectId: string, built: { operation: ChangeOperation; snapshot: SnapshotId }) {
  const proposal: ChangeProposal = { id: randomUUID(), snapshot: built.snapshot, source: 'author', operations: [built.operation] };
  await core.propose(projectId, proposal);
  await core.approve(projectId, { proposalId: proposal.id, operationIds: [built.operation.id], authorScope: 'author' });
  return proposal;
}
/** A record registered before propose refused this operation: it stays readable, replayable and guarded at apply. */
async function storeApproved(projectId: ProjectId, built: { operation: ChangeOperation; snapshot: SnapshotId }) {
  const proposal: ChangeProposal = { id: randomUUID(), snapshot: built.snapshot, source: 'author', operations: [built.operation] };
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId,
      moduleId: 'core.authority.proposals',
      key: `proposal:${proposal.id}`,
      value: JSON.parse(
        JSON.stringify({
          proposal,
          state: 'approved',
          approvedOperationIds: [built.operation.id],
          approvedByOperationId: { [built.operation.id]: 'author' },
          applications: [],
          appliedOperationIds: [],
          stale: false,
        }),
      ),
      expectedVersion: null,
    }),
  );
  assert.deepEqual(await core.propose(projectId, proposal), proposal);
  return proposal;
}
test('unknown proposal keys are not persisted past the normalized size check', async () => {
  const p = await project();
  const { snapshot } = await core.observe(p.id);
  const operation: ChangeOperation = {
    id: randomUUID(),
    generation: 1,
    projectId: p.id,
    baseProjectVersion: snapshot.projectVersion,
    effect: 'manuscript',
    reads: [],
    writes: [{ path: 'notes/padding.md', revision: null, content: '本文𠮷\n' }],
    message: 'Padding',
  };
  const proposal: ChangeProposal = { id: randomUUID(), snapshot, source: 'author', operations: [operation] };
  // 9 MiB in total: over the 8 MiB proposal limit, yet within the 12 MiB HTTP JSON limit.
  const padding = 'x'.repeat(3 * 1024 * 1024);
  const padded = {
    ...proposal,
    padding,
    operations: [{ ...operation, padding, writes: [{ ...present(operation.writes[0]), padding }] }],
  };
  const bytes = Buffer.byteLength(JSON.stringify(padded), 'utf8');
  assert.ok(bytes > 8 * 1024 * 1024 && bytes < 12 * 1024 * 1024);
  assert.deepEqual(await core.propose(p.id, padded), proposal);
  assert.deepEqual((await core.getProposal(p.id, proposal.id))?.proposal, proposal);
  assert.deepEqual(await core.propose(p.id, padded), proposal);
  await core.approve(p.id, { proposalId: proposal.id, operationIds: [operation.id], authorScope: 'author' });
  assert.equal((await core.apply(p.id, operation)).operationId, operation.id);
});
async function hierarchy() {
  const p = await project();
  await createHierarchy(p.id, { kind: 'volume', id: 'v1', title: 'Volume' });
  await createHierarchy(p.id, { kind: 'chapter', id: 'c1', title: 'Chapter', volumeId: 'v1' });
  await createHierarchy(p.id, { kind: 'scene', id: 's1', title: 'Scene', volumeId: 'v1', chapterId: 'c1', manuscriptBody: 'Text 😀\n' });
  return p;
}
const proposeReorder = async (projectId: ProjectId, input: Parameters<CoreStore['proposeHierarchyReorder']>[1]) => {
  const { snapshot } = await core.observe(projectId);
  return core.proposeHierarchyReorder(projectId, input, {
    projectVersion: snapshot.projectVersion,
    actorId: 'author',
    idempotencyKey: randomUUID(),
  });
};
const approveReorder = async (projectId: ProjectId, input: Parameters<CoreStore['proposeHierarchyReorder']>[1]) => {
  const { changeSet } = await proposeReorder(projectId, input);
  return persistence.transaction(tx =>
    tx.approveChangeSet({
      projectId,
      changeSetId: changeSet.id,
      expectedVersion: changeSet.version,
      approvedBy: 'author',
    }),
  );
};
const applyReorder = (changeSet: ChangeSet) =>
  persistence.transaction(tx =>
    tx.applyChangeSet({
      projectId: changeSet.projectId,
      changeSetId: changeSet.id,
      expectedVersion: changeSet.version,
    }),
  );
function operation(snapshot: SnapshotId, path: string, content: string | null, revision: string | null = null): ChangeOperation {
  return {
    id: randomUUID(),
    generation: 0,
    projectId: snapshot.projectId,
    baseProjectVersion: snapshot.projectVersion,
    effect: 'metadata',
    reads: [{ path, revision }],
    writes: [{ path, revision, content }],
    message: 'Write approved data',
  };
}
test('coauthor module proposal applies a new batch atomically and never upgrades an existing proposal', async () => {
  const { id } = await project();
  const initial = (await core.observe(id)).snapshot;
  const grant = { clientId: 'client-a', subject: 'owner', grantRevision: 3, assertActive() {} };
  const a = operation(initial, 'bible/a.yaml', 'A');
  const b = {
    ...operation(initial, 'meta/scriptorium/modules/semantic/settings.json', JSON.stringify({ schemaVersion: 1, rerankerEnabled: false })),
    effect: 'project-settings' as const,
  };
  const batch: ChangeProposal = { id: randomUUID(), snapshot: initial, source: 'mcp', operations: [a, b] };
  // An ordinary copy registered first is still only a proposal while the coauthor applies the original.
  const ordinaryCopy: ChangeProposal = { ...batch, id: randomUUID(), source: 'author', operations: [a] };
  await core.propose(id, ordinaryCopy);
  await core.propose(id, batch, grant);
  const applied = present(await core.getProposal(id, batch.id));
  assert.equal(applied.state, 'applied');
  assert.deepEqual(applied.coauthor, {
    clientId: 'client-a',
    subject: 'owner',
    grantRevision: 3,
    beforeProjectVersion: initial.projectVersion,
    afterProjectVersion: initial.projectVersion + 1,
  });
  assert.deepEqual(applied.approvedByOperationId, { [a.id]: 'mcp:client-a:owner', [b.id]: 'mcp:client-a:owner' });
  assert.equal(applied.applications.length, 2);
  const appliedReceipt = present(applied.applications.find(receipt => receipt.operationId === a.id));
  const current = (await core.observe(id)).snapshot;
  await core.approve(id, { proposalId: ordinaryCopy.id, operationIds: [a.id], authorScope: 'owner' });
  await assert.rejects(
    core.apply(id, a, 'other-member', status => !status.coauthor),
    { code: 'proposal_receipt_not_visible' },
  );
  assert.deepEqual((await core.getProposal(id, ordinaryCopy.id))?.appliedOperationIds, []);
  assert.deepEqual(await core.apply(id, a, 'owner', () => true), appliedReceipt);
  assert.deepEqual(await core.apply(id, a, 'owner', () => true), appliedReceipt);
  const settledCopy = present(await core.getProposal(id, ordinaryCopy.id));
  assert.equal(settledCopy.state, 'applied');
  assert.deepEqual(settledCopy.appliedOperationIds, [a.id]);
  assert.deepEqual(settledCopy.applications, [], 'coauthor receipt must not be copied into an ordinary proposal');
  assert.deepEqual((await core.observe(id)).snapshot, current);
  const history = await persistence.read(reader => reader.listProjectAudit(id, 30));
  const entries = history.entries.filter(entry => entry.proposalId === batch.id);
  assert.equal(entries.length, 2);
  assert.ok(
    entries.every(
      entry =>
        entry.actorKind === 'external-agent' &&
        entry.actorId === 'owner' &&
        entry.clientId === 'client-a' &&
        entry.beforeVersion === initial.projectVersion &&
        entry.afterVersion === initial.projectVersion + 1,
    ),
  );
  assert.deepEqual(await core.propose(id, batch, grant), batch);
  await assert.rejects(core.propose(id, batch, { ...grant, clientId: 'client-b' }), { code: 'proposal_identity_conflict' });
  const before = (await core.observe(id)).snapshot;
  const rollback: ChangeProposal = {
    id: randomUUID(),
    source: 'mcp',
    snapshot: before,
    operations: [operation(before, 'bible/c.yaml', 'C'), operation(before, 'bible/c.yaml', 'conflict')],
  };
  await assert.rejects(core.propose(id, rollback, grant), { code: 'revision_conflict' });
  assert.equal(await core.getProposal(id, rollback.id), null);
  assert.equal(await (await core.reader(id)).read('bible/c.yaml'), null);
  assert.deepEqual((await core.observe(id)).snapshot, before);
  let assertions = 0;
  const revocation = new Error('grant revoked');
  const revoked: ChangeProposal = { ...rollback, id: randomUUID(), operations: [operation(before, 'bible/d.yaml', 'D')] };
  await assert.rejects(
    core.propose(id, revoked, {
      ...grant,
      assertActive() {
        if (++assertions > 1) throw revocation;
      },
    }),
    error => error === revocation,
  );
  assert.equal(await core.getProposal(id, revoked.id), null);
  assert.deepEqual((await core.observe(id)).snapshot, before);
  const restricted: ChangeProposal = {
    ...revoked,
    id: randomUUID(),
    operations: [{ ...operation(before, 'meta/scriptorium/modules/story/v1/series.json', '{}'), effect: 'settings' }],
  };
  await assert.rejects(core.propose(id, restricted, grant), { code: 'proposal_scope_mismatch' });
  assert.equal(await core.getProposal(id, restricted.id), null);
  const existing: ChangeProposal = { ...revoked, id: randomUUID() };
  await core.propose(id, existing);
  await assert.rejects(core.propose(id, existing, grant), { code: 'proposal_identity_conflict' });
  assert.equal((await core.getProposal(id, existing.id))?.state, 'proposed');
});
test('coauthor batch rejects duplicate logical hierarchy IDs introduced in the same transaction', async () => {
  const { id } = await project();
  const { snapshot } = await core.observe(id);
  const operations = [
    operation(snapshot, 'bible/a.yaml', 'A'),
    operation(snapshot, 'plot/volumes/first/volume.yaml', 'id: shared\ntitle: First\n'),
    operation(snapshot, 'plot/volumes/second/volume.yaml', 'id: shared\ntitle: Second\n'),
  ];
  const proposal: ChangeProposal = { id: randomUUID(), source: 'mcp', snapshot, operations };
  await assert.rejects(core.propose(id, proposal, { clientId: 'client', subject: 'owner', grantRevision: 1, assertActive() {} }), {
    code: 'hierarchy_id_exists',
  });
  assert.equal(await core.getProposal(id, proposal.id), null);
  assert.deepEqual((await core.observe(id)).snapshot, snapshot);
  assert.equal(await (await core.reader(id)).read('bible/a.yaml'), null);
});
const proposeDelete = async (projectId: ProjectId, input: Parameters<CoreStore['proposeHierarchyDelete']>[1]) => {
  const { snapshot } = await core.observe(projectId);
  return core.proposeHierarchyDelete(projectId, input, {
    projectVersion: snapshot.projectVersion,
    actorId: 'author',
    idempotencyKey: randomUUID(),
  });
};
const approveDelete = async (projectId: ProjectId, input: Parameters<CoreStore['proposeHierarchyDelete']>[1]) => {
  const { changeSet } = await proposeDelete(projectId, input);
  return persistence.transaction(tx =>
    tx.approveChangeSet({
      projectId,
      changeSetId: changeSet.id,
      expectedVersion: changeSet.version,
      approvedBy: 'author',
    }),
  );
};
const applyNativeChangeSet = (changeSet: ChangeSet) =>
  persistence.transaction(tx =>
    tx.applyChangeSet({
      projectId: changeSet.projectId,
      changeSetId: changeSet.id,
      expectedVersion: changeSet.version,
    }),
  );
const proposeCreate = async (projectId: ProjectId, input: Parameters<CoreStore['proposeHierarchyCreate']>[1]) => {
  const { snapshot } = await core.observe(projectId);
  return core.proposeHierarchyCreate(projectId, input, {
    projectVersion: snapshot.projectVersion,
    actorId: 'author',
    idempotencyKey: randomUUID(),
  });
};
async function createHierarchy(projectId: ProjectId, input: Parameters<CoreStore['proposeHierarchyCreate']>[1]) {
  const { changeSet } = await proposeCreate(projectId, input);
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({
      projectId,
      changeSetId: changeSet.id,
      expectedVersion: changeSet.version,
      approvedBy: 'author',
    }),
  );
  return applyNativeChangeSet(approved);
}

test('native hierarchy update proposes an atomic move and rename without replacing the descendant manuscript', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, { kind: 'volume', id: 'v2', title: 'Second volume' });
  await createHierarchy(p.id, { kind: 'chapter', id: 'c2', title: 'Second chapter', volumeId: 'v2' });
  const volume = present(
    (await persistence.read(reader => reader.listDocuments(p.id))).find(
      document => document.kind === 'volume' && document.title === 'Second volume',
    ),
  );
  const { document: note } = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: p.id,
      parentId: volume.id,
      kind: 'note',
      title: 'Scratch',
      orderKey: '0000000000',
      markdown: 'Separate note',
      authorId: 'owner',
      idempotencyKey: randomUUID(),
    }),
  );
  const before = await core.readTreeSnapshot(p.id);
  const original = await core.readSceneSnapshot(p.id, 's1');
  const options = {
    projectVersion: before.snapshot.projectVersion,
    actorId: 'external-proposer',
    idempotencyKey: randomUUID(),
    origin: 'external-agent',
  } as const;
  const input = {
    target: { kind: 'chapter', id: 'c1', volumeId: 'v1' },
    title: '改題',
    parent: { volumeId: 'v2' },
    position: 2,
  } as const;
  const proposed = await core.proposeHierarchyUpdate(p.id, input, options);
  assert.equal(proposed.changeSet.status, 'proposed');
  assert.deepEqual((await core.readTreeSnapshot(p.id)).tree, before.tree);
  assert.equal((await core.proposeHierarchyUpdate(p.id, input, options)).replayed, true);
  await assert.rejects(core.proposeHierarchyUpdate(p.id, { ...input, title: 'Different' }, options), { code: 'idempotency_conflict' });
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({
      projectId: p.id,
      changeSetId: proposed.changeSet.id,
      expectedVersion: proposed.changeSet.version,
      approvedBy: 'author',
    }),
  );
  await applyNativeChangeSet(approved);
  const after = await core.readTreeSnapshot(p.id);
  assert.deepEqual(
    after.tree.volumes.map(volume => volume.chapters.map(chapter => [chapter.id, chapter.title])),
    [
      [],
      [
        ['c2', 'Second chapter'],
        ['c1', '改題'],
      ],
    ],
  );
  assert.equal(after.tree.volumes[1]?.chapters[1]?.scenes[0]?.id, 's1');
  assert.ok(!proposed.changeSet.writeSet.some(entry => entry.id === note.id));
  assert.deepEqual(await persistence.read(reader => reader.getDocument(p.id, note.id)), note);
  assert.equal((await core.readSceneSnapshot(p.id, 's1')).document.revision, original.document.revision);
  assert.equal((await core.proposeHierarchyUpdate(p.id, input, options)).changeSet.status, 'applied');
});

test('native hierarchy update rejects an invalid destination and a stale placement before applying', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, { kind: 'volume', id: 'v2', title: 'Second volume' });
  await createHierarchy(p.id, { kind: 'chapter', id: 'c2', title: 'Second chapter', volumeId: 'v2' });
  const before = await core.readTreeSnapshot(p.id);
  const input = {
    target: { kind: 'scene', id: 's1', volumeId: 'v1', chapterId: 'c1' },
    parent: { volumeId: 'v2', chapterId: 'c2' },
    position: 1,
  } as const;
  const options = { projectVersion: before.snapshot.projectVersion, actorId: 'external-proposer', idempotencyKey: randomUUID() };
  await assert.rejects(core.proposeHierarchyUpdate(p.id, { ...input, parent: { volumeId: 'v1', chapterId: 'c2' } }, options), {
    code: 'invalid_hierarchy_parent',
  });
  const { changeSet } = await core.proposeHierarchyUpdate(p.id, input, options);
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({
      projectId: p.id,
      changeSetId: changeSet.id,
      expectedVersion: changeSet.version,
      approvedBy: 'author',
    }),
  );
  await createHierarchy(p.id, { kind: 'scene', id: 'new-scene', title: 'New sibling', volumeId: 'v2', chapterId: 'c2' });
  await assert.rejects(applyNativeChangeSet(approved), { code: 'conflict' });
  assert.equal((await core.readTreeSnapshot(p.id)).tree.volumes[0]?.chapters[0]?.scenes[0]?.id, 's1');
});

test('approved native create exposes the authored scene ID, immutable body and replayable receipt', async () => {
  const p = await hierarchy();
  const existing = await core.reader(p.id);
  const input = {
    kind: 'scene',
    id: 'native-scene',
    title: 'Scene',
    volumeId: 'v1',
    chapterId: 'c1',
    manuscriptBody: '原稿 🪶\n',
  } as const;
  const key = randomUUID();
  const options = { actorId: 'external-proposer', idempotencyKey: key, origin: 'external-agent' } as const;
  await persistence.transaction(tx =>
    tx.updateProject({
      projectId: p.id,
      expectedVersion: existing.snapshot.projectVersion,
      title: 'Changed before proposal',
    }),
  );
  await assert.rejects(core.proposeHierarchyCreate(p.id, input, { ...options, projectVersion: existing.snapshot.projectVersion }), {
    code: 'conflict',
  });
  const propose = async () =>
    core.proposeHierarchyCreate(p.id, input, {
      ...options,
      projectVersion: (await core.observe(p.id)).snapshot.projectVersion,
    });
  const { changeSet } = await propose();
  assert.equal(changeSet.operations[0]?.type, 'document.create');
  assert.equal((await core.tree(p.id)).volumes[0]?.chapters[0]?.scenes.length, 1);
  await assert.rejects(applyNativeChangeSet(changeSet), { code: 'invalid_change_set_state' });
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({
      projectId: p.id,
      changeSetId: changeSet.id,
      expectedVersion: changeSet.version,
      approvedBy: 'reviewing-author',
    }),
  );
  const applied = await applyNativeChangeSet(approved);
  const result = applied.results[0];
  assert.ok(result && 'revision' in result);
  assert.equal(result.revision.authorId, 'reviewing-author');
  assert.equal(result.revision.markdown, '原稿 🪶\n');
  assert.deepEqual(
    (await core.tree(p.id)).volumes[0]?.chapters[0]?.scenes.map(scene => scene.id),
    ['s1', 'native-scene'],
  );
  const reader = await core.reader(p.id);
  assert.ok(reader.nativeStoryDocuments?.some(document => document.id === 'native-scene' && document.title === 'Scene'));
  assert.equal((await reader.read('manuscript/v1/c1/native-scene.md'))?.content, '原稿 🪶\n');
  assert.equal(await sceneBody(p.id, 'native-scene'), '原稿 🪶\n');
  assert.equal(await existing.read('manuscript/v1/c1/native-scene.md'), null);
  assert.deepEqual(await applyNativeChangeSet(approved), { ...applied, replayed: true });
  assert.deepEqual(await propose(), { changeSet: applied.changeSet, replayed: true });
});

test('coauthor hierarchy creation applies atomically with actor-bound receipt, and failure rolls all changes back', async () => {
  const p = await project();
  const { snapshot } = await core.observe(p.id);
  const input = { kind: 'volume', id: 'coauthor-volume', title: 'Volume' } as const;
  const actorId = 'mcp:fixture-client:owner';
  const opts = {
    actorId,
    idempotencyKey: randomUUID(),
    origin: 'external-agent' as const,
    projectVersion: snapshot.projectVersion,
    coauthor: { subject: 'owner', clientId: 'fixture-client', grantRevision: 2, assertActive: () => {} },
  };
  const { changeSet } = await core.proposeHierarchyCreate(p.id, input, opts);
  assert.equal(changeSet.status, 'applied');
  assert.equal(changeSet.approvedBy, actorId);
  assert.equal(changeSet.provenance.details.clientId, 'fixture-client');
  assert.equal(changeSet.provenance.details.appliedProjectVersion, snapshot.projectVersion + 1);
  assert.equal((await core.observe(p.id)).snapshot.projectVersion, snapshot.projectVersion + 1);
  const receipt = present(await persistence.read(reader => reader.getChangeSetReceipt(p.id, changeSet.id)));
  assert.equal(receipt.changeSet.id, changeSet.id);
  assert.equal(receipt.results.length, 1);
  assert.deepEqual(await core.proposeHierarchyCreate(p.id, input, { ...opts, projectVersion: snapshot.projectVersion + 1 }), {
    changeSet,
    replayed: true,
  });
  await assert.rejects(core.proposeHierarchyCreate(p.id, input, { ...opts, actorId: 'other-client' }), { code: 'idempotency_conflict' });
  const aborted = { ...opts, idempotencyKey: randomUUID(), projectVersion: snapshot.projectVersion + 1 };
  let checked = 0;
  const expiry = new Error('authorization expired before commit');
  await assert.rejects(
    core.proposeHierarchyCreate(
      p.id,
      { ...input, id: 'aborted-volume' },
      {
        ...aborted,
        coauthor: {
          ...opts.coauthor,
          assertActive: () => {
            if (++checked > 1) throw expiry;
          },
        },
      },
    ),
    error => error === expiry,
  );
  assert.equal(await persistence.read(reader => reader.getChangeSetByIdempotencyKey(p.id, aborted.idempotencyKey)), undefined);
  assert.equal((await core.observe(p.id)).snapshot.projectVersion, snapshot.projectVersion + 1);
  assert.deepEqual(
    (await core.tree(p.id)).volumes.map(volume => volume.id),
    ['coauthor-volume'],
  );
});

test('native hierarchy reorder keeps manuscript revisions and applies once after approval', async () => {
  const p = await hierarchy();
  const documents = await persistence.read(reader => reader.listDocuments(p.id));
  const chapter = present(documents.find(document => document.kind === 'chapter'));
  const original = present(documents.find(document => document.kind === 'scene'));
  const { document: second } = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: p.id,
      parentId: chapter.id,
      kind: 'scene',
      title: 'Second scene',
      orderKey: '2',
      markdown: 'Second body',
      authorId: 'author',
      idempotencyKey: randomUUID(),
    }),
  );
  const { snapshot } = await core.observe(p.id);
  const options = {
    projectVersion: snapshot.projectVersion,
    actorId: 'proposer',
    idempotencyKey: randomUUID(),
    origin: 'external-agent',
  } as const;
  const ordered = { kind: 'scene' as const, volumeId: 'v1', chapterId: 'c1', orderedIds: [second.id, 's1'] };
  await assert.rejects(() => core.proposeHierarchyReorder(p.id, { ...ordered, orderedIds: [original.id, 's1'] }, options), {
    code: 'invalid_hierarchy_order',
  });
  const propose = () => core.proposeHierarchyReorder(p.id, ordered, options);
  const { changeSet: proposal, replayed } = await propose();
  assert.equal(replayed, false);
  assert.equal(proposal.authorId, 'proposer');
  assert.equal(proposal.provenance.details.origin, 'external-agent');
  assert.deepEqual(proposal.operations, [
    {
      type: 'document.update',
      command: { projectId: p.id, documentId: second.id, expectedVersion: second.version, orderKey: '0000000000' },
    },
    {
      type: 'document.update',
      command: { projectId: p.id, documentId: original.id, expectedVersion: original.version, orderKey: '0000000001' },
    },
  ]);
  const order = async () =>
    (await persistence.read(reader => reader.listDocuments(p.id, chapter.id))).map(document => [document.id, document.headRevisionId]);
  assert.deepEqual(await order(), [
    [original.id, original.headRevisionId],
    [second.id, second.headRevisionId],
  ]);
  const apply = (expectedVersion: number) =>
    persistence.transaction(tx => tx.applyChangeSet({ projectId: p.id, changeSetId: proposal.id, expectedVersion }));
  await assert.rejects(() => apply(proposal.version), { code: 'invalid_change_set_state' });
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({
      projectId: p.id,
      changeSetId: proposal.id,
      expectedVersion: proposal.version,
      approvedBy: 'reviewer',
    }),
  );
  await persistence.transaction(tx =>
    tx.updateProject({
      projectId: p.id,
      expectedVersion: snapshot.projectVersion,
      title: 'Unrelated project title change',
    }),
  );
  const applied = await apply(approved.version);
  assert.equal(applied.changeSet.approvedBy, 'reviewer');
  assert.deepEqual(await order(), [
    [second.id, second.headRevisionId],
    [original.id, original.headRevisionId],
  ]);
  assert.equal((await core.observe(p.id)).snapshot.projectVersion, snapshot.projectVersion + 2);
  assert.deepEqual(await apply(approved.version), { ...applied, replayed: true });
  assert.deepEqual(await propose(), { changeSet: applied.changeSet, replayed: true });
  await assert.rejects(() => core.proposeHierarchyReorder(p.id, { ...ordered, orderedIds: ['s1', second.id] }, options), {
    code: 'idempotency_conflict',
  });
});

test('native hierarchy reorder rejects stale membership and row versions atomically', async t => {
  for (const change of ['add', 'move', 'delete', 'edit', 'move parent'] as const) {
    await t.test(change, async () => {
      const p = await hierarchy();
      const documents = await persistence.read(reader => reader.listDocuments(p.id));
      const volume = present(documents.find(document => document.kind === 'volume'));
      const chapter = present(documents.find(document => document.kind === 'chapter'));
      const scene = present(documents.find(document => document.kind === 'scene'));
      const { snapshot } = await core.observe(p.id);
      const { changeSet } = await core.proposeHierarchyReorder(
        p.id,
        {
          kind: 'scene',
          volumeId: volume.id,
          chapterId: chapter.id,
          orderedIds: [scene.id],
        },
        { projectVersion: snapshot.projectVersion, actorId: 'proposer', idempotencyKey: randomUUID() },
      );
      const approved = await persistence.transaction(tx =>
        tx.approveChangeSet({
          projectId: p.id,
          changeSetId: changeSet.id,
          expectedVersion: changeSet.version,
          approvedBy: 'reviewer',
        }),
      );
      await persistence.transaction(async tx => {
        if (change === 'add')
          await tx.createDocument({
            projectId: p.id,
            parentId: chapter.id,
            kind: 'scene',
            title: 'New sibling',
            orderKey: '2',
            markdown: '',
            authorId: 'author',
            idempotencyKey: randomUUID(),
          });
        if (change === 'move')
          await tx.updateDocument({ projectId: p.id, documentId: scene.id, expectedVersion: scene.version, parentId: null });
        if (change === 'delete') await tx.deleteDocument({ projectId: p.id, documentId: scene.id, expectedVersion: scene.version });
        if (change === 'edit')
          await tx.updateDocument({ projectId: p.id, documentId: scene.id, expectedVersion: scene.version, title: 'New scene title' });
        if (change === 'move parent') {
          const other = await tx.createDocument({
            projectId: p.id,
            parentId: null,
            kind: 'volume',
            title: 'Another volume',
            orderKey: '2',
            markdown: '',
            authorId: 'author',
            idempotencyKey: randomUUID(),
          });
          await tx.updateDocument({
            projectId: p.id,
            documentId: chapter.id,
            expectedVersion: chapter.version,
            parentId: other.document.id,
          });
        }
      });
      const read = () => persistence.read(reader => reader.listDocuments(p.id));
      const beforeApply = await read();
      await assert.rejects(
        () =>
          persistence.transaction(tx =>
            tx.applyChangeSet({
              projectId: p.id,
              changeSetId: changeSet.id,
              expectedVersion: approved.version,
            }),
          ),
        (error: unknown) =>
          error instanceof PersistenceError &&
          error.code === 'conflict' &&
          error.details?.resource === (change === 'edit' ? 'document' : 'hierarchy_siblings'),
      );
      assert.deepEqual(await read(), beforeApply);
      assert.equal(await persistence.read(reader => reader.getChangeSetReceipt(p.id, changeSet.id)), undefined);
      assert.equal((await persistence.read(reader => reader.getChangeSet(p.id, changeSet.id)))?.status, 'approved');
      await assert.rejects(
        () =>
          core.proposeHierarchyReorder(
            p.id,
            {
              kind: 'scene',
              volumeId: volume.id,
              chapterId: chapter.id,
              orderedIds: [scene.id],
            },
            { projectVersion: snapshot.projectVersion, actorId: 'proposer', idempotencyKey: randomUUID() },
          ),
        { code: 'conflict' },
      );
    });
  }
});

test('PostgreSQL is sole project authority, hierarchy creation preserves canonical scene bodies', async () => {
  const p = await hierarchy();
  assert.equal(
    (await core.listProjectsPage()).projects.some(x => x.id === p.id),
    true,
  );
  const tree = await core.tree(p.id);
  assert.equal(tree.volumes[0]?.chapters[0]?.scenes[0]?.id, 's1');
  assert.equal(await sceneBody(p.id, 's1'), 'Text 😀\n');
  const docs = await persistence.read(r => r.listDocuments(p.id));
  assert.equal(docs.length, 3);
  assert.equal(
    (
      await persistence.read(r =>
        r.getRevision(
          p.id,
          present(docs.find(d => d.kind === 'scene')).id,
          present(present(docs.find(d => d.kind === 'scene')).headRevisionId),
        ),
      )
    )?.markdown,
    'Text 😀\n',
  );
});
test('Core scene snapshots preserve horizontal-rule Markdown and strip explicit YAML frontmatter', async () => {
  const p = await hierarchy();
  const path = 'manuscript/v1/c1/s1.md';
  const ordinaryMarkdown = '---\n普通の回想\n---\n「すぐに戻ります。」';
  const originalReader = await core.reader(p.id);
  const original = await originalReader.read(path);
  await accept(p.id, operation(originalReader.snapshot, path, ordinaryMarkdown, present(original).revision));

  const ordinarySnapshot = await core.readSceneSnapshot(p.id, 's1');
  assert.equal(ordinarySnapshot.document.content, ordinaryMarkdown);
  assert.equal(manuscriptBody(ordinarySnapshot.document.content), ordinaryMarkdown);
  assert.equal('text' in ordinarySnapshot.scene, false);

  const explicitMarkdown = '---\ntitle: Explicit title\nstatus: draft\n---\n本文です。';
  const currentReader = await core.reader(p.id);
  const current = await currentReader.read(path);
  await accept(p.id, operation(currentReader.snapshot, path, explicitMarkdown, present(current).revision));
  assert.equal(await sceneBody(p.id, 's1'), '本文です。');
});
test('native notes retain their manuscript and author identity without acquiring a scene projection', async () => {
  const p = await hierarchy();
  const documents = await persistence.read(reader => reader.listDocuments(p.id));
  const scene = present(documents.find(document => document.kind === 'scene'));
  const chapter = present(documents.find(document => document.kind === 'chapter'));
  const note = await persistence.transaction(transaction =>
    transaction.createDocument({
      projectId: p.id,
      kind: 'note',
      parentId: scene.id,
      title: 'Author note',
      orderKey: '0002',
      markdown: 'Private note body',
      authorId: 'owner',
      idempotencyKey: randomUUID(),
    }),
  );
  const reader = await core.reader(p.id);
  const misleadingPath = `plot/volumes/${chapter.id}/chapters/${scene.id}/scenes/${note.document.id}.yaml`;
  const bodyPath = `documents/${note.document.id}.md`;
  assert.equal(await reader.read(misleadingPath), null);
  assert.ok(!(await reader.list('')).includes(misleadingPath));
  const body = await reader.read(bodyPath);
  assert.equal(body?.content, 'Private note body');
  assert.equal(body?.revision, note.revision.sha256);
  assert.equal(body?.documentKind, 'note');
  await assert.rejects(core.readSceneSnapshot(p.id, note.document.id, reader.snapshot), { code: 'scene_not_found' });

  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: p.id,
      moduleId: 'core.document-paths',
      key: note.document.id,
      value: { metadata: { id: 'author-note' } },
      expectedVersion: null,
    }),
  );
  const next = await core.reader(p.id);
  assert.equal(await next.read(misleadingPath), null);
  assert.equal((await core.resolveSnapshotDocument(p.id, bodyPath, next.snapshot)).documentId, note.document.id);
  assert.equal((await core.resolveSnapshotDocument(p.id, bodyPath, reader.snapshot)).documentId, note.document.id);
  assert.deepEqual(
    (await core.searchSnapshot(p.id, 'Private note body')).results.map(({ id, type }) => ({ id, type })),
    [{ id: 'author-note', type: 'note' }],
  );
  await assert.rejects(core.readSceneSnapshot(p.id, 'author-note'), { code: 'scene_not_found' });
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: p.id,
      moduleId: 'core.document-paths',
      key: note.document.id,
      value: { metadataPath: misleadingPath, metadata: { id: 'author-note', label: 'Author annotation' } },
      expectedVersion: 1,
    }),
  );
  const explicit = await core.reader(p.id);
  assert.deepEqual(YAML.parse(present(await explicit.read(misleadingPath)).content).label, 'Author annotation');
  await assert.rejects(core.readSceneSnapshot(p.id, 'author-note', explicit.snapshot), { code: 'scene_not_found' });
  assert.equal(await next.read(misleadingPath), null);
  assert.equal(await sceneBody(p.id, 's1'), 'Text 😀\n');
  const tree = await core.tree(p.id);
  assert.deepEqual(
    tree.volumes.map(volume => volume.id),
    ['v1'],
  );
  assert.deepEqual(
    tree.volumes[0]?.chapters.map(chapter => chapter.id),
    ['c1'],
  );
  assert.deepEqual(
    tree.volumes[0]?.chapters[0]?.scenes.map(item => item.id),
    ['s1'],
  );
});
test('native document snapshots expose authoritative chapter and scene parent identities', async () => {
  const p = await project();
  const create = (kind: string, parentId: import('@codexia/persistence-contracts').DocumentId | null, title: string) =>
    persistence.transaction(tx =>
      tx.createDocument({
        projectId: p.id,
        kind,
        parentId,
        title,
        orderKey: '0001',
        markdown: '本文😀',
        authorId: 'owner',
        idempotencyKey: randomUUID(),
      }),
    );
  const volume = (await create('volume', null, 'Volume')).document;
  const chapter = (await create('chapter', volume.id, 'Chapter')).document;
  const scene = (await create('scene', chapter.id, 'Scene')).document;
  const reader = await core.reader(p.id);
  const chapterPath = `plot/volumes/${volume.id}/chapters/${chapter.id}/chapter.yaml`;
  const scenePath = `plot/volumes/${volume.id}/chapters/${chapter.id}/scenes/${scene.id}.yaml`;
  const chapterMeta = YAML.parse(present(await reader.read(chapterPath)).content);
  const sceneFile = await reader.read(scenePath);
  assert.ok(sceneFile);
  const sceneMeta = YAML.parse(sceneFile.content);
  assert.equal(chapterMeta.volume, volume.id);
  assert.equal(sceneMeta.volume, volume.id);
  assert.equal(sceneMeta.chapter, chapter.id);
  assert.equal(sceneMeta.manuscript, `documents/${scene.id}.md`);
  const nativeScene = reader.nativeStoryDocuments?.find(document => document.id === scene.id);
  assert.deepEqual(
    {
      id: nativeScene?.id,
      kind: nativeScene?.kind,
      title: nativeScene?.title,
      orderKey: nativeScene?.orderKey,
      metadataPath: nativeScene?.metadataPath,
    },
    {
      id: scene.id,
      kind: 'scene',
      title: 'Scene',
      orderKey: scene.orderKey,
      metadataPath: scenePath,
    },
  );
  assert.equal(nativeScene?.metadataContent, sceneFile.content);
  assert.equal(nativeScene?.metadataRevision, createHash('sha256').update(sceneFile.content).digest('hex'));
  assert.equal(reader.nativeStoryDocuments?.length, 3);
  const historical = await core.reader(p.id, reader.snapshot);
  assert.deepEqual(
    historical.nativeStoryDocuments,
    reader.nativeStoryDocuments,
    'pinned typed projections retain the exact historical Story identity',
  );
  assert.equal((await reader.read(sceneMeta.manuscript))?.content, '本文😀');
  assert.equal(
    (await reader.read(sceneMeta.manuscript))?.documentKind,
    'scene',
    'native scene body reads expose their canonical PostgreSQL document kind',
  );
  assert.equal((await core.tree(p.id)).volumes[0]?.chapters[0]?.scenes[0]?.id, scene.id);
});

test('mapped hierarchy preserves logical IDs and ignores conflicting stored parent metadata', async () => {
  const p = await hierarchy();
  const first = await core.reader(p.id);
  const path = 'plot/volumes/v1/chapters/c1/scenes/s1.yaml';
  const before = present(await first.read(path));
  const meta = YAML.parse(before.content);
  assert.equal(meta.volume, 'v1');
  assert.equal(meta.chapter, 'c1');
  await accept(
    p.id,
    operation(first.snapshot, path, YAML.stringify({ ...meta, volume: 'unrelated', chapter: 'unrelated' }), before.revision),
  );
  const next = await core.reader(p.id);
  const actual = YAML.parse(present(await next.read(path)).content);
  assert.equal(actual.volume, 'v1');
  assert.equal(actual.chapter, 'c1');
  assert.equal(actual.id, 's1');
  assert.equal(actual.manuscript, 'manuscript/v1/c1/s1.md');
  assert.equal(YAML.parse(present(await next.read('plot/volumes/v1/chapters/c1/chapter.yaml')).content).volume, 'v1');
  assert.equal(YAML.parse(present(await first.read(path)).content).chapter, 'c1');
});

test('immutable pinned readers preserve exact manuscript bytes and hashes across edits and Core restart', async () => {
  const p = await hierarchy();
  const reader = await core.reader(p.id);
  const path = 'manuscript/v1/c1/s1.md';
  const bytes = Buffer.from('Text 😀\n', 'utf8');
  const expectedHash = createHash('sha256').update(bytes).digest('hex');
  const original = await reader.read(path);
  assert.ok(original);
  assert.equal(original.content, 'Text 😀\n');
  assert.equal(original.revision, expectedHash);
  const originalHead = await persistence.read(async tx => {
    const scene = present((await tx.listDocuments(p.id)).find(document => document.kind === 'scene'));
    return tx.getRevision(p.id, scene.id, present(scene.headRevisionId));
  });
  assert.equal(originalHead?.sha256, expectedHash);
  const receipt = await accept(p.id, operation(reader.snapshot, path, 'Changed', original.revision));
  assert.deepEqual(receipt.revisions, [{ path, revision: createHash('sha256').update('Changed').digest('hex') }]);
  const restarted = new CoreStore({ persistence });
  const pinned = await restarted.reader(p.id, reader.snapshot);
  assert.deepEqual(await pinned.read(path, 'base64'), { ...original, content: bytes.toString('base64') });
  assert.deepEqual(await pinned.listRevisions?.(path), [{ path, revision: expectedHash }]);
  assert.equal(await sceneBody(p.id, 's1'), 'Changed');
});
test('pinned Knowledge projection retains original identity and anchored quote after Knowledge and body edits', async () => {
  const p = await hierarchy(),
    documents = await persistence.read(r => r.listDocuments(p.id)),
    scene = present(documents.find(document => document.kind === 'scene')),
    revision = present(scene.headRevisionId);
  const nodeId = randomUUID() as import('@codexia/persistence-contracts').KnowledgeNodeId,
    evidenceId = randomUUID() as import('@codexia/persistence-contracts').EvidenceId;
  await persistence.transaction(async tx => {
    await tx.saveKnowledgeNode({
      projectId: p.id,
      id: nodeId,
      type: 'lore',
      name: 'Original clue',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.saveEvidenceAnchor({
      projectId: p.id,
      id: evidenceId,
      documentId: scene.id,
      revisionId: revision,
      fromUtf16: 0,
      toUtf16: 'Text 😀\n'.length,
      quoteSha256: createHash('sha256').update('Text 😀\n').digest('hex'),
      status: 'confirmed',
      expectedVersion: null,
    });
    await tx.saveMentionLink({
      projectId: p.id,
      evidenceId,
      nodeId,
      status: 'confirmed',
      source: 'author',
      confidence: 1,
      extractorVersion: null,
    });
  });
  const pinned = await core.reader(p.id);
  const original = pinned.knowledge;
  assert.ok(original);
  assert.equal(await pinned.read('meta/scriptorium/knowledge-context/v1.json'), null);
  await persistence.transaction(tx =>
    tx.saveKnowledgeNode({
      projectId: p.id,
      id: nodeId,
      type: 'lore',
      name: 'Edited clue',
      attributes: {},
      status: 'confirmed',
      expectedVersion: 1,
    }),
  );
  const knowledgeEdited = await core.reader(p.id),
    manuscriptPath = 'manuscript/v1/c1/s1.md',
    body = present(await knowledgeEdited.read(manuscriptPath));
  await accept(p.id, operation(knowledgeEdited.snapshot, manuscriptPath, 'Edited manuscript', body.revision));
  const currentReader = await core.reader(p.id);
  const current = currentReader.knowledge;
  assert.ok(current);
  assert.deepEqual(original.source.snapshot, pinned.snapshot);
  assert.deepEqual(current.source.snapshot, currentReader.snapshot);
  assert.notEqual(current.source.revision, original.source.revision);
  assert.equal(original.entries[0]?.node.name, 'Original clue');
  assert.equal(original.entries[0]?.evidence[0]?.quote, 'Text 😀\n');
  assert.equal(current.entries[0]?.node.name, 'Edited clue');
  assert.notEqual(current.entries[0]?.evidence[0]?.anchor.revisionId, revision);
  assert.equal(
    current.entries[0]?.evidence[0]?.quote,
    'Edited manuscript',
    'the current snapshot resolves only the new exact anchor quote',
  );
  assert.equal(current.entries[0]?.evidence[0]?.current, true);
  assert.deepEqual((await new CoreStore({ persistence }).reader(p.id, pinned.snapshot)).knowledge, original);
});

test('Knowledge proposal scope binds the exact projection without a global version fence', async () => {
  const p = await project();
  const reader = await core.reader(p.id);
  const revision = reader.knowledge?.source.revision;
  const other = (await core.reader((await project()).id)).knowledge;
  assert.ok(revision && other);
  const first = { ...operation(reader.snapshot, 'bible/first.yaml', 'Retain unrelated edits'), readKnowledgeRevision: revision };
  const invalid = { ...first, readKnowledgeRevision: other.source.revision };
  await assert.rejects(approve(p.id, { operation: invalid, snapshot: reader.snapshot }), { code: 'scope_conflict' });
  await approve(p.id, { operation: first, snapshot: reader.snapshot });
  await assert.rejects(core.apply(p.id, invalid), { code: 'operation_not_approved' });
  await persistence.transaction(tx =>
    tx.updateProject({
      projectId: p.id,
      expectedVersion: reader.snapshot.projectVersion,
      title: 'Unrelated project title',
    }),
  );
  const current = await core.reader(p.id);
  assert.notEqual(current.snapshot.projectVersion, reader.snapshot.projectVersion);
  assert.equal(current.knowledge?.source.revision, revision);
  const second = { ...operation(current.snapshot, 'bible/second.yaml', 'Do not apply stale Knowledge'), readKnowledgeRevision: revision };
  await approve(p.id, { operation: second, snapshot: current.snapshot });
  await core.apply(p.id, first);
  await persistence.transaction(tx =>
    tx.saveKnowledgeNode({
      projectId: p.id,
      id: randomUUID() as import('@codexia/persistence-contracts').KnowledgeNodeId,
      type: 'lore',
      name: 'Changed evidence scope',
      attributes: {},
      status: 'confirmed',
      expectedVersion: null,
    }),
  );
  await assert.rejects(core.apply(p.id, second), { code: 'scope_conflict' });
  const latest = await core.reader(p.id);
  assert.equal((await latest.read('bible/first.yaml'))?.content, 'Retain unrelated edits');
  assert.equal(await latest.read('bible/second.yaml'), null);
});
test('proposal approval binds exact payload and durable replay receipts', async () => {
  const p = await project(),
    reader = await core.reader(p.id),
    op = operation(reader.snapshot, 'bible/notes.yaml', 'name: A\n');
  await assert.rejects(core.apply(p.id, op), { code: 'operation_not_approved' });
  const receipt = await accept(p.id, op);
  assert.deepEqual(await core.apply(p.id, op), receipt);
  await assert.rejects(core.apply(p.id, { ...op, writes: [{ ...present(op.writes[0]), content: 'forged' }] }), {
    code: 'operation_not_approved',
  });
  assert.equal((await new CoreStore({ persistence }).listProposals(p.id))[0]?.state, 'applied');
});
test('duplicate proposal identities reject changed envelopes', async () => {
  const p = await project(),
    reader = await core.reader(p.id),
    op = operation(reader.snapshot, 'bible/a.yaml', 'A');
  const proposal: ChangeProposal = { id: randomUUID(), snapshot: reader.snapshot, operations: [op], source: 'author' };
  await core.propose(p.id, proposal);
  assert.deepEqual(await core.propose(p.id, proposal), proposal);
  await assert.rejects(core.propose(p.id, { ...proposal, source: 'module' }), { code: 'proposal_identity_conflict' });
});
test('unapproved and cross-project operations cannot change canonical records', async () => {
  const p = await project(),
    other = await project(),
    reader = await core.reader(p.id),
    op = operation(reader.snapshot, 'bible/a.yaml', 'A');
  await assert.rejects(core.apply(other.id, op), { code: 'operation_scope_mismatch' });
  await assert.rejects(core.reader(other.id, reader.snapshot), { code: 'snapshot_scope_mismatch' });
  await assert.rejects(core.approve(p.id, { proposalId: randomUUID(), operationIds: [op.id], authorScope: 'owner' }), {
    code: 'proposal_not_found',
  });
  assert.equal(await (await core.reader(p.id)).read('bible/a.yaml'), null);
});
test('stale proposal cannot overwrite a newer canonical body', async () => {
  const p = await hierarchy(),
    reader = await core.reader(p.id),
    path = 'manuscript/v1/c1/s1.md',
    old = await reader.read(path),
    a = operation(reader.snapshot, path, 'A', present(old).revision),
    b = operation(reader.snapshot, path, 'B', present(old).revision);
  const proposal: ChangeProposal = { id: randomUUID(), snapshot: reader.snapshot, operations: [b], source: 'author' };
  await core.propose(p.id, proposal);
  await core.approve(p.id, { proposalId: proposal.id, operationIds: [b.id], authorScope: 'owner' });
  await accept(p.id, a);
  await assert.rejects(core.apply(p.id, b));
  assert.equal(await sceneBody(p.id, 's1'), 'A');
});
test('a metadata update stays proposable after unrelated saves and is refused only when its own target changed', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, {
    kind: 'scene',
    id: 's2',
    title: 'Second',
    volumeId: 'v1',
    chapterId: 'c1',
    manuscriptBody: 'Second',
  });
  const otherBody = 'manuscript/v1/c1/s2.md';
  const settingsPath = 'meta/scriptorium/modules/semantic/settings.json';
  await accept(p.id, {
    ...operation((await core.observe(p.id)).snapshot, settingsPath, '{"schemaVersion":1,"rerankerEnabled":false}'),
    effect: 'project-settings',
  });
  const reader = await core.reader(p.id),
    path = 'plot/volumes/v1/chapters/c1/scenes/s1.yaml',
    body = 'manuscript/v1/c1/s1.md',
    scene = present(await reader.read(path)),
    update = (content: string): ChangeOperation => ({
      ...operation(reader.snapshot, path, content, scene.revision),
      effect: 'metadata',
    }),
    propose = (candidate: ChangeOperation) =>
      core.propose(p.id, { id: randomUUID(), snapshot: reader.snapshot, operations: [candidate], source: 'mcp' });
  const first = update(`${scene.content}summary: first\n`);
  const second = update(`${scene.content}summary: second\n`);
  await accept(p.id, operation(reader.snapshot, body, 'Saved by the author', present(await reader.read(body)).revision));
  const current = (await core.observe(p.id)).snapshot;
  assert.ok(current.projectVersion > reader.snapshot.projectVersion);

  for (const candidate of [
    operation(reader.snapshot, otherBody, 'A disguised manuscript update', present(await reader.read(otherBody)).revision),
    operation(
      reader.snapshot,
      settingsPath,
      '{"schemaVersion":1,"rerankerEnabled":true}',
      present(await reader.read(settingsPath)).revision,
    ),
    update(YAML.stringify({ ...YAML.parse(scene.content), order: '9999999999' })),
    update(YAML.stringify({ ...YAML.parse(scene.content), manuscript: 'manuscript/renamed.md' })),
  ]) {
    await assert.rejects(propose(candidate), { code: 'project_version_conflict' });
  }
  await accept(p.id, first, reader.snapshot);
  assert.equal(present(await (await core.reader(p.id)).read(path)).content.includes('summary: first'), true);
  assert.equal(await sceneBody(p.id, 's1'), 'Saved by the author');

  await assert.rejects(propose(second), { status: 409, code: 'revision_conflict' });
  // A creation depends on more than its own path, so it keeps the project version fence.
  await assert.rejects(propose(operation(reader.snapshot, 'bible/new.yaml', 'New')), { code: 'project_version_conflict' });
});
test('disjoint operations approved together can apply in sequence', async () => {
  const p = await project(),
    reader = await core.reader(p.id),
    a = operation(reader.snapshot, 'bible/a.yaml', 'A'),
    b = operation(reader.snapshot, 'bible/b.yaml', 'B'),
    proposal: ChangeProposal = { id: randomUUID(), snapshot: reader.snapshot, operations: [a, b], source: 'author' };
  await core.propose(p.id, proposal);
  await core.approve(p.id, { proposalId: proposal.id, operationIds: [a.id, b.id], authorScope: 'owner' });
  await core.apply(p.id, a);
  await core.apply(p.id, b);
  assert.equal((await (await core.reader(p.id)).read('bible/b.yaml'))?.content, 'B');
});
test('generic proposal admission permits only typed Story notes without altering unrelated artifacts', async () => {
  const p = await project();
  const reader = await core.reader(p.id);
  const path = 'bible/characters/char-note/profile.yaml';
  const legacy = YAML.stringify({ id: 'char-note', type: 'character', notes: 'legacy' });
  const artifact = operation(reader.snapshot, path, Buffer.from(legacy).toString('base64'));
  present(artifact.writes[0]).encoding = 'base64';
  const hierarchy = operation(reader.snapshot, 'plot/volumes/v-notes/volume.yaml', YAML.stringify({ title: 'Notes', notes: 'legacy' }));
  for (const operation of [artifact, hierarchy]) {
    await assert.rejects(
      core.propose(p.id, { id: randomUUID(), snapshot: reader.snapshot, operations: [operation], source: 'author' }),
      (error: unknown) => error instanceof CoreError && error.code === 'invalid_story_notes',
    );
  }
  const canonical = YAML.stringify({
    id: 'char-note',
    type: 'character',
    notes: { lead: [{ type: 'paragraph', text: 'current' }], sections: [] },
  });
  await accept(p.id, operation(reader.snapshot, path, canonical));
  const latest = await core.reader(p.id);
  assert.equal((await latest.read(path))?.content, canonical);
  await accept(p.id, operation(latest.snapshot, 'assets/notes.yaml', legacy));
  assert.equal((await (await core.reader(p.id)).read('assets/notes.yaml'))?.content, legacy);
});

test('proposals refuse a new title over the HTTP limit but keep an unchanged stored one', async () => {
  const p = await project();
  const longest = '𠮟'.repeat(256);
  const refused = (error: unknown) => error instanceof CoreError && error.code === 'document_title_too_long';
  const path = 'plot/volumes/v-title/volume.yaml';
  const propose = async (metadata: object, revision: string | null = null) => {
    const { snapshot } = await core.observe(p.id);
    const write = operation(snapshot, path, YAML.stringify(metadata), revision);
    return core.propose(p.id, { id: randomUUID(), snapshot, operations: [write], source: 'author' });
  };
  await assert.rejects(proposeCreate(p.id, { kind: 'volume', id: 'v-title', title: `${longest}字` }), refused);
  await assert.rejects(propose({ title: `${longest}字` }), refused);
  await createHierarchy(p.id, { kind: 'volume', id: 'v-title', title: longest });

  // A title the import accepts may already be longer: its other metadata stays editable.
  const stored = present((await persistence.read(reader => reader.listDocuments(p.id)))[0]);
  const imported = '章'.repeat(512);
  await persistence.transaction(tx =>
    tx.updateDocument({ projectId: p.id, documentId: stored.id, title: imported, expectedVersion: stored.version }),
  );
  const reader = await core.reader(p.id);
  const revision = present(await reader.read(path)).revision;
  await assert.rejects(propose({ title: `${imported.slice(1)}字` }, revision), refused);
  await accept(p.id, operation(reader.snapshot, path, YAML.stringify({ title: imported, summary: '要約' }), revision));
  assert.match(present(await (await core.reader(p.id)).read(path)).content, /要約/u);
});

test('binary module artifacts preserve exact bytes and metadata-backed revisions', async () => {
  const p = await project(),
    reader = await core.reader(p.id),
    op = operation(reader.snapshot, 'assets/image.bin', Buffer.from([0, 255, 128, 32]).toString('base64'));
  present(op.writes[0]).encoding = 'base64';
  await accept(p.id, op);
  const next = await core.reader(p.id);
  assert.equal((await next.read('assets/image.bin', 'base64'))?.content, present(op.writes[0]).content);
  assert.deepEqual(await present(next.listRevisions).call(next, 'assets'), [
    { path: 'assets/image.bin', revision: present(await next.read('assets/image.bin')).revision },
  ]);
});
test('approved operations cannot change preserved module artifacts, and applied receipts remain replayable', async () => {
  const p = await project();
  const archivePath = 'meta/scriptorium/modules/story/legacy/files/bible/locations/harbor.yaml';
  const livePath = 'meta/scriptorium/modules/story/locations/harbor.yaml';
  const preserved = 'id: harbor\nname: Preserved harbor\n';
  await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: p.id,
      moduleId: 'core.artifacts',
      key: archivePath,
      value: { content: preserved, encoding: 'utf8' },
      expectedVersion: null,
    }),
  );
  const reader = await core.reader(p.id);
  const { snapshot } = reader;
  const prior = await reader.read(archivePath);
  assert.ok(prior);
  const readArtifact = (path: string) => persistence.read(source => source.getModuleRecord(p.id, 'core.artifacts', path));
  const before = await readArtifact(archivePath);
  for (const [path, content, revision] of [
    [archivePath, 'replacement', prior.revision],
    [archivePath, null, prior.revision],
    ['meta/scriptorium/modules/nlp/legacy/files/new.txt', 'new archive', null],
  ] as const) {
    const pending = operation(snapshot, path, content, revision);
    pending.reads.unshift({ path: livePath, revision: null });
    pending.writes.unshift({ path: livePath, revision: null, content: 'live edit' });
    await assert.rejects(approve(p.id, { snapshot, operation: pending }), { status: 409, code: 'preservation_archive_read_only' });
    const proposal = await storeApproved(p.id, { snapshot, operation: pending });
    await assert.rejects(core.apply(p.id, pending), { status: 409, code: 'preservation_archive_read_only' });
    assert.equal(await readArtifact(livePath), undefined);
    assert.deepEqual(await readArtifact(archivePath), before);
    if (path !== archivePath) assert.equal(await readArtifact(path), undefined);
    assert.equal((await core.getProposal(p.id, proposal.id))?.state, 'approved');
    assert.deepEqual((await core.getProposal(p.id, proposal.id))?.applications, []);
    assert.deepEqual((await core.observe(p.id)).snapshot, snapshot);
  }

  const archived = operation(snapshot, archivePath, preserved, prior.revision);
  const proposal = await storeApproved(p.id, { snapshot, operation: archived });
  const authority = 'core.authority.proposals';
  const key = `proposal:${proposal.id}`;
  const record = await persistence.read(source => source.getModuleRecord(p.id, authority, key));
  assert.ok(record);
  const receipt = {
    operationId: archived.id,
    generation: archived.generation,
    projectVersion: snapshot.projectVersion,
    revisions: [{ path: archivePath, revision: prior.revision }],
  };
  const applied = await persistence.transaction(tx =>
    tx.saveModuleRecord({
      projectId: p.id,
      moduleId: authority,
      key,
      expectedVersion: record.version,
      value: { ...record.value, state: 'applied', appliedOperationIds: [archived.id], applications: [receipt] },
    }),
  );
  assert.deepEqual(await core.apply(p.id, archived), receipt);
  assert.deepEqual(await persistence.read(source => source.getModuleRecord(p.id, authority, key)), applied);
  assert.deepEqual(await readArtifact(archivePath), before);
  await accept(p.id, operation(snapshot, livePath, 'live edit'));
  assert.equal((await readArtifact(livePath))?.value.content, 'live edit');
});
test('retired settings file writes require a new proposal and retain applied receipts', async t => {
  const oldSettings = [
    { path: 'meta/scriptorium/modules/publishing/episodes.yaml', content: 'episodes: []\n', code: 'publishing_reproposal_required' },
    { path: 'meta/project.yaml', content: 'title: New project title\n', code: 'project_settings_reproposal_required' },
    { path: 'meta/scriptorium/modules/nlp/feature-settings.json', content: '{}', code: 'retired_nlp_feature_settings' },
  ] as const;
  for (const { path, content, code } of oldSettings)
    await t.test(path, async () => {
      const p = await project();
      const { snapshot } = await core.observe(p.id);
      const change = operation(snapshot, path, content);
      const proposal: ChangeProposal = { id: randomUUID(), snapshot, operations: [change], source: 'author' };
      await assert.rejects(core.propose(p.id, proposal), { code });
      const key = `proposal:${proposal.id}`;
      const authority = 'core.authority.proposals';
      const approvedOperationIds = [change.id];
      const legacy = await persistence.transaction(tx =>
        tx.saveModuleRecord({
          projectId: p.id,
          moduleId: authority,
          key,
          expectedVersion: null,
          value: {
            proposal,
            state: 'approved',
            approvedOperationIds,
            approvedBy: 'author',
            applications: [],
            appliedOperationIds: [],
            stale: false,
          } as unknown as import('@codexia/persistence-contracts').JsonObject,
        }),
      );
      await assert.rejects(core.apply(p.id, change), { code });
      assert.deepEqual(await persistence.read(reader => reader.getModuleRecord(p.id, authority, key)), legacy);
      assert.equal(await persistence.read(reader => reader.getModuleRecord(p.id, 'core.artifacts', path)), undefined);
      assert.deepEqual(await persistence.read(reader => reader.getProject(p.id)), p);
      const receipt = {
        operationId: change.id,
        generation: change.generation,
        projectVersion: snapshot.projectVersion,
        revisions: [{ path, revision: createHash('sha256').update(content).digest('hex') }],
      };
      const applied = await persistence.transaction(tx =>
        tx.saveModuleRecord({
          projectId: p.id,
          moduleId: authority,
          key,
          expectedVersion: legacy.version,
          value: { ...legacy.value, state: 'applied', applications: [receipt], appliedOperationIds: approvedOperationIds },
        }),
      );
      assert.deepEqual(await core.apply(p.id, change), receipt);
      assert.deepEqual(await persistence.read(reader => reader.getModuleRecord(p.id, authority, key)), applied);
    });
});

test('search and writing statistics share immutable Unicode-aware scene data', async () => {
  const p = await hierarchy(),
    reader = await core.reader(p.id),
    search = await core.searchSnapshot(p.id, '😀', 20, reader.snapshot),
    stats = await core.writingStatsSnapshot(p.id, reader.snapshot);
  assert.equal(search.results[0]?.offset, 5);
  assert.equal(stats.stats.totalCharCount, 5);
  assert.deepEqual(stats.snapshot, search.snapshot);
});
/** Counts the head revision bodies that a store loads. */
function countingHeadReads() {
  const reads = { loaded: 0, hashes: 0, hashOverride: undefined as string | null | undefined };
  const bound = <T extends object>(target: T, key: string | symbol) => {
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  const counted = new Proxy(persistence, {
    get: (target, key) =>
      key === 'read'
        ? (work: Parameters<typeof persistence.read>[0]) =>
            target.read(reader =>
              work(
                new Proxy(reader, {
                  get: (source, name) =>
                    name === 'getDocumentHeadRevisions'
                      ? (...input: Parameters<typeof source.getDocumentHeadRevisions>) => {
                          reads.loaded += input[1].length;
                          return source.getDocumentHeadRevisions(...input);
                        }
                      : name === 'getDocumentHeadRevisionHashes'
                        ? async (...input: Parameters<typeof source.getDocumentHeadRevisionHashes>) => {
                            reads.hashes += input[1].length;
                            const hashes = await source.getDocumentHeadRevisionHashes(...input);
                            const { hashOverride } = reads;
                            return hashOverride === undefined ? hashes : hashes.map(row => ({ ...row, sha256: hashOverride }));
                          }
                        : bound(source, name),
                }),
              ),
            )
        : bound(target, key),
  });
  return { counted, reads };
}
test('writing statistics read only the manuscript revisions that changed since an earlier version', async () => {
  const p = await hierarchy();
  const { counted, reads } = countingHeadReads();
  const reusing = new CoreStore({ persistence: counted });
  assert.equal((await reusing.writingStatsSnapshot(p.id)).stats.totalCharCount, 5);
  assert.equal(reads.loaded, 1);
  await createHierarchy(p.id, {
    kind: 'scene',
    id: 's2',
    title: 'Second',
    volumeId: 'v1',
    chapterId: 'c1',
    manuscriptBody: 'Second',
  });
  reads.loaded = 0;
  const added = await reusing.writingStatsSnapshot(p.id);
  assert.equal(reads.loaded, 1);
  assert.deepEqual(added, await new CoreStore({ persistence }).writingStatsSnapshot(p.id));
  const scene = present((await persistence.read(reader => reader.listDocuments(p.id))).find(document => document.title === 'Scene'));
  const body = present(await persistence.read(reader => reader.getRevision(p.id, scene.id, present(scene.headRevisionId)))).markdown;
  const rewritten = `Rewritten ${body}`;
  await persistence.transaction(tx =>
    tx.saveDocument({
      projectId: p.id,
      documentId: scene.id,
      baseRevisionId: present(scene.headRevisionId),
      authorId: 'author',
      clientId: 'testing',
      idempotencyKey: randomUUID(),
      changes: [{ fromUtf16: 0, toUtf16: 0, insert: 'Rewritten ' }],
      resultingSha256: createHash('sha256').update(rewritten).digest('hex'),
    }),
  );
  reads.loaded = 0;
  const edited = await reusing.writingStatsSnapshot(p.id);
  assert.equal(reads.loaded, 1);
  assert.deepEqual(edited, await new CoreStore({ persistence }).writingStatsSnapshot(p.id));
  const head = present(await persistence.read(reader => reader.getDocument(p.id, scene.id)));
  const { changeSet } = await core.proposeManuscriptRestore(
    p.id,
    { documentId: scene.id, baseRevisionId: present(head.headRevisionId), sourceRevisionId: present(scene.headRevisionId) },
    { actorId: 'author', idempotencyKey: randomUUID(), origin: 'external-agent', snapshot: (await core.observe(p.id)).snapshot },
  );
  await applyNativeChangeSet(
    await persistence.transaction(tx =>
      tx.approveChangeSet({ projectId: p.id, changeSetId: changeSet.id, expectedVersion: changeSet.version, approvedBy: 'author' }),
    ),
  );
  const restored = await reusing.writingStatsSnapshot(p.id);
  assert.deepEqual(restored, await new CoreStore({ persistence }).writingStatsSnapshot(p.id));
  assert.equal(restored.stats.totalCharCount, added.stats.totalCharCount);

  await createHierarchy(p.id, { kind: 'chapter', id: 'c2', title: 'Second chapter', volumeId: 'v1' });
  const chapter = present(
    (await persistence.read(reader => reader.listDocuments(p.id))).find(document => document.title === 'Second chapter'),
  );
  const moving = present(await persistence.read(reader => reader.getDocument(p.id, scene.id)));
  await persistence.transaction(tx =>
    tx.updateDocument({ projectId: p.id, documentId: scene.id, parentId: chapter.id, expectedVersion: moving.version }),
  );
  reads.loaded = 0;
  const moved = await reusing.writingStatsSnapshot(p.id);
  assert.equal(reads.loaded, 0);
  assert.deepEqual(moved, await new CoreStore({ persistence }).writingStatsSnapshot(p.id));
  await applyNativeChangeSet(await approveDelete(p.id, { kind: 'chapter', id: 'c2', volumeId: 'v1' }));
  reads.loaded = 0;
  const deleted = await reusing.writingStatsSnapshot(p.id);
  assert.equal(reads.loaded, 0);
  assert.deepEqual(deleted, await new CoreStore({ persistence }).writingStatsSnapshot(p.id));
});

test('literal search reads bodies only for the places that title matches leave open', async () => {
  const p = await hierarchy();
  const { counted, reads } = countingHeadReads();
  const searching = new CoreStore({ persistence: counted });
  const { snapshot } = await core.reader(p.id);
  const titleOnly = await searching.searchSnapshot(p.id, 'e', 1, snapshot);
  assert.deepEqual(
    titleOnly.results.map(result => result.field),
    ['name'],
  );
  assert.equal(reads.loaded, 0);
  assert.equal(reads.hashes, 1);
  for (const hashOverride of [null, '0'.repeat(64)]) {
    reads.hashOverride = hashOverride;
    await assert.rejects(searching.searchSnapshot(p.id, 'e', 1, snapshot), { code: 'snapshot_unavailable' });
    assert.equal(reads.loaded, 0);
  }
  reads.hashOverride = undefined;
  const all = await searching.searchSnapshot(p.id, 'e', 100, snapshot);
  assert.deepEqual(all.results[0], titleOnly.results[0]);
  assert.ok(all.results.some(result => result.field === 'body'));
  assert.equal(reads.loaded, 1);
  const manuscript = await searching.searchSnapshot(p.id, 'e', 1, snapshot, 'manuscript');
  assert.deepEqual(
    manuscript.results.map(result => result.field),
    ['body'],
    'title matches take no places from manuscript bodies',
  );
});

test('recursive deletion after native reorder preserves manuscript revision history', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, {
    kind: 'scene',
    id: 's2',
    title: 'Second',
    volumeId: 'v1',
    chapterId: 'c1',
    manuscriptBody: 'Second',
  });
  await applyReorder(await approveReorder(p.id, { kind: 'scene', volumeId: 'v1', chapterId: 'c1', orderedIds: ['s2', 's1'] }));
  assert.deepEqual(
    (await core.tree(p.id)).volumes[0]?.chapters[0]?.scenes.map(scene => scene.id),
    ['s2', 's1'],
  );
  const documents = await persistence.read(reader => reader.listDocuments(p.id));
  const scene = present(documents.find(document => document.title === 'Scene'));
  await applyNativeChangeSet(await approveDelete(p.id, { kind: 'volume', id: 'v1' }));
  assert.equal((await core.tree(p.id)).volumes.length, 0);
  assert.equal(
    (await persistence.read(reader => reader.getRevision(p.id, scene.id, present(scene.headRevisionId))))?.markdown,
    'Text 😀\n',
  );
});
test('scene reorder rejects a chapter that belongs to a different volume', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, { kind: 'volume', id: 'v2', title: 'Other volume' });
  await assert.rejects(
    proposeReorder(p.id, {
      kind: 'scene',
      volumeId: 'v2',
      chapterId: 'c1',
      orderedIds: ['s1'],
    }),
    (error: unknown) => error instanceof CoreError && error.code === 'invalid_hierarchy_parent',
  );
  assert.deepEqual(
    (await core.tree(p.id)).volumes[0]?.chapters[0]?.scenes.map(scene => scene.id),
    ['s1'],
  );
});
test('PostgreSQL append keys preserve creation order across digit boundaries and reordered siblings', async () => {
  const p = await project();
  const create = (input: Parameters<typeof core.proposeHierarchyCreate>[1]) => createHierarchy(p.id, input);
  const volumeIds = Array.from({ length: 10 }, (_, index) => `volume-${index + 1}`);
  for (const [index, id] of volumeIds.entries()) await create({ kind: 'volume', id, title: `Volume ${index + 1}` });
  const chapterIds = Array.from({ length: 10 }, (_, index) => `chapter-${index + 1}`);
  for (const [index, id] of chapterIds.entries())
    await create({
      kind: 'chapter',
      id,
      title: `Chapter ${index + 1}`,
      volumeId: present(volumeIds[0]),
    });
  const sceneIds = Array.from({ length: 10 }, (_, index) => `scene-${index + 1}`);
  for (const [index, id] of sceneIds.entries())
    await create({
      kind: 'scene',
      id,
      title: `Scene ${index + 1}`,
      volumeId: present(volumeIds[0]),
      chapterId: present(chapterIds[0]),
    });

  const before = await persistence.read(reader => reader.listDocuments(p.id));
  assert.deepEqual(
    (await core.tree(p.id)).volumes.map(volume => volume.id),
    volumeIds,
  );
  assert.deepEqual(
    (await core.tree(p.id)).volumes[0]?.chapters.map(chapter => chapter.id),
    chapterIds,
  );
  assert.deepEqual(
    (await core.tree(p.id)).volumes[0]?.chapters[0]?.scenes.map(scene => scene.id),
    sceneIds,
  );
  assert.equal(before.find(document => document.kind === 'volume' && document.title === 'Volume 10')?.orderKey, '0000000010');
  assert.equal(before.find(document => document.kind === 'chapter' && document.title === 'Chapter 10')?.orderKey, '0000000010');
  assert.equal(before.find(document => document.kind === 'scene' && document.title === 'Scene 10')?.orderKey, '0000000010');

  await applyReorder(await approveReorder(p.id, { kind: 'volume', orderedIds: [...volumeIds].reverse() }));
  const beforeAppend = await persistence.read(reader => reader.listDocuments(p.id));
  const oldVolumeKeys = new Map(
    beforeAppend.filter(document => document.kind === 'volume').map(document => [document.title, document.orderKey]),
  );
  await create({ kind: 'volume', id: 'volume-11', title: 'Volume 11' });
  const afterAppend = await persistence.read(reader => reader.listDocuments(p.id));
  for (const document of afterAppend.filter(document => document.kind === 'volume' && document.title !== 'Volume 11')) {
    assert.equal(document.orderKey, oldVolumeKeys.get(document.title), 'append does not rewrite existing order keys');
  }
  assert.equal(afterAppend.find(document => document.kind === 'volume' && document.title === 'Volume 11')?.orderKey, '0000000010');
  assert.deepEqual(
    (await core.tree(p.id)).volumes.map(volume => volume.id),
    [...volumeIds].reverse().concat('volume-11'),
  );
});
test('reordering a moved scene preserves its authoritative PostgreSQL parent', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, {
    kind: 'chapter',
    id: 'c2',
    title: 'Second chapter',
    volumeId: 'v1',
  });
  await createHierarchy(p.id, {
    kind: 'scene',
    id: 's2',
    title: 'Second scene',
    volumeId: 'v1',
    chapterId: 'c2',
  });

  const documents = await persistence.read(reader => reader.listDocuments(p.id));
  const scene = present(documents.find(document => document.kind === 'scene' && document.title === 'Scene'));
  const chapter = present(documents.find(document => document.kind === 'chapter' && document.id !== scene.parentId));
  await persistence.transaction(tx =>
    tx.updateDocument({
      projectId: p.id,
      documentId: scene.id,
      parentId: chapter.id,
      expectedVersion: scene.version,
    }),
  );

  const reorder = await approveReorder(p.id, {
    kind: 'scene',
    volumeId: 'v1',
    chapterId: 'c2',
    orderedIds: ['s1', 's2'],
  });
  await applyReorder(reorder);
  const after = await persistence.read(reader => reader.getDocument(p.id, scene.id));
  assert.equal(after?.parentId, chapter.id);
  assert.deepEqual(
    (await core.tree(p.id)).volumes[0]?.chapters.find(item => item.id === 'c2')?.scenes.map(item => item.id),
    ['s1', 's2'],
  );
});

test('hierarchy create resolves a moved chapter by its current PostgreSQL parent', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, { kind: 'volume', id: 'v2', title: 'Volume 2' });
  const documents = await persistence.read(reader => reader.listDocuments(p.id));
  const volume = present(documents.find(document => document.kind === 'volume' && document.title === 'Volume 2'));
  const chapter = present(documents.find(document => document.kind === 'chapter'));
  await persistence.transaction(tx =>
    tx.updateDocument({
      projectId: p.id,
      documentId: chapter.id,
      parentId: volume.id,
      expectedVersion: chapter.version,
    }),
  );

  await createHierarchy(p.id, {
    kind: 'scene',
    id: 'moved-child',
    title: 'Added after move',
    volumeId: 'v2',
    chapterId: 'c1',
    manuscriptBody: 'New text',
  });
  const scene = present(
    (await persistence.read(reader => reader.listDocuments(p.id))).find(document => document.title === 'Added after move'),
  );
  assert.equal(scene.parentId, chapter.id);
  assert.equal(await sceneBody(p.id, 'moved-child'), 'New text');
});

test('hierarchy create rejects a chapter moved after proposal construction', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, { kind: 'volume', id: 'v2', title: 'Volume 2' });
  const documents = await persistence.read(reader => reader.listDocuments(p.id));
  const volume = present(documents.find(document => document.kind === 'volume' && document.title === 'Volume 2'));
  const chapter = present(documents.find(document => document.kind === 'chapter'));
  await persistence.transaction(tx =>
    tx.updateDocument({
      projectId: p.id,
      documentId: chapter.id,
      parentId: volume.id,
      expectedVersion: chapter.version,
    }),
  );
  const { changeSet: addition } = await proposeCreate(p.id, {
    kind: 'scene',
    id: 'stale-child',
    title: 'Must not be added',
    volumeId: 'v2',
    chapterId: 'c1',
  });
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({
      projectId: p.id,
      changeSetId: addition.id,
      expectedVersion: addition.version,
      approvedBy: 'author',
    }),
  );
  await persistence.transaction(tx =>
    tx.updateDocument({
      projectId: p.id,
      documentId: chapter.id,
      parentId: present(documents.find(document => document.kind === 'volume')).id,
      expectedVersion: chapter.version + 1,
    }),
  );
  await assert.rejects(
    applyNativeChangeSet(approved),
    (error: unknown) =>
      error instanceof PersistenceError && error.code === 'conflict' && error.details?.resource === 'hierarchy_parent_changed',
  );
  assert.equal(
    (await persistence.read(reader => reader.listDocuments(p.id))).some(document => document.title === 'Must not be added'),
    false,
  );
});

test('hierarchy delete validates the requested parent at proposal and apply time', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, { kind: 'volume', id: 'v2', title: 'Volume 2' });
  let documents = await persistence.read(reader => reader.listDocuments(p.id));
  const volumeA = present(documents.find(document => document.kind === 'volume'));
  const volumeB = present(documents.find(document => document.kind === 'volume' && document.title === 'Volume 2'));
  const chapter = present(documents.find(document => document.kind === 'chapter'));
  const scene = present(documents.find(document => document.kind === 'scene'));
  await persistence.transaction(tx =>
    tx.updateDocument({
      projectId: p.id,
      documentId: chapter.id,
      parentId: volumeB.id,
      expectedVersion: chapter.version,
    }),
  );
  await assert.rejects(
    proposeDelete(p.id, { kind: 'chapter', id: 'c1', volumeId: 'v1' }),
    (error: unknown) => error instanceof CoreError && error.code === 'hierarchy_parent_changed',
  );
  const chapterDelete = await approveDelete(p.id, { kind: 'chapter', id: 'c1', volumeId: 'v2' });
  await persistence.transaction(tx =>
    tx.updateDocument({
      projectId: p.id,
      documentId: chapter.id,
      parentId: volumeA.id,
      expectedVersion: chapter.version + 1,
    }),
  );
  await assert.rejects(applyNativeChangeSet(chapterDelete), { code: 'conflict' });

  documents = await persistence.read(reader => reader.listDocuments(p.id));
  const chapterA = present(documents.find(document => document.kind === 'chapter'));
  await createHierarchy(p.id, {
    kind: 'chapter',
    id: 'c2',
    title: 'Chapter 2',
    volumeId: 'v2',
  });
  const chapterB = present((await persistence.read(reader => reader.listDocuments(p.id))).find(document => document.title === 'Chapter 2'));
  await persistence.transaction(tx =>
    tx.updateDocument({
      projectId: p.id,
      documentId: scene.id,
      parentId: chapterB.id,
      expectedVersion: scene.version,
    }),
  );
  await assert.rejects(
    proposeDelete(p.id, {
      kind: 'scene',
      id: 's1',
      volumeId: 'v2',
      chapterId: 'c1',
    }),
    (error: unknown) => error instanceof CoreError && error.code === 'hierarchy_parent_changed',
  );
  const sceneDelete = await approveDelete(p.id, {
    kind: 'scene',
    id: 's1',
    volumeId: 'v2',
    chapterId: 'c2',
  });
  await persistence.transaction(tx =>
    tx.updateDocument({
      projectId: p.id,
      documentId: scene.id,
      parentId: chapterA.id,
      expectedVersion: scene.version + 1,
    }),
  );
  await assert.rejects(applyNativeChangeSet(sceneDelete), { code: 'conflict' });

  await applyNativeChangeSet(
    await approveDelete(p.id, {
      kind: 'scene',
      id: 's1',
      volumeId: 'v1',
      chapterId: 'c1',
    }),
  );
  assert.equal(
    (await persistence.read(reader => reader.listDocuments(p.id))).some(document => document.id === scene.id),
    false,
  );
  await applyNativeChangeSet(
    await approveDelete(p.id, {
      kind: 'chapter',
      id: 'c1',
      volumeId: 'v1',
    }),
  );
  assert.equal(
    (await persistence.read(reader => reader.listDocuments(p.id))).some(document => document.id === chapter.id),
    false,
  );
});

test('approved reorder detects a sibling moved in from another compatibility path', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, {
    kind: 'chapter',
    id: 'c2',
    title: 'Second chapter',
    volumeId: 'v1',
  });
  await createHierarchy(p.id, {
    kind: 'scene',
    id: 's2',
    title: 'Second',
    volumeId: 'v1',
    chapterId: 'c2',
  });
  await createHierarchy(p.id, {
    kind: 'scene',
    id: 's4',
    title: 'Fourth',
    volumeId: 'v1',
    chapterId: 'c2',
  });
  await createHierarchy(p.id, {
    kind: 'scene',
    id: 's3',
    title: 'Third',
    volumeId: 'v1',
    chapterId: 'c1',
  });

  const reorder = await approveReorder(p.id, {
    kind: 'scene',
    volumeId: 'v1',
    chapterId: 'c2',
    orderedIds: ['s4', 's2'],
  });
  const documents = await persistence.read(reader => reader.listDocuments(p.id));
  const moved = present(documents.find(document => document.kind === 'scene' && document.title === 'Third'));
  const destination = present(documents.find(document => document.kind === 'chapter' && document.title === 'Second chapter'));
  await persistence.transaction(tx =>
    tx.updateDocument({
      projectId: p.id,
      documentId: moved.id,
      parentId: destination.id,
      expectedVersion: moved.version,
    }),
  );
  const staleParentPath = 'plot/volumes/v1/chapters/c1/scenes/s3.yaml';
  assert.ok(await (await core.reader(p.id)).read(staleParentPath));

  const before = await persistence.read(reader => reader.listDocuments(p.id));
  await assert.rejects(
    applyReorder(reorder),
    (error: unknown) => error instanceof PersistenceError && error.code === 'conflict' && error.details?.resource === 'hierarchy_siblings',
  );
  const after = await persistence.read(reader => reader.listDocuments(p.id));
  assert.deepEqual(
    after.map(document => [document.id, document.parentId, document.orderKey]),
    before.map(document => [document.id, document.parentId, document.orderKey]),
  );
});

test('legacy reorders without sibling preconditions require a new proposal and preserve prior receipts', async t => {
  for (const state of ['current', 'stale', 'applied'] as const) {
    await t.test(state, async () => {
      const p = await hierarchy();
      const reader = await core.reader(p.id);
      const path = 'plot/volumes/v1/chapters/c1/scenes/s1.yaml';
      const file = await reader.read(path);
      assert.ok(file);
      const reorder: ChangeOperation = {
        ...operation(reader.snapshot, path, 'id: s1\ntitle: Scene\norder: "0000000000"\n', file.revision),
        effect: 'structure',
        message: 'Reorder hierarchy',
      };
      await assert.rejects(approve(p.id, { operation: reorder, snapshot: reader.snapshot }), {
        status: 409,
        code: 'hierarchy_reproposal_required',
      });
      const proposal = await storeApproved(p.id, { operation: reorder, snapshot: reader.snapshot });
      const authority = 'core.authority.proposals';
      const key = `proposal:${proposal.id}`;
      const readRecord = () => persistence.read(source => source.getModuleRecord(p.id, authority, key));
      const readDocuments = () => persistence.read(source => source.listDocuments(p.id));
      if (state === 'stale') {
        await persistence.transaction(tx =>
          tx.updateProject({
            projectId: p.id,
            expectedVersion: reader.snapshot.projectVersion,
            title: 'Later project title',
          }),
        );
      }
      if (state === 'applied') {
        const record = await readRecord();
        assert.ok(record);
        const receipt = {
          operationId: reorder.id,
          generation: reorder.generation,
          projectVersion: reader.snapshot.projectVersion + 1,
          revisions: [
            {
              path,
              revision: createHash('sha256')
                .update(present(present(reorder.writes[0]).content))
                .digest('hex'),
            },
          ],
        };
        await persistence.transaction(tx =>
          tx.saveModuleRecord({
            projectId: p.id,
            moduleId: authority,
            key,
            expectedVersion: record.version,
            value: { ...record.value, state: 'applied', appliedOperationIds: [reorder.id], applications: [receipt] },
          }),
        );
        const beforeReplay = await readRecord();
        const before = await readDocuments();
        assert.deepEqual((await core.getProposal(p.id, proposal.id))?.applications, [receipt]);
        assert.deepEqual(await core.apply(p.id, reorder), receipt);
        assert.deepEqual(await readRecord(), beforeReplay);
        assert.deepEqual(await readDocuments(), before);
        return;
      }
      const before = await readDocuments();
      const record = await readRecord();
      await assert.rejects(core.apply(p.id, reorder), { status: 409, code: 'hierarchy_reproposal_required' });
      assert.deepEqual(await readDocuments(), before);
      assert.deepEqual(await readRecord(), record);
    });
  }
});
test('native manuscript save proposes exact raw Markdown changes, and rejects stale or invalid changes', async () => {
  const p = await project();
  const markdown = '前書き 😀\n  原稿\n';
  const original = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: p.id,
      kind: 'note',
      title: '原稿メモ',
      orderKey: '1',
      markdown,
      authorId: 'author',
      idempotencyKey: randomUUID(),
    }),
  );
  const input = {
    documentId: original.document.id,
    baseRevisionId: original.revision.id,
    changes: [{ fromUtf16: 4, toUtf16: 6, insert: '新しい' }],
  };
  const options = {
    actorId: 'external-proposer',
    idempotencyKey: randomUUID(),
    origin: 'external-agent',
    snapshot: (await core.reader(p.id)).snapshot,
  } as const;
  await assert.rejects(
    () => core.proposeManuscriptSave(p.id, { ...input, changes: [{ fromUtf16: 5, toUtf16: 6, insert: 'x' }] }, options),
    {
      code: 'validation',
    },
  );
  const { changeSet } = await core.proposeManuscriptSave(p.id, input, options);
  assert.equal(changeSet.status, 'proposed');
  assert.equal((await persistence.read(reader => reader.getDocument(p.id, input.documentId)))?.headRevisionId, original.revision.id);
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({ projectId: p.id, changeSetId: changeSet.id, expectedVersion: changeSet.version, approvedBy: 'author' }),
  );
  const result = await persistence.transaction(tx =>
    tx.applyChangeSet({ projectId: p.id, changeSetId: approved.id, expectedVersion: approved.version }),
  );
  const saved = result.results[0];
  assert.ok(saved && 'revision' in saved);
  assert.equal(saved.revision.markdown, '前書き 新しい\n  原稿\n');
  assert.equal(saved.revision.parentRevisionId, original.revision.id);
  assert.deepEqual(await core.proposeManuscriptSave(p.id, input, options), { changeSet: result.changeSet, replayed: true });
  await assert.rejects(() => core.proposeManuscriptSave(p.id, { ...input, changes: [] }, options), { code: 'idempotency_conflict' });
  await assert.rejects(() => core.proposeManuscriptSave(p.id, input, { ...options, idempotencyKey: randomUUID() }), {
    code: 'revision_conflict',
  });
});

test('native note operations use the document list, mixed sibling placement and existing ChangeSet lifecycle', async () => {
  const p = await project();
  const parent = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: p.id,
      kind: 'chapter',
      title: '親',
      orderKey: '1',
      markdown: '',
      authorId: 'author',
      idempotencyKey: randomUUID(),
    }),
  );
  const sibling = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: p.id,
      parentId: parent.document.id,
      kind: 'scene',
      title: '場面',
      orderKey: '1',
      markdown: '',
      authorId: 'author',
      idempotencyKey: randomUUID(),
    }),
  );
  const options = async () => ({
    projectVersion: (await core.observe(p.id)).snapshot.projectVersion,
    actorId: 'agent',
    idempotencyKey: randomUUID(),
    origin: 'external-agent' as const,
  });
  const apply = async (proposal: ChangeSet) => {
    const approved = await persistence.transaction(tx =>
      tx.approveChangeSet({ projectId: p.id, changeSetId: proposal.id, expectedVersion: proposal.version, approvedBy: 'owner' }),
    );
    return persistence.transaction(tx =>
      tx.applyChangeSet({ projectId: p.id, changeSetId: approved.id, expectedVersion: approved.version }),
    );
  };
  const create = { operation: 'create' as const, parentId: parent.document.id, title: 'ノート', markdown: '原稿 😀\n' };
  const createOptions = await options();
  const proposed = await core.proposeNoteChange(p.id, create, createOptions);
  assert.equal(proposed.changeSet.status, 'proposed');
  assert.equal((await core.readDocumentsSnapshot(p.id)).documents.length, 2);
  const created = await apply(proposed.changeSet);
  const note = created.results[0];
  assert.ok(note && 'revision' in note);
  assert.equal(note.revision.markdown, create.markdown);
  const noteId = note.document.id;
  assert.deepEqual(await core.proposeNoteChange(p.id, create, createOptions), { changeSet: created.changeSet, replayed: true });
  const selected = await core.readDocumentsSnapshot(p.id);
  assert.ok(selected.documents.some(document => document.id === noteId && document.headRevisionId === note.revision.id));
  const update = await core.proposeNoteChange(
    p.id,
    { operation: 'update', documentId: noteId, title: '改名', position: 1 },
    await options(),
  );
  await apply(update.changeSet);
  const children = (await core.readDocumentsSnapshot(p.id)).documents.filter(document => document.parentId === parent.document.id);
  assert.deepEqual(
    children.map(document => document.id),
    [noteId, sibling.document.id],
  );
  assert.equal(children[0]?.title, '改名');
  assert.equal(children[0]?.headRevisionId, note.revision.id);
  const cycleOptions = await options();
  await assert.rejects(() => core.proposeNoteChange(p.id, { operation: 'update', documentId: noteId, parentId: noteId }, cycleOptions), {
    code: 'invalid_note_parent',
  });
  const wrongKindOptions = await options();
  await assert.rejects(() => core.proposeNoteChange(p.id, { operation: 'delete', documentId: sibling.document.id }, wrongKindOptions), {
    code: 'note_not_found',
  });
  const moved = await core.proposeNoteChange(p.id, { operation: 'update', documentId: noteId, parentId: null }, await options());
  await apply(moved.changeSet);
  const removed = await core.proposeNoteChange(p.id, { operation: 'delete', documentId: noteId }, await options());
  await apply(removed.changeSet);
  assert.ok(!(await core.readDocumentsSnapshot(p.id)).documents.some(document => document.id === noteId));
  assert.ok((await core.readDocumentsSnapshot(p.id, selected.snapshot)).documents.some(document => document.id === noteId));
});

test('note append and move follow PostgreSQL sibling order rather than UTF-16 order', async () => {
  const p = await project();
  const parent = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: p.id,
      kind: 'chapter',
      orderKey: '1',
      title: '親',
      markdown: '',
      authorId: 'owner',
      idempotencyKey: randomUUID(),
    }),
  );
  const keys = ['\uE000', '\u{10000}'];
  await Promise.all(
    keys.map(orderKey =>
      persistence.transaction(tx =>
        tx.createDocument({
          projectId: p.id,
          parentId: parent.document.id,
          kind: 'scene',
          title: orderKey,
          orderKey,
          markdown: '',
          authorId: 'owner',
          idempotencyKey: randomUUID(),
        }),
      ),
    ),
  );
  const siblings = await persistence.read(reader => reader.listDocuments(p.id, parent.document.id));
  const expectedKey = `${siblings.at(-1)?.orderKey}0`;
  const observe = async () => ({
    projectVersion: (await core.observe(p.id)).snapshot.projectVersion,
    actorId: 'agent',
    idempotencyKey: randomUUID(),
  });
  const apply = async (proposal: ChangeSet) => {
    const approved = await persistence.transaction(tx =>
      tx.approveChangeSet({ projectId: p.id, changeSetId: proposal.id, expectedVersion: proposal.version, approvedBy: 'owner' }),
    );
    return persistence.transaction(tx =>
      tx.applyChangeSet({ projectId: p.id, changeSetId: approved.id, expectedVersion: approved.version }),
    );
  };
  const create = await core.proposeNoteChange(
    p.id,
    { operation: 'create', title: '追加', markdown: '', parentId: parent.document.id },
    await observe(),
  );
  const result = await apply(create.changeSet);
  const added = result.results[0];
  assert.ok(added && 'revision' in added);
  const current = await persistence.read(reader => reader.listDocuments(p.id, parent.document.id));
  assert.deepEqual(
    current.map(document => document.id),
    [...siblings.map(sibling => sibling.id), added.document.id],
  );
  assert.equal(current.at(-1)?.orderKey, expectedKey);
  await apply(
    (await core.proposeNoteChange(p.id, { operation: 'update', documentId: added.document.id, parentId: null }, await observe())).changeSet,
  );
  await apply(
    (
      await core.proposeNoteChange(
        p.id,
        { operation: 'update', documentId: added.document.id, parentId: parent.document.id },
        await observe(),
      )
    ).changeSet,
  );
  const moved = await persistence.read(reader => reader.listDocuments(p.id, parent.document.id));
  assert.deepEqual(
    moved.map(document => document.id),
    [...siblings.map(sibling => sibling.id), added.document.id],
  );
  assert.equal(moved.at(-1)?.orderKey, expectedKey);
});

test('native manuscript restore requires approval, appends an attributed revision, and replays exactly', async () => {
  const p = await project();
  const originalText = '元の本文 😀\n';
  const currentText = '保存済みの改稿\n';
  const createScene = (title: string) =>
    persistence.transaction(tx =>
      tx.createDocument({
        projectId: p.id,
        kind: 'scene',
        title,
        orderKey: '1',
        markdown: originalText,
        authorId: 'author',
        idempotencyKey: randomUUID(),
      }),
    );
  const original = await createScene('Original manuscript');
  const other = await createScene('A different manuscript');
  const olderSnapshot = (await core.reader(p.id)).snapshot;
  const documentId = original.document.id;
  const save = (baseRevisionId: typeof original.revision.id, prior: string, markdown: string) =>
    persistence.transaction(tx =>
      tx.saveDocument({
        projectId: p.id,
        documentId,
        baseRevisionId,
        authorId: 'author',
        clientId: 'testing',
        idempotencyKey: randomUUID(),
        changes: [{ fromUtf16: 0, toUtf16: prior.length, insert: markdown }],
        resultingSha256: createHash('sha256').update(markdown).digest('hex'),
      }),
    );
  const current = await save(original.revision.id, originalText, currentText);
  const input = { documentId, baseRevisionId: current.revision.id, sourceRevisionId: original.revision.id };
  const options = {
    actorId: 'external-proposer',
    idempotencyKey: randomUUID(),
    origin: 'external-agent',
    snapshot: (await core.reader(p.id)).snapshot,
  } as const;
  await assert.rejects(() => core.proposeManuscriptRestore(p.id, input, { ...options, snapshot: olderSnapshot }), {
    code: 'revision_conflict',
  });
  await assert.rejects(() => core.proposeManuscriptRestore(p.id, { ...input, sourceRevisionId: other.revision.id }, options), {
    code: 'revision_not_found',
  });
  await assert.rejects(() => core.proposeManuscriptRestore(p.id, { ...input, baseRevisionId: original.revision.id }, options), {
    code: 'revision_conflict',
  });
  assert.deepEqual(await persistence.read(reader => reader.listChangeSets(p.id)), []);

  const propose = () => core.proposeManuscriptRestore(p.id, input, options);
  const { changeSet, replayed } = await propose();
  assert.equal(replayed, false);
  assert.equal(changeSet.authorId, 'external-proposer');
  assert.equal(changeSet.provenance.details.origin, 'external-agent');
  assert.deepEqual(
    changeSet.operations.map(operation => operation.type),
    ['document.restore'],
  );
  const approve = (proposal: ChangeSet) =>
    persistence.transaction(tx =>
      tx.approveChangeSet({
        projectId: p.id,
        changeSetId: proposal.id,
        expectedVersion: proposal.version,
        approvedBy: 'reviewing-author',
      }),
    );
  const apply = (proposal: ChangeSet) =>
    persistence.transaction(tx =>
      tx.applyChangeSet({
        projectId: p.id,
        changeSetId: proposal.id,
        expectedVersion: proposal.version,
      }),
    );
  await assert.rejects(() => apply(changeSet), { code: 'invalid_change_set_state' });
  const approved = await approve(changeSet);
  const applied = await apply(approved);
  const restored = applied.results[0];
  assert.ok(restored && 'revision' in restored);
  assert.notEqual(restored.revision.id, original.revision.id);
  assert.equal(restored.revision.parentRevisionId, current.revision.id);
  assert.equal(restored.revision.markdown, originalText);
  assert.equal(restored.revision.authorId, 'reviewing-author');
  const history = (await persistence.read(reader => reader.listRevisions(p.id, documentId, 10))).revisions;
  assert.deepEqual(
    history.map(revision => revision.id),
    [restored.revision.id, current.revision.id, original.revision.id],
  );
  assert.deepEqual(await apply(approved), { ...applied, replayed: true });
  assert.deepEqual(await propose(), { changeSet: applied.changeSet, replayed: true });
  const freshSnapshot = (await core.observe(p.id)).snapshot;
  assert.deepEqual(await core.proposeManuscriptRestore(p.id, input, { ...options, snapshot: freshSnapshot }), {
    changeSet: applied.changeSet,
    replayed: true,
  });
  await assert.rejects(() => core.proposeManuscriptRestore(p.id, { ...input, sourceRevisionId: current.revision.id }, options), {
    code: 'idempotency_conflict',
  });

  const { changeSet: stale } = await core.proposeManuscriptRestore(
    p.id,
    {
      ...input,
      baseRevisionId: restored.revision.id,
      sourceRevisionId: current.revision.id,
    },
    { ...options, snapshot: undefined, idempotencyKey: randomUUID() },
  );
  const approvedStale = await approve(stale);
  const intervening = await save(restored.revision.id, originalText, 'Intervening editor save');
  await assert.rejects(
    () => apply(approvedStale),
    (error: unknown) => error instanceof PersistenceError && error.code === 'conflict' && error.details?.resource === 'document_revision',
  );
  assert.equal((await persistence.read(reader => reader.getDocument(p.id, documentId)))?.headRevisionId, intervening.revision.id);
  assert.equal(await persistence.read(reader => reader.getChangeSetReceipt(p.id, stale.id)), undefined);
  assert.equal((await persistence.read(reader => reader.getChangeSet(p.id, stale.id)))?.status, 'approved');
  const delegatedInput = { documentId, baseRevisionId: intervening.revision.id, sourceRevisionId: restored.revision.id };
  const delegatedOptions = {
    ...options,
    actorId: 'mcp:writer:subject',
    idempotencyKey: randomUUID(),
    snapshot: (await core.observe(p.id)).snapshot,
    coauthor: { subject: 'subject', clientId: 'writer', grantRevision: 2, assertActive: () => {} },
  };
  const delegated = await core.proposeManuscriptRestore(p.id, delegatedInput, delegatedOptions);
  assert.equal(delegated.changeSet.status, 'applied');
  assert.equal(delegated.changeSet.provenance.details.mode, 'coauthor');
  const delegatedReceipt = present(await persistence.read(reader => reader.getChangeSetReceipt(p.id, delegated.changeSet.id)));
  const delegatedResult = present(delegatedReceipt.results[0]);
  assert.ok('revision' in delegatedResult);
  assert.equal(delegatedResult.revision.markdown, originalText);
  assert.equal(delegatedResult.revision.authorId, delegatedOptions.actorId);
  assert.deepEqual(
    await core.proposeManuscriptRestore(p.id, delegatedInput, { ...delegatedOptions, snapshot: (await core.observe(p.id)).snapshot }),
    { changeSet: delegated.changeSet, replayed: true },
  );
});
test('unsafe paths and unbound manuscript artifacts cannot bypass canonical documents', async () => {
  const p = await project(),
    reader = await core.reader(p.id);
  await assert.rejects(reader.read('../secret'));
  await assert.rejects(accept(p.id, operation(reader.snapshot, 'manuscript/unbound.md', 'illegal')), { code: 'unbound_manuscript' });
  assert.equal(await (await core.reader(p.id)).read('manuscript/unbound.md'), null);
});
test('propose refuses writes that the declared base can never apply', async () => {
  const p = await hierarchy();
  const reader = await core.reader(p.id);
  const { snapshot } = reader;
  const scenePath = 'plot/volumes/v1/chapters/c1/scenes/s1.yaml';
  const metadata = present(await reader.read(scenePath));
  const manuscriptPath = String(YAML.parse(metadata.content).manuscript);
  const manuscript = present(await reader.read(manuscriptPath));
  const binary = operation(snapshot, manuscriptPath, Buffer.from('text').toString('base64'), manuscript.revision);
  present(binary.writes[0]).encoding = 'base64';
  const textChanges = operation(snapshot, 'manuscript/unbound.md', 'x');
  textChanges.effect = 'manuscript';
  present(textChanges.writes[0]).textChanges = [{ fromUtf16: 0, toUtf16: 0, insert: 'x' }];
  const rejected: Array<[ChangeOperation, string]> = [
    [operation(snapshot, 'manuscript/unbound.md', 'x'), 'unbound_manuscript'],
    [operation(snapshot, 'documents/unbound.md', null), 'unbound_manuscript'],
    [operation(snapshot, 'plot/volumes/v1/notes.yaml', 'a: 1\n'), 'invalid_hierarchy_metadata'],
    [operation(snapshot, 'plot/volumes/v2/volume.yaml', '- a\n'), 'invalid_hierarchy_metadata'],
    [operation(snapshot, 'plot/volumes/v2/volume.yaml', 'title: [\n'), 'invalid_hierarchy_metadata'],
    [operation(snapshot, 'plot/volumes/v2/volume.yaml', 'title: " "\n'), 'invalid_hierarchy_metadata'],
    [operation(snapshot, scenePath, 'title: Scene\nmanuscript: ../x\n', metadata.revision), 'invalid_hierarchy_metadata'],
    [operation(snapshot, manuscriptPath, null, manuscript.revision), 'invalid_document_delete'],
    [binary, 'invalid_manuscript_encoding'],
    [textChanges, 'invalid_document_changes'],
  ];
  for (const [refused, code] of rejected) {
    await assert.rejects(approve(p.id, { snapshot, operation: refused }), { code }, code);
  }
  assert.deepEqual((await core.listProposalsSnapshot(p.id)).proposals, []);

  // Another operation of the same proposal can supply the parent, and the operation itself the manuscript.
  const volume = operation(snapshot, 'plot/volumes/v2/volume.yaml', 'id: v2\ntitle: Volume 2\n');
  const chapter = operation(snapshot, 'plot/volumes/v2/chapters/c2/chapter.yaml', 'id: c2\ntitle: Chapter 2\n');
  const scene = operation(snapshot, 'plot/volumes/v2/chapters/c2/scenes/s2.yaml', 'id: s2\ntitle: Scene 2\n');
  scene.writes.push({ path: 'manuscript/v2/c2/s2.md', revision: null, content: 'new' });
  const proposal: ChangeProposal = { id: randomUUID(), snapshot, source: 'author', operations: [volume, chapter, scene] };
  await core.propose(p.id, proposal);
  await core.approve(p.id, { proposalId: proposal.id, operationIds: proposal.operations.map(({ id }) => id), authorScope: 'author' });
  for (const accepted of proposal.operations) await core.apply(p.id, accepted);
  assert.equal((await (await core.reader(p.id)).read('manuscript/v2/c2/s2.md'))?.content, 'new');
});
test('propose leaves writes against another revision to apply, and checks new manuscripts and text changes', async () => {
  const p = await hierarchy();
  const reader = await core.reader(p.id);
  const { snapshot } = reader;
  const encoded = operation(snapshot, 'plot/volumes/v1/chapters/c1/scenes/s2.yaml', 'id: s2\ntitle: Scene 2\n');
  encoded.writes.push({ path: 'manuscript/v1/c1/s2.md', revision: null, content: 'bmV3', encoding: 'base64' });
  const manuscriptPath = 'manuscript/v1/c1/s1.md';
  const manuscript = present(await reader.read(manuscriptPath));
  const mismatched = operation(snapshot, manuscriptPath, 'other', manuscript.revision);
  mismatched.effect = 'manuscript';
  present(mismatched.writes[0]).textChanges = [{ fromUtf16: 0, toUtf16: 0, insert: 'x' }];
  await assert.rejects(approve(p.id, { snapshot, operation: encoded }), { code: 'invalid_manuscript_encoding' });
  await assert.rejects(approve(p.id, { snapshot, operation: mismatched }), { code: 'validation' });
  const stored = await storeApproved(p.id, { snapshot, operation: encoded });
  await assert.rejects(core.apply(p.id, present(stored.operations[0])), { code: 'invalid_manuscript_encoding' });

  // The update keeps the title of the document that the first operation creates.
  const create = operation(snapshot, 'plot/volumes/v2/volume.yaml', 'title: Volume 2\n');
  const update = operation(snapshot, 'plot/volumes/v2/volume.yaml', 'order: "9"\n', 'a'.repeat(64));
  await core.propose(p.id, { id: randomUUID(), snapshot, source: 'author', operations: [create, update] });
});
test('independent approved proposals survive unrelated project changes', async () => {
  const projectRecord = await project();
  const reader = await core.reader(projectRecord.id);
  const operations = [operation(reader.snapshot, 'bible/a.yaml', 'A'), operation(reader.snapshot, 'bible/b.yaml', 'B')];

  for (const currentOperation of operations) {
    const proposal: ChangeProposal = {
      id: randomUUID(),
      snapshot: reader.snapshot,
      operations: [currentOperation],
      source: 'author',
    };
    await core.propose(projectRecord.id, proposal);
    await core.approve(projectRecord.id, {
      proposalId: proposal.id,
      operationIds: [currentOperation.id],
      authorScope: 'owner',
    });
  }

  await core.apply(projectRecord.id, present(operations[0]));
  await core.apply(projectRecord.id, present(operations[1]));
  assert.equal((await (await core.reader(projectRecord.id)).read('bible/b.yaml'))?.content, 'B');
});

test('scope membership changes reject the entire approved operation', async () => {
  const { snapshotScopeRevision } = await import('@codexia/contracts');
  const projectRecord = await project();
  const reader = await core.reader(projectRecord.id);
  const currentOperation = operation(reader.snapshot, 'meta/result.yaml', 'computed');
  currentOperation.readScopes = [
    {
      prefix: 'bible',
      revision: await snapshotScopeRevision(reader, 'bible'),
    },
  ];
  const proposal: ChangeProposal = {
    id: randomUUID(),
    snapshot: reader.snapshot,
    operations: [currentOperation],
    source: 'author',
  };
  await core.propose(projectRecord.id, proposal);
  await core.approve(projectRecord.id, {
    proposalId: proposal.id,
    operationIds: [currentOperation.id],
    authorScope: 'owner',
  });
  await accept(projectRecord.id, operation(reader.snapshot, 'bible/new.yaml', 'new'));

  await assert.rejects(core.apply(projectRecord.id, currentOperation), { code: 'scope_conflict' });
  assert.equal(await (await core.reader(projectRecord.id)).read('meta/result.yaml'), null);
});
test('a manuscript write without exact changes keeps evidence outside the edited text confirmed', async () => {
  const p = await hierarchy();
  const path = 'manuscript/v1/c1/s1.md';
  const before = await core.reader(p.id);
  const source = present(await before.read(path));
  const documentId = present((await persistence.read(reader => reader.listDocuments(p.id))).find(item => item.kind === 'scene')).id;
  const document = present(await persistence.read(reader => reader.getDocument(p.id, documentId)));
  const head = present(document.headRevisionId);
  await accept(p.id, {
    ...operation(before.snapshot, path, '東京の朝。\n大阪の夜。\n', source.revision),
    effect: 'manuscript',
  });
  const saved = present((await persistence.read(reader => reader.getDocument(p.id, documentId)))?.headRevisionId);
  assert.notEqual(saved, head);
  const evidenceId = randomUUID() as EvidenceId;
  await persistence.transaction(tx =>
    tx.saveEvidenceAnchor({
      projectId: p.id,
      id: evidenceId,
      documentId,
      revisionId: saved,
      fromUtf16: 0,
      toUtf16: 2,
      quoteSha256: createHash('sha256').update('東京').digest('hex'),
      status: 'confirmed',
      expectedVersion: null,
    }),
  );

  const current = await core.reader(p.id);
  await accept(p.id, {
    ...operation(current.snapshot, path, '東京の朝。\n京都の夜。\n', present(await current.read(path)).revision),
    effect: 'manuscript',
  });

  const anchor = present(await persistence.read(reader => reader.getEvidenceAnchor(p.id, evidenceId)));
  assert.deepEqual([anchor.fromUtf16, anchor.toUtf16, anchor.status], [0, 2, 'confirmed']);
});
test('scope-bound evidence revisions are checked when proposing and applying', async () => {
  const { snapshotScopeRevision } = await import('@codexia/contracts');
  const projectRecord = await project();
  const reader = await core.reader(projectRecord.id);
  const evidencePath = 'bible/source.yaml';
  const operationRecord = operation(reader.snapshot, 'meta/result.yaml', 'computed');
  operationRecord.readScopes = [{ prefix: 'bible', revision: await snapshotScopeRevision(reader, 'bible') }];
  operationRecord.evidenceIds = ['source-evidence'];

  const proposal: ChangeProposal = {
    id: randomUUID(),
    snapshot: reader.snapshot,
    operations: [operationRecord],
    source: 'author',
    evidence: [
      {
        id: 'source-evidence',
        snapshot: reader.snapshot,
        module: 'story',
        kind: 'source_entity',
        paths: [{ path: evidencePath, revision: 'a'.repeat(64) }],
        details: {},
      },
    ],
  };
  await assert.rejects(core.propose(projectRecord.id, proposal), { code: 'evidence_revision_conflict' });

  present(present(present(proposal.evidence)[0]).paths[0]).revision = null;
  await core.propose(projectRecord.id, proposal);
  await core.approve(projectRecord.id, {
    proposalId: proposal.id,
    operationIds: [operationRecord.id],
    authorScope: 'owner',
  });
  await accept(projectRecord.id, operation(reader.snapshot, evidencePath, 'source'));

  await assert.rejects(core.apply(projectRecord.id, operationRecord), { code: 'evidence_revision_conflict' });
  assert.equal(await (await core.reader(projectRecord.id)).read('meta/result.yaml'), null);
});

test('partial approvals preserve each actor in immutable PostgreSQL revisions', async () => {
  const p = await project();
  await createHierarchy(p.id, { kind: 'volume', id: 'vol-actor', title: 'Volume' });
  await createHierarchy(p.id, { kind: 'chapter', id: 'chapter-actor', title: 'Chapter', volumeId: 'vol-actor' });
  for (const [id, title] of [
    ['scene-alice', 'Alice'],
    ['scene-bob', 'Bob'],
  ]) {
    await createHierarchy(p.id, {
      kind: 'scene',
      id: present(id),
      title: present(title),
      volumeId: 'vol-actor',
      chapterId: 'chapter-actor',
    });
  }
  const reader = await core.reader(p.id);
  const edits = await Promise.all(
    ['alice', 'bob'].map(async author => {
      const path = `manuscript/vol-actor/chapter-actor/scene-${author}.md`;
      const file = await reader.read(path);
      assert.ok(file);
      return { ...operation(reader.snapshot, path, `${author}'s manuscript`, file.revision), effect: 'manuscript' as const };
    }),
  );
  const [one, two] = edits;
  const proposal: ChangeProposal = {
    id: randomUUID(),
    snapshot: reader.snapshot,
    source: 'author',
    operations: edits,
  };
  // The HTTP owner maps to "owner". The Core port also preserves an opaque actor ID.
  const aliceApprover = 'owner';
  const bobApprover = '01JBGQ7R5X1T4H8X85P9MN4CT8';
  await core.propose(p.id, proposal);
  await core.approve(p.id, {
    proposalId: proposal.id,
    operationIds: [present(one).id],
    authorScope: aliceApprover,
  });
  await core.approve(p.id, {
    proposalId: proposal.id,
    operationIds: [present(two).id],
    authorScope: bobApprover,
  });
  for (const edit of edits) await core.apply(p.id, edit);
  const documents = await persistence.read(reader => reader.listDocuments(p.id));
  for (const [title, expectedAuthor] of [
    ['Alice', aliceApprover],
    ['Bob', bobApprover],
  ]) {
    const document = documents.find(candidate => candidate.title === title);
    assert.ok(document?.headRevisionId);
    const revision = await persistence.read(reader => reader.getRevision(p.id, document.id, present(document.headRevisionId)));
    assert.equal(revision?.authorId, expectedAuthor);
  }
});

test('re-approving an already applied proposal does not regress its durable status', async () => {
  const p = await project();
  const snapshot = (await core.reader(p.id)).snapshot;
  const op = operation(snapshot, 'bible/reapproval.yaml', 'preserved');
  const proposal: ChangeProposal = { id: randomUUID(), snapshot, operations: [op], source: 'author' };
  await core.propose(p.id, proposal);
  await core.approve(p.id, { proposalId: proposal.id, operationIds: [op.id], authorScope: 'owner' });
  const receipt = await core.apply(p.id, op);
  await core.approve(p.id, { proposalId: proposal.id, operationIds: [op.id], authorScope: 'owner' });
  const after = await core.getProposal(p.id, proposal.id);
  assert.equal(after?.state, 'applied');
  assert.deepEqual(after?.applications, [receipt]);
  assert.equal(after?.stale, false);
  assert.equal(after?.approvedByOperationId?.[op.id], 'owner');
});

test('approval bookkeeping handles allowed operation IDs that inherit object properties', async () => {
  const p = await project();
  const snapshot = (await core.reader(p.id)).snapshot;
  const op = { ...operation(snapshot, 'bible/inherited-key.yaml', 'preserved'), id: 'constructor' };
  const proposal: ChangeProposal = { id: randomUUID(), snapshot, operations: [op], source: 'author' };
  await core.propose(p.id, proposal);
  await core.approve(p.id, { proposalId: proposal.id, operationIds: [op.id], authorScope: 'owner' });
  const after = await core.getProposal(p.id, proposal.id);
  assert.equal(Object.hasOwn(after?.approvedByOperationId ?? {}, 'constructor'), true);
  assert.equal(after?.approvedByOperationId?.constructor, 'owner');
});

test('duplicate approved proposals share one manuscript application and settle on replay', async () => {
  const p = await hierarchy();
  const reader = await core.reader(p.id);
  const path = 'manuscript/v1/c1/s1.md';
  const current = present(await reader.read(path));
  const op: ChangeOperation = {
    ...operation(reader.snapshot, path, 'One new manuscript revision', current.revision),
    effect: 'manuscript',
  };
  const proposals: ChangeProposal[] = Array.from({ length: 3 }, () => ({
    id: randomUUID(),
    snapshot: reader.snapshot,
    operations: [op],
    source: 'author',
  }));
  for (const proposal of proposals) await core.propose(p.id, proposal);
  const approveDuplicate = (proposal: ChangeProposal) =>
    core.approve(p.id, {
      proposalId: proposal.id,
      operationIds: [op.id],
      authorScope: 'owner',
    });
  await approveDuplicate(present(proposals[0]));
  await approveDuplicate(present(proposals[1]));
  const [receipt, retried] = await Promise.all([core.apply(p.id, op), core.apply(p.id, op)]);
  assert.deepEqual(retried, receipt);
  assert.equal((await core.getProposal(p.id, present(proposals[2]).id))?.state, 'proposed');
  for (const proposal of proposals.slice(0, 2)) {
    const status = await core.getProposal(p.id, proposal.id);
    assert.equal(status?.state, 'applied');
    assert.deepEqual(status?.applications, [receipt]);
  }
  await approveDuplicate(present(proposals[2]));
  assert.deepEqual(await core.apply(p.id, op), receipt);
  assert.deepEqual((await core.getProposal(p.id, present(proposals[2]).id))?.applications, [receipt]);
  assert.equal((await core.reader(p.id)).snapshot.projectVersion, receipt.projectVersion);
  const history = await core.listManuscriptSnapshots(p.id, 's1');
  assert.equal(history.snapshots.length, 2, 'replay wrote a second manuscript revision');
  assert.equal(await sceneBody(p.id, 's1'), 'One new manuscript revision');
});

test('applying an already absent hierarchy deletion records a durable project version', async () => {
  const p = await project();
  const { snapshot } = await core.observe(p.id);
  const path = 'plot/volumes/absent/volume.yaml';
  const op: ChangeOperation = { ...operation(snapshot, path, null), effect: 'structure' };
  const proposal = await approve(p.id, { operation: op, snapshot });

  const receipt = await core.apply(p.id, op);
  assert.equal(receipt.projectVersion, snapshot.projectVersion);
  assert.deepEqual(receipt.revisions, [{ path, revision: null }]);
  assert.deepEqual((await core.reader(p.id, { projectId: p.id, projectVersion: receipt.projectVersion })).snapshot, snapshot);
  assert.deepEqual((await core.getProposal(p.id, proposal.id))?.applications, [receipt]);
  assert.deepEqual(await core.apply(p.id, op), receipt);
});

test('manuscript editing slices and history cursors identify the exact stored revision', async () => {
  const p = await hierarchy();
  const initial = await core.readSceneSnapshot(p.id, 's1');
  const path = initial.document.path;
  const raw = '---\ntitle: 台詞\n---\n  ｜星《ほし》𠮷😀\n末尾  \n';
  await accept(p.id, operation(initial.snapshot, path, raw, initial.document.revision));
  const first = await core.readSceneSnapshot(p.id, 's1', undefined, { fromUtf16: 0, toUtf16: raw.indexOf('𠮷') });
  assert.equal(first.document.content, raw.slice(0, raw.indexOf('𠮷')));
  assert.equal(first.document.totalUtf16, raw.length);
  const second = await core.readSceneSnapshot(p.id, 's1', first.snapshot, { fromUtf16: present(first.document.nextFromUtf16) });
  assert.equal(first.document.content + second.document.content, raw);
  assert.equal(second.document.baseRevisionId, first.document.baseRevisionId);
  assert.equal(second.document.documentId, first.document.documentId);
  await assert.rejects(core.readSceneSnapshot(p.id, 's1', first.snapshot, { fromUtf16: raw.indexOf('𠮷') + 1 }), {
    code: 'invalid_manuscript_range',
  });
  const page = await core.listManuscriptSnapshots(p.id, first.document.documentId, undefined, first.snapshot, { limit: 1 });
  assert.equal(page.headRevisionId, first.document.baseRevisionId);
  assert.ok(page.nextBefore);
  await accept(p.id, operation(first.snapshot, path, 'new version', first.document.revision));
  const older = await core.listManuscriptSnapshots(p.id, page.documentId, undefined, page.snapshot, {
    limit: 1,
    before: present(page.nextBefore),
  });
  assert.equal(older.snapshots.length, 1);
  assert.equal(older.nextBefore, null);
  const detail = await core.readManuscriptSnapshot(p.id, first.document.baseRevisionId, page.documentId, undefined, page.snapshot, {
    fromUtf16: 0,
  });
  assert.equal(detail.manuscriptSnapshot.document.content, raw);
  await assert.rejects(core.listManuscriptSnapshots(p.id, page.documentId, undefined, page.snapshot, { before: randomUUID() }), {
    code: 'invalid_revision_cursor',
  });
  let baseRevisionId = (await core.readSceneSnapshot(p.id, 's1')).document.baseRevisionId;
  let text = 'new version';
  for (let i = 0; i < 101; i++) {
    const next = `${text}x`;
    const saved = await persistence.transaction(tx =>
      tx.saveDocument({
        projectId: p.id,
        documentId: first.document.documentId,
        baseRevisionId,
        authorId: 'author',
        clientId: 'testing',
        changes: [{ fromUtf16: text.length, toUtf16: text.length, insert: 'x' }],
        resultingSha256: createHash('sha256').update(next).digest('hex'),
        idempotencyKey: randomUUID(),
      }),
    );
    baseRevisionId = saved.revision.id;
    text = next;
  }
  const newest = await core.listManuscriptSnapshots(p.id, page.documentId);
  assert.equal(newest.snapshots.length, 100);
  const last = await core.listManuscriptSnapshots(p.id, page.documentId, undefined, newest.snapshot, {
    before: present(newest.nextBefore),
  });
  assert.equal(last.nextBefore, null);
  assert.equal(new Set([...newest.snapshots, ...last.snapshots].map(item => item.id)).size, 104);
});

test('pinned manuscript history excludes future revisions and rejects their body reads', async () => {
  const p = await hierarchy();
  const old = await core.reader(p.id);
  const path = 'manuscript/v1/c1/s1.md';
  const initial = (await core.listManuscriptSnapshots(p.id, 's1', undefined, old.snapshot)).snapshots;
  await accept(p.id, operation(old.snapshot, path, 'Future revision', present(await old.read(path)).revision));
  const currentVersion = (await core.observe(p.id)).snapshot.projectVersion;
  const currentManifest = () =>
    persistence.read(reader => reader.getModuleRecord(p.id, 'core.authority.snapshots', `snapshot:${currentVersion}`));
  assert.equal(await currentManifest(), undefined);
  const currentHistory = await core.history(p.id);
  assert.equal(await currentManifest(), undefined, 'revision history does not materialize a file snapshot');
  const current = await core.listManuscriptSnapshots(p.id, 's1');
  const future = present(current.snapshots.find(item => !initial.some(previous => previous.id === item.id)));
  assert.ok(future);
  assert.ok(currentHistory.some(item => item.hash === future.id));
  assert.deepEqual((await core.listManuscriptSnapshots(p.id, 's1', undefined, old.snapshot)).snapshots, initial);
  assert.equal(
    (await core.readManuscriptSnapshot(p.id, present(initial[0]).id, 's1', undefined, old.snapshot)).manuscriptSnapshot.document.content,
    'Text 😀\n',
  );
  await assert.rejects(core.readManuscriptSnapshot(p.id, future.id, 's1', undefined, old.snapshot), { code: 'revision_not_found' });
  assert.ok(!(await core.history(p.id, old.snapshot)).some(item => item.hash === future.id));
});

test('review queue preserves proposal ordering, scope and stale semantics', async () => {
  const first = await project(),
    second = await project(),
    outside = await project();
  for (const p of [first, second, outside]) {
    const snapshot = (await core.observe(p.id)).snapshot;
    for (const id of ['z-review', 'a-review']) {
      await core.propose(p.id, { id, snapshot, source: 'author', operations: [operation(snapshot, `bible/${id}.yaml`, 'A')] });
    }
  }
  const secondSnapshot = (await core.observe(second.id)).snapshot;
  await accept(second.id, operation(secondSnapshot, 'bible/other.yaml', 'B'));
  const page = await core.reviewQueue([second.id, first.id]);
  assert.equal(page.unresolvedCount, 4);
  assert.deepEqual(
    page.items.map(({ projectId, proposal }) => ({
      projectId,
      id: proposal.proposal.id,
      state: proposal.state,
      stale: proposal.stale,
    })),
    [
      { projectId: second.id, id: 'a-review', state: 'proposed', stale: true },
      { projectId: second.id, id: 'z-review', state: 'proposed', stale: true },
      { projectId: first.id, id: 'a-review', state: 'proposed', stale: false },
      { projectId: first.id, id: 'z-review', state: 'proposed', stale: false },
    ],
  );
});

test('literal search maps lowercase expansions to original UTF-16 ranges', async () => {
  const p = await hierarchy(),
    reader = await core.reader(p.id),
    path = 'manuscript/v1/c1/s1.md';
  await accept(p.id, operation(reader.snapshot, path, 'İX 😀', present(await reader.read(path)).revision));
  for (const [query, offset, length] of [
    ['x', 1, 1],
    ['i', 0, 1],
    ['İX', 0, 2],
    ['😀', 3, 2],
  ] as const) {
    const result = (await core.searchSnapshot(p.id, query)).results.find(item => item.field === 'body');
    assert.ok(result);
    assert.equal(result.offset, offset);
    assert.equal(result.length, length);
  }
});
test('literal search snippets never split a surrogate pair at either edge', async () => {
  const p = await hierarchy(),
    path = 'manuscript/v1/c1/s1.md';
  const around = (edge: string) => `${edge}${'あ'.repeat(47)}探${'い'.repeat(47)}${edge}`;
  for (const edge of ['𠮷', '😀', '駅']) {
    const current = await core.reader(p.id);
    await accept(p.id, operation(current.snapshot, path, around(edge), present(await current.read(path)).revision));
    const result = (await core.searchSnapshot(p.id, '探')).results.find(item => item.field === 'body');
    assert.ok(result);
    assert.equal(result.snippet, around(edge));
    assert.equal(result.offset, edge.length + 47);
    assert.equal(result.length, 1);
  }
});
test('proposal detail, list and review queue agree after a content revision', async () => {
  const p = await project(),
    snapshot = (await core.observe(p.id)).snapshot;
  const proposal: ChangeProposal = { id: randomUUID(), snapshot, source: 'author', operations: [operation(snapshot, 'bible/a.yaml', 'A')] };
  await core.propose(p.id, proposal);
  assert.equal((await core.getProposal(p.id, proposal.id))?.stale, false);
  await accept(p.id, operation(snapshot, 'bible/b.yaml', 'B'));
  const detail = await core.getProposal(p.id, proposal.id);
  assert.equal(detail?.stale, true);
  assert.deepEqual(
    (await core.listProposals(p.id)).find(item => item.proposal.id === proposal.id),
    detail,
  );
  assert.deepEqual((await core.reviewQueue([p.id])).items.find(item => item.proposal.proposal.id === proposal.id)?.proposal, detail);
});

test('two approved hierarchy creates with the same logical ID cannot both apply', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, {
    kind: 'chapter',
    id: 'c2',
    title: 'Second chapter',
    volumeId: 'v1',
  });
  const { changeSet: first } = await proposeCreate(p.id, {
    kind: 'scene',
    id: 'duplicate-scene',
    title: 'First proposal',
    volumeId: 'v1',
    chapterId: 'c1',
    manuscriptBody: 'First body',
  });
  const { changeSet: second } = await proposeCreate(p.id, {
    kind: 'chapter',
    id: 'rolled-back-chapter',
    title: 'Second proposal',
    volumeId: 'v1',
    scenes: [
      { id: 'first-child', title: 'First child', manuscriptBody: '先行\n' },
      { id: 'duplicate-scene', title: 'Second body', manuscriptBody: '後続\n' },
    ],
  });
  const approveCreation = (changeSet: ChangeSet) =>
    persistence.transaction(tx =>
      tx.approveChangeSet({
        projectId: p.id,
        changeSetId: changeSet.id,
        expectedVersion: changeSet.version,
        approvedBy: 'author',
      }),
    );
  const firstApproved = await approveCreation(first);
  const secondApproved = await approveCreation(second);
  await applyNativeChangeSet(firstApproved);
  const readState = () =>
    persistence.read(async reader => {
      const documents = await reader.listDocuments(p.id, undefined, 1000);
      const history: Array<readonly [string, string[]]> = [];
      for (const document of documents) {
        history.push([document.id, (await reader.listRevisions(p.id, document.id, 100)).revisions.map(revision => revision.id)]);
      }
      return {
        documents: documents.map(document => document.id),
        history,
        mappings: await reader.listModuleRecords(p.id, 'core.document-paths'),
      };
    });
  const before = await readState();
  await assert.rejects(
    applyNativeChangeSet(secondApproved),
    (error: unknown) => error instanceof PersistenceError && error.code === 'conflict' && error.details?.resource === 'hierarchy_id_exists',
  );
  assert.deepEqual(await readState(), before, 'a late logical-ID conflict rolls back the chapter, all scenes, revisions and mappings');
  const third = await proposeCreate(p.id, {
    kind: 'chapter',
    id: 'draft-rejected',
    title: 'Rejected draft',
    volumeId: 'v1',
    scenes: [{ id: 'draft-rejected-scene', title: 'Rejected', manuscriptBody: 'rejected' }],
  });
  await persistence.transaction(tx =>
    tx.rejectChangeSet({
      projectId: p.id,
      changeSetId: third.changeSet.id,
      expectedVersion: third.changeSet.version,
      rejectedBy: 'author',
    }),
  );
  await assert.rejects(applyNativeChangeSet(third.changeSet), { code: 'invalid_change_set_state' });
  await assert.rejects(
    proposeCreate(p.id, {
      kind: 'chapter',
      id: 'draft-limit',
      title: 'Too many scenes',
      volumeId: 'v1',
      scenes: Array.from({ length: 50 }, (_, i) => ({ id: `limit-${i}`, title: `Scene ${i}`, manuscriptBody: '' })),
    }),
    { code: 'hierarchy_create_too_large' },
  );
  assert.deepEqual(await readState(), before, 'rejection and invalid oversized request leave documents unchanged');
});

test('existing duplicate logical IDs keep their first-match reads', async () => {
  const p = await project();
  await persistence.transaction(async transaction => {
    const volume = (
      await transaction.createDocument({
        projectId: p.id,
        kind: 'volume',
        title: 'Legacy volume',
        orderKey: '0001',
        markdown: '',
        authorId: 'author',
        idempotencyKey: randomUUID(),
      })
    ).document;
    const chapter = (
      await transaction.createDocument({
        projectId: p.id,
        parentId: volume.id,
        kind: 'chapter',
        title: 'Legacy chapter',
        orderKey: '0001',
        markdown: '',
        authorId: 'author',
        idempotencyKey: randomUUID(),
      })
    ).document;
    for (const [suffix, orderKey, markdown] of [
      ['first', '0001', 'First legacy body'],
      ['second', '0002', 'Second legacy body'],
    ] as const) {
      const sceneId = randomUUID() as import('@codexia/persistence-contracts').DocumentId;
      const metadataPath = `plot/volumes/v-legacy/chapters/c-legacy/scenes/${suffix}.yaml`;
      const manuscriptPath = `manuscript/v-legacy/c-legacy/${suffix}.md`;
      const scene = (
        await transaction.createDocument({
          projectId: p.id,
          documentId: sceneId,
          parentId: chapter.id,
          kind: 'scene',
          title: suffix,
          orderKey,
          markdown,
          authorId: 'author',
          idempotencyKey: randomUUID(),
        })
      ).document;
      await transaction.saveModuleRecord({
        projectId: p.id,
        moduleId: 'core.document-paths',
        key: scene.id,
        value: {
          metadataPath,
          manuscriptPath,
          metadata: { id: 'legacy-duplicate', title: suffix, order: orderKey },
        },
        expectedVersion: null,
      });
    }
    await transaction.saveModuleRecord({
      projectId: p.id,
      moduleId: 'core.document-paths',
      key: volume.id,
      value: { metadataPath: 'plot/volumes/v-legacy/volume.yaml', metadata: { id: 'v-legacy', title: 'Legacy volume' } },
      expectedVersion: null,
    });
    await transaction.saveModuleRecord({
      projectId: p.id,
      moduleId: 'core.document-paths',
      key: chapter.id,
      value: {
        metadataPath: 'plot/volumes/v-legacy/chapters/c-legacy/chapter.yaml',
        metadata: { id: 'c-legacy', title: 'Legacy chapter' },
      },
      expectedVersion: null,
    });
  });

  const tree = await core.tree(p.id);
  assert.deepEqual(
    tree.volumes[0]?.chapters[0]?.scenes.map(scene => scene.id),
    ['legacy-duplicate', 'legacy-duplicate'],
  );
  assert.equal(await sceneBody(p.id, 'legacy-duplicate'), 'First legacy body');
});

test('native hierarchy deletion preserves revisions, evidence, reservations and replay receipts', async () => {
  const p = await hierarchy();
  const scene = present((await persistence.read(reader => reader.listDocuments(p.id))).find(document => document.kind === 'scene'));
  const revisionId = present(scene.headRevisionId);
  const evidenceId = randomUUID() as import('@codexia/persistence-contracts').EvidenceId;
  await persistence.transaction(transaction =>
    transaction.saveEvidenceAnchor({
      projectId: p.id,
      id: evidenceId,
      documentId: scene.id,
      revisionId,
      fromUtf16: 0,
      toUtf16: 'Text 😀\n'.length,
      quoteSha256: createHash('sha256').update('Text 😀\n').digest('hex'),
      status: 'confirmed',
      expectedVersion: null,
    }),
  );
  const volume = present((await persistence.read(reader => reader.listDocuments(p.id))).find(document => document.kind === 'volume'));
  const propose = async () =>
    core.proposeHierarchyDelete(
      p.id,
      { kind: 'volume', id: 'v1' },
      {
        projectVersion: (await core.observe(p.id)).snapshot.projectVersion,
        actorId: 'author',
        idempotencyKey: 'remove-volume',
      },
    );
  const { changeSet } = await propose();
  assert.equal(changeSet.operations.length, 3);
  assert.equal((await persistence.read(reader => reader.listDocuments(p.id))).length, 3);
  const apply = (expectedVersion: number) =>
    persistence.transaction(tx =>
      tx.applyChangeSet({
        projectId: p.id,
        changeSetId: changeSet.id,
        expectedVersion,
      }),
    );
  await assert.rejects(apply(changeSet.version), { code: 'invalid_change_set_state' });
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({
      projectId: p.id,
      changeSetId: changeSet.id,
      expectedVersion: changeSet.version,
      approvedBy: 'author',
    }),
  );
  const { snapshot } = await core.observe(p.id);
  await persistence.transaction(tx =>
    tx.updateProject({
      projectId: p.id,
      expectedVersion: snapshot.projectVersion,
      title: 'Unrelated project edit',
    }),
  );
  const applied = await apply(approved.version);
  assert.deepEqual(
    applied.results.map(result => 'kind' in result && result.kind),
    ['scene', 'chapter', 'volume'],
  );
  assert.deepEqual(await apply(approved.version), { ...applied, replayed: true });
  assert.deepEqual(await propose(), { changeSet: applied.changeSet, replayed: true });

  assert.equal(await persistence.read(reader => reader.getDocument(p.id, volume.id)), undefined);
  assert.deepEqual(await persistence.read(reader => reader.listDocuments(p.id)), []);
  assert.equal((await persistence.read(reader => reader.getRevision(p.id, scene.id, revisionId)))?.markdown, 'Text 😀\n');
  assert.ok((await persistence.read(reader => reader.listEvidenceDocumentIds(p.id))).includes(scene.id));
  assert.equal((await persistence.read(reader => reader.getEvidenceAnchor(p.id, evidenceId)))?.documentId, scene.id);
  await assert.rejects(
    proposeCreate(p.id, { kind: 'volume', id: 'v1', title: 'Recreated volume' }),
    (error: unknown) => error instanceof CoreError && error.code === 'hierarchy_path_reserved',
  );
});

test('Story hierarchy writes cannot reuse a retained manuscript path', async () => {
  const p = await hierarchy();
  await applyNativeChangeSet(await approveDelete(p.id, { kind: 'scene', id: 's1', volumeId: 'v1', chapterId: 'c1' }));
  const { snapshot } = await core.observe(p.id);
  const change = operation(
    snapshot,
    'plot/volumes/v1/chapters/c1/scenes/s2.yaml',
    'id: s2\ntitle: New scene\nmanuscript: manuscript/v1/c1/s1.md\n',
  );
  await assert.rejects(core.propose(p.id, { id: randomUUID(), source: 'author', snapshot, operations: [change] }), {
    code: 'hierarchy_path_reserved',
  });
  await storeApproved(p.id, { operation: change, snapshot });
  await assert.rejects(core.apply(p.id, change), { code: 'hierarchy_path_reserved' });
  assert.equal((await persistence.read(reader => reader.listDocuments(p.id))).length, 2);
});

test('native hierarchy deletion rejects changed membership and ancestor moves atomically', async t => {
  for (const change of ['sibling added', 'descendant added', 'ancestor moved'] as const) {
    await t.test(change, async () => {
      const p = await hierarchy();
      const documents = await persistence.read(reader => reader.listDocuments(p.id));
      const volume = present(documents.find(document => document.kind === 'volume'));
      const chapter = present(documents.find(document => document.kind === 'chapter'));
      const target =
        change === 'ancestor moved'
          ? ({ kind: 'scene', id: 's1', volumeId: 'v1', chapterId: 'c1' } as const)
          : ({ kind: 'chapter', id: 'c1', volumeId: 'v1' } as const);
      const { snapshot } = await core.observe(p.id);
      const { changeSet } = await core.proposeHierarchyDelete(p.id, target, {
        projectVersion: snapshot.projectVersion,
        actorId: 'author',
        idempotencyKey: randomUUID(),
      });
      const approved = await persistence.transaction(tx =>
        tx.approveChangeSet({
          projectId: p.id,
          changeSetId: changeSet.id,
          expectedVersion: changeSet.version,
          approvedBy: 'author',
        }),
      );
      await persistence.transaction(async tx => {
        const result = await tx.createDocument({
          projectId: p.id,
          ...(change === 'sibling added'
            ? { kind: 'chapter', parentId: volume.id }
            : change === 'descendant added'
              ? { kind: 'scene', parentId: chapter.id }
              : { kind: 'volume' }),
          title: 'Intervening document',
          orderKey: '999',
          markdown: '',
          authorId: 'author',
          idempotencyKey: randomUUID(),
        });
        if (change === 'ancestor moved')
          await tx.updateDocument({
            projectId: p.id,
            documentId: chapter.id,
            parentId: result.document.id,
            expectedVersion: chapter.version,
          });
      });
      const current = await persistence.read(reader => reader.listDocuments(p.id));
      await assert.rejects(
        persistence.transaction(tx =>
          tx.applyChangeSet({
            projectId: p.id,
            changeSetId: approved.id,
            expectedVersion: approved.version,
          }),
        ),
        (error: unknown) =>
          error instanceof PersistenceError &&
          error.code === 'conflict' &&
          error.details?.resource === (change === 'descendant added' ? 'hierarchy_subtree' : 'hierarchy_siblings'),
      );
      assert.deepEqual(await persistence.read(reader => reader.listDocuments(p.id)), current);
      assert.equal(await persistence.read(reader => reader.getChangeSetReceipt(p.id, changeSet.id)), undefined);
    });
  }
});

test('a path deleted after proposal approval is rejected before recreating its retained document row', async () => {
  const p = await project();
  const { changeSet: pending } = await proposeCreate(p.id, { kind: 'volume', id: 'raced-volume', title: 'Pending' });
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({
      projectId: p.id,
      changeSetId: pending.id,
      expectedVersion: pending.version,
      approvedBy: 'author',
    }),
  );
  await createHierarchy(p.id, { kind: 'volume', id: 'raced-volume', title: 'Competing' });
  const existing = present((await persistence.read(reader => reader.listDocuments(p.id))).find(document => document.kind === 'volume'));
  await applyNativeChangeSet(await approveDelete(p.id, { kind: 'volume', id: 'raced-volume' }));

  await assert.rejects(
    applyNativeChangeSet(approved),
    (error: unknown) =>
      error instanceof PersistenceError && error.code === 'conflict' && error.details?.resource === 'hierarchy_path_reserved',
  );
  assert.deepEqual(await persistence.read(reader => reader.listDocuments(p.id)), []);
  assert.ok(await persistence.read(reader => reader.getRevision(p.id, existing.id, present(existing.headRevisionId))));
});

test('proposals cannot take over another hierarchy ID, and reused operation IDs still apply', async () => {
  const p = await hierarchy();
  await createHierarchy(p.id, { kind: 'volume', id: 'v2', title: 'Second' });
  const update = async (path: string, content: string, effect: ChangeOperation['effect']) => {
    const reader = await core.reader(p.id);
    const file = present(await reader.read(path));
    return {
      reader,
      change: { ...operation(reader.snapshot, path, content, file.revision), id: 'reused-operation', effect },
    };
  };
  for (const body of ['Second body\n', 'Third body\n']) {
    const { reader, change } = await update('manuscript/v1/c1/s1.md', body, 'manuscript');
    await accept(p.id, change, reader.snapshot);
  }
  const taken = await update('plot/volumes/v2/volume.yaml', 'id: v1\ntitle: Second\n', 'metadata');
  await assert.rejects(accept(p.id, taken.change, taken.reader.snapshot), { code: 'hierarchy_id_exists' });
  // Another document's physical ID is taken too, and so is a fallback ID that a document already uses.
  const first = present((await persistence.transaction(tx => tx.listDocuments(p.id))).find(document => document.title === 'Volume'));
  const physical = await update('plot/volumes/v2/volume.yaml', `id: ${first.id}\ntitle: Second\n`, 'metadata');
  await assert.rejects(accept(p.id, physical.change, physical.reader.snapshot), { code: 'hierarchy_id_exists' });
});

test('vocabulary search includes volume and chapter manuscripts at the selected snapshot', async () => {
  const p = await project();
  const results = await persistence.transaction(async tx => {
    const make = (kind: 'volume' | 'chapter' | 'scene', parentId?: import('@codexia/persistence-contracts').DocumentId) =>
      tx.createDocument({
        projectId: p.id,
        kind,
        parentId,
        title: kind,
        orderKey: '0000000001',
        markdown: `用例の本文 ${kind}`,
        authorId: 'author',
        idempotencyKey: randomUUID(),
      });
    const volume = await make('volume');
    const chapter = await make('chapter', volume.document.id);
    const scene = await make('scene', chapter.document.id);
    // A Story mapping may legitimately use a path whose native document ID belongs to a volume.
    await tx.saveModuleRecord({
      projectId: p.id,
      moduleId: 'core.document-paths',
      key: scene.document.id,
      value: { manuscriptPath: `documents/${volume.document.id}.md` },
      expectedVersion: null,
    });
    await tx.saveModuleRecord({
      projectId: p.id,
      moduleId: 'core.artifacts',
      key: `documents/${chapter.document.id}.md`,
      value: { content: '別ファイル衝突', encoding: 'utf8' },
      expectedVersion: null,
    });
    return [volume, chapter, scene];
  });
  const { snapshot } = await core.observe(p.id);
  const found = (await core.searchSnapshot(p.id, '用例', 20, snapshot, 'manuscript')).results;
  assert.deepEqual(found.map(item => item.filePath).sort(), results.map(item => `documents/${item.document.id}.md`).sort());
  assert.deepEqual((await core.searchSnapshot(p.id, '別ファイル衝突', 20, snapshot, 'manuscript')).results, []);
  for (const { document } of results) {
    const matching = (await core.searchSnapshot(p.id, document.kind, 20, snapshot, 'manuscript')).results;
    assert.deepEqual(
      matching.map(item => NATIVE_DOCUMENT_PATH.exec(item.filePath)?.[1]),
      [document.id],
    );
  }
  // The ordinary search still returns its actual mapped Story file path.
  const ordinary = (await core.searchSnapshot(p.id, '用例', 20, snapshot)).results;
  assert.deepEqual(
    ordinary.map(item => item.filePath),
    [`documents/${results[0].document.id}.md`],
  );
});

test('a vocabulary source stays attached to its immutable revision when the manuscript is edited before application', async () => {
  const p = await hierarchy();
  const scene = present((await persistence.read(reader => reader.listDocuments(p.id))).find(document => document.kind === 'scene'));
  const { snapshot } = await core.observe(p.id);
  const { changeSet } = await core.proposeVocabularyChange(
    p.id,
    {
      operation: 'save',
      entry: {
        expression: 'Text',
        source: { documentId: scene.id, revisionId: present(scene.headRevisionId), fromUtf16: 0, toUtf16: 4, quote: 'Text' },
      },
    },
    { snapshot, actorId: 'author', idempotencyKey: randomUUID() },
  );
  const before = present(await persistence.read(reader => reader.getRevision(p.id, scene.id, present(scene.headRevisionId))));
  await persistence.transaction(tx =>
    tx.saveDocument({
      projectId: p.id,
      documentId: scene.id,
      baseRevisionId: before.id,
      changes: [{ fromUtf16: 0, toUtf16: 4, insert: 'Edited' }],
      resultingSha256: createHash('sha256')
        .update(`Edited${before.markdown.slice(4)}`)
        .digest('hex'),
      authorId: 'author',
      clientId: 'testing',
      idempotencyKey: randomUUID(),
    }),
  );
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({ projectId: p.id, changeSetId: changeSet.id, expectedVersion: changeSet.version, approvedBy: 'author' }),
  );
  await applyNativeChangeSet(approved);
  const entry = present((await core.listVocabulary(p.id, { offset: 0, limit: 10 })).entries[0]);
  assert.equal(entry.source?.revisionId, before.id);
  assert.equal(entry.source?.state, 'previous');
  assert.equal(entry.source?.quote, 'Text');
});

test('vocabulary source cannot be applied after its document was deleted', async () => {
  const p = await hierarchy();
  const scene = present((await persistence.read(reader => reader.listDocuments(p.id))).find(document => document.kind === 'scene'));
  const { snapshot } = await core.observe(p.id);
  const { changeSet } = await core.proposeVocabularyChange(
    p.id,
    {
      operation: 'save',
      entry: {
        expression: 'Text',
        source: { documentId: scene.id, revisionId: present(scene.headRevisionId), fromUtf16: 0, toUtf16: 4, quote: 'Text' },
      },
    },
    { snapshot, actorId: 'author', idempotencyKey: randomUUID() },
  );
  const approved = await persistence.transaction(tx =>
    tx.approveChangeSet({ projectId: p.id, changeSetId: changeSet.id, expectedVersion: changeSet.version, approvedBy: 'author' }),
  );
  await persistence.transaction(tx => tx.deleteDocument({ projectId: p.id, documentId: scene.id, expectedVersion: scene.version }));
  await assert.rejects(applyNativeChangeSet(approved));
  assert.equal((await core.listVocabulary(p.id, { offset: 0, limit: 10 })).total, 0);
});

test('a module ChangeSet registers typed writes against the action snapshot and replays one identity', async () => {
  const p = await project();
  const snapshot = (await core.reader(p.id)).snapshot;
  const path = 'bible/characters/hero/profile.yaml';
  const write = { type: 'story.artifact.save' as const, effect: 'metadata' as const, path, content: 'id: hero\n' };
  const input = { proposalId: 'hero', operations: [write] };
  const author = { actorId: 'author' };

  const reference = await core.proposeModuleChange('story', snapshot, input, author);
  assert.deepEqual(await core.proposeModuleChange('story', snapshot, input, author), reference);
  await assert.rejects(
    core.proposeModuleChange('story', snapshot, { ...input, evidence: [], operations: [{ ...write, content: null }] }, author),
    {
      code: 'proposal_identity_conflict',
    },
  );
  await assert.rejects(core.proposeModuleChange('nlp', snapshot, input, author), { code: 'invalid_change_set' });
  const proposed = await persistence.read(reader => reader.getChangeSet(p.id, reference.id as ChangeSet['id']));
  assert.equal(proposed?.status, 'proposed');
  assert.equal(proposed.provenance.source, 'native-story-change');

  const applied = await core.proposeModuleChange(
    'story',
    snapshot,
    { ...input, proposalId: 'delegated' },
    { actorId: 'mcp:client:owner', coauthor: { clientId: 'client', subject: 'owner', grantRevision: 1, assertActive() {} } },
  );
  assert.equal((await persistence.read(reader => reader.getChangeSet(p.id, applied.id as ChangeSet['id'])))?.status, 'applied');
  await assert.rejects(core.proposeModuleChange('story', snapshot, { ...input, proposalId: 'late' }, author), {
    code: 'conflict',
  });
});

test('a module ChangeSet creates hierarchy with its Story attributes in one indivisible set', async () => {
  const p = await project();
  const snapshot = (await core.reader(p.id)).snapshot;
  const reference = await core.proposeModuleChange(
    'story',
    snapshot,
    {
      operations: [
        { type: 'document.create', effect: 'structure', kind: 'volume', logicalId: 'v1', title: 'Volume' },
        { type: 'document.create', effect: 'structure', kind: 'chapter', logicalId: 'c1', title: 'Chapter', volumeId: 'v1' },
        {
          type: 'document.create',
          effect: 'structure',
          kind: 'scene',
          logicalId: 's1',
          title: 'Scene',
          volumeId: 'v1',
          chapterId: 'c1',
          markdown: 'body',
          attributes: { pov: 'hero' },
        },
      ],
    },
    { actorId: 'mcp:client:owner', coauthor: { clientId: 'client', subject: 'owner', grantRevision: 1, assertActive() {} } },
  );
  const changeSet = await persistence.read(reader => reader.getChangeSet(p.id, reference.id as ChangeSet['id']));
  assert.equal(changeSet?.status, 'applied');
  const scene = (await persistence.read(reader => reader.listDocuments(p.id))).find(document => document.kind === 'scene');
  assert.ok(scene);
  const mapping = await persistence.read(reader => reader.getModuleRecord(p.id, 'core.document-paths', scene.id));
  // The document row owns title and order, so the record keeps only Story's own attributes.
  assert.deepEqual(mapping?.value.metadata, { pov: 'hero', id: 's1' });

  const reader = await core.reader(p.id);
  const stored = present(reader.nativeStoryDocuments?.find(document => document.id === 's1'));
  const update = (metadata: Record<string, unknown>) =>
    core.proposeModuleChange(
      'story',
      reader.snapshot,
      {
        operations: [{ type: 'story.metadata.save', effect: 'metadata', path: stored.metadataPath, content: YAML.stringify(metadata) }],
      },
      { actorId: 'author' },
    );
  const { id: _id, ...anonymous } = stored.metadata;
  // Neither another ID nor an omitted one, which would fall back to the document ID, keeps the identity.
  await assert.rejects(update({ ...stored.metadata, id: 'renamed' }), { code: 'invalid_hierarchy_metadata' });
  await assert.rejects(update(anonymous), { code: 'invalid_hierarchy_metadata' });
  await update({ ...stored.metadata, pov: 'other' });
});

test('a module ChangeSet writes its own state, manuscript text and scene attributes as typed operations', async () => {
  const p = await hierarchy();
  const scene = present((await persistence.read(reader => reader.listDocuments(p.id))).find(document => document.kind === 'scene'));
  const coauthor = {
    actorId: 'mcp:client:owner',
    coauthor: { clientId: 'client', subject: 'owner', grantRevision: 1, assertActive() {} },
  };
  const reader = await core.reader(p.id);
  const paths = await reader.list('');
  const manuscript = present(paths.find(path => path.startsWith('documents/') || path.startsWith('manuscript/')));
  const metadataPath = present(paths.find(path => path.includes('/scenes/')));
  const state = 'meta/scriptorium/modules/speaker/corrections.jsonl';
  await assert.rejects(
    core.proposeModuleChange(
      'nlp',
      reader.snapshot,
      { operations: [{ type: 'module.artifact.save', effect: 'metadata', path: state, content: '{}\n' }] },
      coauthor,
    ),
    /module ChangeSet|owning module/u,
  );
  const metadata = present(await reader.read(metadataPath)).content;
  const reference = await core.proposeModuleChange(
    'speaker',
    reader.snapshot,
    {
      operations: [
        { type: 'module.artifact.save', effect: 'metadata', path: state, content: '{}\n' },
        { type: 'manuscript.save', effect: 'manuscript', path: manuscript, content: 'Rewritten' },
        { type: 'story.metadata.save', effect: 'metadata', path: metadataPath, content: `${metadata}pov: hero\n` },
      ],
    },
    coauthor,
  );
  const changeSet = present(await persistence.read(r => r.getChangeSet(p.id, reference.id as ChangeSet['id'])));
  assert.equal(changeSet.status, 'applied');
  assert.deepEqual(
    changeSet.operations.map(operation => operation.type),
    ['module.artifact.save', 'document.save', 'story.hierarchy.save'],
  );
  const after = await core.reader(p.id);
  assert.equal(present(await after.read(state)).content, '{}\n');
  assert.equal(present(await after.read(manuscript)).content, 'Rewritten');
  assert.match(present(await after.read(metadataPath)).content, /pov: hero/u);
  assert.equal(present(await persistence.read(r => r.getDocument(p.id, scene.id))).title, scene.title);
});

test('a Story change retitles, reorders and positions hierarchy documents and reads back one identity', async () => {
  const p = await project();
  const author = { actorId: 'mcp:client:owner', coauthor: { clientId: 'client', subject: 'owner', grantRevision: 1, assertActive() {} } };
  const scene = (logicalId: string, attributes: Record<string, unknown> = {}) =>
    ({
      type: 'document.create',
      effect: 'structure',
      kind: 'scene',
      logicalId,
      title: logicalId,
      volumeId: 'v1',
      chapterId: 'c1',
      attributes,
    }) as const;
  await core.proposeModuleChange(
    'story',
    (await core.reader(p.id)).snapshot,
    {
      operations: [
        { type: 'document.create', effect: 'structure', kind: 'volume', logicalId: 'v1', title: 'Volume' },
        { type: 'document.create', effect: 'structure', kind: 'chapter', logicalId: 'c1', title: 'Chapter', volumeId: 'v1' },
        scene('s1'),
      ],
    },
    author,
  );
  const reader = await core.reader(p.id);
  const first = reader.nativeStoryDocuments?.find(document => document.id === 's1');
  assert.ok(first);
  const evidence = [{ id: 'request', snapshot: reader.snapshot, module: 'story' as const, kind: 'retry_request', paths: [], details: {} }];
  const reference = await core.proposeModuleChange(
    'story',
    reader.snapshot,
    {
      proposalId: 'insert',
      evidence,
      operations: [
        scene('s0', { order: orderKeyAt(1) }),
        {
          type: 'story.metadata.save',
          effect: 'structure',
          path: first.metadataPath,
          content: YAML.stringify({ ...first.metadata, title: 'Second', order: orderKeyAt(2) }),
        },
      ],
    },
    author,
  );
  const scenes = (await core.reader(p.id)).nativeStoryDocuments?.filter(document => document.kind === 'scene');
  assert.deepEqual(
    scenes?.toSorted((a, b) => a.orderKey.localeCompare(b.orderKey)).map(document => [document.id, document.title]),
    [
      ['s0', 's0'],
      ['s1', 'Second'],
    ],
  );
  assert.deepEqual(await core.findModuleChange('story', p.id, 'insert', author.actorId), { reference, evidence });
  assert.equal(await core.findModuleChange('nlp', p.id, 'insert', author.actorId), undefined);
  await assert.rejects(core.findModuleChange('story', p.id, 'insert', 'author'), { code: 'proposal_identity_conflict' });
});

test('a module ChangeSet changes the text, title and order of one scene together', async () => {
  const p = await hierarchy();
  // Either order of the two operations plans one observation of the scene and applies.
  for (const [round, textFirst] of [true, false].entries()) {
    const reader = await core.reader(p.id);
    const stored = present(reader.nativeStoryDocuments?.find(document => document.metadataPath.includes('/scenes/')));
    const content = `rewritten ${round}`;
    const save = { type: 'manuscript.save', effect: 'manuscript', path: String(stored.metadata.manuscript), content } as const;
    const retitle = {
      type: 'story.metadata.save',
      effect: 'structure',
      path: stored.metadataPath,
      content: YAML.stringify({ ...stored.metadata, title: `Renamed ${round}`, order: orderKeyAt(5 + round) }),
    } as const;
    const reference = await core.proposeModuleChange(
      'story',
      reader.snapshot,
      { operations: textFirst ? [save, retitle] : [retitle, save] },
      { actorId: 'mcp:client:owner', coauthor: { clientId: 'client', subject: 'owner', grantRevision: 1, assertActive() {} } },
    );
    const changeSet = await persistence.read(store => store.getChangeSet(p.id, reference.id as ChangeSet['id']));
    assert.equal(changeSet?.status, 'applied');
    const applied = present((await core.reader(p.id)).nativeStoryDocuments?.find(document => document.id === stored.id));
    assert.equal(applied.metadata.title, `Renamed ${round}`);
    assert.equal((await (await core.reader(p.id)).read(String(applied.metadata.manuscript)))?.content, content);
  }
});
