import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { delegationPreset } from '@codexia/contracts';
import { factDigest, reviewBasis } from '@codexia/contracts/fact-review';
import { FIXTURE_MCP_CLIENT_ID, FIXTURE_OTHER_MCP_CLIENT_ID, startBetterAuthFixture } from './fixtures/better-auth-server.js';

test('[TEST-AUTH-003-003] owner-managed MCP permissions apply without restart and removal revokes the grant', async t => {
  const databaseUrl = process.env.CODEXIA_AUTH_TEST_DATABASE_URL;
  assert.equal(process.env.CODEXIA_AUTH_TEST_DISPOSABLE, '1');
  assert.ok(databaseUrl, 'CODEXIA_AUTH_TEST_DATABASE_URL must name an explicitly disposable PostgreSQL auth database');
  const mcpSource = (await import(new URL('../../../modules/mcp/src/index.ts', import.meta.url).href)) as {
    mcpManifest: { id: 'mcp' };
    createModule(context: unknown): Promise<unknown>;
  };
  const storySource = await import(new URL('../../../modules/story/src/index.ts', import.meta.url).href);
  const runtimeCache = await mkdtemp(join(tmpdir(), 'codexia-mcp-mode-'));
  t.after(() => rm(runtimeCache, { recursive: true, force: true }));
  const fixture = await startBetterAuthFixture({
    databaseUrl,
    usePostgresPersistence: true,
    includeMcp: true,
    apiHostname: 'codexia-mcp-fixture.test',
    appProfile: {
      runtimeOptions: {
        manifests: [mcpSource.mcpManifest as never, storySource.storyManifest as never],
        enabled: ['mcp', 'story'],
        loaders: { mcp: mcpSource.createModule as never, story: storySource.createModule as never },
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
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return (await response.json()) as {
      revision: number;
      clients: { clientId: string; delegations: import('@codexia/contracts').ProjectDelegations }[];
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
    clients: [{ clientId: FIXTURE_MCP_CLIENT_ID, delegations: { [mcpProjectId]: delegationPreset('propose') } }],
  });
  const token = await fixture.issueMcpAccessToken();
  assert.deepEqual(await projects(token.accessToken), { status: 200, ids: [mcpProjectId] });
  assert.equal(
    (await post('set', { clientId: FIXTURE_MCP_CLIENT_ID, delegations: { [mcpProjectId]: delegationPreset('propose') }, revision: 1 }))
      .status,
    200,
  );
  assert.equal((await list()).revision, 1, 'an identical delegation does not advance the existing revision');
  assert.deepEqual(
    await projects(token.accessToken),
    { status: 200, ids: [mcpProjectId] },
    'an identical delegation does not revoke its token',
  );

  const valid = { clientId: FIXTURE_MCP_CLIENT_ID, delegations: { [unassignedMcpProjectId]: delegationPreset('propose') }, revision: 1 };
  for (const [label, body, headers, status] of [
    ['MCP bearer', valid, { authorization: `Bearer ${token.accessToken}`, origin: apiOrigin }, 403],
    ['owner API bearer', valid, { authorization: `Bearer ${await fixture.issueOwnerAccessToken()}`, origin: apiOrigin }, 403],
    ['cross origin', valid, { cookie: fixture.ownerSessionCookie(), origin: 'https://attacker.example.test' }, 403],
    ['old revision', { ...valid, revision: 0 }, owner(), 412],
    ['missing project', { ...valid, delegations: { '00000000-0000-4000-8000-00000000dead': delegationPreset('propose') } }, owner(), 400],
    ['no project', { ...valid, delegations: {} }, owner(), 400],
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
  assert.notEqual((await projects(token.accessToken)).status, 200);
  const reassignedToken = await fixture.issueMcpAccessToken();
  assert.deepEqual(await projects(reassignedToken.accessToken), { status: 200, ids: [unassignedMcpProjectId] });

  assert.equal((await post('remove', { clientId: FIXTURE_MCP_CLIENT_ID, revision: 2 })).status, 200);
  assert.deepEqual((await list()).clients, []);
  assert.notEqual((await projects(token.accessToken)).status, 200, 'the removed client token is unusable');
  await assert.rejects(fixture.refreshMcpAccessToken(token.refreshToken));
  await assert.rejects(fixture.issueMcpAccessToken());

  // Permitting the client again never revives the revoked consent or tokens.
  assert.equal((await post('set', { ...valid, delegations: { [mcpProjectId]: delegationPreset('propose') }, revision: 3 })).status, 200);
  assert.notEqual((await projects(token.accessToken)).status, 200);
  await assert.rejects(fixture.refreshMcpAccessToken(token.refreshToken));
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
  const coauthor = { clientId: FIXTURE_MCP_CLIENT_ID, delegations: { [mcpProjectId]: delegationPreset('apply') }, revision: 4 };
  assert.equal(
    (
      await post('set', {
        ...coauthor,
        delegations: {
          [mcpProjectId]: { ...delegationPreset('apply'), effects: { ...delegationPreset('apply').effects, settings: 'apply' } },
        },
      })
    ).status,
    400,
  );
  const oldCode = await fixture.prepareMcpAuthorizationCode();
  await fixture.createFreshOwnerSession();
  assert.equal((await post('set', coauthor)).status, 200);
  assert.notEqual((await oldCode()).status, 200, 'a code issued before mode expansion cannot inherit the new grant');
  assert.deepEqual((await list()).clients[0]?.delegations, { [mcpProjectId]: delegationPreset('apply') });
  assert.notEqual((await projects(renewed.accessToken)).status, 200);
  await assert.rejects(fixture.refreshMcpAccessToken(renewed.refreshToken));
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
  let delegatedStoryId: string | undefined;
  const storyArgs = {
    action_id: 'story.entities.create',
    input: { type: 'character', id: 'char-coauthor-test', name: 'Coauthor Test', operationId: 'coauthor-story-test' },
  };
  try {
    await client.connect(transport);
    const batchInput = {
      kind: 'chapter',
      id: 'coauthor-chapter',
      title: 'Chapter',
      volumeId: 'coauthor-volume',
      idempotencyKey: 'coauthor-chapter',
      scenes: [
        { id: 'coauthor-first', title: 'First', manuscriptBody: '\n　｜星《ほし》😀\n' },
        { id: 'coauthor-second', title: 'Second', manuscriptBody: '2\n' },
      ],
    };
    const result = await client.callTool({ name: 'invoke_action', arguments: { action_id: 'core.hierarchy.create', input: batchInput } });
    assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    const payload = result.structuredContent?.data as { changeSet: { status: string; provenance: { details: { clientId: string } } } };
    assert.equal(payload.changeSet.status, 'applied');
    assert.equal(payload.changeSet.provenance.details.clientId, FIXTURE_MCP_CLIENT_ID);
    const chapterChange = payload.changeSet as unknown as {
      id: string;
      operations: Array<{ command: { documentId: string; parentId: string | null; markdown: string } }>;
    };
    assert.equal(chapterChange.operations.length, 3);
    const [chapter, first, second] = chapterChange.operations.map(operation => operation.command);
    assert.equal(first?.parentId, chapter?.documentId);
    assert.equal(second?.parentId, chapter?.documentId);
    const replayedBatch = await client.callTool({
      name: 'invoke_action',
      arguments: { action_id: 'core.hierarchy.create', input: batchInput },
    });
    assert.equal(
      (replayedBatch.structuredContent?.data as { changeSet: { id: string }; replayed: boolean } | undefined)?.changeSet.id,
      chapterChange.id,
    );
    const list = await client.callTool({ name: 'invoke_action', arguments: { action_id: 'core.tree', input: {} } });
    const tree = (
      list.structuredContent?.data as { tree: { volumes: { chapters: { id: string; scenes: { id: string }[] }[] }[] } } | undefined
    )?.tree;
    assert.ok(tree);
    const createdChapter = tree.volumes.flatMap(volume => volume.chapters).find(chapter => chapter.id === 'coauthor-chapter');
    assert.deepEqual(
      createdChapter?.scenes.map(scene => scene.id),
      ['coauthor-first', 'coauthor-second'],
    );
    for (const scene of batchInput.scenes) {
      const savedScene = await client.callTool({
        name: 'invoke_action',
        arguments: { action_id: 'core.scene.context', input: { sceneId: scene.id } },
      });
      assert.equal(
        (savedScene.structuredContent?.data as { document: { content: string } } | undefined)?.document.content,
        scene.manuscriptBody,
      );
    }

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
    const createStory = () => client.callTool({ name: 'invoke_action', arguments: storyArgs });
    const registered = (result: Awaited<ReturnType<typeof createStory>>) =>
      (result.structuredContent?.changeSets as { id: string }[] | undefined)?.[0]?.id;
    const readChangeSet = async (changeSetId: string) => {
      const result = await client.callTool({ name: 'get_change_set', arguments: { change_set_id: changeSetId } });
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
      return result.structuredContent?.data as {
        changeSet: { status: string; provenance: { details: { clientId?: string; mode?: string } } };
        receipt?: unknown;
      };
    };
    const story = await createStory();
    assert.notEqual(story.isError, true, JSON.stringify(story.structuredContent));
    delegatedStoryId = registered(story);
    assert.ok(delegatedStoryId, JSON.stringify(story.structuredContent));
    const storyStatus = await readChangeSet(delegatedStoryId);
    assert.equal(storyStatus.changeSet.status, 'applied');
    assert.equal(storyStatus.changeSet.provenance.details.clientId, FIXTURE_MCP_CLIENT_ID);
    assert.ok(storyStatus.receipt);
    const storyReplay = await createStory();
    assert.notEqual(storyReplay.isError, true, JSON.stringify(storyReplay.structuredContent));
    const seriesArgs = {
      action_id: 'story.series.create',
      input: {
        name: 'Not directly applied',
        bibleProjectId: mcpProjectId,
        operationId: 'coauthor-settings-test',
        baseRevision: 'missing',
      },
    };
    const series = await client.callTool({ name: 'invoke_action', arguments: seriesArgs });
    assert.notEqual(series.isError, true, JSON.stringify(series.structuredContent));
    const seriesId = registered(series);
    assert.ok(seriesId, JSON.stringify(series.structuredContent));
    const seriesStatus = await readChangeSet(seriesId);
    assert.equal(seriesStatus.changeSet.status, 'proposed');
    assert.equal(seriesStatus.changeSet.provenance.details.mode, undefined);
    const seriesReplay = await client.callTool({ name: 'invoke_action', arguments: seriesArgs });
    assert.notEqual(seriesReplay.isError, true, JSON.stringify(seriesReplay.structuredContent));
    assert.equal(registered(seriesReplay), seriesId);
    // A source NarrativeChangeSet stays addressable by its own ID after it becomes one Native ChangeSet.
    const narrative = {
      schemaVersion: 1,
      id: 'coauthor-narrative',
      projectId: mcpProjectId,
      goal: 'Add a character',
      status: 'proposed',
      assessment: { confidence: 1, risk: 'low' },
      operations: [
        {
          id: 'add',
          kind: 'entity.create',
          precondition: { kind: 'absent' },
          target: { entityType: 'character', entityId: 'char-narrative' },
          values: { name: 'Narrative' },
          evidenceIds: ['source'],
          assessment: { confidence: 1, risk: 'low' },
        },
      ],
      evidence: [{ id: 'source', sourceKind: 'entity', sourceId: 'char-coauthor-test', revision: 'observed' }],
      diagnostics: { before: null, after: null },
    };
    const submitted = await client.callTool({ name: 'submit_change_set', arguments: { change_set: narrative } });
    assert.notEqual(submitted.isError, true, JSON.stringify(submitted.structuredContent));
    assert.equal(submitted.structuredContent?.status, 'applied');
    const bySourceId = await client.callTool({ name: 'get_change_set', arguments: { change_set_id: narrative.id } });
    assert.deepEqual(bySourceId.structuredContent, submitted.structuredContent);
    const reviews = await client.callTool({ name: 'list_change_sets', arguments: {} });
    assert.ok(
      (reviews.structuredContent as { change_sets: { change_set_id: string; kind: string; status: string }[] }).change_sets.some(
        item => item.change_set_id === narrative.id && item.kind === 'narrative' && item.status === 'applied',
      ),
      JSON.stringify(reviews.structuredContent),
    );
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
    const reviewNote = await invoke('core.note.change', {
      ...createNote,
      markdown: '根拠 😀\n',
      projectVersion: (await readDocuments()).snapshot.projectVersion,
      idempotencyKey: 'coauthor-review-note',
    });
    assert.equal(reviewNote.changeSet.status, 'applied');
    const reviewSnapshot = await readDocuments();
    const passage = reviewSnapshot.documents.find(document => document.kind === 'note');
    assert.ok(passage?.headRevisionId);
    const evidenceId = randomUUID();
    const assertionId = randomUUID();
    const nodeId = randomUUID();
    const proposition = { kind: 'knowledge-statement/v1', nodeId, statement: '根拠', fieldName: '性格', fieldValue: '事実' };
    const quoteSha256 = createHash('sha256').update('根拠').digest('hex');
    const basis = reviewBasis(await factDigest(proposition), 'supports', { documentId: passage.id, quoteSha256 });
    const command = { projectId: mcpProjectId, assertionId, reviews: [{ evidenceId, basis, decision: 'checked' }], expectedVersion: null };
    const reviewArgs = {
      project_version: reviewSnapshot.snapshot.projectVersion,
      idempotency_key: 'coauthor-fact-review',
      operations: [
        {
          type: 'knowledge.node.save',
          command: {
            projectId: mcpProjectId,
            id: nodeId,
            type: 'character',
            name: '根拠',
            attributes: {},
            status: 'confirmed',
            expectedVersion: null,
          },
        },
        {
          type: 'evidence.anchor.save',
          command: {
            projectId: mcpProjectId,
            id: evidenceId,
            documentId: passage.id,
            revisionId: passage.headRevisionId,
            fromUtf16: 0,
            toUtf16: 2,
            quoteSha256,
            status: 'confirmed',
            expectedVersion: null,
          },
        },
        {
          type: 'evidence.assertion.save',
          command: {
            projectId: mcpProjectId,
            id: assertionId,
            proposition,
            modality: 'fact',
            perspective: 'narrator',
            narrativeTime: {},
            confidence: null,
            status: 'confirmed',
            expectedVersion: null,
          },
        },
        { type: 'evidence.assertion.link', command: { projectId: mcpProjectId, assertionId, evidenceId, role: 'supports' } },
        { type: 'evidence.fact-review.save', command },
      ],
    };
    const submitReview = (args: typeof reviewArgs) => client.callTool({ name: 'propose_knowledge', arguments: args });
    const ungrounded = await submitReview({
      ...reviewArgs,
      idempotency_key: 'coauthor-fact-review-ungrounded',
      operations: reviewArgs.operations.filter(operation => ['knowledge.node.save', 'evidence.assertion.save'].includes(operation.type)),
    });
    assert.equal(ungrounded.isError, true);
    // A failed confirmation rolls back the new node as well; reuse the same IDs in the grounded batch.
    const reviewed = await submitReview(reviewArgs);
    assert.notEqual(reviewed.isError, true, JSON.stringify(reviewed.structuredContent));
    const reviewChange = reviewed.structuredContent?.data as { changeSet: { id: string; status: string } };
    assert.equal(reviewChange.changeSet.status, 'applied');
    const replayReview = await submitReview(reviewArgs);
    assert.notEqual(replayReview.isError, true, JSON.stringify(replayReview.structuredContent));
    assert.equal((replayReview.structuredContent?.data as typeof reviewChange | undefined)?.changeSet.id, reviewChange.changeSet.id);
    const readReview = () =>
      client.callTool({ name: 'invoke_action', arguments: { action_id: 'core.evidence.assertion.reviews', input: { assertionId } } });
    const history = await readReview();
    assert.notEqual(history.isError, true, JSON.stringify(history.structuredContent));
    const reviewData = history.structuredContent?.data as { reviews: unknown[]; choices: unknown[]; version: number };
    assert.deepEqual(reviewData.reviews, command.reviews);
    assert.deepEqual(reviewData.choices, [{ evidenceId, role: 'supports', basis }]);
    const failed = await submitReview({
      project_version: (await readDocuments()).snapshot.projectVersion,
      idempotency_key: 'coauthor-fact-review-stale',
      operations: [
        {
          type: 'evidence.fact-review.save',
          command: {
            ...command,
            reviews: [{ evidenceId, basis: 'stale', decision: 'revise' }],
            expectedVersion: reviewData.version,
          } as never,
        },
      ],
    });
    assert.equal(failed.isError, true);
    assert.deepEqual((await readReview()).structuredContent?.data, history.structuredContent?.data);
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
  assert.equal((await post('set', { ...coauthor, delegations: { [mcpProjectId]: delegationPreset('propose') }, revision: 5 })).status, 200);
  assert.notEqual((await projects(writer.accessToken)).status, 200);
  await assert.rejects(fixture.refreshMcpAccessToken(writer.refreshToken));
  const proposerAgain = await fixture.issueMcpAccessToken();
  assert.equal((await create(proposerAgain.accessToken, 'proposal-after-coauthor')).result.data.changeSet.status, 'proposed');
  const downgradedTransport = new sdk.StreamableHTTPClientTransport(new URL('/mcp', apiOrigin), {
    authProvider: { token: async () => proposerAgain.accessToken },
  });
  const downgraded = new sdk.Client({ name: 'downgraded-fixture', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  try {
    await downgraded.connect(downgradedTransport);
    // A resend after the downgrade answers with the registered ChangeSet: nothing is registered or applied again.
    const replayed = await downgraded.callTool({ name: 'invoke_action', arguments: storyArgs });
    assert.notEqual(replayed.isError, true, JSON.stringify(replayed.structuredContent));
    assert.deepEqual(
      (replayed.structuredContent?.changeSets as { id: string }[] | undefined)?.map(reference => reference.id),
      [delegatedStoryId],
    );
    assert.equal((replayed.structuredContent?.data as { replayed: boolean } | undefined)?.replayed, true);
  } finally {
    await downgraded.close();
    await downgradedTransport.close();
  }
  assert.ok(delegatedStoryId);
  await fixture.createFreshOwnerSession();
  assert.equal(
    (
      await post('set', {
        clientId: FIXTURE_OTHER_MCP_CLIENT_ID,
        delegations: { [mcpProjectId]: delegationPreset('propose') },
        revision: 6,
      })
    ).status,
    200,
  );
  const other = await fixture.issueMcpAccessToken(FIXTURE_OTHER_MCP_CLIENT_ID, 'mcp:read offline_access');
  const selfRead = await fixture.issueMcpAccessToken(FIXTURE_MCP_CLIENT_ID, 'mcp:read offline_access');
  for (const [token, self] of [
    [selfRead, true],
    [other, false],
  ] as const) {
    const readerTransport = new sdk.StreamableHTTPClientTransport(new URL('/mcp', apiOrigin), {
      authProvider: { token: async () => token.accessToken },
    });
    const reader = new sdk.Client({ name: 'audit-reader', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    try {
      await reader.connect(readerTransport);
      for (const changeSetId of [delegatedStoryId, change.id]) {
        const native = await reader.callTool({ name: 'get_change_set', arguments: { change_set_id: changeSetId } });
        const nativeData = native.structuredContent?.data as {
          changeSet: { status: string; provenance: { details: { clientId?: string } } };
          receipt?: unknown;
        };
        assert.equal(nativeData.changeSet.status, 'applied');
        assert.equal(Boolean(nativeData.receipt), self);
        assert.equal(nativeData.changeSet.provenance.details.clientId, self ? FIXTURE_MCP_CLIENT_ID : undefined);
        const genericNative = await reader.callTool({
          name: 'invoke_action',
          arguments: { action_id: 'core.changeset.get', input: { changeSetId } },
        });
        assert.deepEqual(genericNative.structuredContent?.data, native.structuredContent?.data);
      }
    } finally {
      await reader.close();
      await readerTransport.close();
    }
  }
  // The root endpoint serves several assigned projects without mutable session selection.
  await fixture.createFreshOwnerSession();
  const firstGrant = delegationPreset('apply');
  firstGrant.effects.manuscript = 'propose';
  const secondGrant = { ...delegationPreset('read'), compute: false };
  assert.equal(
    (
      await post('set', {
        clientId: FIXTURE_MCP_CLIENT_ID,
        delegations: { [mcpProjectId]: firstGrant, [unassignedMcpProjectId]: secondGrant },
        revision: 7,
      })
    ).status,
    200,
  );
  let multiCredential = await fixture.issueMcpAccessToken();
  const multiTransport = new sdk.StreamableHTTPClientTransport(new URL('/mcp', apiOrigin), {
    authProvider: { token: async () => multiCredential.accessToken },
  });
  const multi = new sdk.Client({ name: 'multi-project-fixture', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  try {
    await multi.connect(multiTransport);
    const listed = await multi.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(listed.isError, undefined);
    const data = listed.structuredContent?.data as { projects: Array<{ id: string; delegation: unknown }> };
    assert.deepEqual(Object.fromEntries(data.projects.map(project => [project.id, project.delegation])), {
      [mcpProjectId]: firstGrant,
      [unassignedMcpProjectId]: secondGrant,
    });
    const unselected = await multi.callTool({ name: 'get_status', arguments: {} });
    assert.equal((unselected.structuredContent?.error as { code: string } | undefined)?.code, 'MCP_PROJECT_REQUIRED');
    const [a, b] = await Promise.all([
      multi.callTool({ name: 'get_status', arguments: { project_id: mcpProjectId } }),
      multi.callTool({ name: 'invoke_action', arguments: { project_id: unassignedMcpProjectId, action_id: 'core.status' } }),
    ]);
    for (const [result, expected] of [
      [a, mcpProjectId],
      [b, unassignedMcpProjectId],
    ] as const) {
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
      assert.equal((result.structuredContent?.snapshot as { projectId: string } | undefined)?.projectId, expected);
    }
    const invokeCreate = (project_id: string, id: string) =>
      multi.callTool({
        name: 'invoke_action',
        arguments: { project_id, action_id: 'core.hierarchy.create', input: { kind: 'volume', id, title: id, idempotencyKey: id } },
      });
    const [applied, denied] = await Promise.all([
      invokeCreate(mcpProjectId, 'multi-project-apply'),
      invokeCreate(unassignedMcpProjectId, 'multi-project-deny'),
    ]);
    assert.equal((applied.structuredContent?.data as { changeSet: { status: string } } | undefined)?.changeSet.status, 'applied');
    assert.equal(denied.isError, true);

    const draftInput = {
      kind: 'chapter',
      volumeId: 'multi-project-apply',
      id: 'mixed-draft',
      title: 'Mixed',
      scenes: [
        { id: 'mixed-scene', title: 'Mixed scene', manuscriptBody: '初稿\n' },
        { id: 'mixed-scene-two', title: 'Mixed second', manuscriptBody: '第二稿\n' },
      ],
      idempotencyKey: 'mixed-draft',
    };
    const requestDraft = (project_id: string) =>
      multi.callTool({
        name: 'invoke_action',
        arguments: { project_id, action_id: 'core.hierarchy.create', input: draftInput },
      });
    const proposal = await requestDraft(mcpProjectId);
    assert.notEqual(proposal.isError, true, JSON.stringify(proposal.structuredContent));
    const draft = (proposal.structuredContent?.data as { changeSet: { status: string; id: string; version: number } } | undefined)
      ?.changeSet;
    assert.ok(draft);
    assert.equal(draft.status, 'proposed', 'structure apply and manuscript propose must leave the entire batch proposed');
    const readDraft = () =>
      multi.callTool({
        name: 'invoke_action',
        arguments: {
          project_id: mcpProjectId,
          action_id: 'core.scene.context',
          input: { sceneId: 'mixed-scene' },
        },
      });
    assert.equal((await readDraft()).isError, true);
    assert.equal((await requestDraft(unassignedMcpProjectId)).isError, true);
    const draftPath = `${apiOrigin}/api/v1/persistence/projects/${mcpProjectId}/changesets/${draft.id}`;
    const transition = async (action: string, expectedVersion: number) => {
      const response = await fetch(`${draftPath}/${action}`, {
        method: 'POST',
        headers: { ...owner(), 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as { changeSet: { id: string; version: number; status: string } };
    };
    const approvedDraft = await transition('approve', draft.version);
    await transition('apply', approvedDraft.changeSet.version);
    assert.equal(
      ((await readDraft()).structuredContent?.data as { document: { content: string } } | undefined)?.document.content,
      '初稿\n',
    );

    await fixture.createFreshOwnerSession();
    firstGrant.effects.manuscript = 'deny';
    assert.equal(
      (
        await post('set', {
          clientId: FIXTURE_MCP_CLIENT_ID,
          delegations: { [mcpProjectId]: firstGrant, [unassignedMcpProjectId]: secondGrant },
          revision: (await list()).revision,
        })
      ).status,
      200,
    );
    multiCredential = await fixture.issueMcpAccessToken();
    const forbidden = await multi.callTool({
      name: 'invoke_action',
      arguments: {
        project_id: mcpProjectId,
        action_id: 'core.hierarchy.create',
        input: {
          ...draftInput,
          id: 'denied-chapter',
          idempotencyKey: 'denied-chapter',
          scenes: [{ id: 'denied-draft', title: 'Denied', manuscriptBody: 'not writable' }],
        },
      },
    });
    assert.equal(forbidden.isError, true);
    const absent = await multi.callTool({
      name: 'invoke_action',
      arguments: { project_id: mcpProjectId, action_id: 'core.scene.context', input: { sceneId: 'denied-draft' } },
    });
    assert.equal(absent.isError, true);
  } finally {
    await multi.close();
    await multiTransport.close();
  }
});
