import type {
  OwnModuleRecord,
  SnapshotId,
  SnapshotKnowledgeProjection,
} from '@codexia/contracts';
import type { PUBLISHING_RECORD_KEYS } from '@codexia/contracts';
import type { Document, Project } from '@codexia/persistence-contracts';
import type { SnapshotIndexFile } from './snapshot-index.js';

/** Immutable persisted projection of one PostgreSQL project version. */
export type StoredFile = SnapshotIndexFile;

export type Manifest = {
  snapshot: SnapshotId;
  files: Record<string, StoredFile>;
  documents: Document[];
  project: Project;
  publishingRecords?: Partial<Record<(typeof PUBLISHING_RECORD_KEYS)[number], OwnModuleRecord>>;
  nlpFeatureSettings?: OwnModuleRecord | null;
  knowledge?: SnapshotKnowledgeProjection;
  logicalDocumentIds?: Record<string, string>;
};
