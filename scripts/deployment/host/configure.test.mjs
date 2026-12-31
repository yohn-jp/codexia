import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HostFailure } from './common.mjs';
import {
  configureHostForLifecycleFixture,
  convergeBackupPackages,
  validateServiceIdentityRecords,
  validateSubordinateRanges,
  withServiceStartsBlocked,
} from './configure.mjs';

const passwd = (name = 'codexia', uid = 1001, gid = 1001, home = '/home/codexia') => `${name}:x:${uid}:${gid}:service:${home}:/bin/bash`;
const group = (name = 'codexia', gid = 1001) => `${name}:x:${gid}:`;

test('native host setup preserves the declared UID/GID/home and rejects identity collisions', () => {
  assert.deepEqual(validateServiceIdentityRecords({ byName: passwd(), byUid: passwd(), groupByGid: group() }), {
    service: { name: 'codexia', uid: 1001, gid: 1001, home: '/home/codexia' },
    group: { name: 'codexia', gid: 1001 },
  });
  for (const input of [
    { byName: passwd(), byUid: passwd('other'), groupByGid: group() },
    { byName: passwd('codexia', 1002), byUid: passwd('codexia', 1002), groupByGid: group() },
    { byName: passwd(), byUid: passwd(), groupByGid: group('other', 1001) },
    { byName: passwd(), byUid: passwd(), groupByGid: group('other', 1002) },
    { byName: passwd('codexia', 1001, 1001, '/srv/codexia'), byUid: passwd('codexia', 1001, 1001, '/srv/codexia'), groupByGid: group() },
    { byName: null, byUid: null, groupByGid: group() },
  ])
    assert.throws(() => validateServiceIdentityRecords(input));
});

test('rootless subordinate ranges require nonoverlapping 65536-ID mappings away from reserved and primary IDs', () => {
  validateSubordinateRanges('codexia:100000:65536\nother:200000:65536\n', 'codexia', 1001, 1001);
  for (const value of [
    'codexia:100000:65535\n',
    'codexia:1000:65536\n',
    'codexia:1001:65536\n',
    'codexia:100000:65536\nother:120000:65536\n',
    'codexia:100000:0\n',
    'codexia:not-a-number:65536\n',
  ])
    assert.throws(() => validateSubordinateRanges(value, 'codexia', 1001, 1001));
});

test('the alternate lifecycle fixture identity requires its disposable-runner marker', async () => {
  const previous = process.env.CODEXIA_DISPOSABLE_HOST;
  process.env.CODEXIA_DISPOSABLE_HOST = 'push-host';
  try {
    await assert.rejects(configureHostForLifecycleFixture({}), HostFailure);
  } finally {
    if (previous === undefined) delete process.env.CODEXIA_DISPOSABLE_HOST;
    else process.env.CODEXIA_DISPOSABLE_HOST = previous;
  }
});

test('backup package convergence installs only missing archive tools on an existing host', async () => {
  const packages = new Set(['unzip']);
  const calls = [];
  const execute = async (program, args) => {
    calls.push({ program, args });
    if (program === '/usr/bin/apt-get' && args.includes('install')) packages.add('bzip2');
    return { stdout: '', code: 0 };
  };
  const getPackages = async () => new Map([...packages].map(name => [name, '1.0']));
  const blockServices = async (_file, operation) => operation();

  assert.deepEqual(await convergeBackupPackages({ execute, getPackages, blockServices, uid: 0 }), { backupPackages: 'ready' });
  assert.deepEqual(
    calls.filter(call => call.program === '/usr/bin/apt-get' && call.args.includes('install')).map(call => call.args.slice(-1)),
    [['bzip2']],
  );
  assert.deepEqual([...packages].sort(), ['bzip2', 'unzip']);
  await assert.rejects(convergeBackupPackages({ execute, getPackages, blockServices, uid: 1001 }), HostFailure);
});

test('package convergence blocks implicit service starts and removes only its temporary policy', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codexia-policy-'));
  const file = path.join(directory, 'policy-rc.d');
  try {
    const result = await withServiceStartsBlocked(file, async () => {
      assert.equal(await readFile(file, 'utf8'), '#!/bin/sh\nexit 101\n');
      assert.equal((await stat(file)).mode & 0o777, 0o755);
      return 'installed';
    });
    assert.equal(result, 'installed');
    await assert.rejects(stat(file), { code: 'ENOENT' });
    await writeFile(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    let called = false;
    await assert.rejects(
      withServiceStartsBlocked(file, async () => {
        called = true;
      }),
      HostFailure,
    );
    assert.equal(called, false);
    assert.equal(await readFile(file, 'utf8'), '#!/bin/sh\nexit 0\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('package convergence refuses to follow or remove a replaced policy symlink', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codexia-policy-link-'));
  const file = path.join(directory, 'policy-rc.d');
  const moved = path.join(directory, 'policy-rc.d.original');
  try {
    await assert.rejects(
      withServiceStartsBlocked(file, async () => {
        await rename(file, moved);
        await symlink(moved, file);
      }),
      HostFailure,
    );
    assert.equal((await lstat(file)).isSymbolicLink(), true);
    assert.equal(await readFile(moved, 'utf8'), '#!/bin/sh\nexit 101\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
