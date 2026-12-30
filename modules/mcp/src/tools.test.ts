import assert from 'node:assert/strict';
import test from 'node:test';
import { type ActionDescriptor, type ActionResult, MODULE_SEARCH_QUERY_MAX_LENGTH, type SnapshotId } from '@codexia/contracts';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { z } from 'zod/v4';
import type { McpActionClient } from './api-client.js';
import { registerMcpTools } from './tools.js';

function sdkContext(signal = new AbortController().signal): ServerContext {
  return { mcpReq: { signal } } as ServerContext;
}

const snapshot: SnapshotId = { projectId: 'project-one', projectVersion: 7 };
type RegisteredTool = {
  schema: z.ZodObject<Record<string, z.ZodType>>;
  handler(args: Record<string, unknown>, ctx: ServerContext): Promise<unknown>;
};

function registered(tools: ReadonlyMap<string, RegisteredTool>, name: string): RegisteredTool {
  const tool = tools.get(name);
  assert.ok(tool, `missing MCP tool ${name}`);
  return tool;
}

function setup(actions: ActionDescriptor[], respond: (id: string, input: unknown) => ActionResult) {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    registerTool(name: string, config: { inputSchema: RegisteredTool['schema'] }, handler: RegisteredTool['handler']) {
      assert(!tools.has(name), `duplicate tool registration: ${name}`);
      tools.set(name, { schema: config.inputSchema, handler });
    },
  } as unknown as McpServer;
  const calls: Array<{ id: string; input: unknown }> = [];
  const signals: Array<AbortSignal | undefined> = [];
  let catalogReads = 0;
  const client: McpActionClient = {
    projectId: 'project-one',
    async listActions() {
      catalogReads += 1;
      return actions;
    },
    async describeActionInput(id) {
      return id === 'story.tags.list' ? undefined : { type: 'object', title: id };
    },
    async invoke(id, input, signal) {
      calls.push({ id, input });
      signals.push(signal);
      return respond(id, input);
    },
  };
  registerMcpTools(server, client);
  return { tools, calls, signals, catalogReads: () => catalogReads };
}

const descriptor = (id: string, module: ActionDescriptor['module'], effect: ActionDescriptor['effect'] = 'compute'): ActionDescriptor => ({
  id,
  module,
  effect,
});

test('guarded tool callback propagates the SDK request signal through the shared action client', async () => {
  const { tools, signals } = setup([descriptor('search.query', 'search', 'read')], () => ({ ok: true, snapshot, data: {} }));
  const signal = new AbortController().signal;
  const tool = tools.get('search_lexical');
  assert.ok(tool);
  await tool.handler({ query: 'river' }, sdkContext(signal));
  assert.equal(signals[0], signal);
});

test('MCP read results honor the UTF-8 JSON limit for generic and named tools', async () => {
  const data = { results: [{ excerpt: '街'.repeat(3 * 1024 * 1024) }] };
  const { tools, calls } = setup(
    [descriptor('search.query', 'search', 'read'), descriptor('story.context.package', 'story', 'read')],
    () => ({ ok: true, snapshot, data }),
  );
  const extra = sdkContext();
  const generic = await registered(tools, 'invoke_action').handler({ action_id: 'search.query', input: { query: '街' } }, extra);
  const named = await registered(tools, 'search_lexical').handler({ query: '街' }, extra);
  const story = await registered(tools, 'get_context_package').handler({ scene_id: 'scene-1', scope: 'reader' }, extra);
  for (const result of [generic, named, story]) {
    const failure = result as {
      isError: boolean;
      structuredContent: { error: { code: string } };
      content: { type: string; text: string }[];
    };
    assert.equal(failure.isError, true);
    assert.equal(failure.structuredContent.error.code, 'RESULT_TOO_LARGE');
    assert.equal(failure.content.length, 1);
    assert.deepEqual([failure.content[0]?.type, JSON.parse(failure.content[0]?.text ?? '').code], ['text', 'RESULT_TOO_LARGE']);
  }
  assert.equal(calls.length, 3);
});

