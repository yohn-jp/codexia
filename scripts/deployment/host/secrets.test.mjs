import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { acquireHostLock, HostLockBusy } from '../engine/lock.mjs';
import { HostFailure, run } from './common.mjs';
import { convergeAuthSecrets, convergeBaseSecrets, convergeManagedSecrets, secretNames, withManagedAuthPassword } from './secrets.mjs';

const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
const [adminName, appName] = secretNames.base;
const [authUrl, authSecret, introspection] = secretNames.auth;
const hash = value => createHash('sha256').update(value).digest('hex');
const hostId = hash(readFileSync('/etc/machine-id', 'utf8').trim());
const baseInputs = { [adminName]: 'a'.repeat(64), [appName]: `${'b'.repeat(64)}\n` };
const authInputs = {
  [authUrl]: 'postgresql://codexia_auth_runtime:Auth%40fixture%3Asecret-3981@codexia-db:5432/codexia',
  [authSecret]: 'a'.repeat(32),
  [introspection]: 'b'.repeat(16),
};

function fixture(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'codexia-secrets-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const user = { username: 'codexia', uid: process.getuid(), gid: process.getgid(), homedir: home };
  const state = path.join(home, '.local/state/codexia-deploy');
  const receipt = path.join(state, 'bootstrap-secret-ids.json');
  const store = new Map();
  const resources = new Set();
  const calls = [];
  let interrupt;
  let serial = 0;
  const execute = async (file, args, options = {}) => {
    calls.push({ file, args, options });
    assert.equal(file, 'podman');
    const [kind, operation, ...rest] = args;
    if (kind === 'info') return { code: 0, stdout: 'true' };
    if (operation === 'exists') {
      const present = kind === 'secret' ? store.has(rest[0]) : resources.has(`${kind}:${rest[0]}`);
      return { code: present ? 0 : 1, stdout: '' };
    }
    if (operation === 'ls') return { code: 0, stdout: [...store].map(([name, record]) => `${name} ${record.ID}`).join('\n') };
    if (operation === 'inspect') return { code: 0, stdout: JSON.stringify([store.get(rest.at(-1))]) };
    if (operation === 'create') {
      const [, flag, mode, name, variable] = args;
      assert.equal(flag, 'create');
      assert.equal(mode, '--env');
      assert.equal(variable, 'CODEXIA_SECRET_VALUE');
      assert.equal(options.input, undefined);
      assert.ok(!store.has(name));
      if (interrupt === name) throw new HostFailure('Synthetic interruption');
      put(name, options.env[variable]);
      return { code: 0, stdout: '' };
    }
    assert.fail('Unexpected Podman operation');
  };
  const put = (name, value) => store.set(name, { ID: `id-${++serial}`, Spec: { Name: name }, SecretData: value });
  const identities = () =>
    Object.fromEntries(
      [...store]
        .filter(([name]) => [...secretNames.base, ...secretNames.auth].includes(name))
        .map(([name, record]) => [name, hash(JSON.stringify(record.ID))]),
    );
  const managed = (overrides = {}) =>
    convergeManagedSecrets({ target, hostId, secretHashes: identities(), installing: true, ...overrides }, { execute, user });
  const explicit = (inputs = baseInputs, approved = true) => convergeBaseSecrets({ target, inputs, approved }, { execute, user });
  const auth = inputs => convergeAuthSecrets({ target, inputs }, { execute, user });
  return {
    state,
    receipt,
    store,
    resources,
    calls,
    put,
    identities,
    managed,
    explicit,
    auth,
    execute,
    user,
    interruptAt: name => {
      interrupt = name;
    },
  };
}

test('host commands with protected stdin complete the write before the child exits', async () => {
  const result = await run(process.execPath, ['-e', 'process.stdout.write(require("node:fs").readFileSync(0, "utf8"))'], {
    input: baseInputs[appName],
  });
  assert.equal(result.stdout, baseInputs[appName].trim());
});

