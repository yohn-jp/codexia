import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { DocumentId } from '@codexia/persistence-contracts';
import { createHostDatabasePool, createPostgresPersistence, initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import type { DriveClient, DriveFile, DriveProvider } from './drive-sync/drive-client.js';
import { createDriveSyncEngine } from './drive-sync/engine.js';
import { fileState } from './drive-sync/routes.js';
import { createDriveSyncStore } from './drive-sync/store.js';
import { replacementChanges, sha256Hex } from './drive-sync/text.js';
import { getNativeChangeSet, listNativeChangeSets } from './native-knowledge-service.js';

/** The sync engine against real PostgreSQL and an in-memory Drive. Google itself is not exercised here. */

const connectionString = process.env.CODEXIA_TEST_DATABASE_URL ?? 'postgres://codexia:codexia@127.0.0.1:55440/codexia_test';
const persistence = createPostgresPersistence(connectionString);
const pool = createHostDatabasePool(connectionString);
before(() => initializeFreshPostgresSchema(connectionString));
after(async () => {
  await pool.end();
  await persistence.close();
});

function memoryDrive() {
  const files = new Map<string, { file: DriveFile; text: string }>();
  const changes: string[] = [];
  let version = 0;
  const put = (id: string, text: string, parents: readonly string[], name: string, mimeType = 'text/markdown') => {
    const file: DriveFile = {
      id,
      name,
      mimeType,
      version: String(++version),
      validator: `v${version}`,
      trashed: false,
      parents,
      // Properties stay on a file across content changes, as in Drive.
      appProperties: { ...files.get(id)?.file.appProperties },
    };
    files.set(id, { file, text });
    changes.push(id);
    return file;
  };
  const client: DriveClient = {
    createFolder: async name => put(randomUUID(), '', [], name, 'application/vnd.google-apps.folder'),
    generateFileId: async () => randomUUID(),
    createMarkdownFile: async input => put(input.id, input.markdown, [input.parentId], input.name),
    getFile: async id => files.get(id)?.file,
    listFolder: async folderId =>
      [...files.values()].map(found => found.file).filter(file => !file.trashed && file.parents.includes(folderId)),
    readFile: async id => {
      const found = files.get(id);
      assert.ok(found);
      return { file: found.file, bytes: new TextEncoder().encode(found.text) };
    },
    updateMarkdownFile: async (id, markdown, validator, operationId) => {
      const found = files.get(id);
      assert.ok(found);
      if (found.file.validator !== validator) return { updated: false, reason: 'precondition_failed' };
      const file = put(id, markdown, found.file.parents, found.file.name);
      Object.assign(file.appProperties, { codexiaOperation: operationId });
      return { updated: true, file };
    },
    renameFile: async (id, name) => {
      change(id, { name });
      return files.get(id)?.file as DriveFile;
    },
    listRevisions: async () => [],
    readRevision: async () => new Uint8Array(),
    keepRevision: async () => {},
    getStartPageToken: async () => String(changes.length),
    listChanges: async token => ({
      changes: changes.slice(Number(token)).map(fileId => ({ fileId, removed: false, file: files.get(fileId)?.file as DriveFile })),
      newStartPageToken: String(changes.length),
    }),
    watchChanges: async input => ({ channelId: input.channelId, resourceId: 'resource', expiresAt: '2999-01-01T00:00:00Z' }),
    stopChannel: async () => {},
  };
  const provider = {
    clientConfigured: true,
    client: () => client,
    probeConditionalUpdate: async () => 'enforced',
  } as unknown as DriveProvider;
  const edit = (id: string, text: string) => {
    const found = files.get(id);
    assert.ok(found);
    put(id, text, found.file.parents, found.file.name);
  };
  const change = (id: string, next: Partial<DriveFile>) => {
    const found = files.get(id);
    assert.ok(found);
    files.set(id, { ...found, file: { ...found.file, ...next, version: String(++version) } });
    changes.push(id);
  };
  const rename = (id: string, name: string) => change(id, { name });
  const trash = (id: string) => change(id, { trashed: true });
  const add = (id: string, text: string, folderId: string, name: string) => void put(id, text, [folderId], name);
  return { files, client, provider, edit, rename, trash, add };
}

test('uploads saved Revisions, holds external edits for approval and keeps both sides of a conflict', async () => {
  const drive = memoryDrive();
  const store = createDriveSyncStore(pool);
  let clock = Date.now() + 60_000;
  const engine = createDriveSyncEngine({ store, persistence, provider: drive.provider, overwriteVerified: true, now: () => clock });
  const run = async () => {
    await store.requestRun();
    clock += 60_000;
    await engine.run();
  };
  await store.putConnection({ sealed: true });
  const project = await persistence.transaction(tx => tx.createProject({ title: `drive-${randomUUID()}` }));
  const created = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: project.id,
      kind: 'scene',
      title: '第一場',
      orderKey: '1',
      markdown: '一行目\n二行目\n',
      authorId: 'author',
      idempotencyKey: randomUUID(),
    }),
  );
  const head = async () => {
    const document = await persistence.read(reader => reader.getDocument(project.id, created.document.id));
    assert.ok(document?.headRevisionId);
    const revision = await persistence.read(reader => reader.getRevision(project.id, document.id, document.headRevisionId as never));
    assert.ok(revision);
    return revision;
  };
  const row = async () => {
    const found = await store.file(project.id, created.document.id);
    assert.ok(found);
    return found;
  };

  await engine.link(project.id, false);
  await run();
  const uploaded = await row();
  assert.equal(drive.files.get(uploaded.fileId)?.text, '一行目\n二行目\n');
  assert.equal(fileState(uploaded, true), 'synced');

  drive.edit(uploaded.fileId, '一行目（Drive）\n二行目\n');
  await run();
  assert.equal(fileState(await row(), true), 'awaiting_approval');
  assert.equal((await head()).markdown, '一行目\n二行目\n', 'an unapproved change is not part of the manuscript');
  const offered = (await row()).candidateId as string;
  // A candidate that had to wait stays waiting, even if the run stopped before it was offered and the policy changed.
  await pool.query('UPDATE codexia_drive_sync.candidate SET change_set_id = NULL WHERE id = $1', [offered]);
  const settings = async (autoApply: boolean) =>
    store.updateWork(project.id, (await store.work(project.id))?.version as number, autoApply, undefined);
  await settings(true);
  await run();
  assert.equal(fileState(await row(), true), 'awaiting_approval');
  assert.equal((await head()).markdown, '一行目\n二行目\n', 'enabling automatic application leaves it waiting');
  await settings(false);
  await engine.applyCandidate(project.id, offered, (await head()).id, '一行目（Drive）\n二行目\n', 'owner');
  assert.equal((await head()).sha256, sha256Hex('一行目（Drive）\n二行目\n'));
  assert.equal(fileState(await row(), true), 'synced');

  const base = await head();
  await persistence.transaction(tx =>
    tx.saveDocument({
      projectId: project.id,
      documentId: created.document.id,
      baseRevisionId: base.id,
      changes: [{ fromUtf16: base.markdown.length, toUtf16: base.markdown.length, insert: 'Codexia\n' }],
      resultingSha256: sha256Hex(`${base.markdown}Codexia\n`),
      authorId: 'author',
      clientId: 'test',
      idempotencyKey: randomUUID(),
    }),
  );
  drive.edit(uploaded.fileId, '外部\n二行目\n');
  await run();
  assert.equal(fileState(await row(), true), 'conflict');
  assert.equal(drive.files.get(uploaded.fileId)?.text, '外部\n二行目\n', 'a conflict is never overwritten');

  await engine.rejectCandidate(project.id, (await row()).candidateId as string, 'owner');
  await run();
  assert.equal(drive.files.get(uploaded.fileId)?.text, '外部\n二行目\n', 'rejecting does not overwrite Drive');
});