test('oversized MCP proposal results retain durable proposal identities', async () => {
  const actionId = 'story.scenario.save';
  const proposalId = 'retained-proposal';
  const { tools, calls } = setup([descriptor(actionId, 'story', 'propose')], () => ({
    ok: true,
    snapshot,
    data: { preview: '街'.repeat(3 * 1024 * 1024) },
    proposals: [{ id: proposalId, snapshot, operations: [], source: 'mcp' }],
  }));
  const result = await registered(tools, 'invoke_action').handler({ action_id: actionId, input: {} }, sdkContext());
  const failure = result as {
    isError: boolean;
    structuredContent: { error: { code: string; details: unknown } };
    content: { type: string; text: string }[];
  };
  assert.equal(failure.isError, true);
  const expected = { code: 'RESULT_TOO_LARGE', details: { proposalIds: [proposalId] } };
  const { code, details } = failure.structuredContent.error;
  assert.deepEqual({ code, details }, expected);
  assert.equal(failure.content.length, 1);
  assert.equal(failure.content[0]?.type, 'text');
  const textError = JSON.parse(failure.content[0]?.text ?? '') as typeof expected;
  assert.deepEqual({ code: textError.code, details: textError.details }, expected);
  assert.equal(calls.length, 1);
});

test('search_lexical works without Semantic and delegates bounded non-semantic search', async () => {
  const { tools, calls } = setup([descriptor('search.query', 'search')], () => ({
    ok: true,
    snapshot,
    data: { results: [], semanticResults: [], warnings: [] },
  }));
  const tool = registered(tools, 'search_lexical');
  const longestQuery = '𠮷'.repeat(MODULE_SEARCH_QUERY_MAX_LENGTH);
  assert.equal(tool.schema.safeParse({ query: longestQuery }).success, true);
  assert.equal(tool.schema.safeParse({ query: `${longestQuery}𠮷` }).success, false);
  const result = await tool.handler({ query: 'river', mode: 'prefix', limit: 4 }, sdkContext());
  assert.deepEqual(calls, [{ id: 'search.query', input: { query: 'river', limit: 4, mode: 'prefix', includeSemantic: false } }]);
  assert.deepEqual((result as { structuredContent: { data: unknown } }).structuredContent.data, {
    results: [],
    semanticResults: [],
    warnings: [],
  });
});

test('search_lexical requests semantic enrichment only when opted in and preserves Search unavailability', async () => {
  const enabled = setup([descriptor('search.query', 'search')], () => ({
    ok: true,
    snapshot,
    data: { results: [{ path: 'story/a.md' }], semanticResults: [], warnings: ['semantic_unavailable:MODULE_UNAVAILABLE'] },
  }));
  const result = await registered(enabled.tools, 'search_lexical').handler({ query: 'river', include_semantic: true }, sdkContext());
  assert.deepEqual(enabled.calls[0], { id: 'search.query', input: { query: 'river', includeSemantic: true } });
  assert.deepEqual((result as { structuredContent: { data: { warnings: string[] } } }).structuredContent.data.warnings, [
    'semantic_unavailable:MODULE_UNAVAILABLE',
  ]);

  const disabled = setup([], () => {
    throw new Error('unavailable Search must not be invoked');
  });
  const failure = await registered(disabled.tools, 'search_lexical').handler({ query: 'river' }, sdkContext());
  assert.equal((failure as { isError: boolean }).isError, true);
  assert.equal((failure as { structuredContent: { error: { code: string } } }).structuredContent.error.code, 'MODULE_UNAVAILABLE');
  assert.deepEqual(disabled.calls, []);
  assert.equal(disabled.catalogReads(), 1);
});

