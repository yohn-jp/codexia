// 稼働後の管理SSOの許可originを、ステージ済み runtime.env に反映する。
// 保持先は runtime.env だけで、他の行は変更しない。稼働中APIへの適用は既存の R8 認証設定承認が行う。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withHostLock } from '../engine/lock.mjs';

const ORIGINS = 'CODEXIA_OIDC_ALLOWED_ORIGINS';
// 形式は scripts/deployment/host/auth-runtime.mjs と同じ。そのうち API の起動時検査が受け付ける URL の origin 正規形に限る
// （大文字の host、既定 port の明示、範囲外 port を拒否する）。
const ORIGIN_PATTERN = /^https:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?$/u;
const isOrigin = value => ORIGIN_PATTERN.test(value) && URL.canParse(value) && new URL(value).origin === value;

const sha256 = text => createHash('sha256').update(text).digest('hex');
const originsOf = settings =>
  settings
    .split('\n')
    .find(line => line.startsWith(`${ORIGINS}=`))
    ?.slice(ORIGINS.length + 1)
    .split(',') ?? [];

/** カンマ区切りの指定。空文字は全ての許可を解除する。 */
export function parseOrigins(value) {
  const origins = value === '' ? [] : value.split(',');
  assert.ok(
    origins.every(isOrigin) && new Set(origins).size === origins.length,
    '許可originは重複のないHTTPS originをカンマ区切りで指定する',
  );
  return origins;
}

// 検査と読取りは同じ descriptor に対して行う。
const readStaged = (file, stateDirectory) => {
  // runtime.env の Owner は R6 より前の有効化準備で確定する。R6 の完了は配備記録で判定する。
  assert.ok(fs.existsSync(path.join(stateDirectory, 'deployed-release.json')), '初回有効化（R6）の完了後に指定する');
  const protectedFile = 'ステージ済み認証設定がない、または保護されていない。初回有効化（R6）の完了後に指定する';
  let descriptor;
  let text;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(descriptor);
    assert.ok(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600, protectedFile);
    text = fs.readFileSync(descriptor, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ELOOP') throw error;
    assert.fail(protectedFile);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
  assert.ok(/^CODEXIA_OAUTH_OWNER_SUBJECT=./mu.test(text), 'Owner が確定していない。初回有効化（R6）の完了後に指定する');
  return text;
};

/**
 * `apply` が偽（plan）なら差分を表示するだけで書き込まない。書込みは表示した前後の内容に拘束した承認の後、
 * host lock の下で行う。保留中の配備transactionがあるか、承認後に内容が変わった場合は停止する。
 */
export async function stageOidcOrigins({ value, serviceHome, stateDirectory, apply, approve, notice }) {
  const origins = parseOrigins(value);
  const file = path.join(serviceHome, '.config/codexia-auth/runtime.env');
  const before = readStaged(file, stateDirectory);
  const current = originsOf(before);
  const details = [
    ...current.filter(origin => !origins.includes(origin)).map(origin => `解除: 許可origin ${origin}`),
    ...origins.filter(origin => !current.includes(origin)).map(origin => `追加: 許可origin ${origin}`),
  ];
  if (details.length === 0) {
    notice('許可origin: ステージ済みの内容と同じ（変更なし）');
    return 'unchanged';
  }
  if (!apply) {
    notice('許可originの差分（plan は書き込まない）');
    for (const line of details) notice(`  ${line}`);
    return 'pending';
  }
  const lines = before.split('\n').filter(line => line !== '' && !line.startsWith(`${ORIGINS}=`));
  const after = `${[...lines, ...(origins.length ? [`${ORIGINS}=${origins.join(',')}`] : [])].join('\n')}\n`;
  const approved = await approve({
    id: 'auth-settings-stage',
    title: '認証設定のステージ',
    binding: { before: sha256(before), after: sha256(after) },
    question: '認証設定をステージしてよいですか？（稼働中への適用は続けて別に承認）',
    details,
  });
  if (!approved) return 'declined';
  await withHostLock(stateDirectory, async () => {
    assert.ok(!fs.existsSync(path.join(stateDirectory, 'deploy-transaction.json')), '保留中の配備を完了してから認証設定を変更する');
    assert.equal(readStaged(file, stateDirectory), before, '承認後にステージ済み認証設定が変わった。再実行する');
    const temporary = `${file}.${randomUUID()}`;
    fs.writeFileSync(temporary, after, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  });
  notice('認証設定: ステージした');
  return 'staged';
}