test('approved base secrets preserve exact bytes, existing identities and missing-credential fences', async t => {
  const f = fixture(t);
  await assert.rejects(f.explicit(baseInputs, false), HostFailure);
  await assert.rejects(f.explicit({ ...baseInputs, [appName]: 'invalid' }), HostFailure);
  await assert.rejects(f.explicit({ ...baseInputs, [appName]: baseInputs[adminName] }), HostFailure);
  assert.equal(f.calls.length, 0);
  f.put(adminName, '9'.repeat(64));
  await assert.rejects(f.explicit(), HostFailure);
  assert.equal(f.store.size, 1);
  f.store.clear();
  assert.deepEqual(await f.explicit(), { changed: true, verified: 2 });
  assert.deepEqual(Object.fromEntries([...f.store].map(([name, record]) => [name, record.SecretData])), baseInputs);
  const ids = f.identities();
  f.resources.add('volume:codexia-postgres');
  assert.deepEqual(await f.explicit(), { changed: false, verified: 2 });
  assert.deepEqual(f.identities(), ids);
  f.store.delete(appName);
  await assert.rejects(f.explicit(), HostFailure);
  assert.ok(!f.store.has(appName));
  assert.ok(f.calls.every(({ args }) => Object.values(baseInputs).every(value => !args.includes(value))));
});

test('explicit Auth credentials identify the dedicated role and never replace or reuse database credentials', async t => {
  const f = fixture(t);
  f.put(adminName, baseInputs[adminName]);
  for (const url of [
    'postgresql://codexia@codexia-db:5432/codexia',
    `postgresql://codexia_auth_runtime:${baseInputs[adminName]}@codexia-db:5432/codexia`,
  ])
    await assert.rejects(f.auth({ ...authInputs, [authUrl]: url }), HostFailure);
  assert.equal(f.store.size, 1);
  assert.deepEqual(await f.auth(authInputs), { changed: true, verified: 3 });
  const ids = f.identities();
  assert.deepEqual(await f.auth(authInputs), { changed: false, verified: 3 });
  await assert.rejects(f.auth({ ...authInputs, [authSecret]: 'different'.repeat(5) }), HostFailure);
  assert.deepEqual(f.identities(), ids);
});

test('managed credentials resume interrupted generation only after new admission, preserve IDs and stop on drift or recovery state', async t => {
  const f = fixture(t);
  await assert.rejects(f.managed({ hostId: '0'.repeat(64) }), HostFailure);
  f.resources.add('container:codexia-tunnel');
  await assert.rejects(f.managed(), HostFailure);
  f.resources.clear();
  f.resources.add('volume:codexia-data');
  await assert.rejects(f.managed(), HostFailure);
  f.resources.clear();
  f.put(appName, 'invalid');
  await assert.rejects(f.managed(), HostFailure);
  assert.equal(f.store.size, 1);
  f.store.clear();
  f.interruptAt(authUrl);
  await assert.rejects(f.managed(), HostFailure);
  assert.equal(f.store.size, 2);
  const partial = f.identities();
  f.interruptAt(undefined);
  await assert.rejects(f.managed({ secretHashes: {} }), HostFailure);
  assert.equal((await f.managed()).changed, true);
  for (const [name, id] of Object.entries(partial)) assert.equal(f.identities()[name], id);
  const ids = f.identities();
  assert.deepEqual(JSON.parse(readFileSync(f.receipt, 'utf8')), ids);
  assert.equal((await f.managed({ installing: false })).changed, false);
  rmSync(f.receipt);
  assert.equal((await f.managed({ installing: false })).changed, true);
  assert.deepEqual(f.identities(), ids);
  const lock = acquireHostLock(f.state);
  try {
    await assert.rejects(f.managed(), HostLockBusy);
  } finally {
    lock.release();
  }
  writeFileSync(path.join(f.state, 'deploy-transaction.json'), '');
  await assert.rejects(f.managed(), HostFailure);
  rmSync(path.join(f.state, 'deploy-transaction.json'));
  f.put('codexia-tunnel-token', 'legacy');
  await assert.rejects(f.managed(), HostFailure);
  f.store.delete('codexia-tunnel-token');
  await withManagedAuthPassword({ user: f.user, env: {}, execute: f.execute, lockHolderPid: null }, ({ input }) =>
    assert.match(Buffer.from(input.trim(), 'base64').toString(), /^[a-f0-9]{64}$/u),
  );
  const replaced = f.store.get(authUrl).SecretData;
  f.put(authUrl, replaced);
  await assert.rejects(f.managed(), HostFailure);
  await assert.rejects(
    withManagedAuthPassword({ user: f.user, env: {}, execute: f.execute, lockHolderPid: null }, () => assert.fail()),
    HostFailure,
  );
  f.store.delete(authUrl);
  await assert.rejects(f.managed(), HostFailure);
  assert.ok(!f.store.has(authUrl));
});