test('Story Context preserves producer output and bounds its budget', async () => {
  const payload = { parts: [{ kind: 'excerpt', value: 'text' }], omitted: 3, budgetUnit: 'characters', producerExtension: { revision: 2 } };
  const { tools, calls } = setup([descriptor('story.context.package', 'story', 'read')], () => ({ ok: true, snapshot, data: payload }));
  const sceneSchema = registered(tools, 'get_scene_context').schema;
  assert.equal(sceneSchema.safeParse({ scene_id: ' ' }).success, false);
  const writingSchema = registered(tools, 'get_writing_context').schema;
  assert.equal(writingSchema.safeParse({ scene_id: ' ' }).success, false);
  const contextSchema = registered(tools, 'get_context_package').schema;
  assert.equal(contextSchema.safeParse({ scene_id: 'scene-1', scope: 'reader', budget: 127 }).success, false);
  const context = await registered(tools, 'get_context_package').handler({ scene_id: 'scene-1', scope: 'reader' }, sdkContext());
  assert.deepEqual(calls[0], { id: 'story.context.package', input: { sceneId: 'scene-1', scope: 'reader' } });
  assert.deepEqual((context as { structuredContent: { data: unknown } }).structuredContent.data, payload);
});

test('Scenario adapters map source fingerprints and keep saves and adoption as proposal actions', async () => {
  const { tools, calls } = setup(
    [
      descriptor('story.scenario.compare', 'story', 'read'),
      descriptor('story.scenario.save', 'story', 'propose'),
      descriptor('story.scenario.adopt', 'story', 'propose'),
    ],
    id => ({ ok: true, snapshot, data: { id } }),
  );
  const fingerprint = 'a'.repeat(64);
  const alternatives = [
    { label: 'A', events: [{ kind: 'location', subject: 'char-1', object: 'loc-1' }] },
    { label: 'B', events: [] },
  ];
  const schema = registered(tools, 'compare_scenarios').schema;
  assert.equal(schema.safeParse({ scene_id: 'scene-1', alternatives: [alternatives[0], alternatives[1], alternatives[0]] }).success, false);
  assert.equal(
    schema.safeParse({
      scene_id: 'scene-1',
      alternatives: [
        { label: 'A', events: [{ kind: 'location', subject: 'char-1', object: 'loc-1', confidence: 'invalid' }] },
        alternatives[1],
      ],
    }).success,
    false,
  );
  assert.equal(
    schema.safeParse({
      scene_id: 'scene-1',
      alternatives: [
        { label: 'A', events: [{ kind: 'location', subject: 'char-1', object: 'loc-1', payload: { text: 'x'.repeat(1_048_576) } }] },
        alternatives[1],
      ],
    }).success,
    false,
  );
  const saveSchema = registered(tools, 'save_scenario').schema;
  assert.equal(saveSchema.safeParse({ scene_id: 'scene-1', label: 'Fork', source_fingerprint: 'stale', alternatives }).success, false);
  assert.equal(calls.length, 0, 'invalid input schema must be rejected before the action handler runs');
  await registered(tools, 'save_scenario').handler(
    { scene_id: 'scene-1', label: 'Fork', source_fingerprint: fingerprint, alternatives, operation_id: 'op-1' },
    sdkContext(),
  );
  await registered(tools, 'adopt_scenario').handler(
    { id: 'scenario-1', alternative_index: 1, source_fingerprint: fingerprint },
    sdkContext(),
  );
  assert.deepEqual(calls, [
    {
      id: 'story.scenario.save',
      input: { sceneId: 'scene-1', label: 'Fork', sourceFingerprint: fingerprint, alternatives, operationId: 'op-1' },
    },
    { id: 'story.scenario.adopt', input: { id: 'scenario-1', alternativeIndex: 1, sourceFingerprint: fingerprint } },
  ]);
});

