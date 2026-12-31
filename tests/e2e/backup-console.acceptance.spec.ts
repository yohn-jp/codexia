import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { signInLabels } from '../../app/src/sign-in-labels.js';
import { BackupConsoleExecutor } from '../../packages/api/src/backup-console-executor.js';
import type { BackupPolicy } from '../../packages/api/src/backup-console-routes.js';
import { BackupConsoleStore } from '../../packages/api/src/backup-console-store.js';
import { backupCredentialKeyId } from '../../packages/api/src/backup-credential-envelope.js';
import { createServer as createApiServer } from '../../packages/api/src/server.js';
import {
  assertDisposableAuthFixtureDatabaseUrl,
  type BetterAuthFixture,
  startBetterAuthFixture,
} from '../../packages/api/test/fixtures/better-auth-server.js';
import { startSshServer } from '../../packages/api/test/fixtures/sshd.js';
import { convergeBackupSchema, initializeFreshPostgresSchema } from '../../packages/persistence-postgres/src/schema.js';

const desktop = resolve('app/dist/desktop');
const revision = 7;
const probeId = '00000000-0000-4000-8000-000000000001';
const runId = '00000000-0000-4000-8000-000000000002';
/** A well-formed wire-format public key; the dialog rejects a blob whose key type does not match. */
const wireHostKey = `ssh-ed25519 ${Buffer.from(`\0\0\0\u000bssh-ed25519\0\0\0 ${'k'.repeat(32)}`, 'latin1').toString('base64')}`;
const now = '2026-11-27T00:00:00.000Z';
const activation = {
  kind: 'activate',
  revision,
  probeId,
  requestId: '00000000-0000-4000-8000-000000000004',
  resultId: '00000000-0000-4000-8000-000000000005',
};

test.describe.configure({ timeout: 30_000 });

