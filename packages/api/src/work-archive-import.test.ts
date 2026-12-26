import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CORE_DOCUMENT_PATHS,
  type ModuleRecord,
  type Persistence,
  type PersistenceReader,
  type PersistenceTransaction,
  type Project,
  type ProjectId,
} from '@codexia/persistence-contracts';
import { importWorkArchive, parseWorkArchive, type WorkArchive, WorkArchiveError } from './work-archive.js';

function emptyArchive(): WorkArchive {
  return {
    format: 'codexia-work/v1',
    project: { title: 'Portable work', settings: {} },
    documents: [],
    knowledge: { nodes: [], aliases: [], relations: [] },
    evidence: {
      anchors: [],
      mentions: [],
      assertions: [],
      assertionEvidence: [],
      unresolved: { anchors: [], mentions: [], assertionEvidence: [] },
    },
    moduleRecords: [],
    omittedRecords: [],
  };
}

test('portable omissions retain their exact Unicode code-point boundary', () => {
  const archive = emptyArchive();
  archive.omittedRecords.push(`${'𠮟'.repeat(512)}:${'𠮟'.repeat(1024)}`);
  assert.deepEqual(parseWorkArchive(archive).omittedRecords, archive.omittedRecords);
  archive.omittedRecords[0] += '𠮟';
  assert.throws(() => parseWorkArchive(archive), { code: 'INVALID_WORK_ARCHIVE' });
});