test('native Knowledge and Evidence tools expose typed names and delegate exact camelCase Action inputs', async () => {
  const ids = [
    'core.knowledge.nodes.list',
    'core.knowledge.node.get',
    'core.evidence.anchor.get',
    'core.evidence.document.list',
    'core.evidence.node.list',
    'core.evidence.assertion.get',
    'core.evidence.assertion.list',
    'core.knowledge.propose',
    'core.knowledge.merge.preview',
    'core.knowledge.merge.propose',
  ];
  const { tools, calls } = setup(
    ids.map(id => descriptor(id, 'core', id.endsWith('.propose') ? 'propose' : 'read')),
    (id, input) => ({ ok: true, snapshot, data: { id, input } }),
  );
  for (const name of [
    'list_knowledge_nodes',
    'get_knowledge_node',
    'get_evidence',
    'list_document_evidence',
    'list_node_evidence',
    'get_assertion',
    'list_assertion_evidence',
    'propose_knowledge',
    'preview_knowledge_merge',
    'propose_knowledge_merge',
  ])
    assert(tools.has(name), `missing MCP tool ${name}`);

  await registered(tools, 'list_knowledge_nodes').handler(
    { project_version: 7, limit: 10, query: 'alias', type: 'person', status: 'confirmed', cursor: 'opaque' },
    sdkContext(),
  );
  await registered(tools, 'get_knowledge_node').handler(
    { project_id: 'project-one', node_id: '22222222-2222-4222-8222-222222222222', project_version: 7, related_limit: 12 },
    sdkContext(),
  );
  await registered(tools, 'list_document_evidence').handler(
    { document_id: '33333333-3333-4333-8333-333333333333', revision_id: '44444444-4444-4444-8444-444444444444', limit: 8 },
    sdkContext(),
  );
  assert.deepEqual(calls, [
    {
      id: 'core.knowledge.nodes.list',
      input: { projectVersion: 7, limit: 10, query: 'alias', type: 'person', status: 'confirmed', cursor: 'opaque' },
    },
    { id: 'core.knowledge.node.get', input: { nodeId: '22222222-2222-4222-8222-222222222222', projectVersion: 7, relatedLimit: 12 } },
    {
      id: 'core.evidence.document.list',
      input: { documentId: '33333333-3333-4333-8333-333333333333', revisionId: '44444444-4444-4444-8444-444444444444', limit: 8 },
    },
  ]);
});

