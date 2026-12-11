import { createHash } from 'node:crypto';
import type { KnowledgeNodeId, PersistenceReader, ProjectId } from '@codexia/persistence-contracts';
import { findKnowledgeMergeConflicts } from './conflicts.js';
import { loadKnowledgeMergeInventory } from './inventory.js';

export async function planKnowledgeMerge(
  reader: PersistenceReader,
  projectId: ProjectId,
  requestedSourceId: KnowledgeNodeId,
  requestedTargetId: KnowledgeNodeId,
) {
  const loaded = await loadKnowledgeMergeInventory(reader, projectId, requestedSourceId, requestedTargetId);
  const { assertionBoundExceeded: _assertionBoundExceeded, ...inventory } = loaded;
  const conflicts = findKnowledgeMergeConflicts(loaded);
  return { ...inventory, conflicts, previewDigest: createHash('sha256').update(JSON.stringify(inventory)).digest('hex') };
}
