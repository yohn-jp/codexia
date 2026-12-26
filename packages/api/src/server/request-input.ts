import { isPrivatePublishingPath, type ProposalStatus, type RecentActivityInput, type SnapshotId } from '@codexia/contracts';
import { hasOnlyKeys, httpFailure, isPostgresRevisionId, isRecord } from './http-support.js';

// Request input validation with no admission or persistence dependencies.
// The HTTP contract declares both cursor fields as int32; a larger stored value could not be serialized back.
const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;
const isInt32 = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= INT32_MIN && (value as number) <= INT32_MAX;

export function parseRecentActivityInput(value: unknown): RecentActivityInput {
  if (!isRecord(value) || !hasOnlyKeys(value, new Set(['sceneId', 'baseRevisionId', 'sentenceOffset', 'pageIndex', 'deviceType']))) {
    throw httpFailure(400, 'INVALID_RECENT_ACTIVITY', 'Recent activity input is invalid');
  }
  if (
    typeof value.sceneId !== 'string' ||
    value.sceneId.length < 1 ||
    value.sceneId.length > 512 ||
    Array.from(value.sceneId).some(character => character < ' ' || character === '\x7f') ||
    (value.baseRevisionId !== undefined && !isPostgresRevisionId(value.baseRevisionId)) ||
    (value.sentenceOffset !== null && !isInt32(value.sentenceOffset)) ||
    (value.deviceType !== 'desktop' && value.deviceType !== 'mobile') ||
    (value.pageIndex !== undefined && value.pageIndex !== null && (!isInt32(value.pageIndex) || value.pageIndex < 0))
  ) {
    throw httpFailure(400, 'INVALID_RECENT_ACTIVITY', 'Recent activity cursor fields are invalid');
  }
  return {
    sceneId: value.sceneId,
    sentenceOffset: value.sentenceOffset as number | null,
    ...(value.baseRevisionId === undefined ? {} : { baseRevisionId: value.baseRevisionId }),
    ...(value.pageIndex === undefined ? {} : { pageIndex: value.pageIndex as number | null }),
    deviceType: value.deviceType,
  };
}

export function isVisibleProposal(status: ProposalStatus, canReviewPrivateChangeSets: boolean): boolean {
  return (
    canReviewPrivateChangeSets ||
    !status.proposal.operations.some(operation => operation.writes.some(({ path }) => isPrivatePublishingPath(path)))
  );
}

export function optionalSnapshot(query: URLSearchParams, selectedProjectId?: string): { pinned?: SnapshotId } {
  if (query.has('view') || query.has('snapshot')) throw httpFailure(400, 'INVALID_SNAPSHOT', 'Use a PostgreSQL project version');
  const projectId = selectedProjectId ?? query.get('projectId');
  const version = query.get('projectVersion');
  if (version === null) return {};
  if (!projectId || !/^[1-9][0-9]*$/u.test(version) || !Number.isSafeInteger(Number(version)))
    throw httpFailure(400, 'INVALID_SNAPSHOT', 'A project ID and positive project version are required');
  return { pinned: { projectId, projectVersion: Number(version) } };
}
