import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Persistence, ProjectId } from '@codexia/persistence-contracts';
import { KnowledgeConfirmationError } from '@codexia/persistence-postgres';
import { handlePersistenceOperation } from './persistence-routes.js';

test('persistence status reports database health and knowledge lists are bounded', async () => {
  const projectId = 'knowledge-project' as ProjectId;
  let requestedLimit = 0;
  const persistence = {
    async checkHealth() {
      throw new Error('database unavailable');
    },
    async read<T>(work: (reader: unknown) => Promise<T>) {
      return work({
        async getProject(selectedProjectId: ProjectId) {
          assert.equal(selectedProjectId, projectId);
          return { id: projectId, version: 1 };
        },
        async searchKnowledgeNodes(selectedProjectId: ProjectId, search: { limit: number }) {
          assert.equal(selectedProjectId, projectId);
          requestedLimit = search.limit;
          return [];
        },
      });
    },
  } as unknown as Persistence;
  const base = {
    persistence,
    body: null,
    requestHeaders: {},
    async requireAuthor() {
      return 'author';
    },
  };

  const status = await handlePersistenceOperation('persistence_status_get', { ...base, params: {}, query: new URLSearchParams() });
  assert.equal(status?.status, 503);

  const nodes = await handlePersistenceOperation('persistence_nodes_get', {
    ...base,
    params: { projectId },
    query: new URLSearchParams(`limit=100`),
  });
  assert.equal(nodes?.status, 200);
  assert.deepEqual(nodes?.body, { nodes: [], nextCursor: null, projectVersion: 1 });
  assert.equal(requestedLimit, 101);
  const overLimit = await handlePersistenceOperation('persistence_nodes_get', {
    ...base,
    params: { projectId },
    query: new URLSearchParams(`limit=101`),
  });
  assert.equal(overLimit?.status, 400);
});

test('[TEST-API-001-001] Knowledge browse returns a filter-bound page cursor and rejects stale project snapshots', async () => {
  const projectId = randomUUID() as ProjectId;
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  let projectVersion = 7;
  const requested: Array<{ limit: number; after?: { name: string; id: string } }> = [];
  const requestedTypes: Array<string | undefined> = [];
  const persistence = {
    async read<T>(work: (reader: unknown) => Promise<T>) {
      return work({
        async getProject(selectedProjectId: ProjectId) {
          assert.equal(selectedProjectId, projectId);
          return { id: projectId, version: projectVersion };
        },
        async searchKnowledgeNodes(_selectedProjectId: ProjectId, search: { limit: number; after?: { name: string; id: string } }) {
          requested.push(search);
          requestedTypes.push((search as { type?: string }).type);
          const nodes = ids.map((id, index) => ({
            id,
            projectId,
            type: 'person',
            name: `Node ${index}`,
            attributes: {},
            status: 'confirmed',
            version: 1,
            deletedAt: null,
            createdAt: 'now',
            updatedAt: 'now',
          }));
          return nodes.slice(search.after ? 1 : 0, search.after ? 2 : 2);
        },
      });
    },
  } as unknown as Persistence;
  const base = {
    persistence,
    body: null,
    requestHeaders: {},
    async requireAuthor() {
      return 'author';
    },
  };
  const first = await handlePersistenceOperation('persistence_nodes_get', {
    ...base,
    params: { projectId },
    query: new URLSearchParams(`q=deep&limit=1`),
  });
  assert.equal(first?.status, 200);
  const firstBody = first?.body as { nodes: Array<{ id: string }>; nextCursor: string | null; projectVersion: number };
  assert.equal(firstBody.nodes.length, 1);
  assert.ok(firstBody.nextCursor);
  assert.equal(firstBody.projectVersion, 7);
  const second = await handlePersistenceOperation('persistence_nodes_get', {
    ...base,
    params: { projectId },
    query: new URLSearchParams(`q=deep&limit=1&cursor=${firstBody.nextCursor}`),
  });
  assert.equal(second?.status, 200);
  assert.deepEqual(requested[1]?.after, { name: 'Node 0', id: ids[0] });
  assert.equal((second.body as { nodes: Array<{ id: string }> }).nodes[0]?.id, ids[1]);
  const customType = await handlePersistenceOperation('persistence_nodes_get', {
    ...base,
    params: { projectId },
    query: new URLSearchParams(`type=creature%20kind`),
  });
  assert.equal(customType?.status, 200);
  assert.equal(requestedTypes.at(-1), 'creature kind');
  const mismatched = await handlePersistenceOperation('persistence_nodes_get', {
    ...base,
    params: { projectId },
    query: new URLSearchParams(`q=other&cursor=${firstBody.nextCursor}`),
  });
  assert.equal(mismatched?.status, 400);
  const mismatchedVersion = await handlePersistenceOperation('persistence_nodes_get', {
    ...base,
    params: { projectId },
    query: new URLSearchParams(`q=deep&projectVersion=6&cursor=${firstBody.nextCursor}`),
  });
  assert.equal(mismatchedVersion?.status, 400);
  const malformedCursor = Buffer.from(
    JSON.stringify({ projectId, version: 7, query: 'deep', type: '', status: '', name: 'Node', id: '00000000-0000--0000-000000000001' }),
  ).toString('base64url');
  const invalidId = await handlePersistenceOperation('persistence_nodes_get', {
    ...base,
    params: { projectId },
    query: new URLSearchParams(`q=deep&cursor=${malformedCursor}`),
  });
  assert.equal(invalidId?.status, 400);
  const nulNameCursor = Buffer.from(
    JSON.stringify({ projectId, version: 7, query: 'deep', type: '', status: '', name: 'Node\u0000', id: ids[0] }),
  ).toString('base64url');
  const nulName = await handlePersistenceOperation('persistence_nodes_get', {
    ...base,
    params: { projectId },
    query: new URLSearchParams(`q=deep&cursor=${nulNameCursor}`),
  });
  assert.equal(nulName.status, 400);
  assert.equal((nulName.body as { code: string }).code, 'INVALID_CURSOR');
  projectVersion += 1;
  const stale = await handlePersistenceOperation('persistence_nodes_get', {
    ...base,
    params: { projectId },
    query: new URLSearchParams(`q=deep&cursor=${firstBody.nextCursor}`),
  });
  assert.equal(stale?.status, 409);
});