test('[TEST-MCPV-001-001] native MCP schemas bound UUID reads and accept only the seven ordinary native ChangeSet operations', async () => {
  const { tools, calls } = setup([descriptor('core.knowledge.propose', 'core', 'propose')], () => ({ ok: true, snapshot, data: {} }));
  const node = '22222222-2222-4222-8222-222222222222';
  const readSchema = registered(tools, 'get_knowledge_node').schema;
  assert.equal(readSchema.safeParse({ node_id: 'not-a-uuid' }).success, false);
  assert.equal(readSchema.safeParse({ node_id: node, related_limit: 1001 }).success, false);
  const proposalSchema = registered(tools, 'propose_knowledge').schema;
  const ordinary = {
    type: 'knowledge.node.save',
    command: {
      projectId: '66666666-6666-4666-8666-666666666666',
      id: node,
      type: 'person',
      name: 'Uma',
      attributes: {},
      status: 'proposed',
      expectedVersion: null,
    },
  };
  assert.equal(proposalSchema.safeParse({ project_version: 7, idempotency_key: 'once', operations: [ordinary] }).success, true);
  const mention = {
    type: 'evidence.mention.save',
    command: {
      projectId: ordinary.command.projectId,
      evidenceId: node,
      nodeId: node,
      status: 'proposed',
      source: 'manual',
      confidence: null,
      extractorVersion: null,
    },
  };
  const accepts = (operation: unknown) =>
    proposalSchema.safeParse({ project_version: 7, idempotency_key: 'once', operations: [operation] }).success;
  for (const [value, valid] of [
    ['', false],
    [' \t\n', false],
    ['𠮷'.repeat(512), true],
    ['𠮷'.repeat(513), false],
  ] as const) {
    assert.equal(accepts({ ...ordinary, command: { ...ordinary.command, name: value } }), valid);
    assert.equal(accepts({ ...mention, command: { ...mention.command, extractorVersion: value } }), valid);
  }
  assert.equal(accepts(mention), true);
  assert.equal(
    proposalSchema.safeParse({ project_version: 7, idempotency_key: 'once', operations: [{ type: 'knowledge.merge', command: {} }] })
      .success,
    false,
  );
  assert.equal(
    proposalSchema.safeParse({ project_version: 7, idempotency_key: 'once', operations: [ordinary, { ...ordinary, type: 'unknown' }] })
      .success,
    false,
  );
  assert.equal(
    proposalSchema.safeParse({ project_version: 7, idempotency_key: 'once', operations: Array.from({ length: 51 }, () => ordinary) })
      .success,
    false,
  );
  const oversized = { ...ordinary, command: { ...ordinary.command, attributes: { note: 'x'.repeat(65_000) } } };
  assert.equal(proposalSchema.safeParse({ project_version: 7, idempotency_key: 'once', operations: [oversized] }).success, false);
  // Each object is within its own bound; only the ChangeSet total exceeds 256,000 bytes.
  const large = { ...ordinary, command: { ...ordinary.command, attributes: { note: 'x'.repeat(60_000) } } };
  const total = (count: number) =>
    proposalSchema.safeParse({ project_version: 7, idempotency_key: 'once', operations: Array.from({ length: count }, () => large) });
  assert.equal(total(4).success, true);
  assert.equal(total(5).success, false);
  const anchor = {
    type: 'evidence.anchor.save',
    command: {
      projectId: '66666666-6666-4666-8666-666666666666',
      id: node,
      documentId: node,
      revisionId: node,
      fromUtf16: 8,
      toUtf16: 4,
      quoteSha256: 'a'.repeat(64),
      status: 'proposed',
      expectedVersion: null,
    },
  };
  assert.equal(proposalSchema.safeParse({ project_version: 7, idempotency_key: 'once', operations: [anchor] }).success, false);
  const accepted = await registered(tools, 'propose_knowledge').handler(
    { project_version: 7, idempotency_key: 'once', operations: [ordinary] },
    sdkContext(),
  );
  assert.deepEqual(calls, [{ id: 'core.knowledge.propose', input: { projectVersion: 7, idempotencyKey: 'once', operations: [ordinary] } }]);
  assert.equal((accepted as { isError?: boolean }).isError, undefined);
});

test('native merge tools require an observed digest and delegate read and proposal Actions only', async () => {
  const { tools, calls } = setup(
    [descriptor('core.knowledge.merge.preview', 'core', 'read'), descriptor('core.knowledge.merge.propose', 'core', 'propose')],
    id => ({ ok: true, snapshot, data: { id } }),
  );
  const source = '22222222-2222-4222-8222-222222222222';
  const target = '33333333-3333-4333-8333-333333333333';
  await registered(tools, 'preview_knowledge_merge').handler({ source_id: source, target_id: target, project_version: 7 }, sdkContext());
  const proposalSchema = registered(tools, 'propose_knowledge_merge').schema;
  assert.equal(
    proposalSchema.safeParse({ source_id: source, target_id: target, project_version: 7, idempotency_key: 'merge', preview_digest: 'bad' })
      .success,
    false,
  );
  const digest = 'a'.repeat(64);
  await registered(tools, 'propose_knowledge_merge').handler(
    { source_id: source, target_id: target, project_version: 7, idempotency_key: 'merge', preview_digest: digest },
    sdkContext(),
  );
  assert.deepEqual(calls, [
    { id: 'core.knowledge.merge.preview', input: { sourceId: source, targetId: target, projectVersion: 7 } },
    {
      id: 'core.knowledge.merge.propose',
      input: { sourceId: source, targetId: target, projectVersion: 7, idempotencyKey: 'merge', previewDigest: digest },
    },
  ]);
});

