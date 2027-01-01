import assert from 'node:assert/strict';
import test from 'node:test';
import { type CommandCandidate, createCommandGate, executeCommand } from './command-contract';

test('a bound command resolves the exact typed request and rejects stale, malformed and duplicate invocations', async () => {
  let candidates: readonly CommandCandidate[] = [];
  const gate = createCommandGate(() => candidates);
  let current = true;
  let permitted = true;
  let calls = 0;
  let finish: () => void = () => undefined;
  const command = gate.bind({
    id: 'OUT-01.B',
    label: '文書を選択',
    scope: { principal: 'author', projectId: 'project' },
    args: { documentId: 'document' },
    isCurrent: () => current,
    blocked: () => (permitted ? null : '許可されていません'),
    request: async args => {
      assert.equal(args.documentId, 'document');
      calls += 1;
      await new Promise<void>(resolve => {
        finish = resolve;
      });
    },
  });
  candidates = [command];
  assert.equal((await executeCommand([command], { ...command.invocation, id: 'unknown' })).kind, 'unknown');
  assert.equal((await executeCommand([command], { ...command.invocation, args: { documentId: 'other' } })).kind, 'invalid');
  assert.equal((await executeCommand([command], { ...command.invocation, args: { documentId: 'document', extra: true } })).kind, 'invalid');
  assert.equal(calls, 0);
  permitted = false;
  assert.equal((await executeCommand([command], command.invocation)).kind, 'blocked');
  permitted = true;
  current = false;
  assert.equal((await executeCommand([command], command.invocation)).kind, 'stale');
  current = true;
  const first = executeCommand([command], command.invocation);
  assert.equal((await executeCommand([command], command.invocation)).kind, 'busy');
  // Rebinding during a render does not release the in-flight command's gate.
  const next = gate.bind({
    ...command.invocation,
    label: command.label,
    isCurrent: () => true,
    blocked: () => null,
    request: () => {
      calls += 1;
    },
  });
  candidates = [next];
  assert.equal((await executeCommand([next], next.invocation)).kind, 'busy');
  assert.equal(calls, 1);
  finish();
  assert.equal((await first).kind, 'requested');
  // A held command can only dispatch the current owner's binding, never the old callback.
  assert.equal((await command.request()).kind, 'requested');
  assert.equal(calls, 2);
  candidates = [];
  assert.equal((await command.request()).kind, 'stale');
  assert.equal(calls, 2);
  const changed = gate.bind({
    ...next.invocation,
    args: { documentId: 'different' },
    label: next.label,
    isCurrent: () => true,
    blocked: () => null,
    request: () => {
      calls += 1;
    },
  });
  candidates = [changed];
  assert.equal((await command.request()).kind, 'stale');
  assert.equal(calls, 2);
  const revoked = gate.bind({
    ...next.invocation,
    label: next.label,
    isCurrent: () => true,
    blocked: () => 'revoked',
    request: () => {
      calls += 1;
    },
  });
  candidates = [revoked];
  assert.equal((await command.request()).kind, 'blocked');
  assert.equal(calls, 2);
  candidates = [next, next];
  assert.equal((await command.request()).kind, 'stale');
  assert.equal(calls, 2);
});

test('an owner refusal and an exception never become a confirmed business success', async () => {
  let candidates: readonly CommandCandidate[] = [];
  const gate = createCommandGate(() => candidates);
  const base = {
    id: 'WRT-01.C',
    label: '根拠',
    scope: { author: 'a' },
    args: { from: 0, to: 2 },
    isCurrent: () => true,
    blocked: () => null,
  };
  const refused = gate.bind({ ...base, request: () => false });
  const broken = gate.bind({
    ...base,
    request: () => {
      throw new Error('fault');
    },
  });
  candidates = [refused];
  assert.equal((await executeCommand([refused], refused.invocation)).kind, 'refused');
  candidates = [broken];
  assert.equal((await executeCommand([broken], broken.invocation)).kind, 'failed');
  candidates = [refused];
  assert.equal((await executeCommand([refused], refused.invocation)).kind, 'refused');
  const cancelled = gate.bind({ ...base, request: () => 'cancelled' });
  candidates = [cancelled];
  assert.equal((await refused.request()).kind, 'cancelled');
});
