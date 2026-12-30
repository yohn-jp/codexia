import type { ChangeSet } from '@codexia/persistence-contracts';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type Actor, createActor } from 'xstate';
import { createNativeReviewMachine } from './native-review-machine';
import { nativeReviewServices } from './native-review-services';

export type NativeReviewActor = Actor<ReturnType<typeof createNativeReviewMachine>>;

/**
 * 一覧と対象近傍が共有する作品ごとのレビュー状態。カードやパネルを閉じても、実行中の操作と結果の照合を続ける。
 */
export function useNativeReview(
  projectId: string,
  listeners: { onSettled(): void; onApplied(changeSet: ChangeSet): void },
): NativeReviewActor | null {
  const listenersRef = useRef(listeners);
  useLayoutEffect(() => {
    listenersRef.current = listeners;
  });
  const [review, setReview] = useState<{ projectId: string; actor: NativeReviewActor } | null>(null);
  useEffect(() => {
    const actor = createActor(createNativeReviewMachine(nativeReviewServices()), { input: { projectId } });
    const applied = new Set<string>();
    let sequence = 0;
    const subscription = actor.subscribe(({ context }) => {
      if (context.outcomeSequence === sequence) return;
      sequence = context.outcomeSequence;
      listenersRef.current.onSettled();
      const { outcome } = context;
      if (outcome?.kind !== 'confirmed' || outcome.detail?.changeSet.status !== 'applied' || !outcome.detail.receipt) return;
      if (applied.has(outcome.detail.changeSet.id)) return;
      applied.add(outcome.detail.changeSet.id);
      listenersRef.current.onApplied(outcome.detail.changeSet);
    });
    actor.start();
    setReview({ projectId, actor });
    return () => {
      subscription.unsubscribe();
      actor.stop();
    };
  }, [projectId]);
  return review?.projectId === projectId ? review.actor : null;
}
