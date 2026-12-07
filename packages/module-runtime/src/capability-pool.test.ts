import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type CapabilityProvider, SharedCapabilityPool } from './capability-pool.js';
import { ModuleRuntimeError } from './runtime-error.js';

function provider(log: string[], name = 'p'): CapabilityProvider<{ name: string }> {
  return {
    create: () => {
      log.push(`create:${name}`);
      return { name };
    },
    dispose: value => {
      log.push(`dispose:${value.name}`);
    },
  };
}

async function code(action: () => unknown): Promise<{ code: string; retryable: boolean }> {
  try {
    await action();
  } catch (error) {
    assert.ok(error instanceof ModuleRuntimeError, String(error));
    return { code: error.code, retryable: error.retryable };
  }
  assert.fail('expected a ModuleRuntimeError');
}

test('a capability id accepts one provider; only an identical registration is idempotent', async () => {
  const log: string[] = [];
  const first = provider(log, 'a');
  const pool = new SharedCapabilityPool();
  pool.register('cap', '1', first, 'owner');
  pool.register('cap', '1', first, 'owner');
  assert.deepEqual(await code(() => pool.register('cap', '1', provider(log, 'b'), 'owner')), {
    code: 'duplicate_capability_provider',
    retryable: false,
  });
  assert.equal((await code(() => pool.register('cap', '2', first, 'owner'))).code, 'duplicate_capability_provider');
  assert.equal((await code(() => pool.register('cap', '1', first, 'other'))).code, 'duplicate_capability_provider');
  const lease = await pool.acquire<{ name: string }>('cap');
  assert.equal(lease.value.name, 'a');
  assert.deepEqual(log, ['create:a']);
  await lease.release();
  await pool.close();
});

test('acquisition rejects a missing provider and an already cancelled request without creating a value', async () => {
  const log: string[] = [];
  const pool = new SharedCapabilityPool({ cap: provider(log) });
  assert.deepEqual(await code(() => pool.acquire('absent')), { code: 'missing_capability', retryable: false });
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await code(() => pool.acquire('cap', controller.signal)), { code: 'module_disabled', retryable: false });
  assert.deepEqual(log, []);
  await pool.close();
});

test('a request cancelled while the provider is creating disposes the unused value and rejects', async () => {
  const log: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => {
    finish = resolve;
  });
  const pool = new SharedCapabilityPool({
    cap: {
      create: async () => {
        await gate;
        log.push('created');
        return { name: 'slow' };
      },
      dispose: () => {
        log.push('disposed');
      },
    },
  });
  const controller = new AbortController();
  const pending = code(() => pool.acquire('cap', controller.signal));
  controller.abort();
  finish();
  assert.deepEqual(await pending, { code: 'module_disabled', retryable: false });
  assert.deepEqual(log, ['created', 'disposed']);
  assert.equal(pool.referenceCount('cap'), 0);
  await pool.close();
});

test('an owner cannot unregister while consumers hold a lease, and can after release', async () => {
  const log: string[] = [];
  const pool = new SharedCapabilityPool();
  pool.register('cap', '1', provider(log), 'owner');
  const lease = await pool.acquire('cap');
  assert.equal(pool.referenceCount('cap'), 1);
  assert.deepEqual(await code(() => pool.unregisterOwner('owner')), { code: 'capability_in_use', retryable: false });
  assert.deepEqual(log, ['create:p']);
  await lease.release();
  await lease.release();
  assert.equal(pool.referenceCount('cap'), 0);
  assert.deepEqual(log, ['create:p', 'dispose:p']);
  await pool.unregisterOwner('owner');
  assert.equal((await code(() => pool.acquire('cap'))).code, 'missing_capability');
  await pool.close();
});

test('a shut down pool rejects registration and acquisition as retryable and disposes live values once', async () => {
  const log: string[] = [];
  const pool = new SharedCapabilityPool({ cap: provider(log) });
  const lease = await pool.acquire('cap');
  assert.ok(lease.value);
  await pool.close();
  await pool.close();
  assert.deepEqual(log, ['create:p', 'dispose:p']);
  assert.deepEqual(await code(() => pool.register('x', '1', provider(log))), { code: 'runtime_shutdown', retryable: true });
  assert.deepEqual(await code(() => pool.acquire('cap')), { code: 'runtime_shutdown', retryable: true });
});