test('Backup Console displays fixture-backed evidence and recovers a lost probe response after a reload', async ({
  context,
  page,
}, testInfo) => {
  const server = await serveDesktop();
  try {
    const { origin } = server;
    const config = {
      provider: 's3-compatible' as const,
      endpoint: 'https://backup.example.test',
      region: 'us-east-1',
      bucket: 'co…',
      prefix: 'testing',
      credentialConfigured: true,
      scheduleWindowAvailable: false,
      googleDriveAvailable: false,
      revision,
      draft: {
        provider: 's3-compatible',
        endpoint: 'https://backup.example.test',
        region: 'us-east-1',
        bucket: 'co…',
        prefix: 'testing',
        credentialConfigured: true,
        revision,
        addressing: 'path-style',
        retentionRequest: { days: 14 },
        credentialMode: 'sealed-access-key',
        offVmPolicy: 'required',
        schedule: 'disabled',
        resticPasswordStoredExternally: true,
      },
      active: null,
    };
    let latestRevision = revision;
    let activeFixture = false;
    let runOrDisableWrites = 0;
    let draftWrites = 0;
    let authSequence = 0;
    const requestedDays = 14;
    await page.addInitScript(() => {
      Object.defineProperty(navigator.credentials, 'get', {
        value: async () => {
          // Synthetic assertion for this browser state-machine fixture only.
          const bytes = new Uint8Array([1, 2, 3]).buffer;
          return {
            id: 'AQID',
            rawId: bytes,
            authenticatorAttachment: 'platform',
            type: 'public-key',
            getClientExtensionResults: () => ({}),
            response: { authenticatorData: bytes, clientDataJSON: bytes, signature: bytes },
          };
        },
      });
    });
    let probe: { requestId: string; status: 'QUEUED' | 'PASSED' } | null = null;
    const postedProbeIds: string[] = [];
    const probeLookupIds: string[] = [];
    let probeAvailable = false;
    const run = {
      runId,
      requestId: '00000000-0000-4000-8000-000000000003',
      revision,
      maintenanceWindowId: 'fixture-window',
      phase: 'complete',
      status: 'REMOTE_VERIFIED',
      reasonCode: null,
      sourceSha: 'a'.repeat(40),
      imageDigest: `sha256:${'b'.repeat(64)}`,
      candidateSourceSha: null,
      candidateImageDigest: null,
      manifestSha256: 'c'.repeat(64),
      offVmConfirmation: { offVmMethod: 's3', receiptSha256: 'd'.repeat(64), markerSha256: 'e'.repeat(64) },
      createdAt: now,
      observedAt: now,
    };
    await page.route(`${origin}/api/**`, async route => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      expect(request.headers().authorization).toBeUndefined();
      if (path === '/api/auth/codexia/owner-session') {
        await route.fulfill({ json: { authenticated: true } });
      } else if (path === '/api/auth/get-session') {
        await route.fulfill({
          json: authSequence === 0 ? null : { session: { token: `fixture-session-${authSequence}` }, user: { id: 'fixture' } },
        });
      } else if (path === '/api/auth/passkey/generate-authenticate-options') {
        await route.fulfill({ json: { challenge: 'AQID', rpId: '127.0.0.1', allowCredentials: [] } });
      } else if (path === '/api/auth/passkey/verify-authentication') {
        authSequence += 1;
        await route.fulfill({ json: { session: { token: `fixture-session-${authSequence}` }, user: { id: 'fixture' } } });
      } else if (path === '/api/console/backups/config') {
        await route.fulfill({
          json: {
            ...config,
            revision: latestRevision,
            draft: { ...config.draft, revision: latestRevision },
            active: activeFixture ? { ...config.draft, revision: latestRevision } : null,
          },
        });
      } else if (path === '/api/console/backups/config/draft' && request.method() === 'PUT') {
        expect(request.headers()['x-codexia-csrf']).toBe('1');
        const body = request.postDataJSON();
        expect(body.bucket).toBe('codexia-fixture');
        if (draftWrites++ === 0) {
          expect(request.headers()['if-match']).toBe('"7"');
          expect(body.accessKeyId).toBe('fixture-input-id');
          expect(body.secretAccessKey).toBe('fixture-input-key');
          latestRevision += 1;
          await route.fulfill({ status: 412, json: { error: 'BACKUP_REVISION_CHANGED', code: 'BACKUP_REVISION_CHANGED' } });
        } else {
          expect(request.headers()['if-match']).toBe('"8"');
          expect(body.secretAccessKey).toBe('fixture-new-key');
          await route.fulfill({ status: 403, json: { error: 'BACKUP_OWNER_SESSION_REQUIRED', code: 'BACKUP_OWNER_SESSION_REQUIRED' } });
        }
      } else if (path === '/api/console/backups/status') {
        const requestId = url.searchParams.get('requestId');
        let operation:
          | {
              operationId: string;
              requestId?: string | null;
              revision: number;
              phase: 'probe' | 'activate';
              status?: 'QUEUED' | 'PASSED' | 'APPLIED';
              reasonCode: null;
              observedAt: string;
            }
          | undefined;
        if (probe && requestId === probe.requestId) {
          probeLookupIds.push(requestId);
          if (!probeAvailable) return route.abort();
          operation = { operationId: probeId, revision, phase: 'probe', reasonCode: null, observedAt: now, ...probe };
        } else if (requestId === activation.requestId) {
          operation = {
            operationId: activation.resultId,
            requestId,
            revision,
            phase: 'activate',
            status: 'APPLIED',
            reasonCode: null,
            observedAt: now,
          };
        }
        await route.fulfill({
          json: {
            enabled: activeFixture,
            status: activeFixture ? 'ACTIVE' : 'DISABLED',
            activeRevision: activeFixture ? latestRevision : null,
            degraded: false,
            appliedAt: null,
            staging: 'unknown',
            lastVerifiedOffVmBackup: 'unknown',
            restoreDrill: 'unknown',
            ...(operation ? { operation } : {}),
          },
        });
      } else if (path === '/api/console/backups/config/probes' && request.method() === 'POST') {
        expect(request.headers()['x-codexia-csrf']).toBe('1');
        expect(request.postDataJSON()).toEqual({ revision });
        const requestId = request.headers()['idempotency-key'] ?? '';
        expect(requestId).not.toBe('');
        postedProbeIds.push(requestId);
        probe = { requestId, status: 'QUEUED' };
        // Commit the fixture operation and drop the response before the browser learns the probe ID.
        await route.abort();
      } else if (path === `/api/console/backups/config/probes/${probeId}` && probe) {
        if (!probeAvailable) return route.abort();
        await route.fulfill({
          json: {
            probeId,
            operationId: probeId,
            revision,
            phase: 'probe',
            reasonCode: null,
            evidence: probe.status === 'PASSED' ? { bucketVersioning: 'enabled', objectLock: 'enabled', defaultRetentionDays: 30 } : null,
            observedAt: now,
            ...probe,
          },
        });
      } else if (request.method() === 'POST' && (path === '/api/console/backups/runs' || path === '/api/console/backups/config/disable')) {
        runOrDisableWrites += 1;
        await route.abort();
      } else if (path === '/api/console/backups/runs') {
        await route.fulfill({ json: { runs: [run], nextCursor: null } });
      } else if (path === `/api/console/backups/runs/${runId}`) {
        await route.fulfill({ json: run });
      } else if (path === '/api/console/backups/recovery') {
        await route.fulfill({
          json: {
            status: 'unknown',
            restoreDrill: 'unknown',
            lastVerifiedOffVmBackup: run,
            missingConditions: ['independent_restore_drill_for_latest_backup'],
          },
        });
      } else {
        await route.fulfill({ status: 404, json: { error: 'FIXTURE_UNEXPECTED_REQUEST' } });
      }
    });

    await page.goto(`${origin}/console/backups`);
    await expect(page.getByRole('heading', { name: '保全状況' })).toBeVisible();
    await expect(page.locator('form[action="/api/console/backups/runs"]')).toHaveCount(0);
    const dialog = page.getByRole('dialog', { name: 'バックアップの設定' });
    const next = dialog.getByRole('button', { name: '次へ' });
    await page.getByRole('button', { name: '保存先を設定' }).click();
    await next.click();
    await expect(page.getByLabel('アクセスキー ID')).toHaveValue('');
    await expect(page.getByLabel('シークレットアクセスキー')).toHaveValue('');
    await expect(page.getByLabel('バケット（必須）')).toHaveValue('');
    await page.screenshot({ path: testInfo.outputPath('destination.png') });
    await page.goto(`${origin}/console/backups/verification`);
    const probeButton = page.getByRole('button', { name: '接続検証を要求' });
    await probeButton.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('受付結果未確認', { exact: true })).toBeVisible();
    await expect(page.getByText('この設定を適用済み', { exact: true })).toHaveCount(0);
    expect(postedProbeIds).toHaveLength(1);

    await page.reload();
    await expect(
      page.getByRole('alert').getByText('接続または結果を確認できません。通信を確認して状態を再取得してください。'),
    ).toBeVisible();
    expect(postedProbeIds).toHaveLength(1);
    probeAvailable = true;
    await page.getByRole('dialog').getByRole('button', { name: '状態を更新' }).click();
    await expect(page.getByText('受付済み', { exact: true })).toBeVisible();
    expect(probeLookupIds).toContain(postedProbeIds[0]);
    if (!probe) throw new Error('Expected a submitted probe');
    (probe as { status: 'QUEUED' | 'PASSED' }).status = 'PASSED';
    await page.getByRole('dialog').getByRole('button', { name: '状態を更新' }).click();
    await expect(page.getByText('接続検証に合格', { exact: true })).toBeVisible();
    expect(postedProbeIds).toHaveLength(1);
    await expect(page.getByText(`${requestedDays} 日 / 世代数の指定なし`, { exact: true })).toBeVisible();
    await expect(page.getByText('30 日', { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('verification.png') });

    // A historical activation receipt must not override the live disabled configuration.
    await page.evaluate(value => sessionStorage.setItem('codexia:backup-console:activate', JSON.stringify(value)), activation);
    await page.reload();
    await expect(page.getByText('設定反映済み', { exact: true })).toBeVisible();
    await expect(page.getByText('現在は未適用', { exact: true })).toBeVisible();
    await expect(page.getByText('この設定を適用済み', { exact: true })).toHaveCount(0);

    await page.goto(`${origin}/console/backups/destination`);
    await next.click();
    await page.getByLabel('許可された HTTPS オリジン（必須）').fill('https://backup.example.test');
    await page.getByLabel('バケット（必須）').fill('codexia-fixture');
    await page.getByLabel('アクセスキー ID').fill('fixture-input-id');
    await page.getByLabel('シークレットアクセスキー').fill('fixture-input-key');
    await next.click();
    await page.getByLabel('Restic 復旧パスワード（必須）').fill('R'.repeat(43));
    await page.getByRole('checkbox', { name: '復旧パスワードを VM 外の安全な場所へ保存しました' }).check();
    await next.click();
    const save = page.getByRole('button', { name: 'パスキーで再認証して設定案を保存' });
    await save.click();
    await expect(page.getByRole('alert')).toHaveText('別の操作で設定案が更新されました。最新の設定を確認してください。');
    await expect(page.getByLabel('アクセスキー ID')).toHaveValue('');
    await expect(page.getByLabel('シークレットアクセスキー')).toHaveValue('');
    await expect(page.getByLabel('バケット（必須）')).toHaveValue('codexia-fixture');
    await expect(save).toBeDisabled();
    await page.getByRole('button', { name: '最新のリビジョンを確認' }).click();
    await expect(page.getByText('最新の設定案はリビジョン 8 です。入力内容を保持しています。')).toBeVisible();
    await expect(save).toBeDisabled();
    await page.getByRole('button', { name: 'このリビジョンに対して入力を使う' }).click();
    await page.getByLabel('アクセスキー ID').fill('fixture-new-id');
    await page.getByLabel('シークレットアクセスキー').fill('fixture-new-key');
    await next.click();
    await page.getByLabel('Restic 復旧パスワード（必須）').fill('R'.repeat(43));
    await page.getByRole('checkbox', { name: '復旧パスワードを VM 外の安全な場所へ保存しました' }).check();
    await next.click();
    await save.click();
    await expect(page.getByRole('alert')).toHaveText('所有者セッションまたは操作の権限を確認できませんでした。');
    expect(draftWrites).toBe(2);

    await page.goto(`${origin}/console/backups/history?run=${runId}`);
    await expect(page.getByRole('heading', { name: '実行の詳細' })).toBeVisible();
    await expect(page.getByText('独立した保全証拠の SHA-256')).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'バックアップ管理' });
    await nav.getByRole('link', { name: '復旧の証拠' }).click();
    await expect(page.getByText('最新の保全点からの独立した復元試験')).toBeVisible();
    await expect(page.getByRole('button', { name: /本番の復元/u })).toHaveCount(0);

    // The overview does not render a live mutation form until its action is invoked.
    activeFixture = true;
    await page.goto(`${origin}/console/backups`);
    const manualAction = page.getByRole('button', { name: '手動バックアップ', exact: true });
    await expect(manualAction).toBeEnabled();
    const manualForm = page.locator('form[action="/api/console/backups/runs"]');
    const disableForm = page.locator('form[action="/api/console/backups/config/disable"]');
    await expect(manualForm).toHaveCount(0);
    await expect(disableForm).toHaveCount(0);
    await manualAction.click();
    await expect(page.getByRole('dialog').locator('form[action="/api/console/backups/runs"]')).toBeVisible();
    await expect(manualForm.locator('input[name="confirmed"]')).not.toBeChecked();
    await page.keyboard.press('Escape');
    await expect(manualForm).toHaveCount(0);
    await expect(manualAction).toBeFocused();
    await page.locator('details > summary').click();
    await page.getByRole('button', { name: '保存先を無効化', exact: true }).click();
    await expect(page.getByRole('dialog').locator('form[action="/api/console/backups/config/disable"]')).toBeVisible();
    await expect(disableForm.locator('input[name="confirmed"]')).not.toBeChecked();
    await page.keyboard.press('Escape');
    await expect(disableForm).toHaveCount(0);
    expect(runOrDisableWrites).toBe(0);
  } finally {
    try {
      await context.close();
    } finally {
      await server.close();
    }
  }
});

