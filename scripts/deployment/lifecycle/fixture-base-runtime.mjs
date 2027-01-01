#!/usr/bin/env node
// Runs the PostgreSQL base operation on a disposable runner as the approved R4 root step does:
// the fixture holds the same native flock descriptor when calling the root operation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { convergeBaseRuntime } from '../host/base-runtime.mjs';
import { account } from '../host/common.mjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'The fixture runs only on a disposable GitHub Actions host');
const approved = process.argv[2] !== 'false';
const service = await account(process.env.CODEXIA_DISPOSABLE_HOST === 'base-integration' ? 'codexia-phase-b-test' : 'codexia');
const lock = path.join(service.home, '.local/state/codexia-deploy/host.lock');
const fd = fs.openSync(lock, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
try {
  assert.equal(spawnSync('/usr/bin/flock', ['-xn', '9'], { stdio: [...Array(9).fill('ignore'), fd] }).status, 0);
  const result = await convergeBaseRuntime(
    {
      baseRuntimeApproved: true,
      databaseInitializationApproved: approved,
      authRuntimeApproved: false,
      ownerSetupInstallIntent: false,
      connectorDeferred: false,
      expectedAbsentDatabase: null,
      target: {
        repository: process.env.GITHUB_REPOSITORY ?? 'yohn-jp/codexia',
        repositoryId: Number(process.env.GITHUB_REPOSITORY_ID ?? 1),
        ownerId: Number(process.env.GITHUB_REPOSITORY_OWNER_ID ?? 1),
      },
    },
    { lockFd: fd },
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
  fs.closeSync(fd);
}
