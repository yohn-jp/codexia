import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createHostDatabasePool, createPostgresPersistence, initializeFreshPostgresSchema } from '@codexia/persistence-postgres';
import type { DriveClient, DriveFile, DriveProvider } from './drive-sync/drive-client.js';
import { createDriveSyncEngine } from './drive-sync/engine.js';
import { fileState } from './drive-sync/routes.js';
import { createDriveSyncStore } from './drive-sync/store.js';
import { sha256Hex } from './drive-sync/text.js';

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
      appProperties: {},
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
    readFile: async id => {
      const found = files.get(id);
      assert.ok(found);
      return { file: found.file, bytes: new TextEncoder().encode(found.text) };
    },
    updateMarkdownFile: async (id, markdown, validator) => {
      const found = files.get(id);
      assert.ok(found);
      if (found.file.validator !== validator) return { updated: false, reason: 'precondition_failed' };
      return { updated: true, file: put(id, markdown, found.file.parents, found.file.name) };
    },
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
  return { files, provider, edit };
}

test('uploads saved Revisions, holds external edits for approval and keeps both sides of a conflict', async () => {
  const drive = memoryDrive();
  const store = createDriveSyncStore(pool);
  let clock = Date.now() + 60_000;
  const engine = createDriveSyncEngine({ store, persistence, provider: drive.provider, now: () => clock });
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
  assert.equal(fileState(uploaded, 'enforced'), 'synced');

  drive.edit(uploaded.fileId, '一行目（Drive）\n二行目\n');
  await run();
  assert.equal(fileState(await row(), 'enforced'), 'awaiting_approval');
  assert.equal((await head()).markdown, '一行目\n二行目\n', 'an unapproved change is not part of the manuscript');
  const offered = (await row()).candidateId as string;
  await engine.applyCandidate(project.id, offered, (await head()).id, '一行目（Drive）\n二行目\n', 'owner');
  assert.equal((await head()).sha256, sha256Hex('一行目（Drive）\n二行目\n'));
  assert.equal(fileState(await row(), 'enforced'), 'synced');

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
  assert.equal(fileState(await row(), 'enforced'), 'conflict');
  assert.equal(drive.files.get(uploaded.fileId)?.text, '外部\n二行目\n', 'a conflict is never overwritten');

  await engine.rejectCandidate(project.id, (await row()).candidateId as string, 'owner');
  await run();
  assert.equal(drive.files.get(uploaded.fileId)?.text, '外部\n二行目\n', 'rejecting does not overwrite Drive');
});