function memoryPersistence() {
  const projects = new Map<ProjectId, Project>();
  const records = new Map<string, ModuleRecord>();
  let transactions = 0;
  const documentCreationOrder: string[] = [];
  const recordKey = (projectId: ProjectId, moduleId: string, key: string) => `${projectId}/${moduleId}/${key}`;
  const reader = {
    getProject: async (projectId: ProjectId) => projects.get(projectId),
    getModuleRecord: async (projectId: ProjectId, moduleId: string, key: string) => records.get(recordKey(projectId, moduleId, key)),
  } as unknown as PersistenceReader;
  const transaction = {
    ...reader,
    finalizeProjectVersions: async () => {},
    recordProjectAudit: async () => {},
    createProject: async (command: { id?: ProjectId; title: string; settings?: Project['settings'] }) => {
      if (!command.id) throw new Error('A project ID is required by this test fixture');
      const now = '2026-01-01T00:00:00.000Z';
      const project: Project = {
        id: command.id,
        title: command.title,
        settings: command.settings ?? {},
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      projects.set(project.id, project);
      return project;
    },
    createDocument: async (command: { documentId: string }) => {
      documentCreationOrder.push(command.documentId);
      return { revision: { id: command.documentId } };
    },
    saveModuleRecord: async (command: { projectId: ProjectId; moduleId: string; key: string; value: ModuleRecord['value'] }) => {
      const now = '2026-01-01T00:00:00.000Z';
      const record: ModuleRecord = { ...command, version: 1, createdAt: now, updatedAt: now };
      records.set(recordKey(record.projectId, record.moduleId, record.key), record);
      return record;
    },
  } as unknown as PersistenceTransaction;
  const persistence: Persistence = {
    read: async <T>(work: (current: PersistenceReader) => Promise<T>) => work(reader),
    transaction: async <T>(work: (current: PersistenceTransaction) => Promise<T>) => {
      transactions++;
      return work(transaction);
    },
    close: async () => {},
  };
  return {
    persistence,
    projects,
    records,
    documentCreationOrder,
    get transactions() {
      return transactions;
    },
  };
}

test('portable import replays when only nested object key order changes', async () => {
  const store = memoryPersistence();
  const original = emptyArchive();
  original.project.settings = { outer: { alpha: 1, beta: 2 }, list: [{ delta: true, gamma: false }] };
  const reordered = structuredClone(original);
  reordered.project.settings = { list: [{ gamma: false, delta: true }], outer: { beta: 2, alpha: 1 } };

  const first = await importWorkArchive(store.persistence, original, 'owner');
  const replay = await importWorkArchive(store.persistence, reordered, 'owner');

  assert.equal(first.project.id, 'd1ea9047-f7d1-5e10-ac29-abec0abae990', 'the persisted import ID stays byte-for-byte stable');
  assert.equal(replay.project.id, first.project.id);
  assert.equal(replay.replayed, true);
  assert.equal(store.projects.size, 1);
});

test('portable import preserves parent-first insertion order for mixed input positions', async () => {
  const store = memoryPersistence();
  const childBeforeParent = '00000000-0000-4000-8000-000000000001';
  const parent = '00000000-0000-4000-8000-000000000002';
  const otherRoot = '00000000-0000-4000-8000-000000000003';
  const childAfterParent = '00000000-0000-4000-8000-000000000004';
  const document = { kind: 'scene', title: 'Scene', orderKey: '1', markdown: '' } as const;
  const archive = emptyArchive();
  archive.documents = [
    {
      ...document,
      id: childBeforeParent,
      parentId: parent,
      revisionId: '00000000-0000-4000-8000-000000000011',
    },
    { ...document, id: parent, parentId: null, revisionId: '00000000-0000-4000-8000-000000000012' },
    { ...document, id: otherRoot, parentId: null, revisionId: '00000000-0000-4000-8000-000000000013' },
    {
      ...document,
      id: childAfterParent,
      parentId: otherRoot,
      revisionId: '00000000-0000-4000-8000-000000000014',
    },
  ];

  await importWorkArchive(store.persistence, archive, 'owner');

  assert.deepEqual(store.documentCreationOrder, [parent, otherRoot, childAfterParent, childBeforeParent]);
});

test('portable import rejects sensitive project settings before opening a write transaction', async () => {
  const store = memoryPersistence();
  const archive = emptyArchive();
  archive.project.settings = { nested: [{ service: { apiKey: 'synthetic-secret' } }] };

  await assert.rejects(
    importWorkArchive(store.persistence, archive, 'owner'),
    (error: unknown) => error instanceof WorkArchiveError && error.status === 400 && error.code === 'INVALID_WORK_ARCHIVE',
  );
  assert.equal(store.transactions, 0);
  assert.equal(store.projects.size, 0);
});

test('portable import rejects retired Story notes before writes, without changing generic data', async () => {
  const documentId = '00000000-0000-4000-8000-000000000001';
  const revisionId = '00000000-0000-4000-8000-000000000002';
  const characterPath = 'bible/characters/char-owner.yaml';
  const coreArtifacts = 'core.artifacts';
  const legacyYaml = 'id: char-owner\nnotes: private prose\n';
  const structuredYaml = 'id: char-owner\nnotes:\n  lead: [{type: paragraph, text: note}]\n  sections: []\n';

  const hierarchy = emptyArchive();
  hierarchy.documents.push({ id: documentId, parentId: null, kind: 'scene', title: 'Scene', orderKey: '1', markdown: '', revisionId });
  hierarchy.moduleRecords.push({
    moduleId: CORE_DOCUMENT_PATHS,
    key: documentId,
    value: { metadata: { notes: { lead: 'old', sections: [] } } },
  });

  const artifact = emptyArchive();
  artifact.moduleRecords.push({
    moduleId: coreArtifacts,
    key: characterPath,
    value: { encoding: 'base64', content: Buffer.from(legacyYaml).toString('base64') },
  });

  const store = memoryPersistence();
  for (const archive of [hierarchy, artifact]) {
    await assert.rejects(importWorkArchive(store.persistence, archive, 'owner'), {
      status: 400,
      code: 'INVALID_WORK_ARCHIVE',
      message: 'Archive contains Story notes without typed blocks',
    });
  }
  assert.equal(store.transactions, 0);
  assert.equal(store.projects.size, 0);

  const accepted = emptyArchive();
  accepted.moduleRecords.push(
    { moduleId: coreArtifacts, key: characterPath, value: { content: structuredYaml } },
    { moduleId: coreArtifacts, key: 'meta/config.yaml', value: { content: 'notes: generic prose\n' } },
    { moduleId: 'generic', key: 'settings', value: { notes: 'generic prose' } },
  );
  const result = await importWorkArchive(store.persistence, accepted, 'owner');
  for (const { moduleId, key, value } of accepted.moduleRecords) {
    assert.deepEqual(store.records.get(`${result.project.id}/${moduleId}/${key}`)?.value, value);
  }
});

test('portable validation accepts the deepest wire-bounded hierarchy in child-first order', () => {
  const archive = emptyArchive();
  const id = (index: number) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
  archive.documents = Array.from({ length: 999 }, (_, index) => ({
    id: id(index),
    parentId: index === 0 ? null : id(index - 1),
    kind: 'scene',
    title: 'Scene',
    orderKey: '1',
    markdown: '',
    revisionId: id(index),
  })).reverse();

  assert.deepEqual(parseWorkArchive(archive).documents, archive.documents);
});

test('portable validation reports the first malformed hierarchy path in document order', () => {
  const archive = emptyArchive();
  const cycle = '00000000-0000-4000-8000-000000000001';
  const orphan = '00000000-0000-4000-8000-000000000002';
  const unknownParent = '00000000-0000-4000-8000-000000000003';
  const shared = { kind: 'scene', title: 'Scene', orderKey: '1', markdown: '' };

  archive.documents = [
    { ...shared, id: cycle, parentId: cycle, revisionId: cycle },
    { ...shared, id: orphan, parentId: unknownParent, revisionId: orphan },
  ];
  assert.throws(() => parseWorkArchive(archive), {
    status: 400,
    code: 'INVALID_WORK_ARCHIVE',
    message: 'Document hierarchy contains a cycle',
  });
  archive.documents.reverse();
  assert.throws(() => parseWorkArchive(archive), {
    status: 400,
    code: 'INVALID_WORK_ARCHIVE',
    message: 'Document parent reference is missing',
  });
});
