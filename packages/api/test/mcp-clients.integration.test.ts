import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { FIXTURE_MCP_CLIENT_ID, startBetterAuthFixture } from './fixtures/better-auth-server.js';

test('[TEST-AUTH-003-003] owner-managed MCP permissions apply without restart and removal revokes the grant', async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.equal(process.env.CODEXIA_AUTH_TEST_DISPOSABLE, '1');
  assert.ok(databaseUrl, 'CODEXIA_AUTH_TEST_DATABASE_URL must name an explicitly disposable PostgreSQL auth database');
  const mcpSource = (await import(new URL('../../../modules/mcp/src/index.ts', import.meta.url).href)) as {
    mcpManifest: { id: 'mcp' };
    createModule(context: unknown): Promise<unknown>;
  };
  const runtimeCache = await mkdtemp(join(tmpdir(), 'codexia-mcp-mode-'));
  t.after(() => rm(runtimeCache, { recursive: true, force: true }));
  const fixture = await startBetterAuthFixture({
    databaseUrl,
    usePostgresPersistence: true,
    includeMcp: true,
    apiHostname: 'codexia-mcp-fixture.test',
    appProfile: {
      runtimeOptions: {
        manifests: [mcpSource.mcpManifest as never],
        enabled: ['mcp'],
        loaders: { mcp: mcpSource.createModule as never },
        cacheDirectory: runtimeCache,
      },
    },
  });
  t.after(() => fixture.close());
  const trusted = getCACertificates('default');
  assert.ok(fixture.tlsCaCertificate);
  setDefaultCACertificates([...trusted, fixture.tlsCaCertificate]);
  t.after(() => setDefaultCACertificates(trusted));
  const { apiOrigin, issuer, mcpProjectId, unassignedMcpProjectId } = fixture;
  assert.ok(mcpProjectId && unassignedMcpProjectId);

  const management = `${issuer}/codexia/owner-security/mcp-clients`;
  const owner = () => ({ cookie: fixture.ownerSessionCookie(), origin: apiOrigin });
  const list = async () => {
    const response = await fetch(management, { headers: owner() });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return (await response.json()) as {
      revision: number;
      clients: { clientId: string; projectIds: string[]; coauthorProjectIds: string[] }[];
    };
  };
  const post = (operation: 'set' | 'remove', body: unknown, headers: Record<string, string> = owner()) =>
    fetch(`${management}/${operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const projects = async (accessToken: string) => {
    const response = await fetch(`${apiOrigin}/api/projects`, { headers: { authorization: `Bearer ${accessToken}` } });
    const body = (await response.json()) as { projects?: { id: string }[] };
    return { status: response.status, ids: body.projects?.map(project => project.id) };
  };

  assert.deepEqual(await list(), {
    revision: 1,
    clients: [{ clientId: FIXTURE_MCP_CLIENT_ID, projectIds: [mcpProjectId], coauthorProjectIds: [] }],
  });
  const token = await fixture.issueMcpAccessToken();
  assert.deepEqual(await projects(token.accessToken), { status: 200, ids: [mcpProjectId] });

  const valid = { clientId: FIXTURE_MCP_CLIENT_ID, projectIds: [unassignedMcpProjectId], revision: 1 };
  for (const [label, body, headers, status] of [
    ['MCP bearer', valid, { authorization: `Bearer ${token.accessToken}`, origin: apiOrigin }, 403],
    ['owner API bearer', valid, { authorization: `Bearer ${await fixture.issueOwnerAccessToken()}`, origin: apiOrigin }, 403],
    ['cross origin', valid, { cookie: fixture.ownerSessionCookie(), origin: 'https://attacker.example.test' }, 403],
    ['old revision', { ...valid, revision: 0 }, owner(), 412],
    ['missing project', { ...valid, projectIds: ['00000000-0000-4000-8000-00000000dead'] }, owner(), 400],
    ['no project', { ...valid, projectIds: [] }, owner(), 400],
    ['owner client', { ...valid, clientId: fixture.iosClientId }, owner(), 400],
    ['non-HTTPS client', { ...valid, clientId: 'http://mcp-client.example.com/oauth/client.json' }, owner(), 400],
  ] as const) {
    assert.equal((await post('set', body, { ...headers })).status, status, label);
  }
  await fixture.ageOwnerSession();
  assert.equal((await post('set', valid)).status, 403, 'stale re-authentication');
  await fixture.createFreshOwnerSession();
  assert.equal((await list()).revision, 1, 'rejected changes leave the list untouched');

  assert.equal((await post('set', valid)).status, 200);
  assert.deepEqual(await projects(token.accessToken), { status: 200, ids: [unassignedMcpProjectId] });

  assert.equal((await post('remove', { clientId: FIXTURE_MCP_CLIENT_ID, revision: 2 })).status, 200);
  assert.deepEqual((await list()).clients, []);
  assert.notEqual((await projects(token.accessToken)).status, 200, 'the removed client token is unusable');
  await assert.rejects(fixture.refreshMcpAccessToken(token.refreshToken), /MCP OAuth refresh failed/u);
  await assert.rejects(fixture.issueMcpAccessToken(), /OAuth authorization failed/u);

  // Permitting the client again never revives the revoked consent or tokens.
  assert.equal((await post('set', { ...valid, projectIds: [mcpProjectId], revision: 3 })).status, 200);
  assert.notEqual((await projects(token.accessToken)).status, 200);
  await assert.rejects(fixture.refreshMcpAccessToken(token.refreshToken), /MCP OAuth refresh failed/u);
  const renewed = await fixture.issueMcpAccessToken();
  assert.deepEqual(await projects(renewed.accessToken), { status: 200, ids: [mcpProjectId] });

  const create = async (accessToken: string, id: string) => {
    const response = await fetch(`${apiOrigin}/api/projects/${mcpProjectId}/actions/core.hierarchy.create`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input: { kind: 'volume', id, title: id, idempotencyKey: id } }),
    });
    return { status: response.status, result: await response.json() };
  };
  const before = await create(renewed.accessToken, 'proposal-before-coauthor');
  assert.equal(before.status, 200);
  assert.equal(before.result.data.changeSet.status, 'proposed');
  const coauthor = { clientId: FIXTURE_MCP_CLIENT_ID, projectIds: [mcpProjectId], coauthorProjectIds: [mcpProjectId], revision: 4 };
  assert.equal((await post('set', { ...coauthor, coauthorProjectIds: [unassignedMcpProjectId] })).status, 400);
  const oldCode = await fixture.prepareMcpAuthorizationCode();
  await fixture.createFreshOwnerSession();
  assert.equal((await post('set', coauthor)).status, 200);
  assert.notEqual((await oldCode()).status, 200, 'a code issued before mode expansion cannot inherit the new grant');
  assert.deepEqual((await list()).clients[0]?.coauthorProjectIds, [mcpProjectId]);
  assert.notEqual((await projects(renewed.accessToken)).status, 200);
  await assert.rejects(fixture.refreshMcpAccessToken(renewed.refreshToken), /MCP OAuth refresh failed/u);
  const writer = await fixture.issueMcpAccessToken();
  const applied = await create(writer.accessToken, 'coauthor-volume');
  assert.equal(applied.status, 200);
  const change = applied.result.data.changeSet;
  assert.equal(change.status, 'applied');
  assert.equal(change.provenance.details.mode, 'coauthor');
  assert.equal(change.provenance.details.clientId, FIXTURE_MCP_CLIENT_ID);
  assert.equal(change.provenance.details.subject, fixture.ownerSubject);
  assert.equal(change.provenance.details.grantRevision, 5);
  assert.equal(change.provenance.details.appliedProjectVersion, change.provenance.details.projectVersion + 1);
  const replay = await create(writer.accessToken, 'coauthor-volume');
  assert.equal(replay.result.data.replayed, true);
  assert.equal(replay.result.data.changeSet.id, change.id);
  const prior = await create(writer.accessToken, 'proposal-before-coauthor');
  assert.equal(prior.result.ok, false, 'a pre-existing proposal cannot be auto-applied');
  const feed = await fetch(`${apiOrigin}/api/v1/persistence/projects/${mcpProjectId}/review-feed`, { headers: owner() });
  assert.equal(feed.status, 200);
  const recorded = (await feed.json()).items.find((item: { id: string }) => item.id === change.id);
  assert.equal(recorded.receipt.changeSet.id, change.id);
  assert.equal(recorded.receipt.changeSet.status, 'applied');
  assert.equal(recorded.receipt.changeSet.approvedBy, change.authorId);
  const moduleRequire = createRequire(new URL('../../../modules/mcp/package.json', import.meta.url));
  const sdk = (await import(moduleRequire.resolve('@modelcontextprotocol/client'))) as {
    Client: new (
      info: { name: string; version: string },
      options: { versionNegotiation: { mode: { pin: string } } },
    ) => {
      connect(transport: unknown): Promise<void>;
      callTool(request: {
        name: string;
        arguments: Record<string, unknown>;
      }): Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }>;
      close(): Promise<void>;
    };
    StreamableHTTPClientTransport: new (url: URL, options: { authProvider: { token(): Promise<string> } }) => { close(): Promise<void> };
  };
  const transport = new sdk.StreamableHTTPClientTransport(new URL('/mcp', apiOrigin), {
    authProvider: { token: async () => writer.accessToken },
  });
  const client = new sdk.Client({ name: 'coauthor-mode-fixture', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  try {
    await client.connect(transport);
    const result = await client.callTool({
      name: 'invoke_action',
      arguments: {
        action_id: 'core.hierarchy.create',
        input: {
          kind: 'chapter',
          id: 'coauthor-chapter',
          title: 'Chapter',
          volumeId: 'coauthor-volume',
          idempotencyKey: 'coauthor-chapter',
        },
      },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    const payload = result.structuredContent?.data as { changeSet: { status: string; provenance: { details: { clientId: string } } } };
    assert.equal(payload.changeSet.status, 'applied');
    assert.equal(payload.changeSet.provenance.details.clientId, FIXTURE_MCP_CLIENT_ID);
    const invoke = async (action_id: string, input: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'invoke_action', arguments: { action_id, input } });
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
      return result.structuredContent?.data as {
        changeSet: { status: string; id: string; provenance: { details: { clientId: string } } };
        replayed: boolean;
      };
    };
    const reordered = await invoke('core.hierarchy.reorder', {
      kind: 'volume',
      orderedIds: ['coauthor-volume'],
      idempotencyKey: 'coauthor-reorder',
    });
    assert.equal(reordered.changeSet.status, 'applied');
    const reorderReplay = await invoke('core.hierarchy.reorder', {
      kind: 'volume',
      orderedIds: ['coauthor-volume'],
      idempotencyKey: 'coauthor-reorder',
    });
    assert.equal(reorderReplay.replayed, true);
    assert.equal(reorderReplay.changeSet.id, reordered.changeSet.id);
    const deleted = await invoke('core.hierarchy.delete', {
      target: { kind: 'chapter', id: 'coauthor-chapter', volumeId: 'coauthor-volume' },
      idempotencyKey: 'coauthor-delete',
    });
    assert.equal(deleted.changeSet.status, 'applied');
    const readDocuments = async () => {
      const result = await client.callTool({ name: 'invoke_action', arguments: { action_id: 'core.documents', input: {} } });
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
      return result.structuredContent?.data as {
        snapshot: { projectVersion: number };
        documents: { id: string; kind: string; title: string; parentId: string | null; headRevisionId: string }[];
      };
    };
    const readBefore = await readDocuments();
    const volume = readBefore.documents.find(document => document.kind === 'volume');
    assert.ok(volume);
    const renamed = await invoke('core.hierarchy.update', {
      target: { kind: 'volume', id: 'coauthor-volume' },
      title: 'Renamed',
      projectVersion: readBefore.snapshot.projectVersion,
      idempotencyKey: 'coauthor-rename',
    });
    assert.equal(renamed.changeSet.status, 'applied');
    const renamedList = await readDocuments();
    assert.equal(renamedList.documents.find(document => document.id === volume.id)?.title, 'Renamed');
    const createNote = {
      operation: 'create',
      parentId: volume.id,
      title: 'Note',
      markdown: '原稿 😀\n',
      projectVersion: renamedList.snapshot.projectVersion,
      idempotencyKey: 'coauthor-note-create',
    };
    const noteCreated = await invoke('core.note.change', createNote);
    assert.equal(noteCreated.changeSet.status, 'applied');
    assert.equal(noteCreated.changeSet.provenance.details.clientId, FIXTURE_MCP_CLIENT_ID);
    assert.equal((await invoke('core.note.change', createNote)).changeSet.id, noteCreated.changeSet.id);
    const notes = await readDocuments();
    const note = notes.documents.find(document => document.kind === 'note');
    assert.ok(note?.headRevisionId);
    const saveInput = {
      documentId: note.id,
      baseRevisionId: note.headRevisionId,
      changes: [{ fromUtf16: 0, toUtf16: 2, insert: '改稿' }],
      idempotencyKey: 'coauthor-save',
    };
    const saved = await invoke('core.operation.save', saveInput);
    assert.equal(saved.changeSet.status, 'applied');
    assert.equal(saved.changeSet.provenance.details.clientId, FIXTURE_MCP_CLIENT_ID);
    assert.equal((await invoke('core.operation.save', saveInput)).changeSet.id, saved.changeSet.id);
    const afterSave = await readDocuments();
    const revision = afterSave.documents.find(document => document.id === note.id)?.headRevisionId;
    assert.ok(revision !== undefined && revision !== note.headRevisionId);
    const raw = await client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'core.manuscript-snapshot', input: { manuscriptId: note.id, snapshotId: revision } },
    });
    assert.notEqual(raw.isError, true, JSON.stringify(raw.structuredContent));
    assert.equal(
      (raw.structuredContent?.data as { manuscriptSnapshot: { document: { content: string } } } | undefined)?.manuscriptSnapshot.document
        .content,
      '改稿 😀\n',
    );
    const staleSave = await client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'core.operation.save', input: { ...saveInput, idempotencyKey: 'coauthor-stale-save' } },
    });
    assert.equal(staleSave.isError, true);
    const moved = await invoke('core.note.change', {
      operation: 'update',
      documentId: note.id,
      parentId: null,
      title: 'Moved',
      projectVersion: afterSave.snapshot.projectVersion,
      idempotencyKey: 'coauthor-move-note',
    });
    assert.equal(moved.changeSet.status, 'applied');
    const afterMove = await readDocuments();
    assert.equal(afterMove.documents.find(document => document.id === note.id)?.parentId, null);
    const noteDeleted = await invoke('core.note.change', {
      operation: 'delete',
      documentId: note.id,
      projectVersion: afterMove.snapshot.projectVersion,
      idempotencyKey: 'coauthor-delete-note',
    });
    assert.equal(noteDeleted.changeSet.status, 'applied');
    assert.ok(!(await readDocuments()).documents.some(document => document.id === note.id));
    const savedReceipt = await client.callTool({ name: 'get_change_set', arguments: { change_set_id: saved.changeSet.id } });
    assert.notEqual(savedReceipt.isError, true, JSON.stringify(savedReceipt.structuredContent));
    assert.equal(
      (savedReceipt.structuredContent?.data as { receipt: { changeSet: { id: string; status: string } } } | undefined)?.receipt.changeSet
        .id,
      saved.changeSet.id,
    );
    const sourceId = randomUUID();
    const targetId = randomUUID();
    const status = await client.callTool({ name: 'get_status', arguments: {} });
    assert.notEqual(status.isError, true, JSON.stringify(status.structuredContent));
    const observed = status.structuredContent?.snapshot as { projectVersion: number } | undefined;
    assert.ok(observed);
    const version = observed.projectVersion;
    const knowledge = await client.callTool({
      name: 'propose_knowledge',
      arguments: {
        project_version: version,
        idempotency_key: 'coauthor-knowledge',
        operations: [sourceId, targetId].map((id, index) => ({
          type: 'knowledge.node.save',
          command: {
            projectId: mcpProjectId,
            id,
            type: 'character',
            name: index === 0 ? 'Source' : 'Target',
            attributes: {},
            status: 'confirmed',
            expectedVersion: null,
          },
        })),
      },
    });
    assert.notEqual(knowledge.isError, true, JSON.stringify(knowledge.structuredContent));
    assert.equal((knowledge.structuredContent?.data as { changeSet: { status: string } } | undefined)?.changeSet.status, 'applied');
    const preview = await client.callTool({ name: 'preview_knowledge_merge', arguments: { source_id: sourceId, target_id: targetId } });
    assert.notEqual(preview.isError, true, JSON.stringify(preview.structuredContent));
    const plan = preview.structuredContent?.data as { previewDigest: string; projectVersion: number };
    const merged = await client.callTool({
      name: 'propose_knowledge_merge',
      arguments: {
        source_id: sourceId,
        target_id: targetId,
        project_version: plan.projectVersion,
        preview_digest: plan.previewDigest,
        idempotency_key: 'coauthor-merge',
      },
    });
    assert.notEqual(merged.isError, true, JSON.stringify(merged.structuredContent));
    assert.equal((merged.structuredContent?.data as { changeSet: { status: string } } | undefined)?.changeSet.status, 'applied');
  } finally {
    await client.close();
    await transport.close();
  }
  await fixture.createFreshOwnerSession();
  assert.equal((await post('set', { ...coauthor, coauthorProjectIds: [], revision: 5 })).status, 200);
  assert.notEqual((await projects(writer.accessToken)).status, 200);
  await assert.rejects(fixture.refreshMcpAccessToken(writer.refreshToken), /MCP OAuth refresh failed/u);
  const proposerAgain = await fixture.issueMcpAccessToken();
  assert.equal((await create(proposerAgain.accessToken, 'proposal-after-coauthor')).result.data.changeSet.status, 'proposed');
});
