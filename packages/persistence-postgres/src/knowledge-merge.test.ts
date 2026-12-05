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

test('Knowledge merge plan loads bounded inventories in order and hashes the public inventory shape', async () => {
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
    getProject: async id => {
      calls.push('project');
      assert.equal(id, projectId);
      return { version: 7 };
    },
    getKnowledgeNode: async (_project, id) => {
      calls.push(id === sourceId ? 'source' : 'target');
      return id === sourceId ? source : target;
    },
    listKnowledgeAliases: async (_project, id, limit) => {
      calls.push(id === sourceId ? `source-aliases:${limit}` : `target-aliases:${limit}`);
      return [];
    },
    listKnowledgeRelations: async (_project, id, limit) => {
      calls.push(id === sourceId ? `source-relations:${limit}` : `target-relations:${limit}`);
      return [];
    },
    listNodeMentions: async (_project, id, limit) => {
      calls.push(id === sourceId ? `source-mentions:${limit}` : `target-mentions:${limit}`);
      return [];
    },
    listAssertions: async (_project, limit) => {
      calls.push(`assertions:${limit}`);
      return [];
    },
  } as unknown as PersistenceReader;

  const plan = await planKnowledgeMerge(reader, projectId as ProjectId, sourceId as KnowledgeNodeId, targetId as KnowledgeNodeId);
  const { conflicts, previewDigest, ...inventory } = plan;
  assert.deepEqual(calls, [
    'project',
    'source',
    'target',
    'source-aliases:1000',
    'target-aliases:1000',
    'source-relations:1000',
    'target-relations:1000',
    'source-mentions:500',
    'target-mentions:500',
    'assertions:1000',
  ]);
  assert.deepEqual(Object.keys(inventory), [
    'projectVersion',
    'source',
    'target',
    'sourceAliases',
    'targetAliases',
    'sourceRelations',
    'targetRelations',
    'sourceMentions',
    'targetMentions',
    'assertions',
  ]);
  assert.equal(inventory.projectVersion, 7);
  assert.deepEqual(conflicts, []);
  assert.equal(previewDigest, createHash('sha256').update(JSON.stringify(inventory)).digest('hex'));
});

test('Knowledge merge conflicts preserve the established order and treat null and empty alias scopes as equal', async () => {
  const projectId = 'project-1';
  const sourceId = 'node-source';
  const targetId = 'node-target';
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
  const sourceAliases = Array.from(
    { length: 1_000 },
    (_, index) =>
      ({
        id: `source-alias-${index}`,
        normalized: index === 0 ? 'shared' : `source-${index}`,
        scope: null,
        status: 'confirmed',
      }) as unknown as KnowledgeAlias,
  );
  const targetAliases = Array.from(
    { length: 1_000 },
    (_, index) =>
      ({
        id: index === 0 ? 'retired-alias' : `target-alias-${index}`,
        normalized: index === 0 ? 'shared' : `target-${index}`,
        scope: index === 0 ? '' : null,
        status: index === 0 ? 'retired' : 'proposed',
      }) as unknown as KnowledgeAlias,
  );
  const sourceRelations = Array.from(
    { length: 1_000 },
    (_, index) =>
      ({
        id: `source-relation-${index}`,
        sourceId: index === 0 ? sourceId : `other-source-${index}`,
        targetId,
        type: index === 0 ? 'knows' : `retired-${index}`,
        status: index === 0 ? 'confirmed' : 'retired',
      }) as unknown as KnowledgeRelation,
  );
  const targetRelations = Array.from(
    { length: 1_000 },
    (_, index) =>
      ({
        id: index === 0 ? 'duplicate-relation' : `target-relation-${index}`,
        sourceId: targetId,
        targetId,
        type: index === 0 ? 'knows' : `retired-${index}`,
        status: index === 0 ? 'confirmed' : 'retired',
      }) as unknown as KnowledgeRelation,
  );
  const sourceMentions = Array.from(
    { length: 500 },
    (_, index) =>
      ({ evidenceId: index === 0 ? 'shared-evidence' : `source-evidence-${index}`, status: 'proposed' }) as unknown as MentionLink,
  );
  const targetMentions = [{ evidenceId: 'shared-evidence', status: 'confirmed' }] as unknown as MentionLink[];
  const allAssertions = Array.from(
    { length: 1_000 },
    (_, index) =>
      ({
        id: index === 0 ? 'unsupported-assertion' : `assertion-${index}`,
        proposition: index === 0 ? { nodeId: sourceId, nested: { nodeId: sourceId } } : { nodeId: `other-${index}` },
        narrativeTime: {},
        perspective: 'other-perspective',
      }) as unknown as Assertion,
  );
  const reader = {
    getProject: async () => ({ version: 7 }),
    getKnowledgeNode: async (_project, id) => (id === sourceId ? source : target),
    listKnowledgeAliases: async (_project, id) => (id === sourceId ? sourceAliases : targetAliases),
    listKnowledgeRelations: async (_project, id) => (id === sourceId ? sourceRelations : targetRelations),
    listNodeMentions: async (_project, id) => (id === sourceId ? sourceMentions : targetMentions),
    listAssertions: async () => allAssertions,
  } as unknown as PersistenceReader;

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
