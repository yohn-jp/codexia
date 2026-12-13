import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type {
  Assertion,
  KnowledgeAlias,
  KnowledgeNode,
  KnowledgeNodeId,
  KnowledgeRelation,
  MentionLink,
  PersistenceReader,
  ProjectId,
} from '@codexia/persistence-contracts';
import { planKnowledgeMerge } from './knowledge-merge.js';

test('Knowledge merge plan loads the scoped bounded inventories and binds them to the preview', async () => {
  const projectId = 'project-1';
  const sourceId = 'node-source';
  const targetId = 'node-target';
  const source = {
    id: sourceId,
    projectId,
    type: 'person',
    name: 'Source',
    attributes: {},
    status: 'proposed',
    version: 1,
    deletedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  } as KnowledgeNode;
  const target = { ...source, id: targetId, name: 'Target', status: 'confirmed' } as KnowledgeNode;
  const calls: string[] = [];
  const reader = {
    getProject: async (id: ProjectId) => {
      calls.push('project');
      assert.equal(id, projectId);
      return { version: 7 };
    },
    getKnowledgeNode: async (project: ProjectId, id: KnowledgeNodeId) => {
      assert.equal(project, projectId);
      assert.ok(id === sourceId || id === targetId);
      calls.push(id === sourceId ? 'source' : 'target');
      return id === sourceId ? source : target;
    },
    listKnowledgeAliases: async (project: ProjectId, id: KnowledgeNodeId, limit?: number) => {
      assert.equal(project, projectId);
      assert.ok(id === sourceId || id === targetId);
      calls.push(id === sourceId ? `source-aliases:${limit}` : `target-aliases:${limit}`);
      return [];
    },
    listKnowledgeRelations: async (project: ProjectId, id: KnowledgeNodeId, limit?: number) => {
      assert.equal(project, projectId);
      assert.ok(id === sourceId || id === targetId);
      calls.push(id === sourceId ? `source-relations:${limit}` : `target-relations:${limit}`);
      return [];
    },
    listNodeMentions: async (project: ProjectId, id: KnowledgeNodeId, limit?: number) => {
      assert.equal(project, projectId);
      assert.ok(id === sourceId || id === targetId);
      calls.push(id === sourceId ? `source-mentions:${limit}` : `target-mentions:${limit}`);
      return [];
    },
    listAssertionsReferencingNode: async (project: ProjectId, id: KnowledgeNodeId, limit: number, after?: string) => {
      assert.equal(project, projectId);
      calls.push(`assertions:${id}:${limit}:${after}`);
      return [];
    },
  } as unknown as PersistenceReader;

  const plan = await planKnowledgeMerge(reader, projectId as ProjectId, sourceId as KnowledgeNodeId, targetId as KnowledgeNodeId);
  const { conflicts, previewDigest, ...inventory } = plan;
  assert.deepEqual(
    calls.sort(),
    [
      'project',
      'source',
      'target',
      'source-aliases:1000',
      'target-aliases:1000',
      'source-relations:1000',
      'target-relations:1000',
      'source-mentions:500',
      'target-mentions:500',
      'assertions:node-source:1001:undefined',
    ].sort(),
  );
  assert.deepEqual(inventory, {
    projectVersion: 7,
    source,
    target,
    sourceAliases: [],
    targetAliases: [],
    sourceRelations: [],
    targetRelations: [],
    sourceMentions: [],
    targetMentions: [],
    assertions: [],
  });
  assert.deepEqual(conflicts, []);
  assert.equal(previewDigest, createHash('sha256').update(JSON.stringify(inventory)).digest('hex'));
});