test('persistence project page uses the bounded keyset reader and encodes continuation', async () => {
  const one = { id: '00000000-0000-4000-8000-000000000001' as ProjectId, title: 'One', updatedAt: '2026-01-01T00:00:00.000Z' };
  const two = { id: '00000000-0000-4000-8000-000000000002' as ProjectId, title: 'Two', updatedAt: '2026-01-01T00:00:00.000Z' };
  const projects = [one, two];
  const calls: unknown[] = [];
  const persistence = {
    async read<T>(work: (reader: unknown) => Promise<T>) {
      return work({
        async listProjectPage(limit: number, after?: unknown) {
          calls.push([limit, after]);
          return after ? [two] : projects;
        },
      });
    },
  } as unknown as Persistence;
  const result = await handlePersistenceOperation('persistence_projects_get', {
    persistence,
    params: {},
    query: new URLSearchParams(),
    queryLimit: 1,
    body: null,
    requestHeaders: {},
    async requireAuthor() {
      return 'author';
    },
  });
  assert.equal(result?.status, 200);
  const { projects: firstPage, nextCursor: cursor } = result.body as { projects: unknown[]; nextCursor: string | null };
  assert.deepEqual(firstPage, [one]);
  assert.ok(cursor, 'lookahead must provide an opaque continuation');
  const next = await handlePersistenceOperation('persistence_projects_get', {
    persistence,
    params: {},
    query: new URLSearchParams({ cursor }),
    queryLimit: 1,
    body: null,
    requestHeaders: {},
    async requireAuthor() {
      return 'author';
    },
  });
  assert.deepEqual(next?.body, { projects: [two], nextCursor: null });
  assert.deepEqual(calls, [
    [2, undefined],
    [2, { updatedAt: one.updatedAt, id: one.id }],
  ]);
});

test('mention confirmation observes an overlapping edit that holds the project lock', async () => {
  const projectId = randomUUID() as ProjectId;
  const documentId = randomUUID();
  const anchorId = randomUUID();
  let anchorStatus = 'confirmed';
  let linkStatus = 'proposed';
  // A pending manuscript edit commits as soon as the confirming writer can
  // acquire the project lock. Reads before that point see the old revision.
  function acquireProjectLock() {
    anchorStatus = 'needs_review';
  }
  const persistence = {
    async transaction<T>(work: (tx: unknown) => Promise<T>) {
      return work({
        async assertProjectVersion(project: ProjectId) {
          assert.equal(project, projectId);
          acquireProjectLock();
        },
        async getProject() {
          return { version: 1 };
        },
        async getEvidenceAnchor() {
          return { documentId, fromUtf16: 0, toUtf16: 3, status: anchorStatus };
        },
        async saveMentionLink(command: { status: string }) {
          acquireProjectLock();
          if (command.status === 'confirmed' && anchorStatus !== 'confirmed')
            throw new KnowledgeConfirmationError('ANCHOR_REQUIRES_AUTHOR_CONFIRMATION', 'Confirm the current Text Anchor');
          linkStatus = command.status;
          return { status: linkStatus };
        },
      });
    },
  } as unknown as Persistence;
  const result = await handlePersistenceOperation('persistence_anchor_mentions_post', {
    persistence,
    params: { projectId, documentId, anchorId },
    query: new URLSearchParams(),
    body: { nodeId: randomUUID(), status: 'confirmed' },
    requestHeaders: {},
    async requireAuthor() {
      return 'author';
    },
  });
  assert.equal(result?.status, 409);
  assert.equal((result.body as { code: string }).code, 'ANCHOR_REQUIRES_AUTHOR_CONFIRMATION');
  assert.equal(linkStatus, 'proposed');
});

