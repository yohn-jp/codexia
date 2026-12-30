import { randomBytes } from 'node:crypto';
import {
  type ActionDescriptor,
  type ActionResult,
  type ChangeOperation,
  type ChangeProposal,
  COAUTHOR_EFFECTS,
  isPublishingRecordKey,
  type ModuleAction,
  type ModuleActionContext,
  type ModuleId,
  moduleOperationEffects,
  type ProposalCreator,
  type ProposalEvidence,
  type SnapshotId,
  snapshotKey,
} from '@codexia/contracts';
import type { CoauthorGrant, CoreStore } from '@codexia/core';
import type { ActionHostContext, DomainJobActionExecutor } from '@codexia/module-runtime';
import { type JobEvent, JobHistoryError, type JobHistoryStore } from '../job-history-store.js';
import { actionFailure } from './action-result.js';
import type { CoreActionBuilder } from './core-actions.js';
import type { AdmittedRequest, MayApply, WithCoauthorGrant } from './handler-context.js';
import { httpFailure } from './http-support.js';
import type { ProjectAccess } from './project-access.js';
import type { ReceiptReader } from './receipt-read.js';
import { isVisibleProposal } from './request-input.js';

const SOURCE_DOMAIN_JOB_TYPES = new Set(['speaker-eval', 'speaker-retrain', 'aspect-review', 'zukan-proposal', 'summary-refresh']);
const MAX_ACTIVE_DOMAIN_JOBS = 32;

type TrackedDomainAction = ActionDescriptor & { job: NonNullable<ActionDescriptor['job']> };
type DomainJobTracker = (
  descriptor: TrackedDomainAction,
  snapshot: SnapshotId,
  signal: AbortSignal,
  execute: DomainJobActionExecutor,
) => Promise<ActionResult>;

export type ApiActionHost = ActionHostContext & {
  actions?: readonly { module: ModuleId | 'core'; action: ModuleAction }[];
  linkedReader?: (repositoryId: string) => Promise<ModuleActionContext['reader']>;
  access?: 'owner' | 'public';
  trackDomainJob?: DomainJobTracker;
};

// Builds the permissioned host context a module action or HTTP contribution receives.
// Callers pass the admitted request's authorization closures; this factory never admits a request itself.
export interface ActionHostDependencies {
  store: CoreStore;
  buildCoreActions: CoreActionBuilder;
  access: Pick<ProjectAccess, 'assertAssignedProject' | 'findAuthorizedProject' | 'freshReader'>;
  jobHistory: JobHistoryStore;
  publishJobEvent: (event: JobEvent) => void;
  activeDomainJobIds: Set<string>;
}

export type ActionHostFactory = ReturnType<typeof createActionHostFactory>;