test('list_change_sets uses a single bounded review Action and forwards typed references', async () => {
  const knowledgeId = '55555555-5555-4555-8555-555555555555';
  const cursor = {
    projectId: 'p',
    subject: 'subject',
    privateVisible: false,
    after: { kind: 'core-proposal', id: 'entity', createdAt: '2026-01-01T00:00:00.000000Z' },
  };
  const first = { current: true, change_sets: [{ change_set_id: 'entity', reference_kind: 'core-proposal' }], next_cursor: cursor };
  const second = { current: true, change_sets: [{ change_set_id: knowledgeId, reference_kind: 'native-change-set' }] };
  const { tools, calls } = setup([], (id, input): ActionResult => {
    if (id === 'core.reviews.list') return { ok: true, snapshot, data: (input as { cursor?: unknown }).cursor ? second : first };
    if (id === 'core.reviews.get')
      return { ok: true, snapshot, data: { reference_kind: 'native-change-set', changeSet: { id: knowledgeId } } };
    return { ok: false, snapshot, error: { code: 'NOT_FOUND', message: 'Unknown Action', retryable: false } };
  });
  const list = async (value: Record<string, unknown>) =>
    ((await registered(tools, 'list_change_sets').handler(value, sdkContext())) as { structuredContent: unknown }).structuredContent;
  assert.deepEqual(await list({ limit: 1 }), first);
  assert.deepEqual(await list({ limit: 1, cursor }), second);
  assert.deepEqual(
    calls.map(call => call.id),
    ['core.reviews.list', 'core.reviews.list'],
  );
  const found = await registered(tools, 'get_change_set').handler(
    { change_set_id: knowledgeId, reference_kind: 'native-change-set' },
    sdkContext(),
  );
  assert.deepEqual(calls.at(-1)?.input, { id: knowledgeId, authority: 'native-change-set' });
  assert.deepEqual((found as { structuredContent: { data: unknown } }).structuredContent.data, { changeSet: { id: knowledgeId } });
});

test('create_scene sends only the caller request so a retry asks for the same thing', async () => {
  const { tools, calls } = setup([], id => {
    if (id === 'story.entities.get') return { ok: true, snapshot, data: { type: 'chapter', raw: { volume: 'vol-1' } } };
    return { ok: true, snapshot, data: {} };
  });
  await registered(tools, 'create_scene').handler({ chapter_id: 'ch-1', operation_id: 'op-1', slug: 'dawn', title: 'Dawn' }, sdkContext());
  assert.deepEqual(calls.at(-1)?.input, { type: 'scene', id: 'sc-dawn', title: 'Dawn', chapter: 'ch-1', operationId: 'op-1' });
});

test('diagnostics omit chart series and timings unless detail is requested', async () => {
  const data = { analysis: { charCount: 3, sentimentArc: { mean: 0.5, points: [1] } }, clusterTrails: [1], meta: { timingMs: {} } };
  const { tools } = setup([descriptor('diagnostics.scene', 'diagnostics')], () => ({ ok: true, snapshot, data }));
  const run = async (detail: boolean) =>
    (
      (await registered(tools, 'get_diagnostics').handler({ scene_id: 'sc-1', detail }, sdkContext())) as {
        structuredContent: { data: unknown };
      }
    ).structuredContent.data;
  assert.deepEqual(await run(false), { analysis: { charCount: 3, sentimentArc: { mean: 0.5 } } });
  assert.deepEqual(await run(true), data);
});

