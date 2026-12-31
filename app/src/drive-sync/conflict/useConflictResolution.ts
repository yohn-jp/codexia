import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, isVersionConflict } from '../../api-error';
import { messageOf } from '../../application/error-message';
import { driveSyncCandidateApplyPost, driveSyncCandidateGet } from '../../generated/http/client';
import type { DriveSyncCandidateResponse } from '../../generated/http/schemas';
import { type Choice, type Choices, compose, threeWaySegments } from './merge';

/** 全文を直接編集した案。`revisionId` と `external` はその案の元にした版。 */
interface Override {
  markdown: string;
  revisionId: string;
  external: string;
}

interface Draft {
  choices: Choices;
  override?: Override;
}

/** 閉じて開き直しても解決案を残す。原稿を含むため、ブラウザーの保存領域には書かない。 */
const drafts = new Map<string, Draft>();

const sameSource = (a: DriveSyncCandidateResponse, b: DriveSyncCandidateResponse) =>
  a.status === b.status &&
  a.current.revisionId === b.current.revisionId &&
  a.external === b.external &&
  a.base?.revisionId === b.base?.revisionId;

const changedNotice = '表示していた内容が更新されました。最新の差分を確認してから、もう一度確定してください。';

export function useConflictResolution(projectId: string, candidateId: string, onApplied: () => void) {
  const draftKey = `${projectId}/${candidateId}`;
  const [candidate, setCandidate] = useState<DriveSyncCandidateResponse>();
  const [draft, setDraft] = useState<Draft>(() => drafts.get(draftKey) ?? { choices: {} });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    driveSyncCandidateGet(projectId, candidateId, { signal: controller.signal })
      .then(setCandidate)
      .catch(cause => {
        if (!controller.signal.aborted) setError(messageOf(cause));
      });
    return () => controller.abort();
  }, [attempt, candidateId, projectId]);

  const update = useCallback(
    (next: (previous: Draft) => Draft) =>
      setDraft(previous => {
        const value = next(previous);
        drafts.set(draftKey, value);
        return value;
      }),
    [draftKey],
  );

  const segments = useMemo(
    () => (candidate ? threeWaySegments(candidate.base?.markdown, candidate.current.markdown, candidate.external) : []),
    [candidate],
  );
  const composed = useMemo(() => compose(segments, draft.choices), [segments, draft.choices]);
  const { override } = draft;
  const staleOverride = Boolean(
    candidate && override && (override.revisionId !== candidate.current.revisionId || override.external !== candidate.external),
  );
  const markdown = override?.markdown ?? composed.markdown;
  const ready = Boolean(candidate?.status === 'pending' && !staleOverride && (override || composed.unresolved === 0));

  const choose = (key: string, choice: Choice) => update(previous => ({ ...previous, choices: { ...previous.choices, [key]: choice } }));

  const source = () => ({ revisionId: candidate?.current.revisionId ?? '', external: candidate?.external ?? '' });
  /** 入力しても元にした版は変えない。版の更新後は `acceptOverride` で確認するまで確定できない。 */
  const editWhole = (value: string) =>
    update(previous => ({ ...previous, override: { ...source(), ...previous.override, markdown: value } }));
  const acceptOverride = () => update(previous => ({ ...previous, override: previous.override && { ...previous.override, ...source() } }));
  const discardOverride = () => update(({ choices }) => ({ choices }));

  /** 確定直前に版を取り直し、変わっていれば確定せず最新の差分を示す。 */
  const apply = async () => {
    if (!candidate || !ready || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const latest = await driveSyncCandidateGet(projectId, candidateId);
      if (!sameSource(candidate, latest)) {
        setCandidate(latest);
        setNotice(changedNotice);
        return;
      }
      await driveSyncCandidateApplyPost(projectId, candidateId, { expectedRevisionId: latest.current.revisionId, markdown });
      drafts.delete(draftKey);
      onApplied();
    } catch (cause) {
      if (cause instanceof ApiError && isVersionConflict(cause)) {
        setNotice(changedNotice);
        setAttempt(value => value + 1);
      } else {
        setError(messageOf(cause));
      }
    } finally {
      setBusy(false);
    }
  };

  return {
    candidate,
    segments,
    choices: draft.choices,
    unresolved: composed.unresolved,
    markdown,
    override,
    staleOverride,
    ready,
    busy,
    error,
    notice,
    choose,
    editWhole,
    acceptOverride,
    discardOverride,
    apply,
    reload: () => setAttempt(value => value + 1),
  };
}
