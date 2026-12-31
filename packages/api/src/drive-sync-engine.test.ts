import assert from 'node:assert/strict';
import test from 'node:test';
import type { Persistence } from '@codexia/persistence-contracts';
import type { DriveClient, DriveFile, DriveProvider } from './drive-sync/drive-client.js';
import { createDriveSyncEngine } from './drive-sync/engine.js';
import type { DriveSyncStore, FileRow, PublishedFile, WorkRow } from './drive-sync/store.js';

/** One linked work with one manuscript, against an in-memory Drive. */
function harness(markdown: string) {
  const work: WorkRow = {
    projectId: 'project',
    folderId: 'folder',
    folderName: 'Codexia',
    paused: false,
    version: 1,
    checkedAt: null,
    succeededAt: null,
  };
  let saved: PublishedFile | undefined;
  const files = new Map<string, DriveFile & { body: string }>();
  const writes: string[] = [];
  const file = (id: string, name: string, appProperties: Record<string, string> = {}) => ({
    id,
    name,
    mimeType: '',
    version: '1',
    trashed: false,
    parents: ['folder'],
    appProperties,
    body: '\n',
  });
  const client: DriveClient = {
    createFolder: async name => file('folder', name),
    getFile: async () => file('folder', 'Codexia'),
    listFolder: async () => [...files.values()],
    createDocument: async input => {
      const created = file(`doc-${files.size + 1}`, input.name, input.appProperties);
      files.set(created.id, created);
      writes.push('create');
      return created;
    },
    renameFile: async () => {},
    getDocument: async id => {
      const body = files.get(id)?.body ?? '';
      return { revisionId: 'r', text: body, endIndex: body.length + 1 };
    },
    replaceDocumentText: async (id, { text }) => {
      const target = files.get(id);
      if (target) target.body = `${text}\n`;
      writes.push('replace');
    },
  };
  const rows = (): FileRow[] => [
    {
      documentId: 'document',
      title: '第一話',
      headRevisionId: 'revision',
      fileId: saved?.fileId ?? null,
      revisionId: saved?.revisionId ?? null,
      publishedTitle: saved?.title ?? null,
      fileVersion: saved?.fileVersion ?? null,
      error: saved?.error ?? null,
      syncedAt: null,
    },
  ];
  const store = {
    exclusively: (task: () => Promise<void>) => task(),
    connection: async () => ({ credential: {}, status: 'active', retryAt: null, lastError: null, generation: '1' }),
    works: async () => [work],
    work: async () => work,
    files: async () => rows(),
    saveFile: async (_projectId: string, next: PublishedFile) => {
      saved = next;
      return true;
    },
    markChecked: async () => true,
  } as unknown as DriveSyncStore;
  const persistence = { read: async () => ({ markdown }) } as unknown as Persistence;
  const engine = createDriveSyncEngine({ store, persistence, provider: { client: () => client } as unknown as DriveProvider });
  return { engine, files, writes, saved: () => saved };
}

test('a missing document is created, an edited one is overwritten and a matching one is left alone', async () => {
  const markdown = '　一行目\n\n｜漢字《かんじ》\n';
  const { engine, files, writes } = harness(markdown);
  await engine.run();
  assert.equal(files.get('doc-1')?.body, `${markdown}\n`);
  await engine.run();
  assert.deepEqual(writes, ['create', 'replace']);
  const published = files.get('doc-1');
  if (published) Object.assign(published, { body: 'edited in Google\n', version: '2' });
  await engine.run();
  assert.equal(published?.body, `${markdown}\n`);
  assert.deepEqual(writes, ['create', 'replace', 'replace']);
});

test('text Docs cannot hold is reported instead of published', async () => {
  const { engine, writes, saved } = harness('line\r\n');
  await engine.run();
  assert.deepEqual(writes, []);
  assert.ok(saved()?.error);
});