test('discover_actions returns one action input schema only when asked for that action', async () => {
  const { tools } = setup(
    [descriptor('story.entities.backlinks', 'story', 'read'), descriptor('story.tags.list', 'story', 'read')],
    () => ({ ok: true, snapshot, data: {} }),
  );
  const discover = (args: Record<string, unknown>) => registered(tools, 'discover_actions').handler(args, sdkContext());
  const content = async (args: Record<string, unknown>) => ((await discover(args)) as { structuredContent: unknown }).structuredContent;

  assert.doesNotMatch(JSON.stringify(await content({})), /input_schema/u);
  assert.match(JSON.stringify(await content({ action_id: 'story.entities.backlinks' })), /"title":"story\.entities\.backlinks"/u);
  assert.match(JSON.stringify(await content({ action_id: 'story.tags.list' })), /"input_schema":null/u);
  assert.match(JSON.stringify(await content({ action_id: 'story.missing' })), /ACTION_UNAVAILABLE/u);
});

test('Story summaries name entities from stored titles and lint fixes pin the stored manuscript revision', async () => {
  const scene = { id: 'sc-1', type: 'scene', raw: { title: '場面1' } };
  const { tools, calls } = setup([], id => {
    if (id === 'story.volumes.tree')
      return { ok: true, snapshot, data: { tree: [{ volume: { id: 'vol-1', raw: { title: '第1巻' } }, chapters: [] }] } };
    if (id === 'story.entities.list') {
      return { ok: true, snapshot, data: { total: 1, entities: [{ id: 'sc-1', type: 'scene', name: '場面1', revision: undefined }] } };
    }
    if (id === 'story.scene.context')
      return {
        ok: true,
        snapshot,
        data: {
          scene,
          manuscript: { id: 'ms-1', body: '本文', path: 'manuscript/sc-1.md', revision: '"sha256-source"' },
          manuscriptFileRevision: 'file-revision',
        },
      };
    if (id === 'core.proposals.get' || id === 'core.reviews.get')
      return { ok: false, snapshot, error: { code: 'PROPOSAL_NOT_FOUND', message: 'Proposal not found', retryable: false } };
    if (id === 'diagnostics.proposeLintFix') {
      const reference = { id: 'registered-fix', projectId: snapshot.projectId };
      return { ok: true, snapshot, data: { changeSet: reference }, changeSets: [reference] };
    }
    return { ok: true, snapshot, data: null };
  });
  const content = async (name: string, args: Record<string, unknown>) =>
    ((await registered(tools, name).handler(args, sdkContext())) as { structuredContent: { data?: unknown; code?: string } })
      .structuredContent;

  assert.deepEqual((await content('get_volume_tree', {})).data, {
    revision: undefined,
    volumes: [{ id: 'vol-1', name: '第1巻', chapters: [] }],
  });
  const listed = await content('list_entities', { offset: 0, limit: 10, detail: false });
  assert.deepEqual(listed.data, { total: 1, entities: [{ id: 'sc-1', type: 'scene', name: '場面1', revision: undefined }] });
  assert.deepEqual(calls.at(-1)?.input, { offset: 0, limit: 10, detail: false });

  await content('lint_manuscript', { scene_id: 'sc-1', fix: true, base_revision: '"sha256-source"', operation_id: 'fix-1' });
  assert.equal((calls.at(-1)?.input as { baseRevision?: string } | undefined)?.baseRevision, 'file-revision');

  // A retry after the fix was applied names an older revision and still reads back its proposal.
  const retried = await registered(tools, 'lint_manuscript').handler(
    { scene_id: 'sc-1', fix: true, base_revision: '"sha256-applied"', operation_id: 'fix-1' },
    sdkContext(),
  );
  assert.match(JSON.stringify(retried), /registered-fix/u);
  assert.equal((calls.at(-1)?.input as { replayOnly?: boolean } | undefined)?.replayOnly, true);

  const missing = await registered(tools, 'get_change_set').handler(
    { change_set_id: '66666666-6666-4666-8666-666666666666' },
    sdkContext(),
  );
  assert.match(JSON.stringify(missing), /NOT_FOUND/u);
});

