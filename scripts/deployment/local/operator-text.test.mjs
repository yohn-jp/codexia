import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnsibleFailure } from '../engine/ansible-process.mjs';
import { createDiagnostics } from './diagnostics.mjs';
import {
  describeApprovals,
  describeBlockers,
  describeImports,
  describePlanResources,
  describeResource,
  describeState,
  describeWindow,
} from './operator-text.mjs';
import { describePlan, EXIT, NeedsAction, runLocalBootstrap, UnknownState } from './session.mjs';

const names = { repositoryId: 42, productHostname: 'app.example.org', managementHostname: 'ssh.example.org' };

test("state axes, approvals and blockers are shown in the operator's words, never as letters or codes", () => {
  const lines = describeState({ M: 'ready', H: 'partial', D: 'absent', A: 'pending', B: 'setup', F: 'compatible', T: 'none' });
  assert.deepEqual(lines, [
    'VM基盤: 一部のみ構築',
    'データベース: 未作成',
    'Owner 登録: 登録待ち',
    'Backend: 登録専用で稼働',
    'Frontend: 公開済み・互換',
    '中断された作業: なし',
  ]);
  assert.ok(lines.every(line => !/\b[HDABFT]=/u.test(line)));
  assert.deepEqual(describeApprovals(['bootstrap', 'database-initialization']), [
    '基盤準備（ホスト・データベース・登録用サービス）',
    'データベースの初期化',
  ]);
  assert.match(describeBlockers(['missing-or-expired-window', 'x-new'])[1], /未分類の阻害要因（x-new）/u);
});

test('an approval window shows local time with its zone and the UTC evidence', () => {
  const [line] = describeWindow(
    { notBefore: '2026-12-05T00:00:00.000Z', notAfter: '2026-12-05T01:00:00.000Z' },
    { timeZone: 'Asia/Tokyo' },
  );
  assert.match(line, /2026\/12\/05 09:00 JST（UTC 2026-12-05 00:00）/u);
  assert.match(line, /2026\/12\/05 10:00 JST（UTC 2026-12-05 01:00）/u);
});

test('resources are shown by real name and kind, imports state that Cloudflare is not changed', () => {
  assert.deepEqual(describeResource('cloudflare_dns_record.product', names), { kind: 'DNS レコード', name: 'app.example.org' });
  assert.equal(describeResource('cloudflare_zero_trust_access_policy.ssh', names).name, 'Codexia SSH (42)');
  assert.equal(describeResource('cloudflare_zero_trust_access_policy.public_protocol[0]', names).name, 'Codexia 42 public-protocol');
  assert.equal(describeResource('cloudflare_future_thing.x', names).name, 'cloudflare_future_thing.x');
  const [line] = describeImports([{ address: 'cloudflare_zero_trust_tunnel_cloudflared.codexia', importId: 'abc' }], names);
  assert.match(line, /既存の Tunnel「codexia」を State に取り込む（Cloudflare 側は変更しない） — ID abc/u);
  const plan = {
    resource_changes: [
      { address: 'cloudflare_dns_record.product', change: { actions: ['create'] } },
      { address: 'cloudflare_workers_route.codexia', change: { actions: ['delete', 'create'] } },
      { address: 'cloudflare_worker.frontend', change: { actions: ['no-op'] } },
    ],
  };
  const out = describePlanResources(plan, ['変更: cloudflare_dns_record.product [create]', '  content: null -> x'], names);
  assert.match(out[0], /新規作成 1 件/u);
  assert.match(out[0], /置換（削除して作成） 1 件/u);
  assert.match(out[1], /Worker「codexia-frontend」/u);
  assert.ok(out.includes('新規作成: DNS レコード「app.example.org」') && out.includes('  content: null -> x'));
});

test('the non-interactive plan lines carry the same words', () => {
  const plan = {
    observation: { state: { M: 'ready', H: 'absent', D: 'absent', A: 'absent', B: 'absent', F: 'absent', T: 'none' }, changeAxes: [] },
    requiredApprovals: ['bootstrap'],
    blockers: ['approval-required'],
    candidateRoute: 'R4',
    window: null,
    noOp: false,
  };
  const lines = describePlan(plan, 'f'.repeat(64));
  assert.ok(lines.includes('経路: R4 基盤準備') && lines.includes('観測  VM基盤: 未構築'));
  assert.ok(lines.some(line => line.startsWith('必要な承認: 基盤準備')));
});

