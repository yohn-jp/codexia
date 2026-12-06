export type { ProposalStatus } from '@codexia/contracts';
export type { Project } from '@codexia/persistence-contracts';
export { CoreError } from './core-primitives.js';
export { CoreStore, type CoreStoreOptions } from './core-store.js';
export type { AuthorReviewItem } from './module-proposals.js';
export type {
  CreateHierarchyInput,
  HierarchyKind,
  HierarchyTarget,
  ProposeHierarchyOptions,
  ProposeHierarchyReorderOptions,
  ProposeManuscriptRestoreInput,
  ProposeManuscriptRestoreOptions,
  ReorderHierarchyInput,
} from './native-changesets.js';
export type {
  ChapterWritingStats,
  Commit,
  LiteralSearchResult,
  ManuscriptSnapshot,
  ManuscriptSnapshotMeta,
  Scene,
  SceneWritingStats,
  Tree,
  TreeChapter,
  TreeScene,
  TreeVolume,
  VolumeWritingStats,
  WritingStats,
} from './read-model.js';
export { SNAPSHOT_PROJECTION_EPOCH } from './snapshot-lifecycle.js';
