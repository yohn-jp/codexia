import { spawn } from 'node:child_process';

/**
 * The one validator of the Owner's age public key (the recipient the Owner Setup Grant is encrypted to).
 * The repository's shell/Ansible gates only check the `age1[0-9a-z]+` shape; this module additionally verifies the Bech32
 * checksum and the X25519 length, and refuses an age secret key without ever echoing the value.
 */
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

const polymod = values => {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i += 1) if ((top >>> i) & 1) chk ^= GENERATOR[i];
  }
  return chk >>> 0;
};
const expandHrp = hrp => [...[...hrp].map(c => c.charCodeAt(0) >>> 5), 0, ...[...hrp].map(c => c.charCodeAt(0) & 31)];

/** Expected shape of an X25519 recipient: `age` + `1` + 52 data characters (32 bytes) + 6 checksum characters. */
const X25519_LENGTH = 62;

/** Returns an operator-facing reason when the value cannot be used as the Owner's age public key, otherwise undefined. */
export function ownerRecipientError(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return 'age 公開鍵を入力してください（age1 で始まる 62 文字）';
  if (/^AGE-SECRET-KEY-/iu.test(text)) {
    return 'これは age の秘密鍵です。秘密鍵は入力しないでください（端末の履歴・ログに残さない）。公開鍵 age1… だけを渡してください。age-keygen の出力の "Public key:" の行、または age-keygen -y <鍵ファイル> で得られます';
  }
  if (/\s/u.test(text)) return '空白や改行を含んでいます。age1 で始まる公開鍵 1 つだけを入力してください';
  if (text !== text.toLowerCase() && text.toLowerCase().startsWith('age1'))
    return '大文字が含まれています。age の公開鍵は小文字です。コピーし直してください';
  if (!text.startsWith('age1')) return 'age1 で始まる公開鍵を入力してください（age-keygen の "Public key:" の値）';
  if (text !== text.toLowerCase()) return '大文字が含まれています。age の公開鍵は小文字です。コピーし直してください';
  if (!/^[a-z0-9]+$/u.test(text)) return '使えない文字が含まれています（英数字のみ）。コピーし直してください';
  if (text.length !== X25519_LENGTH) {
    return `長さが ${text.length} 文字です。age の X25519 公開鍵は 62 文字です。途中で切れていないか、余分な文字がないか確認してください`;
  }
  const data = [];
  for (const char of text.slice(4)) {
    const index = CHARSET.indexOf(char);
    if (index < 0) return `公開鍵に使えない文字 "${char}" が含まれています。コピーし直してください`;
    data.push(index);
  }
  if (polymod([...expandHrp('age'), ...data]) !== 1)
    return 'チェックサムが一致しません。1 文字でも違うと使えません。age-keygen の出力から公開鍵をコピーし直してください';
  return undefined;
}

/**
 * Optional encryptability check through the canonical `age -r <recipient>` path (as deploy/ansible/backup-runtime.yml does).
 * Resolves to an error string, or undefined when the key encrypts or the `age` executable is not installed (the checksum
 * validation above has already passed in that case).
 */
export function checkRecipientEncrypts(value, { spawnFn = spawn, timeoutMs = 10_000 } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawnFn('age', ['-r', value], {
        stdio: ['pipe', 'ignore', 'ignore'],
        env: { PATH: '/usr/lib/codexia-bootstrap/bin:/usr/local/bin:/usr/bin:/bin' },
      });
    } catch {
      resolve(undefined);
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(undefined);
    }, timeoutMs);
    child.on('error', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve(code === 0 ? undefined : 'age がこの公開鍵で暗号化できませんでした。公開鍵をコピーし直してください');
    });
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

/** Full validation: the offline checks first, then the encryptability check. Resolves to an error string or undefined. */
export async function verifyOwnerRecipient(value, options) {
  return ownerRecipientError(value) ?? (await checkRecipientEncrypts(String(value).trim(), options));
}
