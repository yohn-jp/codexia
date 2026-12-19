import assert from 'node:assert/strict';
import test from 'node:test';
import type { KnowledgeProjectionEntry, SnapshotReader } from '@codexia/contracts';
import { readStorySnapshot } from '../snapshot.js';
import { nativeKnowledge } from './nativeKnowledge.js';

const snapshot = { projectId: 'project-1', projectVersion: 7 };

function knowledgeEntry(): KnowledgeProjectionEntry {
  return {
    node: {
      id: 'knowledge-uma',
      name: 'Uma',
      type: 'person',
      status: 'confirmed',
      attributes: { storyEntityId: 'char-uma' },
      deletedAt: null,
    },
    aliases: [],
    relations: [],
    evidence: [
      {
        anchor: { id: 'anchor-scene-1', documentId: 'doc-1', revisionId: 'revision-1', status: 'orphaned' },
        mention: { status: 'confirmed' },
        current: false,
        storySceneId: 'scene-1',
        quote: 'Uma enters the cafe.',
        assertions: [],
        assertionLimitReached: false,
      },
      {
        anchor: { id: 'anchor-scene-2', documentId: 'doc-2', revisionId: 'revision-2', status: 'confirmed' },
        mention: { status: 'confirmed' },
        current: true,
        storySceneId: 'scene-2',
        quote: 'Uma sits down.',
        assertions: [],
        assertionLimitReached: false,
      },
    ],
    evidenceLimitReached: false,
    aliasLimitReached: false,
    relationLimitReached: false,
  };
}

test('scene-linked person evidence keeps its anchor and does not fall through to another scene', async () => {
  const files = new Map([
    ['bible/characters/char-uma/profile.yaml', 'id: char-uma\nname: Uma\ntype: character\n'],
    [
      'plot/volumes/vol-1/chapters/ch-1/scenes/scene-1.yaml',
      'id: scene-1\ntitle: Door\ntype: scene\nappears:\n  - char-uma\nmanuscript: documents/doc-1.md\n',
    ],
  ]);
  const reader: SnapshotReader = {
    snapshot,
    knowledge: {
      source: { kind: 'knowledge-projection', snapshot, revision: 'a'.repeat(64) },
      documentMappings: [
        { documentId: 'doc-1', storySceneId: 'scene-1', mapping: 'explicit' },
        { documentId: 'doc-2', storySceneId: 'scene-2', mapping: 'explicit' },
      ],
      entries: [knowledgeEntry()],
      nodeLimitReached: false,
    },
    async read(path) {
      const content = files.get(path);
      return content === undefined ? null : { content, revision: 'b'.repeat(64) };
    },
    async list(prefix) {
      return [...files.keys()].filter(path => path.startsWith(prefix));
    },
  };

  const story = await readStorySnapshot(reader, { includeManuscripts: false });
  const result = await nativeKnowledge(reader, story, 'scene-1');
  const person = result.parts.find(part => part.kind === 'native-knowledge');

  assert.ok(person);
  assert.deepEqual(
    person.value.evidence.map(({ anchor, sourceDocumentId, sourceRevisionId, storySceneId, status }) => ({
      anchorId: anchor.id,
      documentId: sourceDocumentId,
      revisionId: sourceRevisionId,
      storySceneId,
      status,
    })),
    [
      {
        anchorId: 'anchor-scene-1',
        documentId: 'doc-1',
        revisionId: 'revision-1',
        storySceneId: 'scene-1',
        status: 'stale',
      },
    ],
  );
});
