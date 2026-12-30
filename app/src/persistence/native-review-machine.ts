import type { ChangeSet, ChangeSetApplicationResult } from '@codexia/persistence-contracts';
import { assign, fromPromise, setup } from 'xstate';
import type { AuthorReviewFeedItem } from '../api';
import { isVersionConflict } from '../api-error';

export interface NativeReviewDetail {
  changeSet: ChangeSet;
  receipt?: ChangeSetApplicationResult;
}

export type NativeReviewAction = 'approve' | 'reject' | 'apply';

export interface NativeReviewOutcome {
  kind: 'confirmed' | 'conflict' | 'unauthorized' | 'forbidden' | 'unknown';
  changeSets?: ChangeSet[];
  detail?: NativeReviewDetail;
  message: string;
  /** The mutation may have reached the server, so an apply retry must reuse its version. */
  unresolved?: boolean;
}

export interface NativeReviewServices {
  load(
    projectId: string,
    canWrite: boolean,
    signal: AbortSignal,
    pages?: number,
  ): Promise<{
    changeSets: ChangeSet[];
    coreReviews: Array<Extract<AuthorReviewFeedItem, { kind: 'core-proposal' }>>;
    /** 一覧に続きがある。 */
    hasMore?: boolean;
    /** 続きを読めない経路で、件数の上限に達した。 */
    truncated?: boolean;
  }>;
  approve(projectId: string, id: string, version: number, signal: AbortSignal): Promise<{ changeSet: ChangeSet }>;
  reject(projectId: string, id: string, version: number, signal: AbortSignal): Promise<{ changeSet: ChangeSet }>;
  apply(projectId: string, id: string, version: number, signal: AbortSignal): Promise<ChangeSetApplicationResult>;
  list(projectId: string, signal: AbortSignal): Promise<ChangeSet[]>;
  get(projectId: string, id: string, signal: AbortSignal): Promise<NativeReviewDetail>;
}

interface NativeReviewContext {
  projectId: string;
  canWrite: boolean;
  selectedId: string;
  requestedId: string;
  detail: NativeReviewDetail | null;
  changeSets: ChangeSet[] | null;
  coreReviews: Array<Extract<AuthorReviewFeedItem, { kind: 'core-proposal' }>>;
  action: NativeReviewAction | null;
  message: string;
  /** 読み込む一覧のページ数。再読込でも読み込み済みの範囲を保つ。 */
  pages: number;
  hasMore: boolean;
  truncated: boolean;
  applyVersions: ReadonlyMap<string, number>;
  outcome: NativeReviewOutcome | null;
  outcomeSequence: number;
}

type NativeReviewEvent =
  | { type: 'LOAD.REQUESTED'; requestedId?: string; canWrite?: boolean; more?: boolean }
  | { type: 'SELECT.REQUESTED'; id: string }
  | { type: 'ACTION'; action: NativeReviewAction };

/** 最新ページの再取得で、読み込み済みの古い提案を一覧から落とさない。 */
function mergeRefreshed(loaded: ChangeSet[] | null, latest: ChangeSet[] | undefined, settled: ChangeSet | undefined): ChangeSet[] | null {
  if (!latest) return loaded && settled ? loaded.map(item => (item.id === settled.id ? settled : item)) : loaded;
  const ids = new Set(latest.map(item => item.id));
  const older = (loaded ?? []).filter(item => !ids.has(item.id));
  return [...latest, ...older].map(item => (settled && item.id === settled.id ? settled : item));
}

function statusOf(context: NativeReviewContext): ChangeSet['status'] | null {
  return context.detail?.changeSet.status ?? null;
}

function errorStatus(error: unknown): number | null {
  return error && typeof error === 'object' && 'status' in error && typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status
    : null;
}

function isRejection(error: unknown): boolean {
  const status = errorStatus(error);
  return status === 401 || status === 403 || isVersionConflict(error);
}

function messageFor(error: unknown, action: NativeReviewAction): string {
  const status = errorStatus(error);
  const text = isVersionConflict(error)
    ? `提案の状態または前提条件が更新されています。最新状態を再確認してください。${error instanceof Error && error.message ? ` ${error.message}` : ''}`
    : status === 401
      ? '認証を確認できません。再ログインしてから状態を再確認してください。'
      : status === 403
        ? 'この操作は許可されていません。ChangeSetの状態を再確認してください。'
        : error instanceof Error
          ? error.message
          : 'ChangeSetの処理結果を確認できませんでした。';
  if (action === 'apply') return `${text} 適用receiptをサーバーから照合しています。`;
  return `${text} 結果をサーバーから照合しています。`;
}