/** Fresh Passkey and owner session as the browser sees them; API behaviour comes from the test's own routes. */
async function passkeyFixture(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.credentials, 'get', {
      value: async () => {
        // Synthetic assertion for this browser state-machine fixture only.
        const bytes = new Uint8Array([1, 2, 3]).buffer;
        return {
          id: 'AQID',
          rawId: bytes,
          authenticatorAttachment: 'platform',
          type: 'public-key',
          getClientExtensionResults: () => ({}),
          response: { authenticatorData: bytes, clientDataJSON: bytes, signature: bytes },
        };
      },
    });
  });
}

test('Backup setup dialog offers no new Google Drive destination and saves only SFTP fields', async ({ context, page }, testInfo) => {
  const server = await serveDesktop();
  try {
    const { origin } = server;
    let authSequence = 0;
    let saved: Record<string, unknown> | null = null;
    const config = () => ({
      provider: null,
      endpoint: null,
      region: null,
      bucket: null,
      prefix: null,
      credentialConfigured: false,
      scheduleWindowAvailable: true,
      googleDriveAvailable: true,
      ownerManagedDestinations: true,
      revision: saved ? 1 : 0,
      draft: saved
        ? {
            provider: 'sftp',
            endpoint: null,
            region: null,
            bucket: null,
            prefix: 'codexia',
            addressing: null,
            host: 'backup.example.test',
            port: 22,
            username: 'codexia',
            credentialMode: 'sealed-sftp-key',
            credentialConfigured: true,
            offVmPolicy: 'required',
            schedule: 'disabled',
            resticPasswordStoredExternally: true,
            revision: 1,
          }
        : null,
      active: null,
    });
    await passkeyFixture(page);
    await page.route(`${origin}/api/**`, async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/api/auth/codexia/owner-session') await route.fulfill({ json: { authenticated: true } });
      else if (path === '/api/auth/get-session') {
        await route.fulfill({
          json: authSequence === 0 ? null : { session: { token: `fixture-session-${authSequence}` }, user: { id: 'fixture' } },
        });
      } else if (path === '/api/auth/passkey/generate-authenticate-options') {
        await route.fulfill({ json: { challenge: 'AQID', rpId: '127.0.0.1', allowCredentials: [] } });
      } else if (path === '/api/auth/passkey/verify-authentication') {
        authSequence += 1;
        await route.fulfill({ json: { session: { token: `fixture-session-${authSequence}` }, user: { id: 'fixture' } } });
      } else if (path === '/api/console/backups/config') await route.fulfill({ json: config() });
      else if (path === '/api/console/backups/config/draft') {
        saved = request.postDataJSON() as Record<string, unknown>;
        await route.fulfill({ json: config() });
      } else if (path === '/api/console/backups/status') {
        await route.fulfill({
          json: {
            enabled: false,
            status: 'DISABLED',
            activeRevision: null,
            degraded: false,
            appliedAt: null,
            staging: 'unknown',
            lastVerifiedOffVmBackup: 'unknown',
            restoreDrill: 'unknown',
          },
        });
      } else if (path === '/api/console/backups/runs') await route.fulfill({ json: { runs: [], nextCursor: null } });
      else await route.fulfill({ status: 404, json: { error: 'FIXTURE_UNEXPECTED_REQUEST' } });
    });

    await page.setViewportSize({ width: 390, height: 780 });
    await page.goto(`${origin}/console/backups`);
    await page.getByRole('button', { name: '保存先を設定' }).click();
    const dialog = page.getByRole('dialog', { name: 'バックアップの設定' });
    const next = dialog.getByRole('button', { name: '次へ' });
    const fits = () => dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 2);
    await expect(dialog.getByRole('radio', { name: 'Google Drive' })).toHaveCount(0);
    await dialog.getByRole('radio', { name: 'SFTP サーバー' }).check();
    await next.click();
    await dialog.getByText('SFTP のホスト鍵と SSH 鍵を用意する手順').click();
    await expect(dialog.getByText('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub')).toBeVisible();
    expect(await fits()).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('sftp-guide.png') });
    await dialog.getByLabel('許可されたホスト名').fill('backup.example.test');
    await dialog.getByLabel('SSH サーバーのホスト公開鍵').fill(wireHostKey);
    await dialog.getByLabel('ユーザー名').fill('codexia');
    await dialog.getByRole('radio', { name: '用意済みの専用秘密鍵を使う' }).check();
    await dialog.getByLabel('SSH 秘密鍵', { exact: true }).fill('fixture-private-key');
    await dialog.getByRole('checkbox', { name: 'サーバー管理画面など独立した信頼経路でホスト鍵 fingerprint を照合しました' }).check();
    await next.click();
    const stored = dialog.getByRole('checkbox', { name: '復旧パスワードを VM 外の安全な場所へ保存しました' });
    const password = dialog.getByLabel('Restic 復旧パスワード（必須）');
    // Every new value needs its own confirmation: typed, edited or generated again.
    await password.fill('R'.repeat(43));
    await stored.check();
    await password.fill('S'.repeat(43));
    await expect(stored).not.toBeChecked();
    await stored.check();
    await dialog.getByRole('button', { name: '復旧パスワードを生成' }).click();
    await expect(stored).not.toBeChecked();
    await next.click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await stored.check();
    await next.click();
    await expect(dialog.getByText('backup.example.test/codexia', { exact: true })).toBeVisible();
    await dialog.getByRole('checkbox', { name: 'この保存先と認証情報の利用を承認する' }).check();
    expect(await fits()).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('sftp-confirm.png') });
    await dialog.getByRole('button', { name: 'パスキーで再認証して設定案を保存' }).click();
    await expect(dialog.getByRole('button', { name: '接続検証を要求' })).toBeVisible();
    expect(Object.keys(saved ?? {}).sort()).toEqual([
      'confirmed',
      'credentialMode',
      'host',
      'hostKey',
      'hostKeyConfirmed',
      'maintenanceWindow',
      'offVmPolicy',
      'port',
      'prefix',
      'provider',
      'resticPassword',
      'resticPasswordStoredExternally',
      'schedule',
      'sftpPrivateKey',
      'username',
    ]);
    await dialog.getByRole('button', { name: '閉じる' }).click();
    await page.locator('details > summary').click();
    await expect(page.locator('details code').filter({ hasText: 'backup.example.test/codexia' })).toBeVisible();
    await page.getByRole('button', { name: '設定案の検証と有効化を続ける' }).click();
    await expect(dialog.getByRole('button', { name: '接続検証を要求' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('sftp-verification.png') });
  } finally {
    try {
      await context.close();
    } finally {
      await server.close();
    }
  }
});