test('keeps a renamed or deleted file for an explicit decision and imports a new file only on request', async () => {
  const drive = memoryDrive();
  const store = createDriveSyncStore(pool);
  let clock = Date.now() + 60_000;
  const engine = createDriveSyncEngine({ store, persistence, provider: drive.provider, overwriteVerified: true, now: () => clock });
  const run = async () => {
    await store.requestRun();
    // Past the polling interval, so every pass reads the change feed.
    clock += 3_600_000;
    await engine.run();
  };
  await store.putConnection({ sealed: true });
  const project = await persistence.transaction(tx => tx.createProject({ title: `drive-${randomUUID()}` }));
  const create = (kind: string, title: string, parentId?: DocumentId) =>
    persistence.transaction(tx =>
      tx.createDocument({
        projectId: project.id,
        kind,
        title,
        orderKey: '1',
        appendToEnd: true,
        ...(parentId ? { parentId } : {}),
        markdown: title,
        authorId: 'author',
        idempotencyKey: randomUUID(),
      }),
    );
  const chapter = await create('chapter', '第一章');
  const scene = await create('scene', '第一場', chapter.document.id);
  await engine.link(project.id, false);
  await run();
  const uploaded = await store.file(project.id, scene.document.id);
  assert.ok(uploaded);
  const head = uploaded.headRevisionId as string;
  const current = async () => {
    const row = await store.file(project.id, scene.document.id);
    assert.ok(row);
    return row;
  };

  drive.rename(uploaded.fileId, '改題.md');
  await run();
  assert.equal(fileState(await current(), true), 'remote_renamed');
  await engine.resolveFile(project.id, scene.document.id, 'rename_document', head, 'owner');
  assert.equal((await persistence.read(reader => reader.getDocument(project.id, scene.document.id)))?.title, '改題');

  // A title changed in Codexia is followed by the file name.
  const retitled = await persistence.read(reader => reader.getDocument(project.id, scene.document.id));
  assert.ok(retitled);
  await persistence.transaction(tx =>
    tx.updateDocument({ projectId: project.id, documentId: retitled.id, expectedVersion: retitled.version, title: '新しい題' }),
  );
  await run();
  await run();
  assert.equal(drive.files.get(uploaded.fileId)?.file.name, `新しい題 (${scene.document.id.slice(0, 8)}).md`);
  assert.equal(fileState(await current(), true), 'synced');

  drive.trash(uploaded.fileId);
  await run();
  assert.equal(fileState(await current(), true), 'remote_deleted');
  await engine.resolveFile(project.id, scene.document.id, 'detach', head, 'owner');
  await run();
  assert.equal(fileState(await current(), true), 'detached', 'a detached document is not uploaded again');

  const folderId = (await store.work(project.id))?.folderId as string;
  drive.add('outside', '外で書いた本文\n', folderId, '追加.md');
  await run();
  assert.deepEqual(
    (await store.incoming(project.id)).map(file => file.name),
    ['追加.md'],
  );
  await engine.importFile(project.id, 'outside', chapter.document.id, 'owner');
  const imported = (await store.files(project.id)).find(row => row.fileId === 'outside');
  assert.ok(imported);
  assert.equal(imported.title, '追加');
  assert.equal(fileState(imported, true), 'synced');
  assert.deepEqual(await store.incoming(project.id), []);
});

