import type { BackupConfiguration, BackupDraftInput } from './backup-client';

export type BackupProvider = 'google-drive' | 's3-compatible' | 'sftp';
export type BackupDestinationView = NonNullable<BackupConfiguration['active']>;

/** New Google Drive backup destinations are not offered (#2508); an existing one is still shown. */
export const selectableProviders = ['s3-compatible', 'sftp'] as const;
export type SelectableProvider = (typeof selectableProviders)[number];

export const providerLabels: Readonly<Record<BackupProvider, string>> = {
  'google-drive': 'Google Drive',
  's3-compatible': 'R2・S3 互換ストレージ',
  sftp: 'SFTP サーバー',
};
export const weekdays = ['日', '月', '火', '水', '木', '金', '土'] as const;

/** Where the encrypted repository lives: the folder, bucket or server, then the prefix inside it. */
export function repositoryPath(
  provider: BackupProvider,
  location: { folderName?: string; bucket?: string | null; host?: string; prefix: string },
) {
  const root = provider === 'google-drive' ? location.folderName : provider === 's3-compatible' ? location.bucket : location.host;
  return [root, location.prefix].filter(Boolean).join('/');
}

export const driveFolderUrl = (folderId: string) => `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;

export function scheduleLabel(view: Pick<BackupDestinationView, 'schedule' | 'maintenanceWindow'>) {
  if (view.schedule !== 'maintenance-window') return '無効（手動のみ）';
  const window = view.maintenanceWindow;
  if (!window) return '運用担当者が許可した保守時間帯';
  const days = window.daysOfWeek.length === 7 ? '毎日' : `毎週 ${window.daysOfWeek.map(day => weekdays[day]).join('・')}`;
  return `${days} ${window.start} から ${window.durationMinutes} 分（${window.timeZone}）`;
}

export function readText(data: FormData, key: string) {
  const value = data.get(key);
  return typeof value === 'string' ? value : '';
}

/** Builds the request for the selected provider only; no other provider's field can reach the payload. */
export function readDraft(data: FormData): BackupDraftInput | null {
  const days = readText(data, 'days');
  const generations = readText(data, 'generations');
  const provider = readText(data, 'provider');
  const credentialMode = readText(data, 'credentialMode');
  const offVmPolicy = readText(data, 'offVmPolicy');
  const schedule = readText(data, 'schedule');
  if ((offVmPolicy !== 'required' && offVmPolicy !== 'secondary') || (schedule !== 'disabled' && schedule !== 'maintenance-window')) {
    return null;
  }
  const windowId = readText(data, 'maintenanceWindowId');
  const common = {
    prefix: readText(data, 'prefix').trim(),
    offVmPolicy,
    schedule,
    resticPassword: readText(data, 'resticPassword'),
    ...(data.get('destinationConfirmed') ? { confirmed: true as const } : {}),
    ...(windowId
      ? {
          maintenanceWindow: {
            id: windowId,
            timeZone: readText(data, 'windowTimeZone'),
            start: readText(data, 'windowStart'),
            durationMinutes: Number(readText(data, 'windowDuration')),
            daysOfWeek: data.getAll('windowDay').map(Number),
          },
        }
      : {}),
    ...(days || generations
      ? { retentionRequest: { ...(days ? { days: Number(days) } : {}), ...(generations ? { generations: Number(generations) } : {}) } }
      : {}),
  } as const;
  if (provider === 'sftp') {
    const port = Number(readText(data, 'port'));
    const sftpKeyPassphrase = readText(data, 'sftpKeyPassphrase');
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return {
      ...common,
      provider,
      host: readText(data, 'host').trim().toLowerCase(),
      port,
      username: readText(data, 'username').trim(),
      ...(readText(data, 'hostKey') ? { hostKey: readText(data, 'hostKey').trim() } : {}),
      credentialMode: 'sealed-sftp-key',
      sftpPrivateKey: readText(data, 'sftpPrivateKey'),
      ...(sftpKeyPassphrase ? { sftpKeyPassphrase } : {}),
    };
  }
  if (provider !== 's3-compatible' || (credentialMode !== 'operator-role' && credentialMode !== 'sealed-access-key')) {
    return null;
  }
  const accessKeyId = readText(data, 'accessKeyId');
  const secretAccessKey = readText(data, 'secretAccessKey');
  const sessionToken = readText(data, 'sessionToken');
  return {
    ...common,
    provider,
    endpoint: readText(data, 'endpoint').trim(),
    region: readText(data, 'region').trim(),
    bucket: readText(data, 'bucket').trim(),
    addressing: 'path-style',
    credentialMode,
    ...(credentialMode === 'sealed-access-key' && (accessKeyId || secretAccessKey || sessionToken)
      ? { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }
      : {}),
  };
}

const secretFields = ['accessKeyId', 'secretAccessKey', 'sessionToken', 'sftpPrivateKey', 'sftpKeyPassphrase', 'resticPassword'];

export function clearSecretInputs(form: HTMLFormElement) {
  for (const name of secretFields) {
    const input = form.elements.namedItem(name);
    if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) input.value = '';
  }
}