const env = [{ id: 'node.version', status: 'OK', detail: 'v24', remedy: '' }];
const baseDeps = (over = {}) => {
  const notices = [];
  const calls = [];
  const ui = { notice: line => notices.push(line) };
  const deps = {
    ui,
    diagnostics: createDiagnostics({ command: 'run' }),
    clock: () => new Date('2026-12-05T00:00:00Z'),
    target: { repository: 'o/r' },
    checkEnvironment: async () => env,
    acquireRelease: async () => ({ summary: { sourceSha: 'a'.repeat(40) } }),
    cloudflare: {
      select: async () => {
        calls.push('select');
        throw new NeedsAction('STOP_HERE', '到達', '次');
      },
    },
    preflightHost: async () => {
      calls.push('preflight');
    },
    ...over,
  };
  return { deps, notices, calls };
};

test('the local VM check runs before any Cloudflare sign-in and a host failure never reaches the sign-in', async () => {
  const ok = baseDeps();
  assert.equal(await runLocalBootstrap({ command: 'run', deps: ok.deps }), EXIT.NEEDS_ACTION);
  assert.deepEqual(ok.calls, ['preflight', 'select']);
  const failure = new AnsibleFailure({
    label: 'observation',
    code: 2,
    task: 'Validate the supported host',
    censored: true,
    origin: 'deploy/ansible/inspect.yml:3',
    changed: 'NONE_REPORTED',
    readOnly: true,
    warnings: 2,
  });
  const bad = baseDeps({
    preflightHost: async () => {
      throw failure;
    },
  });
  assert.equal(await runLocalBootstrap({ command: 'run', deps: bad.deps }), EXIT.FAILED);
  assert.deepEqual(bad.calls, [], 'no Cloudflare authentication after a local failure');
  const text = bad.notices.join('\n');
  assert.match(text, /失敗 task: Validate the supported host/u);
  assert.match(text, /no_log により秘匿/u);
  assert.match(text, /終了コード: 2/u);
  assert.match(text, /変更: なし（読み取り専用の観測）/u);
  assert.match(text, /警告 2 件/u);
  const record = bad.deps.diagnostics.records().find(entry => entry.id === 'session');
  assert.equal(record.evidence.failedTask, 'Validate the supported host');
  assert.equal(record.evidence.censored, true);
});

test('cleanup reports each fact on its own and never claims the OAuth server side as revoked', async () => {
  const { deps, notices } = baseDeps({
    cloudflare: {
      select: async () => {
        throw new NeedsAction('X', 'x', 'y');
      },
      close: async () => ({ revoked: ['a', 'b'], unknown: [] }),
    },
  });
  await runLocalBootstrap({ command: 'run', deps });
  const text = notices.join('\n');
  assert.match(text, /✓ 済 {2}ローカルの Cloudflare 資格/u);
  assert.match(text, /失効 2 件/u);
  assert.match(text, /… 未検証 {2}Cloudflare OAuth サーバー側/u);
});

test('an unobservable state stops with UNKNOWN (3), not a safe stop (2)', async () => {
  const { deps } = baseDeps({
    cloudflare: {
      select: async () => {
        throw new UnknownState('PROTOCOL_UNVERIFIED', 'x', 'y');
      },
    },
  });
  assert.equal(await runLocalBootstrap({ command: 'run', deps }), EXIT.UNKNOWN);
  assert.equal(deps.diagnostics.records().find(entry => entry.id === 'session').status, 'UNKNOWN');
});

test('the closing block separates verified work from what was not done and names the resume command', async () => {
  const { deps, notices } = baseDeps({
    resumeCommand: () => 'sudo -u codexia -H /usr/bin/codexia-bootstrap run --release-tag v1',
    summaryFacts: () => ({ origin: 'https://app.example.org', managementHostname: 'ssh.example.org' }),
  });
  await runLocalBootstrap({ command: 'run', deps });
  const text = notices.join('\n');
  assert.match(text, /Bootstrap の結果/u);
  assert.match(text, /利用 URL: https:\/\/app.example.org/u);
  assert.match(text, /管理経路: ssh.example.org/u);
  assert.match(text, /ACCEPTED としない/u);
  // The command is never inside the framed block: it is its own bare line, so a copy has no frame or wrapping.
  assert.match(text, /次で再開する → 下のコマンドをそのままコピーして実行/u);
  assert.ok(notices.includes('sudo -u codexia -H /usr/bin/codexia-bootstrap run --release-tag v1'));
});

test('an approval window in UTC is shown once, and in another zone with its UTC equivalent', () => {
  const window = { notBefore: '2026-12-20T03:05:00.000Z', notAfter: '2026-12-20T04:05:00.000Z' };
  const [utc] = describeWindow(window, { timeZone: 'UTC' });
  assert.doesNotMatch(utc, /（UTC/u, utc);
  assert.match(utc, /03:05 UTC から .*04:05 UTC まで/u, utc);
  const [tokyo] = describeWindow(window, { timeZone: 'Asia/Tokyo' });
  assert.match(tokyo, /2026\/12\/20 12:05.*（UTC 2026-12-20 03:05）/u);
});