test('never resends an update of unknown outcome and keeps the proposal to the Owner', async () => {
  const drive = memoryDrive();
  const store = createDriveSyncStore(pool);
  // Later than every poll recorded by the tests above, which share the single connection row.
  let clock = Date.now() + 30 * 86_400_000;
  const engine = createDriveSyncEngine({ store, persistence, provider: drive.provider, overwriteVerified: true, now: () => clock });
  const run = async () => {
    await store.requestRun();
    clock += 3_600_000;
    await engine.run();
  };
  await store.putConnection({ sealed: true });
  const project = await persistence.transaction(tx => tx.createProject({ title: `drive-${randomUUID()}` }));
  const created = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: project.id,
      kind: 'scene',
      title: '場面',
      orderKey: '1',
      appendToEnd: true,
      markdown: '初稿',
      authorId: 'author',
      idempotencyKey: randomUUID(),
    }),
  );
  await engine.link(project.id, false);
  await run();
  const uploaded = await store.file(project.id, created.document.id);
  assert.ok(uploaded);

  // A new credential forgets the proof, and the process died after recording an upload that Drive never received.
  await store.putConnection({ sealed: true });
  const next = 'Codexiaで直した';
  const saved = await persistence.transaction(tx =>
    tx.saveDocument({
      projectId: project.id,
      documentId: created.document.id,
      baseRevisionId: created.revision.id,
      changes: replacementChanges('初稿', next),
      resultingSha256: sha256Hex(next),
      authorId: 'author',
      clientId: 'test',
      idempotencyKey: randomUUID(),
    }),
  );
  await store.saveUpload(uploaded, {
    revisionId: saved.revision.id,
    sha256: sha256Hex('届かなかった'),
    expectedVersion: uploaded.remoteVersion as string,
    startedAt: new Date(clock).toISOString(),
  });
  await run();
  await run();
  const stopped = await store.file(project.id, created.document.id);
  assert.ok(stopped);
  assert.equal(stopped.attention, 'send_unknown', 'the earlier request may still arrive');
  assert.equal(drive.files.get(uploaded.fileId)?.text, '初稿');
  assert.equal((await store.connection())?.conditionalUpdate, 'enforced');

  // Other content does not end the earlier request either.
  drive.edit(uploaded.fileId, '外で直した');
  await run();
  const unsettled = await store.file(project.id, created.document.id);
  assert.ok(unsettled?.upload, 'the recorded update stays');
  assert.equal(fileState(unsettled, true), 'send_unknown');
  assert.equal(unsettled.candidateKind, 'conflict', 'the other content still waits for the Owner');
  await assert.rejects(engine.resolveFile(project.id, created.document.id, 'acknowledge', saved.revision.id, 'owner'));

  // Recreating moves to a new File ID, so a late request cannot reach the document.
  await engine.rejectCandidate(project.id, unsettled.candidateId as string, 'owner');
  await engine.resolveFile(project.id, created.document.id, 'recreate', saved.revision.id, 'owner');
  await run();
  const recreated = await store.file(project.id, created.document.id);
  assert.ok(recreated);
  assert.notEqual(recreated.fileId, uploaded.fileId);
  assert.equal(drive.files.get(recreated.fileId)?.text, next);

  drive.edit(recreated.fileId, '作り直した先を直した');
  await run();
  const changeSets = (owner: boolean) => listNativeChangeSets(persistence, project.id, 10, true, 0, owner);
  const [proposal] = await changeSets(true);
  assert.ok(proposal);
  assert.deepEqual(await changeSets(false), []);
  assert.equal(await getNativeChangeSet(persistence, project.id, proposal.id, true), undefined);

  // Ordinary review checks Drive again before it approves the proposed text.
  await engine.decideProposal(project.id, proposal.id, async () => {});
  drive.edit(recreated.fileId, 'さらに直した');
  await assert.rejects(
    engine.decideProposal(project.id, proposal.id, async () => assert.fail('must not commit')),
    /review it again/u,
  );

  // Work started for a replaced credential writes nothing.
  const previous = (await store.connection())?.generation as string;
  await store.putConnection({ sealed: true });
  await assert.rejects(
    store.boundTo(previous, () => store.saveCredential({ sealed: 'old' })),
    /connection changed/u,
  );
  assert.deepEqual((await store.connection())?.credential, { sealed: true });
});

