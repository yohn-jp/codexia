export type { HierarchyKind, ProposalStatus } from '@codexia/contracts';
export { LITERAL_SEARCH_QUERY_MAX_LENGTH } from '@codexia/contracts';
export type { Project } from '@codexia/persistence-contracts';
export { CoreError } from './core-primitives.js';
export { CoreStore, type CoreStoreOptions } from './core-store.js';
export { type AuthorReviewItem, canApplyCoauthorProposal } from './module-proposals.js';
export type {
  CreateHierarchyInput,
  HierarchyTarget,
  NoteChangeInput,
  ProposeHierarchyOptions,
  ProposeHierarchyReorderOptions,
  ProposeManuscriptRestoreInput,
  ProposeManuscriptRestoreOptions,
  ProposeManuscriptSaveInput,
  ReorderHierarchyInput,
  UpdateHierarchyInput,
} from './native-changesets.js';
export {
  type CoauthorGrant,
  coauthorDetails,
  coauthorRequestIdentity,
  finishCoauthorChangeSet,
  replayedChangeSet,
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
export type { SaveVocabularyInput } from './vocabulary.js';
