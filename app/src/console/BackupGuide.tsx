import type { ReactNode } from 'react';
import * as styles from './backup-console.css';
import type { BackupProvider } from './backup-destination';
import * as consoleStyles from './console.css';

function External({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className={`codexia-console__link ${consoleStyles.link}`} href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  );
}

const driveScope = 'https://www.googleapis.com/auth/drive.file';

/** The only in-product preparation procedure for each destination; documents point here instead of repeating it. */
export function BackupGuide({ provider }: { provider: BackupProvider }) {
  return (
    <details className={styles.guide}>
      <summary className={styles.guideSummary}>
        {provider === 'google-drive' && 'Google Cloud で OAuth クライアントを用意する手順'}
        {provider === 's3-compatible' && 'R2・S3 のバケットと資格情報を用意する手順'}
        {provider === 'sftp' && 'SFTP のホスト鍵と SSH 鍵を用意する手順'}
      </summary>
      {provider === 'google-drive' && (
        <ol>
          <li>Google Cloud のプロジェクトを作成するか選びます。以下の操作はすべて同じプロジェクトで行います。</li>
          <li>
            <External href="https://console.cloud.google.com/apis/library/drive.googleapis.com">Google Drive API</External>
            を有効にします（ボタンが「管理」なら有効化済みです）。
          </li>
          <li>
            <External href="https://console.cloud.google.com/auth/branding">Branding</External>
            でアプリ名、サポートメール、デベロッパーの連絡先を入力します。
          </li>
          <li>
            <External href="https://console.cloud.google.com/auth/audience">Audience</External>
            で、個人の Gmail は「外部」を選び、公開ステータスを「本番環境」にします。「テスト」のままだと更新トークンが原則 7
            日で失効し、定期バックアップが止まります。本番環境にしても Drive のデータやアプリが一般公開されるわけではありません。Google
            Workspace の組織内だけで使う場合は「内部」を選べます。審査の要否は Google の現行の条件に従います。
          </li>
          <li>
            <External href="https://console.cloud.google.com/auth/scopes">Data Access</External>
            で次のスコープだけを追加します。一覧にない場合は「スコープを手動で追加」に貼り付けます。Drive 全体の権限は追加しません。
            <code className={styles.copyValue}>{driveScope}</code>
          </li>
          <li>
            <External href="https://console.cloud.google.com/auth/clients">Clients</External>
            でクライアントを作成します。種類は「テレビと入力機能が限られたデバイス」、名前は例えば <code>Codexia Backup</code>
            です。リダイレクト URI は不要です。
          </li>
          <li>
            表示されたクライアント ID とシークレットを下の欄に入力します。シークレットは他人に渡さず、チャットやメモに貼らないでください。
          </li>
          <li>
            詳細は Google の
            <External href="https://developers.google.com/identity/protocols/oauth2/limited-input-device">デバイスフロー</External>と
            <External href="https://developers.google.com/identity/protocols/oauth2#expiration">トークンの有効期限</External>
            を参照してください。
          </li>
        </ol>
      )}
      {provider === 's3-compatible' && (
        <ol>
          <li>このバックアップ専用のバケットを作成します。</li>
          <li>
            Cloudflare R2 は<External href="https://dash.cloudflare.com/?to=/:account/r2/api-tokens">R2 の API トークン</External>
            で作成します。権限は「オブジェクトの読み取りと書き込み」、対象は「指定したバケットのみ」にします。
          </li>
          <li>
            作成画面のアクセスキー ID、シークレットアクセスキー、S3 API のエンドポイント（
            <code>https://アカウントID.r2.cloudflarestorage.com</code>）を控えます。R2 のリージョンは <code>auto</code>{' '}
            です。シークレットは再表示されません。
            <External href="https://developers.cloudflare.com/r2/api/tokens/">Cloudflare の公式手順</External>
          </li>
          <li>
            その他の S3 互換サービスでは、対象バケットに限定して一覧、読み取り、書き込み、削除を許可した資格情報を発行します。削除は Restic
            のロックと保持整理に必要です。
          </li>
          <li>
            バックアップのオブジェクトを自動削除・移動するライフサイクルルールは設定しないでください。リポジトリが壊れます。削除への耐性は
            バージョニングや Object Lock など保存先の機能で別に確保します。
          </li>
        </ol>
      )}
      {provider === 'sftp' && (
        <ol>
          <li>バックアップ専用のユーザーとディレクトリをサーバーに用意します。</li>
          <li>
            手元の端末で専用の鍵を作成します。
            <code className={styles.copyValue}>ssh-keygen -t ed25519 -f codexia-backup</code>
          </li>
          <li>
            <code>codexia-backup.pub</code> の内容をそのユーザーの <code>~/.ssh/authorized_keys</code> に追加します。
            <code>~/.ssh</code> は 700、<code>authorized_keys</code> は 600 にします。
          </li>
          <li>
            サーバーのホスト公開鍵を取得し、サーバー上の <code>/etc/ssh/ssh_host_ed25519_key.pub</code> と一致することを確認します。
            <code className={styles.copyValue}>ssh-keyscan -t ed25519 ホスト名</code>
            欄には <code>ssh-ed25519 AAAA…</code> の 2 語だけを貼り付けます（ホスト名とコメントは除きます）。
          </li>
          <li>
            秘密鍵 <code>codexia-backup</code> は VM 全損からの復元にも必要です。VM の外に安全に保管してください。
          </li>
        </ol>
      )}
    </details>
  );
}
