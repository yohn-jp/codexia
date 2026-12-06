import { randomBytes } from 'node:crypto';
import {
  type ActionDescriptor,
  type ActionResult,
  type ChangeOperation,
  type ChangeProposal,
  isPublishingRecordKey,
  type ModuleAction,
  type ModuleActionContext,
  type ModuleId,
  NLP_FEATURE_SETTINGS_KEY,
  type ProposalEvidence,
  type SnapshotId,
  snapshotKey,
} from '@codexia/contracts';
import type { CoreStore } from '@codexia/core';
import type { ActionHostContext, DomainJobActionExecutor } from '@codexia/module-runtime';
import { type JobEvent, JobHistoryError, type JobHistoryStore } from '../job-history-store.js';
import { actionFailure } from './action-result.js';
import type { CoreActionBuilder } from './core-actions.js';
import { httpFailure } from './http-support.js';
import type { ProjectAccess } from './project-access.js';

const SOURCE_DOMAIN_JOB_TYPES = new Set(['speaker-eval', 'speaker-retrain', 'aspect-review', 'zukan-proposal', 'summary-refresh']);
const MAX_ACTIVE_DOMAIN_JOBS = 32;

type TrackedDomainAction = ActionDescriptor & { job: NonNullable<ActionDescriptor['job']> };
type DomainJobTracker = (
  descriptor: TrackedDomainAction,
  snapshot: SnapshotId,
  signal: AbortSignal,
  execute: DomainJobActionExecutor,
) => Promise<ActionResult>;

export type ApiActionHost = Omit<ActionHostContext, 'propose'> & {
  actions?: readonly { module: ModuleId | 'core'; action: ModuleAction }[];
  linkedReader?: (repositoryId: string) => Promise<ModuleActionContext['reader']>;
  access?: 'owner' | 'public';
  trackDomainJob?: DomainJobTracker;
  propose(operations: ChangeOperation[], evidence?: ProposalEvidence[], proposalId?: string, signal?: AbortSignal): Promise<ChangeProposal>;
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
  const proposeAs = async (
    projectId: string,
    snapshot: SnapshotId,
    operations: ChangeOperation[],
    source: ChangeProposal['source'],
    evidence?: ProposalEvidence[],
    requestedId?: string,
  ): Promise<ChangeProposal> =>
    store.propose(projectId, {
      id: requestedId ?? randomBytes(16).toString('hex'),
      snapshot,
      operations,
      source,
      ...(evidence?.length ? { evidence } : {}),
    });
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
  ): ApiActionHost => {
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
              actorId,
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
            ),
      propose: async (operations: ChangeOperation[], evidence?: ProposalEvidence[], proposalId?: string, proposalSignal?: AbortSignal) => {
        if (access === 'public') throw httpFailure(403, 'PUBLIC_PROPOSAL_DENIED', 'Public module requests cannot propose changes');
        if (source === 'mcp' && authorizeProposal) {
          await authorizeProposal();
        }
        if (proposalId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/u.test(proposalId))
          throw httpFailure(400, 'INVALID_PROPOSAL_ID', 'Proposal ID must contain 1 to 128 letters, numbers, underscores, or hyphens');
        const requestSignal = proposalSignal ?? signal;
        if (signal.aborted || requestSignal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Proposal request was cancelled');
        const proposal = await proposeAs(projectId, reader.snapshot, operations, source, evidence, proposalId);
        if (signal.aborted || requestSignal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Proposal request was cancelled');
        return proposal;
      },
      access,
    };
    type RecordScope = Parameters<NonNullable<ActionHostContext['readOwnModuleRecord']>>[0];
    const sameRecordScope = (scope: RecordScope): boolean =>
      scope.access === access && snapshotKey(scope.snapshot) === snapshotKey(reader.snapshot);
    const assertPublishingRecordScope = (scope: RecordScope, key: string): void => {
      if (scope.moduleId !== 'publishing' || !isPublishingRecordKey(key) || !sameRecordScope(scope)) {
        throw httpFailure(403, 'PUBLISHING_RECORD_SCOPE_DENIED', 'Publishing record access is limited to the selected project snapshot');
      }
    };
    const assertNlpRecordScope = (scope: RecordScope, key: string): void => {
      if (access !== 'owner' || key !== NLP_FEATURE_SETTINGS_KEY || !sameRecordScope(scope)) {
        throw httpFailure(403, 'NLP_RECORD_SCOPE_DENIED', 'NLP settings access is limited to the selected project snapshot');
      }
    };
    host.readOwnModuleRecord = async (scope, key, recordSignal) => {
      if (scope.moduleId === 'nlp') {
        assertNlpRecordScope(scope, key);
        if (recordSignal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Action request was cancelled');
        return store.readNlpFeatureSettingsSnapshotRecord(projectId, scope.snapshot);
      }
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
    if (access === 'owner' && (resolvePublishingAuthor || resolveNativeProposalActor)) {
      host.proposeOwnModuleRecord = async (scope, input, recordSignal) => {
        if (scope.moduleId === 'nlp') {
          assertNlpRecordScope(scope, input.key);
          if (!resolveNativeProposalActor) {
            throw httpFailure(403, 'AUTHOR_SESSION_REQUIRED', 'A verified actor is required to propose NLP settings');
          }
          const actorId = await resolveNativeProposalActor();
          if (recordSignal.aborted) throw httpFailure(499, 'ACTION_CANCELLED', 'Action request was cancelled');
          return store.proposeNlpFeatureSettingsSnapshotRecord(
            projectId,
            scope.snapshot,
            input,
            actorId,
            source === 'mcp' ? 'external-agent' : 'author',
          );
        }
        assertPublishingRecordScope(scope, input.key);
        if (!resolvePublishingAuthor || source === 'mcp') {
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
        const historyId = `domain:${id}`;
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
        if (!(await findAuthorizedProject(linkedProjectId, allowedProjectIds)))
          throw httpFailure(404, 'PROJECT_NOT_FOUND', 'Linked project was not found');
        return freshReader(linkedProjectId);
      };
    }
    return host;
  };
}
