import { useState } from 'react';
import { ApiError } from '../api-error';
import { requireFreshBackupOwner } from './backup-actions';
import { backupConsoleClient } from './backup-client';

type Started = Awaited<ReturnType<typeof backupConsoleClient.startGoogleDevice>>;
type Poll = Awaited<ReturnType<typeof backupConsoleClient.pollGoogleDevice>>;
export type GoogleAuthorization = Started & Omit<Poll, 'state'> & { revision: number; state: Poll['state'] };

/**
 * The one-time Drive authorization. It lives in page memory only, so closing and reopening the setup dialog keeps it
 * while a reload, a consumed flow or a newer revision requires authorizing again.
 */
export function useGoogleAuthorization() {
  const [flow, setFlow] = useState<GoogleAuthorization | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function run(action: () => Promise<void>, failure: (error: unknown) => string) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (caught) {
      setError(failure(caught));
    } finally {
      setBusy(false);
    }
  }

  return {
    flow,
    busy,
    error,
    reset() {
      setFlow(null);
      setError('');
    },
    start: (revision: number, credentials?: { clientId: string; clientSecret: string }) =>
      run(async () => {
        await requireFreshBackupOwner();
        setFlow({ ...(await backupConsoleClient.startGoogleDevice(revision, credentials)), revision, state: 'pending' });
      }, startFailure),
    poll: () =>
      run(async () => {
        if (flow?.state !== 'pending') return;
        const result = await backupConsoleClient.pollGoogleDevice(flow.flowId, flow.revision);
        setFlow({ ...flow, ...result });
      }, pollFailure),
    cancel: () =>
      run(
        async () => {
          if (!flow) return;
          setFlow(null);
          await backupConsoleClient.cancelGoogleDevice(flow.flowId, flow.revision);
        },
        () => '取消を確認できませんでした。認可は保存しない限り使われず、有効期限で失効します。',
      ),
  };
}

function startFailure(error: unknown) {
  if (!(error instanceof ApiError)) return 'パスキーでの再認証または通信を確認できませんでした。もう一度接続してください。';
  if (error.code === 'BACKUP_GOOGLE_FLOW_IN_PROGRESS') return '別の認可を開始しています。少し待ってから再接続してください。';
  if (error.status === 412) return '別の操作で設定が更新されました。この画面を閉じて開き直してください。';
  if (error.status === 401 || error.status === 403) return '所有者セッションを確認できませんでした。サインインし直してください。';
  if (error.status === 422) return 'クライアント ID とシークレットを確認してください。';
  return 'Google で認証コードを発行できませんでした。クライアントの種類が「テレビと入力機能が限られたデバイス」であることと通信を確認してください。';
}

function pollFailure(error: unknown) {
  if (error instanceof ApiError && error.status === 412)
    return '別の操作で設定が更新されたため、この認可は使えません。取り消してから再接続してください。';
  return '認可状態を確認できませんでした。通信を確認して、もう一度確認してください。';
}