test('keeps rejected external content and never writes without acceptance of the update protocol', async () => {
  const drive = memoryDrive();
  const store = createDriveSyncStore(pool);
  let clock = Date.now() + 60 * 86_400_000;
  const engine = createDriveSyncEngine({ store, persistence, provider: drive.provider, now: () => clock });
  const run = async () => {
    await store.requestRun();
    clock += 3_600_000;
    await engine.run();
  };
  await store.putConnection({ sealed: true });
  const project = await persistence.transaction(tx => tx.createProject({ title: `drive-${randomUUID()}` }));
  const created = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: project.id,
      kind: 'scene',
      title: '場面',
      orderKey: '1',
      appendToEnd: true,
      markdown: '初稿',
      authorId: 'author',
      idempotencyKey: randomUUID(),
    }),
  );
  await engine.link(project.id, false);
  await run();
  const row = async () => {
    const found = await store.file(project.id, created.document.id);
    assert.ok(found);
    return found;
  };
  const { fileId } = await row();
  drive.edit(fileId, '外部の案');
  await run();
  await engine.rejectCandidate(project.id, (await row()).candidateId as string, 'owner');
  await persistence.transaction(tx =>
    tx.saveDocument({
      projectId: project.id,
      documentId: created.document.id,
      baseRevisionId: created.revision.id,
      changes: replacementChanges('初稿', '改稿'),
      resultingSha256: sha256Hex('改稿'),
      authorId: 'author',
      clientId: 'test',
      idempotencyKey: randomUUID(),
    }),
  );
  await run();
  assert.equal(drive.files.get(fileId)?.text, '外部の案', 'a later save does not permit the overwrite');
  assert.equal(fileState(await row(), true), 'upload_blocked');

  await engine.resolveFile(project.id, created.document.id, 'overwrite_external', (await row()).headRevisionId as string, 'owner');
  await run();
  assert.equal(drive.files.get(fileId)?.text, '外部の案', 'the protocol is not accepted yet');
  assert.equal(fileState(await row(), false), 'upload_blocked');

  // Losing access is not a deletion: the manuscript cannot be deleted from this state.
  drive.files.delete(fileId);
  await engine.rescan(project.id);
  assert.equal((await row()).attention, 'permission_lost');
  await assert.rejects(
    engine.resolveFile(project.id, created.document.id, 'delete_document', (await row()).headRevisionId as string, 'owner'),
  );

  // Unlinking removes the link, never the external text that was fetched.
  await engine.unlink(project.id);
  const kept = await pool.query('SELECT markdown FROM codexia_drive_sync.candidate WHERE project_id = $1', [project.id]);
  assert.deepEqual(
    kept.rows.map(found => found.markdown),
    ['外部の案'],
  );
});

