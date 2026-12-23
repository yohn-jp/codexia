// 稼働後の認証設定（MCPの作品割当・管理SSOの許可origin）を、ステージ済み runtime.env に反映する。
// 保持先は runtime.env だけで、指定しない項目は変更しない。稼働中APIへの適用は既存の R8 認証設定承認が行う。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withHostLock } from '../engine/lock.mjs';

const ORIGINS = 'CODEXIA_OIDC_ALLOWED_ORIGINS';
const CLIENTS = 'CODEXIA_OAUTH_MCP_CLIENT_IDS';
const ASSIGNMENTS = 'CODEXIA_OAUTH_MCP_PROJECT_ASSIGNMENTS';
// 形式は deploy/ansible の auth-runtime.yml と同じ。
const ORIGIN_PATTERN = /^https:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?$/u;
const CLIENT_PATTERN = /^[a-zA-Z0-9._:/|+-]+$/u;
const PROJECT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const sha256 = text => createHash('sha256').update(text).digest('hex');
const uniqueList = (value, pattern) =>
  Array.isArray(value) && value.every(item => typeof item === 'string' && pattern.test(item)) && new Set(value).size === value.length;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const settingValue = (lines, key) => lines.find(line => line.startsWith(`${key}=`))?.slice(key.length + 1);

/** 運用者が指定するJSON。`oidcAllowedOrigins` と `mcpProjectAssignments` のうち、書いた項目だけを置き換える。 */
export function parseAuthSettingsInput(text) {
  const input = JSON.parse(text);
  assert.ok(isObject(input), '認証設定はJSONオブジェクトで指定する');
  const { oidcAllowedOrigins, mcpProjectAssignments, ...unknown } = input;
  assert.deepEqual(Object.keys(unknown), [], `認証設定に未知の項目がある: ${Object.keys(unknown).join(', ')}`);
  assert.ok(oidcAllowedOrigins !== undefined || mcpProjectAssignments !== undefined, '認証設定に反映する項目がない');
  if (oidcAllowedOrigins !== undefined) {
    assert.ok(uniqueList(oidcAllowedOrigins, ORIGIN_PATTERN), 'oidcAllowedOrigins は重複のないHTTPS originの配列で指定する');
  }
  if (mcpProjectAssignments !== undefined) {
    assert.ok(isObject(mcpProjectAssignments), 'mcpProjectAssignments は client ID ごとの作品UUID配列で指定する');
    for (const [client, projects] of Object.entries(mcpProjectAssignments)) {
      assert.ok(CLIENT_PATTERN.test(client), `MCP client ID の形式が不正: ${client}`);
      assert.ok(uniqueList(projects, PROJECT_PATTERN) && projects.length > 0, `${client} には作品UUIDを重複なく1件以上指定する`);
    }
  }
  return input;
}

/** 指定した項目の行だけを置き換える。空の配列・オブジェクトはその設定を解除する。 */
export function applyAuthSettings(settings, { oidcAllowedOrigins, mcpProjectAssignments }) {
  let lines = settings.split('\n').filter(line => line !== '');
  const replace = (keys, entries) => {
    lines = [...lines.filter(line => !keys.some(key => line.startsWith(`${key}=`))), ...entries];
  };
  if (oidcAllowedOrigins !== undefined) {
    replace([ORIGINS], oidcAllowedOrigins.length ? [`${ORIGINS}=${oidcAllowedOrigins.join(',')}`] : []);
  }
  if (mcpProjectAssignments !== undefined) {
    const clients = Object.keys(mcpProjectAssignments).sort();
    const reserved = [
      settingValue(lines, 'CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID'),
      ...(settingValue(lines, 'CODEXIA_OAUTH_OWNER_CLIENT_IDS')?.split(',') ?? []),
    ];
    assert.ok(!clients.some(client => reserved.includes(client)), 'MCP client ID は owner・introspection の client と分ける');
    const assignments = Object.fromEntries(clients.map(client => [client, mcpProjectAssignments[client]]));
    replace(
      [CLIENTS, ASSIGNMENTS],
      clients.length ? [`${CLIENTS}=${clients.join(',')}`, `${ASSIGNMENTS}=${JSON.stringify(assignments)}`] : [],
    );
  }
  return `${lines.join('\n')}\n`;
}

// 承認画面には、置換後の値ではなく追加と解除を1件ずつ示す。
const grants = settings => {
  const lines = settings.split('\n');
  const assignments = JSON.parse(settingValue(lines, ASSIGNMENTS) ?? '{}');
  return [
    ...(settingValue(lines, ORIGINS)?.split(',') ?? []).map(origin => `許可origin ${origin}`),
    ...Object.entries(assignments).flatMap(([client, projects]) => projects.map(project => `MCP割当 ${client} → 作品 ${project}`)),
  ];
};

export function describeAuthChanges(before, after) {
  const [current, next] = [grants(before), grants(after)];
  return [
    ...current.filter(grant => !next.includes(grant)).map(grant => `解除: ${grant}`),
    ...next.filter(grant => !current.includes(grant)).map(grant => `追加: ${grant}`),
  ];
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
export async function stageAuthSettings({ inputFile, serviceHome, stateDirectory, apply, approve, notice }) {
  assert.ok(path.isAbsolute(inputFile), '--auth-settings は絶対パスで指定する');
  const input = parseAuthSettingsInput(fs.readFileSync(inputFile, 'utf8'));
  const file = path.join(serviceHome, '.config/codexia-auth/runtime.env');
  const before = readStaged(file, stateDirectory);
  const after = applyAuthSettings(before, input);
  const details = describeAuthChanges(before, after);
  if (details.length === 0) {
    notice('認証設定: ステージ済みの内容と同じ（変更なし）');
    return 'unchanged';
  }
  if (!apply) {
    notice('認証設定の差分（plan は書き込まない）');
    for (const line of details) notice(`  ${line}`);
    return 'pending';
  }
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
