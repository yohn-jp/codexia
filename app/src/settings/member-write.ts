import { fetchMembers, type MemberList } from './member-client';
import { requireFreshOwnerPasskey } from './owner-reauthentication';
import { OwnerSecurityRequestError, outcomeWasUnconfirmed } from './owner-security-client';

/**
 * How one owner change ended. `not-sent` and `rejected` changed nothing; `unconfirmed` may have, so it is never resent
 * without the owner looking at the refetched list. `members` is `null` when that refetch failed.
 */
export type MemberWrite =
  | { readonly kind: 'not-sent'; readonly message: string }
  | { readonly kind: 'rejected'; readonly message: string; readonly members: MemberList | null }
  | { readonly kind: 'unconfirmed'; readonly message: string; readonly members: MemberList | null }
  | { readonly kind: 'saved'; readonly members: MemberList | null };

function rejectionText(error: unknown): string {
  if (!(error instanceof OwnerSecurityRequestError)) return '操作できませんでした。';
  if (error.code === 'MEMBER_INVITATION_PROVIDER_REQUIRED') return '先に外部IDプロバイダーを有効化してください。';
  if (error.code === 'MEMBER_ALREADY_EXISTS') return 'この対象はすでに利用者です。';
  if (error.code === 'MEMBER_INVITATION_NOT_FOUND') return 'この招待は見つかりません。一覧を確認してください。';
  if (error.code === 'MEMBER_NOT_FOUND') return 'この利用者は見つかりません。一覧を確認してください。';
  return `操作できませんでした（${error.code ?? error.status}）。`;
}

export async function writeMembers(action: () => Promise<unknown>): Promise<MemberWrite> {
  try {
    await requireFreshOwnerPasskey();
  } catch {
    return { kind: 'not-sent', message: 'パスキー認証を完了できませんでした。変更していません。' };
  }
  let failure: { kind: 'rejected' | 'unconfirmed'; message: string } | undefined;
  try {
    await action();
  } catch (error) {
    failure = outcomeWasUnconfirmed(error)
      ? { kind: 'unconfirmed', message: '操作結果を確認できませんでした。再取得した一覧を確認してください。' }
      : { kind: 'rejected', message: rejectionText(error) };
  }
  const members = await fetchMembers().catch(() => null);
  return failure ? { ...failure, members } : { kind: 'saved', members };
}
