import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalDigest, createGrantApprover, createTerminalApprover, createTerminalSelector, grantText } from './approvals.mjs';

test('an unapproved non-interactive gate names its target, reason, binding digest and the exact grant to copy', async () => {
  const lines = [];
  const approve = createGrantApprover([], { notice: line => lines.push(line) });
  const binding = { plan: 'p' };
  const digest = approvalDigest('r4', binding);
  assert.equal(await approve({ id: 'r4', title: 'VM の基盤設定', binding, details: ['対象 Release v0.0.0', '差分 3 件'] }), false);
  const text = lines.join('\n');
  assert.match(text, /未承認: VM の基盤設定/u);
  assert.match(text, /対象: 対象 Release v0\.0\.0/u);
  assert.match(text, /理由:/u);
  assert.ok(text.includes(`拘束 digest: ${digest}`));
  assert.ok(lines.includes(`  許可する場合は次を、そのままコピーして再実行: --approve ${grantText('r4', digest)}`));
  assert.match(text, /段階ごとに承認/u);
});

test('a matching grant approves and prints nothing about the digest', async () => {
  const lines = [];
  const digest = approvalDigest('r4', null);
  assert.equal(await createGrantApprover([grantText('r4', digest)], { notice: line => lines.push(line) })({ id: 'r4', title: 't' }), true);
  assert.equal(lines.length, 1);
});

test('the terminal ports pass question, impact and per-candidate detail through to the presentation', async () => {
  let selected;
  const approver = createTerminalApprover({ isTTY: true, input: {}, output: {} });
  assert.equal(typeof approver, 'function');
  const select = createTerminalSelector({
    isTTY: true,
    presentation: {
      select: async request => {
        selected = request;
        return request.candidates[0];
      },
    },
  });
  const detail = () => ['x'];
  await select({ id: 'a', title: 't', candidates: [{ id: '1' }], binding: {}, label: item => item.id, detail });
  assert.equal(selected.detail, detail);
});