export function createActionHostFactory(deps: ActionHostDependencies) {
  const { store, buildCoreActions, jobHistory, publishJobEvent, activeDomainJobIds } = deps;
  const { assertAssignedProject, findAuthorizedProject, freshReader } = deps.access;
  return (
    projectId: string,
    reader: Awaited<ReturnType<ProjectAccess['freshReader']>>,
    signal: AbortSignal,
    source: ChangeProposal['source'],
    access: 'owner' | 'public' = 'owner',
    onDomainJobStarted?: (jobId: string) => void,
    authorizeProposal?: () => Promise<void>,
    actorId = 'owner',
    allowedEffects?: readonly ActionDescriptor['effect'][],
    allowedProjectIds?: readonly string[],
    resolveNativeProposalActor?: () => Promise<string>,
    canReviewPrivateChangeSets = false,
    resolvePublishingAuthor?: () => Promise<string>,
    withCoauthorGrant?: WithCoauthorGrant,
    receiptReader?: ReceiptReader,
    pinnedRead = false,
    requireCurrentMcpAssignment?: AdmittedRequest['requireCurrentMcpAssignment'],
  ): ApiActionHost => {
    const creator: ProposalCreator = receiptReader
      ? { subject: receiptReader.userId, clientId: receiptReader.clientId }
      : { subject: actorId };
    const host: ApiActionHost = {
      projectId,
      reader,
      signal,
      caller: access === 'public' || source === 'mcp' ? 'external-agent' : 'author',
      ...(allowedEffects ? { allowedEffects } : {}),
      actions:
        access === 'public'
          ? []
          : buildCoreActions(
              projectId,
              source,
              source === 'mcp' && receiptReader ? `mcp:${receiptReader.clientId}:${receiptReader.userId}` : actorId,
              async () => {
                if (authorizeProposal) {
                  await authorizeProposal();
                  return;
                }
                throw httpFailure(
                  403,
                  'AUTHOR_SESSION_REQUIRED',
                  'Current authenticated write permission is required to propose native changes',
                );
              },
              allowedProjectIds,
              resolveNativeProposalActor,
              canReviewPrivateChangeSets && source !== 'mcp',
              withCoauthorGrant,
              receiptReader,
              pinnedRead,
              requireCurrentMcpAssignment,
            ),
      access,
    };
    if (access !== 'public') {
      const author = source === 'mcp' && receiptReader ? `mcp:${receiptReader.clientId}:${receiptReader.userId}` : actorId;
      host.findChangeSet = async (moduleId, proposalId) => {
        if (source === 'mcp' && authorizeProposal) await authorizeProposal();
        return store.findModuleChange(moduleId, projectId, proposalId, author);
      };
      host.proposeChangeSet = async (moduleId, input, proposalSignal) => {
        if (source === 'mcp' && authorizeProposal) await authorizeProposal();
        if (input.proposalId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/u.test(input.proposalId))
          throw httpFailure(400, 'INVALID_PROPOSAL_ID', 'Proposal ID must contain 1 to 128 letters, numbers, underscores, or hyphens');
        const assertActive = () => {
          if (signal.aborted || proposalSignal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Proposal request was cancelled');
        };
        assertActive();
        const register = (grant?: CoauthorGrant) =>
          store.proposeModuleChange(moduleId, reader.snapshot, input, { actorId: author, ...(grant ? { coauthor: grant } : {}) });
        const reference =
          source === 'mcp' && withCoauthorGrant
            ? await withCoauthorGrant((grant, mayApply) => {
                const effects = moduleOperationEffects(input.operations);
                const delegated =
                  mayApply(effects) && effects.every(({ effect }) => (COAUTHOR_EFFECTS as readonly string[]).includes(effect));
                if (!grant || !delegated) return register();
                return register({
                  ...grant,
                  assertActive: () => {
                    assertActive();
                    grant.assertActive();
                  },
                });
              })
            : await register();
        assertActive();
        return reference;
      };
    }
    type RecordScope = Parameters<NonNullable<ActionHostContext['readOwnModuleRecord']>>[0];
    const sameRecordScope = (scope: RecordScope): boolean =>
      scope.access === access && snapshotKey(scope.snapshot) === snapshotKey(reader.snapshot);
    const assertPublishingRecordScope = (scope: RecordScope, key: string): void => {
      if (scope.moduleId !== 'publishing' || !isPublishingRecordKey(key) || !sameRecordScope(scope)) {
        throw httpFailure(403, 'PUBLISHING_RECORD_SCOPE_DENIED', 'Publishing record access is limited to the selected project snapshot');
      }
    };
    host.readOwnModuleRecord = async (scope, key, recordSignal) => {
      assertPublishingRecordScope(scope, key);
      if (access !== 'public') {
        if (!resolvePublishingAuthor || source === 'mcp') {
          throw httpFailure(403, 'AUTHOR_SESSION_REQUIRED', 'Publishing settings require an authenticated author');
        }
        await resolvePublishingAuthor();
      }
      if (recordSignal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Action request was cancelled');
      return store.readPublishingSnapshotRecord(projectId, scope.snapshot, key);
    };
    if (access === 'owner' && resolvePublishingAuthor) {
      host.proposeOwnModuleRecord = async (scope, input, recordSignal) => {
        assertPublishingRecordScope(scope, input.key);
        if (source === 'mcp') {
          throw httpFailure(403, 'AUTHOR_SESSION_REQUIRED', 'Publishing settings require an authenticated author');
        }
        const authorId = await resolvePublishingAuthor();
        if (recordSignal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Action request was cancelled');
        return store.proposePublishingSnapshotRecord(projectId, scope.snapshot, input, authorId);
      };
    }
    if (access !== 'public') {
      host.trackDomainJob = async (descriptor, snapshot, jobSignal, execute) => {
        const type = descriptor.job.type;
        if (!SOURCE_DOMAIN_JOB_TYPES.has(type)) {
          return {
            ok: false,
            snapshot,
            error: { code: 'domain_job_type_unsupported', message: 'This domain job type is not registered by the host', retryable: false },
          };
        }
        if (activeDomainJobIds.size >= MAX_ACTIVE_DOMAIN_JOBS) {
          return {
            ok: false,
            snapshot,
            error: {
              code: 'domain_job_capacity',
              message: 'The host is already tracking the maximum number of domain jobs',
              retryable: true,
            },
          };
        }
        const id = randomBytes(16).toString('hex');
        // Reserve synchronously, before the durable registration awaits, so
        // concurrent invokes cannot all observe the same free capacity.
        activeDomainJobIds.add(id);
        let registered = false;
        try {
          const event = await jobHistory.beginDomainJob({ id, type, projectId: snapshot.projectId });
          registered = true;
          publishJobEvent(event);
          onDomainJobStarted?.(id);
          publishJobEvent(await jobHistory.markDomainJobRunning(id));
        } catch (error) {
          if (registered) {
            try {
              publishJobEvent(
                await jobHistory.finishDomainJob(
                  id,
                  actionFailure(
                    snapshot,
                    {
                      code: 'job_history_unavailable',
                      message: 'The host could not safely start this task',
                      retryable: true,
                    },
                    'job_history_unavailable',
                  ),
                ),
              );
            } catch {
              /* Keep the original storage failure as the useful boundary error. */
            }
          }
          activeDomainJobIds.delete(id);
          const code = error instanceof JobHistoryError ? error.code : 'job_history_unavailable';
          console.error(`Codexia domain job was not started (${code}).`);
          return actionFailure(
            snapshot,
            { code: 'job_history_unavailable', message: 'The host could not safely register this job' },
            'job_history_unavailable',
          );
        }
        let result: ActionResult;
        try {
          result = jobSignal.aborted
            ? actionFailure(snapshot, jobSignal.reason, 'action_cancelled')
            : await execute(async progress => {
                const event = await jobHistory.reportDomainJobProgress(id, progress);
                if (event) publishJobEvent(event);
              });
        } catch (error) {
          result = actionFailure(snapshot, error, 'domain_job_failed');
        }
        try {
          publishJobEvent(await jobHistory.finishDomainJob(id, result));
        } catch (error) {
          const code = error instanceof JobHistoryError ? error.code : 'storage_failure';
          console.error(`Codexia domain job result was not retained (${code}).`);
          const failed = actionFailure(
            snapshot,
            {
              code: 'domain_job_result_not_retained',
              message: 'The task finished, but its result could not be safely retained',
            },
            'domain_job_result_not_retained',
          );
          try {
            publishJobEvent(await jobHistory.finishDomainJob(id, failed));
          } catch {
            /* Startup recovery will mark any still-running record as interrupted. */
          }
          return failed;
        } finally {
          activeDomainJobIds.delete(id);
        }
        return result;
      };
      host.linkedReader = async (linkedProjectId: string) => {
        assertAssignedProject(linkedProjectId, allowedProjectIds);
        await requireCurrentMcpAssignment?.([linkedProjectId]);
        if (!(await findAuthorizedProject(linkedProjectId, allowedProjectIds)))
          throw httpFailure(404, 'PROJECT_NOT_FOUND', 'Linked project was not found');
        return freshReader(linkedProjectId);
      };
    }
    return host;
  };
}