function makeConflictReader(projectId: string, sourceId: string, targetId: string): PersistenceReader {
  const source = {
    id: sourceId,
    projectId,
    type: 'person',
    name: 'Source',
    attributes: { role: 'writer' },
    status: 'retired',
    version: 1,
    deletedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  } as unknown as KnowledgeNode;
  const target = {
    ...source,
    id: targetId,
    type: 'place',
    name: 'Target',
    attributes: { role: 'editor' },
    status: 'proposed',
  } as unknown as KnowledgeNode;
  const sourceAliases = [
    { id: 'source-alias-0', normalized: 'shared', scope: null, status: 'confirmed' },
    ...Array.from({ length: 999 }, (_, index) => ({
      id: `source-alias-${index + 1}`,
      normalized: `source-${index + 1}`,
      scope: null,
      status: 'confirmed',
    })),
  ] as unknown as KnowledgeAlias[];
  const targetAliases = [
    { id: 'retired-alias', normalized: 'shared', scope: '', status: 'retired' },
    ...Array.from({ length: 999 }, (_, index) => ({
      id: `target-alias-${index + 1}`,
      normalized: `target-${index + 1}`,
      scope: null,
      status: 'proposed',
    })),
  ] as unknown as KnowledgeAlias[];
  const sourceRelations = [
    { id: 'source-relation-0', sourceId, targetId, type: 'knows', status: 'confirmed' },
    ...Array.from({ length: 999 }, (_, index) => ({
      id: `source-relation-${index + 1}`,
      sourceId: `other-source-${index + 1}`,
      targetId,
      type: `retired-${index + 1}`,
      status: 'retired',
    })),
  ] as unknown as KnowledgeRelation[];
  const targetRelations = [
    { id: 'duplicate-relation', sourceId: targetId, targetId, type: 'knows', status: 'confirmed' },
    ...Array.from({ length: 999 }, (_, index) => ({
      id: `target-relation-${index + 1}`,
      sourceId: targetId,
      targetId,
      type: `retired-${index + 1}`,
      status: 'retired',
    })),
  ] as unknown as KnowledgeRelation[];
  const sourceMentions = [
    { evidenceId: 'shared-evidence', status: 'proposed' },
    ...Array.from({ length: 499 }, (_, index) => ({ evidenceId: `source-evidence-${index}`, status: 'proposed' })),
  ] as unknown as MentionLink[];
  const targetMentions = [{ evidenceId: 'shared-evidence', status: 'confirmed' }] as unknown as MentionLink[];
  const allAssertions = [
    {
      id: 'unsupported-assertion',
      proposition: { nodeId: sourceId, nested: { nodeId: sourceId } },
      narrativeTime: {},
      perspective: 'other-perspective',
    },
  ] as unknown as Assertion[];
  const nodes = new Map([
    [sourceId, source],
    [targetId, target],
  ]);
  const aliases = new Map([
    [sourceId, sourceAliases],
    [targetId, targetAliases],
  ]);
  const relations = new Map([
    [sourceId, sourceRelations],
    [targetId, targetRelations],
  ]);
  const mentions = new Map([
    [sourceId, sourceMentions],
    [targetId, targetMentions],
  ]);
  return {
    getProject: async (_project: ProjectId) => ({ version: 7 }),
    getKnowledgeNode: async (_project: ProjectId, id: KnowledgeNodeId) => nodes.get(id),
    listKnowledgeAliases: async (_project: ProjectId, id: KnowledgeNodeId) => aliases.get(id) ?? [],
    listKnowledgeRelations: async (_project: ProjectId, id: KnowledgeNodeId) => relations.get(id) ?? [],
    listNodeMentions: async (_project: ProjectId, id: KnowledgeNodeId) => mentions.get(id) ?? [],
    listAssertionsReferencingNode: async (_project: ProjectId) => allAssertions,
  } as unknown as PersistenceReader;
}

test('Knowledge merge conflicts preserve the established order and treat null and empty alias scopes as equal', async () => {
  const projectId = 'project-1';
  const sourceId = 'node-source';
  const targetId = 'node-target';
  const reader = makeConflictReader(projectId, sourceId, targetId);
  const plan = await planKnowledgeMerge(reader, projectId as ProjectId, sourceId as KnowledgeNodeId, targetId as KnowledgeNodeId);
  assert.deepEqual(plan.conflicts, [
    'Retired target alias requires author resolution: retired-alias',
    'Source must be active and target must be confirmed with the same type',
    'Inventory exceeds safe complete merge bound',
    'Conflicting attribute: role',
    'Conflicting mention status: shared-evidence',
    'Unsupported assertion reference: unsupported-assertion',
    'Merge would create a self-relation: source-relation-0',
    'Duplicate relation requires author resolution: source-relation-0',
  ]);
});

function assertionReader(pages: (cursor?: string) => Assertion[]): PersistenceReader {
  const node = {
    projectId: 'project-1',
    type: 'person',
    name: 'Node',
    attributes: {},
    version: 1,
    deletedAt: null,
  };
  return {
    getProject: async () => ({ version: 7 }),
    getKnowledgeNode: async (_project: ProjectId, id: KnowledgeNodeId) => ({
      ...node,
      id,
      status: id === 'node-source' ? 'proposed' : 'confirmed',
    }),
    listKnowledgeAliases: async () => [],
    listKnowledgeRelations: async () => [],
    listNodeMentions: async () => [],
    listAssertionsReferencingNode: async (_p: ProjectId, _n: KnowledgeNodeId, _l: number, after?: string) => pages(after),
  } as unknown as PersistenceReader;
}

const assertion = (id: string, nodeId: string) =>
  ({ id, proposition: { nodeId }, narrativeTime: {}, perspective: 'p' }) as unknown as Assertion;
const plan = (pages: (cursor?: string) => Assertion[]) =>
  planKnowledgeMerge(assertionReader(pages), 'project-1' as ProjectId, 'node-source' as KnowledgeNodeId, 'node-target' as KnowledgeNodeId);

test('Knowledge merge judges the 1000 bound on reference-filtered Assertions: exactly 1000 pass and 1001 is rejected', async () => {
  const exact = await plan(() => Array.from({ length: 1000 }, (_, i) => assertion(`a-${i}`, 'node-source')));
  assert.equal(exact.assertions.length, 1000);
  assert.deepEqual(exact.conflicts, []);
  const over = await plan(() => Array.from({ length: 1001 }, (_, i) => assertion(`a-${i}`, 'node-source')));
  assert.deepEqual(over.conflicts, ['Inventory exceeds safe complete merge bound']);
});

test('Knowledge merge pages past a full page of SQL false positives instead of truncating or rejecting', async () => {
  const cursors: (string | undefined)[] = [];
  const paged = await plan(after => {
    cursors.push(after);
    if (after === undefined) return Array.from({ length: 1001 }, (_, i) => assertion(`s-${i}`, 'node-other'));
    return [assertion('z-1', 'node-source')];
  });
  assert.deepEqual(cursors, [undefined, 's-1000']);
  assert.deepEqual(
    paged.assertions.map(a => a.id),
    ['z-1'],
  );
  assert.deepEqual(paged.conflicts, []);
});