test('bulk manuscript lint reads all saved bodies once, emits only warnings, and never proposes', async () => {
  let stale = false;
  const { tools, calls } = setup([], (id, input) => {
    if (id === 'story.scene.context')
      return {
        ok: true,
        snapshot,
        data: {
          sceneCount: 3,
          manuscripts: [
            { sceneId: 'a', body: '本文' },
            { sceneId: 'b', body: '' },
          ],
        },
      };
    if (id === 'diagnostics.lint') {
      const warnings = (input as { text: string }).text ? [{ message: '指摘' }] : [];
      return {
        ok: true,
        snapshot: stale ? { ...snapshot, projectVersion: 8 } : snapshot,
        data: { warnings, fixed: false, body: 'not returned' },
      };
    }
    throw new Error(`Unexpected action ${id}`);
  });
  const tool = registered(tools, 'lint_manuscript');
  const result = await tool.handler({}, sdkContext());
  assert.deepEqual(calls, [
    { id: 'story.scene.context', input: { allManuscripts: true } },
    { id: 'diagnostics.lint', input: { text: '本文' } },
    { id: 'diagnostics.lint', input: { text: '' } },
  ]);
  const { scene_count, results } = (
    result as { structuredContent: { data: { scene_count: number; results: { scene_id: string; warnings: unknown[]; fixed: boolean }[] } } }
  ).structuredContent.data;
  assert.deepEqual(
    { scene_count, results: results.map(({ scene_id, warnings, fixed }) => ({ scene_id, warningCount: warnings.length, fixed })) },
    {
      scene_count: 3,
      results: [{ scene_id: 'a', warningCount: 1, fixed: false }],
    },
  );
  assert.match(JSON.stringify(await tool.handler({ fix: true }, sdkContext())), /UNAPPROVED/u);
  assert.equal(calls.length, 3);
  stale = true;
  const mismatch = await tool.handler({}, sdkContext());
  assert.match(JSON.stringify(mismatch), /STALE_PRECONDITION/u);
  assert.equal(calls.length, 5);
});

test('get_writing_context with a purpose is one author package call and stops when Story is disabled', async () => {
  const payload = { purpose: 'revision', parts: [], gaps: [] };
  const enabled = setup([descriptor('story.context.package', 'story', 'read')], () => ({ ok: true, snapshot, data: payload }));
  const tool = registered(enabled.tools, 'get_writing_context');
  assert.equal(tool.schema.safeParse({ scene_id: 'scene-1', purpose: 'summary' }).success, false);
  const result = await tool.handler({ scene_id: 'scene-1', manifest_only: false, purpose: 'revision', budget: 4096 }, sdkContext());
  assert.deepEqual(enabled.calls, [
    { id: 'story.context.package', input: { sceneId: 'scene-1', scope: 'author', purpose: 'revision', budget: 4096 } },
  ]);
  assert.deepEqual((result as { structuredContent: unknown }).structuredContent, { snapshot, data: payload });

  type Failure = { structuredContent: { error: { code: string } } };
  const mixed = await tool.handler({ scene_id: 'scene-1', manifest_only: true, purpose: 'revision' }, sdkContext());
  assert.equal((mixed as Failure).structuredContent.error.code, 'INVALID_INPUT');
  const stray = await tool.handler({ scene_id: 'scene-1', manifest_only: false, budget: 4096 }, sdkContext());
  assert.equal((stray as Failure).structuredContent.error.code, 'INVALID_INPUT');

  const disabled = setup([], () => ({ ok: true, snapshot, data: {} }));
  const unavailable = await registered(disabled.tools, 'get_writing_context').handler(
    { scene_id: 'scene-1', manifest_only: false, purpose: 'continuation' },
    sdkContext(),
  );
  assert.equal((unavailable as Failure).structuredContent.error.code, 'MODULE_UNAVAILABLE');
  assert.deepEqual(disabled.calls, []);
});