test('stores a credential only for the latest authorization and settles an update only by its own request', async () => {
  const drive = memoryDrive();
  const store = createDriveSyncStore(pool);
  let clock = Date.now() + 90 * 86_400_000;
  const engine = createDriveSyncEngine({ store, persistence, provider: drive.provider, overwriteVerified: true, now: () => clock });
  const start = (flowId: string) =>
    engine.startAuthorization(async () => ({ flowId, verificationUrl: '', userCode: '', expiresAt: '', intervalSeconds: 5 }));

  await start('first');
  await start('second');
  assert.equal(await engine.completeAuthorization('first', { sealed: 'first' }), false);
  await engine.disconnect();
  assert.equal(await engine.completeAuthorization('second', { sealed: 'second' }), false, 'a disconnect ends every authorization');
  assert.equal(await store.connection(), undefined);
  await start('third');
  assert.equal(await engine.completeAuthorization('third', { sealed: true }), true);

  const project = await persistence.transaction(tx => tx.createProject({ title: `drive-${randomUUID()}` }));
  const created = await persistence.transaction(tx =>
    tx.createDocument({
      projectId: project.id,
      kind: 'scene',
      title: '場面',
      orderKey: '1',
      appendToEnd: true,
      markdown: '初稿',
      authorId: 'author',
      idempotencyKey: randomUUID(),
    }),
  );
  const run = async () => {
    await store.requestRun();
    clock += 3_600_000;
    await engine.run();
  };
  await engine.link(project.id, false);
  await run();
  const uploaded = await store.file(project.id, created.document.id);
  assert.ok(uploaded);
  const upload = {
    operationId: randomUUID(),
    revisionId: created.revision.id,
    sha256: sha256Hex('送った本文'),
    expectedVersion: uploaded.remoteVersion as string,
    startedAt: new Date(clock).toISOString(),
  };
  await store.saveUpload(uploaded, upload);

  drive.edit(uploaded.fileId, '送った本文');
  await run();
  const same = await store.file(project.id, created.document.id);
  assert.ok(same?.upload, 'matching text does not show that the request is over');
  assert.equal(fileState(same, true), 'send_unknown');
  assert.equal(same.candidateKind, 'change');
  await engine.rejectCandidate(project.id, same.candidateId as string, 'owner');
  const rejected = await store.file(project.id, created.document.id);
  assert.ok(rejected);
  assert.equal(fileState(rejected, true), 'send_unknown', 'an unconfirmed update is neither synced nor pending');

  Object.assign(drive.files.get(uploaded.fileId)?.file.appProperties ?? {}, { codexiaOperation: upload.operationId });
  drive.edit(uploaded.fileId, '送った後の編集');
  await run();
  assert.equal((await store.file(project.id, created.document.id))?.upload, null, 'the request is seen on the file');

  // Text read back after an update is kept, although Drive has moved on again by the time anything else reads it.
  const current = await store.file(project.id, created.document.id);
  assert.ok(current?.candidateId);
  await engine.rejectCandidate(project.id, current.candidateId, 'owner');
  await engine.resolveFile(project.id, created.document.id, 'detach', current.headRevisionId as string, 'owner');
  await engine.resolveFile(project.id, created.document.id, 'recreate', current.headRevisionId as string, 'owner');
  await run();
  const fresh = await store.file(project.id, created.document.id);
  assert.ok(fresh);
  await persistence.transaction(tx =>
    tx.saveDocument({
      projectId: project.id,
      documentId: created.document.id,
      baseRevisionId: created.revision.id,
      changes: replacementChanges('初稿', '第二稿'),
      resultingSha256: sha256Hex('第二稿'),
      authorId: 'author',
      clientId: 'test',
      idempotencyKey: randomUUID(),
    }),
  );
  const { readFile, updateMarkdownFile } = drive.client;
  let sent = false;
  drive.client.updateMarkdownFile = async (...input) => {
    const result = await updateMarkdownFile(...input);
    sent = true;
    drive.edit(fresh.fileId, '送信直後の割込み');
    return result;
  };
  drive.client.readFile = async id => {
    const content = await readFile(id);
    if (sent) {
      sent = false;
      drive.edit(id, 'さらに後の編集');
    }
    return content;
  };
  await run();
  const kept = await pool.query('SELECT markdown FROM codexia_drive_sync.candidate WHERE project_id = $1', [project.id]);
  assert.ok(kept.rows.some(found => found.markdown === '送信直後の割込み'));
});