test('anchor write routes preserve invalid-range and split-surrogate error classifications', async () => {
  const [projectId, documentId, anchorId, revisionId] = Array.from({ length: 4 }, () => randomUUID());
  const persistence = {
    async transaction<T>(work: (tx: unknown) => Promise<T>) {
      return work({
        async assertProjectVersion() {},
        async getProject() {
          return { version: 1 };
        },
        async getEvidenceAnchor() {
          return { documentId };
        },
        async getRevision() {
          return { markdown: '😀字' };
        },
      });
    },
  } as unknown as Persistence;
  for (const [operation, invalidMessage] of [
    ['persistence_document_anchors_post', 'Anchor offsets must select text in the revision'],
    ['persistence_document_anchor_patch', 'Confirmed anchors must select text in the revision'],
  ] as const) {
    for (const [fromUtf16, toUtf16, code, error] of [
      [0, 0, 'INVALID_BODY', invalidMessage],
      [0, 4, 'INVALID_BODY', invalidMessage],
      [1, 1, 'INVALID_BODY', invalidMessage],
      [1, 3, 'PERSISTENCE_VALIDATION', 'Text offset splits a UTF-16 surrogate pair'],
    ] as const) {
      const result = await handlePersistenceOperation(operation, {
        persistence,
        params: { projectId, documentId, anchorId },
        query: new URLSearchParams(),
        body: { revisionId, fromUtf16, toUtf16, expectedVersion: 1, status: 'confirmed' },
        requestHeaders: {},
        async requireAuthor() {
          return 'author';
        },
      });
      assert.equal(result?.status, 400);
      assert.deepEqual(result.body, { code, error });
    }
  }
});

test('a document move with a sibling position is fenced by the project version; a parent change alone is not', async () => {
  const projectId = randomUUID() as ProjectId;
  const calls: string[] = [];
  let version = 7;
  const persistence = {
    async transaction<T>(work: (tx: unknown) => Promise<T>) {
      return work({
        async assertProjectVersion(_project: ProjectId, expected?: number) {
          if (expected !== undefined) calls.push(`assert:${expected}`);
        },
        async getProject() {
          return { version };
        },
        async updateDocument() {
          calls.push('update');
          version++;
          return {};
        },
        async finalizeProjectVersions() {},
        async recordProjectAudit() {},
      });
    },
  } as unknown as Persistence;
  const patch = (body: Record<string, unknown>) =>
    handlePersistenceOperation('persistence_document_metadata_patch', {
      persistence,
      params: { projectId, documentId: randomUUID() },
      query: new URLSearchParams(),
      body: { expectedVersion: 1, ...body },
      requestHeaders: {},
      async requireAuthor() {
        return 'author';
      },
    });
  const unfenced = await patch({ parentId: null, position: 1 });
  assert.equal(unfenced?.status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await patch({ position: 1, projectVersion: 7 }))?.status, 200);
  assert.equal((await patch({ parentId: null }))?.status, 200);
  assert.deepEqual(calls, ['assert:7', 'update', 'update']);
});

test('document writes canonicalize UUIDs before replay checks and preserve case-sensitive inputs', async () => {
  const mixed = 'aBcDef01-2345-4678-9abC-def012345678';
  const canonical = mixed.toLowerCase();
  const input = {
    params: { projectId: mixed, documentId: mixed },
    query: new URLSearchParams(),
    requestHeaders: { 'idempotency-key': 'Key-A' },
    requireAuthor: async () => 'Author-A',
    persistence: {
      async transaction<T>(work: (transaction: unknown) => Promise<T>) {
        return work({
          saveDocument: async (command: unknown) => command,
          restoreDocumentRevision: async (command: unknown) => command,
        });
      },
    } as unknown as Persistence,
  };
  const expected = {
    projectId: canonical,
    documentId: canonical,
    baseRevisionId: canonical,
    authorId: 'Author-A',
    idempotencyKey: 'Key-A',
  };
  const edit = { changes: [{ fromUtf16: 0, toUtf16: 0, insert: 'AbC' }], resultingSha256: 'a'.repeat(64), clientId: 'Client-A' };
  const save = await handlePersistenceOperation('persistence_document_patch', { ...input, body: { baseRevisionId: mixed, ...edit } });
  assert.deepEqual(save.body, { ...expected, ...edit });
  const restore = await handlePersistenceOperation('persistence_document_restore_post', {
    ...input,
    body: { baseRevisionId: mixed, sourceRevisionId: 'ABCDEF01-2345-4678-9ABC-DEF012345679' },
  });
  assert.deepEqual(restore.body, { ...expected, sourceRevisionId: 'abcdef01-2345-4678-9abc-def012345679' });
});
