import { useEffect, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { CommandButton } from '../ui/CommandButton';
import { CheckInput, TextArea, TextInput } from '../ui/Field';
import { backupConsoleClient } from './backup-client';
import * as styles from './backup-console.css';
import { fingerprintSshHostKey } from './backup-destination';
import { BackupFeedback } from './backup-view';

/** The server host key: fetched or typed, shown as a fingerprint, and trusted only after the Owner compares it. */
export function HostKeyEntry({ currentFingerprint, onReauthenticate }: { currentFingerprint?: string; onReauthenticate: () => void }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState('');
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let current = true;
    setFingerprint(null);
    if (value.trim()) {
      input.current?.setCustomValidity('ホスト鍵 fingerprint を計算しています。');
      void fingerprintSshHostKey(value).then(result => {
        if (current) {
          setFingerprint(result);
          input.current?.setCustomValidity(result ? '' : 'OpenSSH 公開鍵の形式を確認してください。');
        }
      });
    } else {
      input.current?.setCustomValidity('');
    }
    return () => {
      current = false;
    };
  }, [value]);

  function change(next: string) {
    setValue(next);
    setConfirmed(false);
  }

  async function fetchHostKey() {
    const form = input.current?.form;
    if (!form) return;
    const data = new FormData(form);
    const host = String(data.get('host') ?? '')
      .trim()
      .toLowerCase();
    const port = Number(data.get('port'));
    change('');
    setError(null);
    setFetching(true);
    try {
      change((await backupConsoleClient.sftpHostKey({ host, port })).hostKey);
    } catch (failure) {
      setError(failure);
    } finally {
      setFetching(false);
    }
  }

  return (
    <>
      <div className={styles.inline}>
        <Button tone="outline" type="button" disabled={fetching} onClick={() => void fetchHostKey()}>
          サーバーからホスト鍵を取得
        </Button>
      </div>
      <BackupFeedback busy={fetching} error={error} onReauthenticate={onReauthenticate} />
      <label className={styles.field}>
        SSH サーバーのホスト公開鍵（独立した信頼経路で照合）
        <TextArea
          name="hostKey"
          required
          maxLength={16384}
          rows={3}
          spellCheck={false}
          ref={input}
          value={value}
          onChange={event => change(event.target.value)}
        />
      </label>
      {value.trim() !== '' &&
        (fingerprint ? (
          <p className={styles.hint}>
            このホスト鍵の fingerprint: <code>{fingerprint}</code>
          </p>
        ) : (
          <p className={styles.hint}>ホスト鍵形式を確認できません。OpenSSH 公開鍵のアルゴリズムと鍵データを入力してください。</p>
        ))}
      {currentFingerprint ? (
        <p className={styles.hint}>
          現在固定しているホスト鍵 fingerprint: <code>{currentFingerprint}</code>
        </p>
      ) : null}
      <label className={styles.check}>
        <CheckInput
          name="hostKeyConfirmed"
          type="checkbox"
          required
          checked={confirmed}
          onChange={event => setConfirmed(event.target.checked)}
        />
        サーバー管理画面など独立した信頼経路でホスト鍵 fingerprint を照合しました
      </label>
      <p className={styles.hint}>
        取得しただけのホスト鍵は信頼しません。照合できない場合や fingerprint が一致しない場合は設定を中止してください。
      </p>
    </>
  );
}

const keyModes = {
  password: 'SSH パスワードで専用鍵を自動登録する',
  privateKey: '既存の SSH 秘密鍵で専用鍵を自動登録する',
  manual: '専用鍵を生成し、公開鍵を自分で登録する',
  own: '用意済みの専用秘密鍵を使う',
} as const;
type KeyMode = keyof typeof keyModes;

/** How the dedicated key is obtained. Initial credentials are used once and never stored. */
export function SshKeyFields({ generation }: { generation: boolean }) {
  const [mode, setMode] = useState<KeyMode>(generation ? 'password' : 'own');
  return (
    <>
      {generation ? (
        <fieldset className={styles.fieldGroup}>
          <legend className={styles.field}>SSH 鍵の用意</legend>
          {Object.entries(keyModes).map(([value, label]) => (
            <label key={value} className={styles.check}>
              <CheckInput
                type="radio"
                name="sftpKeyMode"
                value={value}
                checked={mode === value}
                onChange={() => setMode(value as KeyMode)}
              />
              {label}
            </label>
          ))}
        </fieldset>
      ) : null}
      {mode === 'password' && (
        <label className={styles.field}>
          SSH パスワード（鍵の登録にだけ使い、保存しません）
          <TextInput name="initialPassword" type="password" required autoComplete="new-password" maxLength={1024} />
        </label>
      )}
      {mode === 'privateKey' && (
        <>
          <label className={styles.field}>
            既存の SSH 秘密鍵（鍵の登録にだけ使い、保存しません）
            <TextArea
              name="initialPrivateKey"
              required
              maxLength={16_384}
              rows={6}
              autoComplete="new-password"
              spellCheck={false}
              autoCapitalize="none"
            />
          </label>
          <label className={styles.field}>
            既存の秘密鍵のパスフレーズ（任意）
            <TextInput name="initialPrivateKeyPassphrase" type="password" autoComplete="new-password" maxLength={1024} />
          </label>
        </>
      )}
      {mode === 'manual' && (
        <p className={styles.hint}>
          設定案を保存すると公開鍵を表示します。サーバーの管理画面などでそのユーザーに登録してから、接続を検証してください。
        </p>
      )}
      {mode === 'own' && (
        <>
          <p className={styles.hint}>
            秘密鍵は送信時に消去し、保存後は読み戻せません。VM 全損からの独立復元にも必要なため、VM 外へ保管してください。
          </p>
          <label className={styles.field}>
            SSH 秘密鍵
            <TextArea
              name="sftpPrivateKey"
              required
              maxLength={16_384}
              rows={6}
              autoComplete="new-password"
              spellCheck={false}
              autoCapitalize="none"
            />
          </label>
          <label className={styles.field}>
            SSH 秘密鍵のパスフレーズ（任意）
            <TextInput name="sftpKeyPassphrase" type="password" autoComplete="new-password" maxLength={1024} />
          </label>
        </>
      )}
    </>
  );
}

/** The public line of a generated key, with the one action an Owner needs on the server. */
export function PublicKeyLine({ publicKey, fingerprint }: { publicKey: string; fingerprint?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <code className={styles.copyValue}>{publicKey}</code>
      {fingerprint ? (
        <p className={styles.hint}>
          fingerprint: <code>{fingerprint}</code>
        </p>
      ) : null}
      <div className={styles.inline}>
        <CommandButton
          command="CON-31.A"
          action="copy-public-key"
          tone="quiet"
          onRequest={() => navigator.clipboard.writeText(publicKey).then(() => setCopied(true))}
        >
          公開鍵をコピー
        </CommandButton>
        <span role="status">{copied ? 'コピーしました' : ''}</span>
      </div>
    </>
  );
}
