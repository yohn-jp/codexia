import assert from 'node:assert/strict';
import test from 'node:test';
import { BackupPasskeyError, readBackupAction, requireFreshBackupOwner, submitBackupAction } from './backup-actions';
import { backupConsoleClient } from './backup-client';

test('an expired but readable owner session allows Passkey and requires a newly confirmed owner', async () => {
  const calls: string[] = [];
  let current: string | null = null;
  await requireFreshBackupOwner({
    async readToken() {
      calls.push('read');
      return current;
    },
    async signIn() {
      calls.push('passkey');
      current = 'new-session';
    },
    async confirm() {
      calls.push('owner');
      return 'owner';
    },
  });
  assert.deepEqual(calls, ['read', 'passkey', 'read', 'owner']);
});

test('an unreadable session or unchanged token blocks the write', async () => {
  await assert.rejects(
    requireFreshBackupOwner({
      async readToken() {
        throw new TypeError('Offline');
      },
      async signIn() {
        assert.fail('Cannot prompt on an unreadable session');
      },
      async confirm() {
        return 'owner';
      },
    }),
    BackupPasskeyError,
  );
  await assert.rejects(
    requireFreshBackupOwner({
      readToken: async () => 'old-session',
      signIn: async () => undefined,
      confirm: async () => 'owner',
    }),
    BackupPasskeyError,
  );
});

test('a write is recorded only after Passkey confirmation and before the request leaves', async t => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'sessionStorage'));
  const action = { kind: 'disable', revision: 1, requestId: '00000000-0000-4000-8000-000000000001' } as const;
  const sent = t.mock.method(backupConsoleClient, 'disable', async () => {
    assert.deepEqual(readBackupAction('disable'), action);
    throw new TypeError('Offline');
  });

  await assert.rejects(
    submitBackupAction(action, {
      readToken: async () => 'old-session',
      signIn: async () => {
        throw new Error('cancelled');
      },
      confirm: async () => 'owner',
    }),
    BackupPasskeyError,
  );
  assert.equal(store.size, 0);
  assert.equal(sent.mock.callCount(), 0);

  let token = 'old-session';
  await assert.rejects(
    submitBackupAction(action, {
      readToken: async () => token,
      signIn: async () => {
        token = 'new-session';
      },
      confirm: async () => 'owner',
    }),
    TypeError,
  );
  assert.equal(sent.mock.callCount(), 1);
  assert.deepEqual(readBackupAction('disable'), action);
});
