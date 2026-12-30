import { type AuthorReviewFeedItem, api } from '../api';
import type { NativeReviewServices } from './native-review-machine';

/** 一覧と対象近傍のレビューは、同じ読取・承認・適用の経路を使う。 */
export function nativeReviewServices(): NativeReviewServices {
  return {
    load: async (idProject, ownerCanWrite, includeCore, signal) => {
      const feed = ownerCanWrite ? await api.authorReviewFeed(idProject, 100, signal) : null;
      const changeSets = feed
        ? feed.items
            .filter((item): item is Extract<AuthorReviewFeedItem, { kind: 'native-change-set' }> => item.kind === 'native-change-set')
            .map(item => item.changeSet)
        : (await api.nativeChangeSets(idProject, 100, signal)).changeSets;
      if (feed?.items.some(item => item.projectId !== idProject)) throw new Error('提案の作品スコープが一致しません。');
      const coreReviews = includeCore
        ? (feed?.items.filter((item): item is Extract<AuthorReviewFeedItem, { kind: 'core-proposal' }> => item.kind === 'core-proposal') ??
          [])
        : [];
      return { changeSets, coreReviews };
    },
    approve: (idProject, id, version, signal) => api.approveNativeChangeSet(idProject, id, version, signal),
    reject: (idProject, id, version, signal) => api.rejectNativeChangeSet(idProject, id, version, signal),
    apply: (idProject, id, version, signal) => api.applyNativeChangeSet(idProject, id, version, signal),
    list: async (idProject, signal) => (await api.nativeChangeSets(idProject, 100, signal)).changeSets,
    get: (idProject, id, signal) => api.nativeChangeSet(idProject, id, signal),
  };
}