async function serveDesktop() {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const asset = /^\/desktop\/assets\/([A-Za-z0-9_.-]+)$/u.exec(path)?.[1];
    const file = asset ? resolve(desktop, 'assets', asset) : resolve(desktop, 'index.html');
    const type = !asset
      ? 'text/html'
      : asset.endsWith('.js')
        ? 'text/javascript'
        : asset.endsWith('.css')
          ? 'text/css'
          : 'application/octet-stream';
    void readFile(file).then(
      bytes => {
        response.writeHead(200, { 'Content-Type': type });
        response.end(bytes);
      },
      () => response.writeHead(404).end(),
    );
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture listener unavailable');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolveClose, reject) => server.close(error => (error ? reject(error) : resolveClose()))),
  };
}

type BackupDatabase = ConstructorParameters<typeof BackupConsoleStore>[0];

const loopbackSsh = async () => '127.0.0.1';

const realBackupTest = test.extend<{
  /** Lets the Owner choose the destination, with SSH names resolved to the isolated server. */
  ownerManaged: boolean;
  backup: {
    origin: string;
    scope: string;
    admin: BackupDatabase;
    executor: BackupConsoleExecutor;
    activateOwnerOidc: () => Promise<void>;
  };
}>({
  ownerManaged: [false, { option: true }],
  backup: async ({ context, page, ownerManaged }, use) => {
    const databaseUrl = process.env.CODEXIA_E2E_DATABASE_URL;
    if (!databaseUrl) throw new Error('The Backup Console browser test requires a disposable PostgreSQL database');
    assertDisposableAuthFixtureDatabaseUrl(databaseUrl);
    const requireApi = createRequire(new URL('../../packages/api/package.json', import.meta.url));
    const { Pool } = requireApi('pg') as {
      Pool: new (options: { connectionString: string; options?: string }) => ConstructorParameters<typeof BackupConsoleStore>[0];
    };
    const admin = new Pool({ connectionString: databaseUrl });
    const apiPool = new Pool({ connectionString: databaseUrl, options: '-c role=codexia_backup_api' });
    const executorPool = new Pool({ connectionString: databaseUrl, options: '-c role=codexia_backup_executor' });
    const destination = {
      provider: 's3-compatible',
      endpoint: 'https://backups.fixture.test',
      region: 'us-east-1',
      bucket: 'codexia-fixture',
      prefix: 'install/backup',
    } as const;
    const policy: BackupPolicy = ownerManaged
      ? { ownerManagedDestinations: true, destinations: [], maintenanceWindows: [] }
      : { destinations: [{ ...destination, credentialModes: ['operator-role'] }], maintenanceWindows: [] };
    const keys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const executor = new BackupConsoleExecutor({
      pool: executorPool,
      policy,
      privateKeys: new Map([[backupCredentialKeyId(keys.publicKey), keys.privateKey]]),
      operatorCredential: { origin: destination.endpoint, credential: { accessKeyId: 'fixture-key-id', secretAccessKey: 'fixture-key' } },
      async probe() {
        return { state: 'PASSED', reason: null };
      },
    });
    let fixture: BetterAuthFixture | undefined;
    try {
      // Production initializes the application schemas before the independent backup schema exists.
      await initializeFreshPostgresSchema(databaseUrl);
      await convergeBackupSchema(databaseUrl);
      await executor.processNext();
      const store = new BackupConsoleStore(apiPool);
      fixture = await startBetterAuthFixture({
        databaseUrl,
        usePostgresPersistence: true,
        staticDirectory: resolve('app/dist'),
        createApiServer: options =>
          createApiServer({
            ...options,
            backupConsole: {
              store,
              policy,
              publicKeyPem: keys.publicKey,
              ...(ownerManaged ? { resolveSshAddress: loopbackSsh } : {}),
            },
          }),
        observeApiServer: server => {
          // Model the Workers Static Assets rewrite for direct and redirected Console navigation.
          server.prependListener('request', request => {
            const pathname = request.url?.split('?', 1)[0];
            if (request.method === 'GET' && (pathname === '/console/backups' || pathname?.startsWith('/console/backups/'))) {
              request.url = '/desktop/';
            }
          });
        },
      });
      const origin = fixture.apiOrigin;
      const scope = '/api/console/backups';
      expect((await page.request.get(`${origin + scope}/status`)).status()).toBe(401);
      await page.context().addCookies(
        fixture
          .ownerSessionCookie()
          .split('; ')
          .map(cookie => {
            const equals = cookie.indexOf('=');
            return { name: cookie.slice(0, equals), value: cookie.slice(equals + 1), url: origin };
          }),
      );
      if (!ownerManaged) {
        const draft = await page.request.put(`${origin + scope}/config/draft`, {
          headers: { Origin: origin, 'If-Match': '"0"', 'X-Codexia-CSRF': '1' },
          data: {
            ...destination,
            credentialMode: 'operator-role',
            offVmPolicy: 'secondary',
            resticPassword: 'R'.repeat(43),
            resticPasswordStoredExternally: true,
          },
        });
        expect(draft.status(), await draft.text()).toBe(200);
      }

      const activateOwnerOidc = fixture.activateOwnerOidc.bind(fixture);
      await use({ origin, scope, admin, executor, activateOwnerOidc });
    } finally {
      try {
        try {
          await context.close();
        } finally {
          await fixture?.close();
        }
      } finally {
        try {
          await Promise.all([apiPool.end(), executorPool.end()]);
        } finally {
          try {
            await admin.query('DROP SCHEMA IF EXISTS codexia_backup CASCADE');
          } finally {
            await admin.end();
          }
        }
      }
    }
  },
});

