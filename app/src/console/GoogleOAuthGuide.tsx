import * as styles from './console.css';

export function GoogleOAuthGuide() {
  return (
    <div className={styles.setupHint}>
      <p>初めて接続する場合は、Google CloudでOAuthクライアントを作ります。以下はすべて同じGoogle Cloudプロジェクトで行ってください。</p>
      <ol>
        <li>
          <a className={styles.textLink} href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noreferrer">
            プロジェクトを作成
          </a>
          （既存の専用プロジェクトでも可）。
        </li>
        <li>
          <a
            className={styles.textLink}
            href="https://console.cloud.google.com/apis/enableflow;apiid=drive.googleapis.com"
            target="_blank"
            rel="noreferrer"
          >
            Google Drive API
          </a>{' '}
          と{' '}
          <a
            className={styles.textLink}
            href="https://console.cloud.google.com/apis/enableflow;apiid=docs.googleapis.com"
            target="_blank"
            rel="noreferrer"
          >
            Google Docs API
          </a>{' '}
          を有効にする。
        </li>
        <li>
          <a className={styles.textLink} href="https://console.cloud.google.com/auth/branding" target="_blank" rel="noreferrer">
            アプリ情報
          </a>
          を登録し、
          <a className={styles.textLink} href="https://console.cloud.google.com/auth/audience" target="_blank" rel="noreferrer">
            対象ユーザー
          </a>
          を設定する。組織内だけで使う場合は内部、外部のアカウントを使う場合は外部を選ぶ。外部のテスト公開では利用者を追加する。テスト公開のままでは通常7日で認可が失効するため、本運用前にGoogleの公開要件を確認する。
        </li>
        <li>
          <a className={styles.textLink} href="https://console.cloud.google.com/auth/scopes" target="_blank" rel="noreferrer">
            データアクセス
          </a>
          で <code>https://www.googleapis.com/auth/drive.file</code> を追加する。
        </li>
        <li>
          <a className={styles.textLink} href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noreferrer">
            クライアント
          </a>
          で「テレビと入力が制限されたデバイス」を選び、作成する。表示されたクライアントIDとシークレットを接続設定時に入力する。
        </li>
        <li>Googleに接続し、表示されたURLを開いてユーザーコードを入力する。必要に応じて所有者のパスキーで再認証する。</li>
      </ol>
      <p>
        <a
          className={styles.textLink}
          href="https://developers.google.com/workspace/guides/configure-oauth-consent"
          target="_blank"
          rel="noreferrer"
        >
          Google公式のOAuth設定手順
        </a>
        ・
        <a
          className={styles.textLink}
          href="https://developers.google.com/identity/protocols/oauth2/limited-input-device"
          target="_blank"
          rel="noreferrer"
        >
          デバイス認可の説明
        </a>
      </p>
    </div>
  );
}
