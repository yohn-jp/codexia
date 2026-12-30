import { type AuthorReviewFeedItem, api } from '../api';
import type { NativeReviewServices } from './native-review-machine';

const PAGE_SIZE = 100;

/** 一覧と対象近傍のレビューは、同じ読取・承認・適用の経路を使う。 */
export function nativeReviewServices(): NativeReviewServices {
  return {
    load: async (idProject, ownerCanWrite, signal, pages = 1) => {
      if (!ownerCanWrite) {
        const { changeSets } = await api.nativeChangeSets(idProject, PAGE_SIZE, signal);
        return { changeSets, coreReviews: [], truncated: changeSets.length === PAGE_SIZE };
      }
      const items: AuthorReviewFeedItem[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < pages; page += 1) {
        const feed = await api.authorReviewFeed(idProject, PAGE_SIZE, signal, cursor);
        items.push(...feed.items);
        cursor = feed.nextCursor;
        if (!cursor) break;
      }
      if (items.some(item => item.projectId !== idProject)) throw new Error('提案の作品スコープが一致しません。');
      return {
        changeSets: items
          .filter((item): item is Extract<AuthorReviewFeedItem, { kind: 'native-change-set' }> => item.kind === 'native-change-set')
          .map(item => item.changeSet),
        coreReviews: items.filter(
          (item): item is Extract<AuthorReviewFeedItem, { kind: 'core-proposal' }> => item.kind === 'core-proposal',
        ),
        hasMore: Boolean(cursor),
      };
    },
    approve: (idProject, id, version, signal) => api.approveNativeChangeSet(idProject, id, version, signal),
    reject: (idProject, id, version, signal) => api.rejectNativeChangeSet(idProject, id, version, signal),
    apply: (idProject, id, version, signal) => api.applyNativeChangeSet(idProject, id, version, signal),
    list: async (idProject, signal) => (await api.nativeChangeSets(idProject, PAGE_SIZE, signal)).changeSets,
    get: (idProject, id, signal) => api.nativeChangeSet(idProject, id, signal),
  };
}
