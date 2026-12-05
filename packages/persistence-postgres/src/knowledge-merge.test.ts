import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { KnowledgeNode, KnowledgeNodeId, PersistenceReader, ProjectId } from '@codexia/persistence-contracts';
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