realBackupTest(
  '[TEST-UI-006-007] Backup Console recovers a dropped probe receipt from real Fastify, Better Auth and PostgreSQL',
  async ({ page, backup }) => {
    const { origin, scope, admin, executor } = backup;
    const verification = `${origin}/console/backups/verification`;
    const posted: { requestId: string; probeId: string }[] = [];
    await page.route(`${origin + scope}/config/probes`, async route => {
      const requestId = route.request().headers()['idempotency-key'];
      const response = await route.fetch();
      expect(response.status(), await response.text()).toBe(202);
      posted.push({ requestId, probeId: (await response.json()).probeId });
      await route.abort('failed');
    });
    const receiptLookup = (url: URL) => url.origin === origin && url.pathname === `${scope}/status` && url.searchParams.has('requestId');
    await page.route(receiptLookup, route => route.abort('failed'));
    await page.goto(verification);
    await page.getByRole('button', { name: '接続検証を要求' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('受付結果未確認', { exact: true })).toBeVisible();
    expect(posted).toHaveLength(1);
    const [receipt] = posted;

    await page.unroute(receiptLookup);
    const lookup = page.waitForResponse(response => receiptLookup(new URL(response.url())));
    await page.reload();
    const recovered = await lookup;
    expect(recovered.status()).toBe(200);
    expect(new URL(recovered.url()).searchParams.get('requestId')).toBe(receipt.requestId);
    expect(await recovered.json()).toMatchObject({
      activeRevision: null,
      operation: {
        operationId: receipt.probeId,
        requestId: receipt.requestId,
        phase: 'probe',
        status: 'QUEUED',
      },
    });
    await expect(page.getByText('受付済み', { exact: true })).toBeVisible();
    await expect(page.getByText('現在は未適用', { exact: true })).toBeVisible();
    expect(await executor.processNext()).toBe(true);
    await page.getByRole('dialog').getByRole('button', { name: '状態を更新' }).click();
    await expect(page.getByText('接続検証に合格', { exact: true })).toBeVisible();
    expect(posted).toHaveLength(1);
    const { rows } = await admin.query('SELECT id, request_id, state FROM codexia_backup.operations');
    expect(rows).toEqual([{ id: receipt.probeId, request_id: receipt.requestId, state: 'PASSED' }]);
  },
);

realBackupTest(
  '[TEST-UI-006-008] Backup Console reflows at 320 CSS pixels, keeps its keyboard route and recovers from an expired owner session',
  async ({ page, backup }) => {
    const { origin, scope, admin } = backup;
    const root = '/console/backups';
    const routes = [
      [`${root}/history`, '保全履歴', '/runs'],
      [`${root}/recovery`, '復旧の証拠', '/recovery'],
      [root, '保全状況', '/status'],
    ] as const;
    await page.setViewportSize({ width: 320, height: 760 });
    const nav = page.getByRole('navigation', { name: 'バックアップ管理' });
    const dialog = page.getByRole('dialog', { name: 'バックアップの設定' });
    const fitsViewport = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2);
    for (const [url, step] of [
      [`${root}/destination`, '保存先を選んでください'],
      [`${root}/verification`, '内容を確認して有効化します'],
    ] as const) {
      await page.goto(origin + url);
      await expect(dialog.getByRole('heading', { name: step, exact: true })).toBeVisible();
      expect(await fitsViewport()).toBe(true);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(page).toHaveURL(origin + root);
    }
    for (const [url, name, read] of routes) {
      const loaded = page.waitForResponse(response => new URL(response.url()).pathname === scope + read);
      await page.goto(origin + url);
      expect((await loaded).status()).toBe(200);
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
      await expect(nav.getByRole('link', { name, exact: true })).toHaveAttribute('aria-current', 'page');
      expect(await fitsViewport()).toBe(true);
    }

    await nav.getByRole('link', { name: '保全状況', exact: true }).focus();
    await page.keyboard.press('Tab');
    const destination = nav.getByRole('link', { name: '保全履歴', exact: true });
    await expect(destination).toBeFocused();
    await expect(destination).toBeInViewport();
    const keyboardTarget = await destination.evaluate(link => {
      const style = getComputedStyle(link);
      const box = link.getBoundingClientRect();
      const canvas = document.createElement('canvas').getContext('2d');
      const surface = link.closest('main');
      if (!canvas || !surface) throw new Error('Backup navigation contrast surface is missing');
      const sample = (color: string) => {
        canvas.fillStyle = color;
        canvas.fillRect(0, 0, 1, 1);
        return Array.from(canvas.getImageData(0, 0, 1, 1).data.slice(0, 3), channel => {
          const normalized = channel / 255;
          return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
        });
      };
      const luminance = ([red, green, blue]: number[]) => 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      const background = luminance(sample(getComputedStyle(surface).backgroundColor));
      const foreground = luminance(sample(style.color));
      return {
        focusVisible: link.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2,
        targetSize: Math.min(box.width, box.height),
        textContrast: (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05),
      };
    });
    expect(keyboardTarget.focusVisible).toBe(true);
    expect(keyboardTarget.targetSize).toBeGreaterThanOrEqual(24);
    expect(keyboardTarget.textContrast).toBeGreaterThanOrEqual(4.5);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${origin + root}/history`);
    await expect(page.getByRole('heading', { name: '保全履歴', exact: true })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(origin + root);
    await expect(nav.getByRole('link', { name: '保全状況', exact: true })).toHaveAttribute('aria-current', 'page');

    const sessionResponse = await page.request.get(`${origin}/api/auth/get-session`);
    expect(sessionResponse.status()).toBe(200);
    const { session } = (await sessionResponse.json()) as { session: { id: string } };
    expect(session.id).toBeTruthy();
    const expired = await admin.query('UPDATE codexia_auth.session SET "expiresAt" = $2 WHERE id = $1 RETURNING id', [
      session.id,
      new Date(Date.now() - 60_000),
    ]);
    expect(expired.rows).toEqual([{ id: session.id }]);

    const denied = page.waitForResponse(response => new URL(response.url()).pathname === `${scope}/status`);
    await page.getByRole('button', { name: '状態を更新', exact: true }).click();
    expect((await denied).status()).toBe(401);
    await expect(page.getByRole('alert')).toContainText('所有者セッションが失効しました');
    await backup.activateOwnerOidc();
    await page.getByRole('button', { name: '所有者セッションを再確認', exact: true }).click();
    await expect(page.getByRole('heading', { name: '所有者としてサインイン', exact: true })).toBeVisible();
    await expect(nav).toHaveCount(0);
    const resumed = page.waitForResponse(response => new URL(response.url()).pathname === `${scope}/status` && response.status() === 200);
    await page.getByRole('button', { name: signInLabels.identityProvider, exact: true }).click();
    await resumed;
    await expect(page.getByRole('heading', { name: '保全状況', exact: true })).toBeVisible();
    expect((await admin.query('SELECT id FROM codexia_backup.operations')).rows).toEqual([]);
  },
);

realBackupTest.describe('Owner-managed SFTP server', () => {
  realBackupTest.use({ ownerManaged: true });

  realBackupTest(
    'Backup Console fetches the host key, registers a generated key on a real SSH server and saves the draft',
    async ({ page, backup }, testInfo) => {
      const { origin, admin } = backup;
      const server = await startSshServer();
      try {
        await passkeyFixture(page);
        // Only the Passkey ceremony is synthetic; the Owner session the API checks is the real, fresh one.
        let signIns = 0;
        await page.route(`${origin}/api/auth/**`, async route => {
          const path = new URL(route.request().url()).pathname;
          if (path === '/api/auth/get-session') await route.fulfill({ json: { session: { token: `fixture-${signIns}` }, user: {} } });
          else if (path === '/api/auth/passkey/generate-authenticate-options')
            await route.fulfill({ json: { challenge: 'AQID', rpId: '127.0.0.1', allowCredentials: [] } });
          else if (path === '/api/auth/passkey/verify-authentication') {
            signIns += 1;
            await route.fulfill({ json: { session: { token: `fixture-${signIns}` }, user: {} } });
          } else await route.fallback();
        });
        await page.setViewportSize({ width: 390, height: 780 });
        await page.goto(`${origin}/console/backups/destination`);
        const dialog = page.getByRole('dialog', { name: 'バックアップの設定' });
        const next = dialog.getByRole('button', { name: '次へ' });
        await dialog.getByRole('radio', { name: 'SFTP サーバー' }).check();
        await next.click();
        await dialog.getByLabel('許可されたホスト名').fill('sftp.example.test');
        await dialog.getByLabel('ポート').fill(String(server.port));
        await dialog.getByLabel('ユーザー名').fill(server.username);
        await dialog.getByRole('button', { name: 'サーバーからホスト鍵を取得' }).click();
        await expect(dialog.getByLabel('SSH サーバーのホスト公開鍵')).toHaveValue(server.hostKey);
        const confirmed = dialog.getByRole('checkbox', {
          name: 'サーバー管理画面など独立した信頼経路でホスト鍵 fingerprint を照合しました',
        });
        await expect(confirmed).not.toBeChecked();
        await confirmed.check();
        await dialog.getByRole('radio', { name: '既存の SSH 秘密鍵で専用鍵を自動登録する' }).check();
        await dialog.getByLabel('既存の SSH 秘密鍵（鍵の登録にだけ使い、保存しません）').fill(server.existing.privateKey);
        expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 2)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath('sftp-key-setup.png') });
        await next.click();
        await dialog.getByRole('button', { name: '復旧パスワードを生成' }).click();
        await dialog.getByRole('checkbox', { name: '復旧パスワードを VM 外の安全な場所へ保存しました' }).check();
        await next.click();
        await dialog.getByRole('checkbox', { name: 'この保存先と認証情報の利用を承認する' }).check();
        await dialog.getByRole('button', { name: 'パスキーで再認証して設定案を保存' }).click();
        await expect(dialog.getByRole('button', { name: '公開鍵をコピー' })).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath('sftp-public-key.png') });

        const { rows } = await admin.query('SELECT destination::text AS destination FROM codexia_backup.revisions');
        const { destination } = rows[0] as { destination: string };
        const { publicKey } = JSON.parse(destination) as { publicKey: string };
        expect(await server.authorizedKeys()).toBe(`${server.existing.publicKey}\n${publicKey}\n`);
        // Neither the initial credential nor the generated private key is stored in readable form.
        const stored = await admin.query('SELECT envelope::text AS envelope FROM codexia_backup.credentials');
        expect(`${destination}${JSON.stringify(stored.rows)}`).not.toContain('PRIVATE KEY');
      } finally {
        await server.stop();
      }
    },
  );
});