function errorTextForRead(error: unknown): string {
  const status = errorStatus(error);
  if (status === 401) return '認証を確認できません。再ログインしてから一覧を再取得してください。';
  if (status === 403) return 'この提案を読む権限がありません。';
  if (isVersionConflict(error))
    return `提案の状態が更新されています。最新状態を再取得してください。${error instanceof Error && error.message ? ` ${error.message}` : ''}`;
  if (status === null && error instanceof Error && !(error instanceof TypeError) && error.message) return error.message;
  return '提案の最新状態を読み込めませんでした。「最新状態を再確認」で読み込み直してください。';
}

/** 結果不明や読取失敗のdetailは旧versionの可能性があるため、再取得で確定するまで採否・適用しない。 */
export function reviewNeedsRefresh(snapshot: {
  matches(state: 'unknown' | 'readFailed' | 'conflict' | 'unauthorized' | 'forbidden'): boolean;
}): boolean {
  return (['unknown', 'readFailed', 'conflict', 'unauthorized', 'forbidden'] as const).some(state => snapshot.matches(state));
}

export function createNativeReviewMachine(services: NativeReviewServices) {
  return setup({
    types: {
      context: {} as NativeReviewContext,
      events: {} as NativeReviewEvent,
      input: {} as { projectId: string },
    },
    actors: {
      loadFeed: fromPromise(
        async ({
          input,
          signal,
        }: {
          input: { projectId: string; canWrite: boolean; requestedId: string; selectedId: string; pages: number };
          signal: AbortSignal;
        }) => {
          const {
            changeSets,
            coreReviews,
            hasMore = false,
            truncated = false,
          } = await services.load(input.projectId, input.canWrite, signal, input.pages);
          if (changeSets.some(item => item.projectId !== input.projectId)) throw new Error('提案の作品スコープが一致しません。');
          if (input.requestedId && !changeSets.some(item => item.id === input.requestedId)) {
            const { changeSet } = await services.get(input.projectId, input.requestedId, signal);
            if (changeSet.projectId !== input.projectId || changeSet.id !== input.requestedId)
              throw new Error('ChangeSet詳細の識別子が一致しません。');
            return { changeSets: [changeSet, ...changeSets], coreReviews, hasMore, truncated, selectedId: changeSet.id };
          }
          const selectedId =
            input.requestedId || (changeSets.some(item => item.id === input.selectedId) ? input.selectedId : (changeSets[0]?.id ?? ''));
          return { changeSets, coreReviews, hasMore, truncated, selectedId };
        },
      ),
      inspect: fromPromise(async ({ input, signal }: { input: { projectId: string; id: string }; signal: AbortSignal }) => {
        const detail = await services.get(input.projectId, input.id, signal);
        if (detail.changeSet.projectId !== input.projectId || detail.changeSet.id !== input.id)
          throw new Error('ChangeSet詳細の識別子が一致しません。');
        return detail;
      }),
      performAndReconcile: fromPromise(
        async ({
          input,
          signal,
        }: {
          input: { projectId: string; detail: NativeReviewDetail; action: NativeReviewAction; version: number };
          signal: AbortSignal;
        }): Promise<NativeReviewOutcome> => {
          const { projectId, detail, action, version } = input;
          let actionError: unknown;
          let actionResult: NativeReviewDetail | undefined;
          try {
            if (action === 'approve') actionResult = await services.approve(projectId, detail.changeSet.id, version, signal);
            else if (action === 'reject') actionResult = await services.reject(projectId, detail.changeSet.id, version, signal);
            else {
              const receipt = await services.apply(projectId, detail.changeSet.id, version, signal);
              if (
                receipt.changeSet.projectId !== projectId ||
                receipt.changeSet.id !== detail.changeSet.id ||
                receipt.changeSet.status !== 'applied'
              ) {
                throw new Error('適用receiptの識別子または状態が一致しません。');
              }
              actionResult = { changeSet: receipt.changeSet, receipt };
            }
          } catch (error) {
            actionError = error;
          }

          try {
            const [changeSets, authoritative] = await Promise.all([
              services.list(projectId, signal).catch(() => undefined),
              services.get(projectId, detail.changeSet.id, signal),
            ]);
            if (authoritative.changeSet.projectId !== projectId || authoritative.changeSet.id !== detail.changeSet.id) {
              throw new Error('ChangeSet詳細の識別子が一致しません。');
            }
            const list = changeSets?.every(item => item.projectId === projectId) ? changeSets : undefined;
            const listRefreshMessage = list ? '' : ' 最新の一覧は再取得してください。';
            const result = authoritative;
            const denied = errorStatus(actionError) === 401 || errorStatus(actionError) === 403;
            const confirmed =
              !denied &&
              (action === 'apply'
                ? result.changeSet.status === 'applied' && Boolean(result.receipt)
                : result.changeSet.status === (action === 'approve' ? 'approved' : 'rejected'));
            return {
              kind: confirmed
                ? 'confirmed'
                : errorStatus(actionError) === 401
                  ? 'unauthorized'
                  : errorStatus(actionError) === 403
                    ? 'forbidden'
                    : actionError && isVersionConflict(actionError)
                      ? 'conflict'
                      : 'unknown',
              changeSets: list,
              detail: result,
              message: confirmed
                ? action === 'approve'
                  ? `承認を確認しました。適用は別の明示操作です。${listRefreshMessage}`
                  : action === 'reject'
                    ? `却下を確認しました。正本への変更はありません。${listRefreshMessage}`
                    : result.receipt?.replayed
                      ? `適用receiptを再確認しました。${listRefreshMessage}`
                      : `適用receiptを確認しました。${listRefreshMessage}`
                : action === 'apply' && result.changeSet.status === 'approved' && !denied && !isVersionConflict(actionError)
                  ? '適用receiptはまだ確認できません。再試行は同じChangeSet versionで行います。'
                  : messageFor(actionError ?? new Error('要求後の状態を確認できませんでした。'), action),
            };
          } catch (refreshError) {
            if (
              !actionError &&
              actionResult &&
              actionResult.changeSet.projectId === projectId &&
              actionResult.changeSet.id === detail.changeSet.id &&
              (action === 'apply'
                ? actionResult.changeSet.status === 'applied' && Boolean(actionResult.receipt)
                : actionResult.changeSet.status === (action === 'approve' ? 'approved' : 'rejected'))
            ) {
              return {
                kind: 'confirmed',
                detail: actionResult,
                message:
                  action === 'apply'
                    ? '適用receiptを確認しました。最新の一覧は再取得してください。'
                    : action === 'approve'
                      ? '承認を確認しました。適用は別の明示操作です。最新の一覧は再取得してください。'
                      : '却下を確認しました。最新の一覧は再取得してください。',
              };
            }
            // A lost response must not hide that the follow-up read was refused.
            const cause = !isRejection(actionError) && isRejection(refreshError) ? refreshError : (actionError ?? refreshError);
            return {
              kind:
                errorStatus(cause) === 401
                  ? 'unauthorized'
                  : errorStatus(cause) === 403
                    ? 'forbidden'
                    : isVersionConflict(cause)
                      ? 'conflict'
                      : 'unknown',
              message: `${messageFor(cause, action)} 最新状態の再確認を押してください。`,
              unresolved: !isRejection(actionError),
            };
          }
        },
      ),
    },
    guards: {
      outcomeUnknown: ({ context }) => context.outcome?.kind === 'unknown',
      outcomeConflict: ({ context }) => context.outcome?.kind === 'conflict',
      outcomeUnauthorized: ({ context }) => context.outcome?.kind === 'unauthorized',
      outcomeForbidden: ({ context }) => context.outcome?.kind === 'forbidden',
      readUnauthorized: ({ event }) => 'error' in event && errorStatus(event.error) === 401,
      readForbidden: ({ event }) => 'error' in event && errorStatus(event.error) === 403,
      readConflict: ({ event }) => 'error' in event && isVersionConflict(event.error),
      canApprove: ({ context, event }) => event.type === 'ACTION' && event.action === 'approve' && statusOf(context) === 'proposed',
      canReject: ({ context, event }) => event.type === 'ACTION' && event.action === 'reject' && statusOf(context) === 'proposed',
      canApply: ({ context, event }) => event.type === 'ACTION' && event.action === 'apply' && statusOf(context) === 'approved',
    },
    actions: {
      recordReadError: assign(({ event }) => ({ message: 'error' in event ? errorTextForRead(event.error) : '' })),
      beginLoad: assign(({ context, event }) => ({
        message: '',
        requestedId: event.type === 'LOAD.REQUESTED' ? (event.requestedId ?? '') : '',
        canWrite: event.type === 'LOAD.REQUESTED' ? (event.canWrite ?? context.canWrite) : context.canWrite,
        pages: event.type === 'LOAD.REQUESTED' && event.more ? context.pages + 1 : context.pages,
      })),
      beginInspect: assign(({ event }) => (event.type === 'SELECT.REQUESTED' ? { selectedId: event.id, detail: null, message: '' } : {})),
      beginAction: assign(({ context, event }) => {
        if (event.type !== 'ACTION' || !context.detail) return {};
        const { id, version } = context.detail.changeSet;
        const applyVersions = new Map(context.applyVersions);
        if (event.action === 'apply' && !applyVersions.has(id)) applyVersions.set(id, version);
        return { action: event.action, message: '', outcome: null, applyVersions };
      }),
    },
  }).createMachine({
    id: 'nativeChangeSetReview',
    initial: 'idle',
    context: ({ input }) => ({
      projectId: input.projectId,
      canWrite: false,
      selectedId: '',
      requestedId: '',
      detail: null,
      changeSets: null,
      coreReviews: [],
      action: null,
      message: '',
      pages: 1,
      hasMore: false,
      truncated: false,
      applyVersions: new Map(),
      outcome: null,
      outcomeSequence: 0,
    }),
    states: {
      idle: {
        on: {
          'LOAD.REQUESTED': { target: 'loading', actions: 'beginLoad' },
          'SELECT.REQUESTED': { target: 'inspecting', actions: 'beginInspect' },
          ACTION: [
            { guard: 'canApprove', target: 'working', actions: 'beginAction' },
            { guard: 'canReject', target: 'working', actions: 'beginAction' },
            { guard: 'canApply', target: 'working', actions: 'beginAction' },
          ],
        },
      },
      unknown: {
        on: {
          'LOAD.REQUESTED': { target: 'loading', actions: 'beginLoad' },
          'SELECT.REQUESTED': { target: 'inspecting', actions: 'beginInspect' },
          ACTION: [
            { guard: 'canApprove', target: 'working', actions: 'beginAction' },
            { guard: 'canReject', target: 'working', actions: 'beginAction' },
            { guard: 'canApply', target: 'working', actions: 'beginAction' },
          ],
        },
      },
      conflict: {
        on: {
          'LOAD.REQUESTED': { target: 'loading', actions: 'beginLoad' },
          'SELECT.REQUESTED': { target: 'inspecting', actions: 'beginInspect' },
        },
      },
      confirmed: {
        on: {
          'LOAD.REQUESTED': { target: 'loading', actions: 'beginLoad' },
          'SELECT.REQUESTED': { target: 'inspecting', actions: 'beginInspect' },
          ACTION: [
            { guard: 'canApprove', target: 'working', actions: 'beginAction' },
            { guard: 'canReject', target: 'working', actions: 'beginAction' },
            { guard: 'canApply', target: 'working', actions: 'beginAction' },
          ],
        },
      },
      working: {
        invoke: {
          src: 'performAndReconcile',
          input: ({ context }) => {
            const { action, applyVersions, detail, projectId } = context;
            if (!action || !detail) throw new Error('ChangeSet操作の対象がありません。');
            const { id, version } = detail.changeSet;
            return { projectId, detail, action, version: action === 'apply' ? (applyVersions.get(id) ?? version) : version };
          },
          onDone: {
            target: 'settling',
            actions: assign(({ context, event }) => {
              const outcome = event.output as NativeReviewOutcome;
              const applyVersions = new Map(context.applyVersions);
              if (context.action === 'apply' && outcome.kind !== 'unknown' && !outcome.unresolved) applyVersions.delete(context.selectedId);
              return {
                outcome,
                outcomeSequence: context.outcomeSequence + 1,
                detail: outcome.detail ?? context.detail,
                changeSets: mergeRefreshed(context.changeSets, outcome.changeSets, outcome.detail?.changeSet),
                message: outcome.message,
                applyVersions,
              };
            }),
          },
          onError: {
            target: 'settling',
            actions: assign(({ context, event }) => ({
              outcome: { kind: 'unknown', message: messageFor(event.error, context.action ?? 'apply') } satisfies NativeReviewOutcome,
              outcomeSequence: context.outcomeSequence + 1,
              message: messageFor(event.error, context.action ?? 'apply'),
            })),
          },
        },
      },
      loading: {
        on: { 'LOAD.REQUESTED': { target: 'loading', reenter: true, actions: 'beginLoad' } },
        invoke: {
          src: 'loadFeed',
          input: ({ context }) => ({
            projectId: context.projectId,
            canWrite: context.canWrite,
            requestedId: context.requestedId,
            selectedId: context.selectedId,
            pages: context.pages,
          }),
          onDone: {
            target: 'inspectLoaded',
            actions: assign(({ event }) => {
              const result = event.output as {
                changeSets: ChangeSet[];
                coreReviews: NativeReviewContext['coreReviews'];
                hasMore: boolean;
                truncated: boolean;
                selectedId: string;
              };
              return {
                changeSets: result.changeSets,
                coreReviews: result.coreReviews,
                hasMore: result.hasMore,
                truncated: result.truncated,
                selectedId: result.selectedId,
                detail: null,
                outcome: null,
                message: '',
              };
            }),
          },
          onError: { target: 'readFailed', actions: 'recordReadError' },
        },
      },
      inspectLoaded: {
        always: [{ guard: ({ context }) => Boolean(context.selectedId), target: 'inspecting' }, { target: 'idle' }],
      },
      inspecting: {
        on: {
          'LOAD.REQUESTED': { target: 'loading', actions: 'beginLoad' },
          'SELECT.REQUESTED': { target: 'inspecting', reenter: true, actions: 'beginInspect' },
        },
        invoke: {
          src: 'inspect',
          input: ({ context }) => ({ projectId: context.projectId, id: context.selectedId }),
          onDone: [
            {
              guard: ({ context, event }) =>
                context.applyVersions.has(event.output.changeSet.id) &&
                event.output.changeSet.status === 'applied' &&
                Boolean(event.output.receipt),
              target: 'confirmed',
              actions: assign(({ context, event }) => {
                const detail = event.output;
                const applyVersions = new Map(context.applyVersions);
                applyVersions.delete(detail.changeSet.id);
                const message = '適用receiptを再確認しました。';
                return {
                  detail,
                  applyVersions,
                  outcome: { kind: 'confirmed', detail, message } satisfies NativeReviewOutcome,
                  outcomeSequence: context.outcomeSequence + 1,
                  message,
                };
              }),
            },
            {
              target: 'idle',
              actions: assign(({ event }) => ({ detail: event.output, outcome: null, message: '' })),
            },
          ],
          onError: { target: 'readFailed', actions: 'recordReadError' },
        },
      },
      settling: {
        always: [
          { guard: 'outcomeUnknown', target: 'unknown' },
          { guard: 'outcomeConflict', target: 'conflict' },
          { guard: 'outcomeUnauthorized', target: 'unauthorized' },
          { guard: 'outcomeForbidden', target: 'forbidden' },
          { target: 'confirmed' },
        ],
      },
      readFailed: {
        always: [
          { guard: 'readUnauthorized', target: 'unauthorized' },
          { guard: 'readForbidden', target: 'forbidden' },
          { guard: 'readConflict', target: 'conflict' },
        ],
        on: {
          'LOAD.REQUESTED': { target: 'loading', actions: 'beginLoad' },
          'SELECT.REQUESTED': { target: 'inspecting', actions: 'beginInspect' },
        },
      },
      unauthorized: {
        on: {
          'LOAD.REQUESTED': { target: 'loading', actions: 'beginLoad' },
          'SELECT.REQUESTED': { target: 'inspecting', actions: 'beginInspect' },
        },
      },
      forbidden: {
        on: {
          'LOAD.REQUESTED': { target: 'loading', actions: 'beginLoad' },
          'SELECT.REQUESTED': { target: 'inspecting', actions: 'beginInspect' },
        },
      },
    },
  });
}
