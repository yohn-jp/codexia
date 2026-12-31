#!/usr/bin/env node
// Runs the PostgreSQL base operation on a disposable runner as the approved R4 root step does:
// `sudo flock <host.lock> node fixture-base-runtime.mjs [database initialization approved]`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'The fixture runs only on a disposable GitHub Actions host');
const approved = process.argv[2] !== 'false';
const result = spawnSync(process.execPath, [fileURLToPath(new URL('../host/main.mjs', import.meta.url)), 'base-runtime'], {
  input: JSON.stringify({
    baseRuntimeApproved: true,
    databaseInitializationApproved: approved,
    authRuntimeApproved: false,
    ownerSetupInstallIntent: false,
    connectorDeferred: false,
    expectedAbsentDatabase: null,
    // `flock` is this process's parent and holds the lock on behalf of the run.
    hostLockHolderPid: process.ppid,
    target: {
      repository: process.env.GITHUB_REPOSITORY ?? 'yohn-jp/codexia',
      repositoryId: Number(process.env.GITHUB_REPOSITORY_ID ?? 1),
      ownerId: Number(process.env.GITHUB_REPOSITORY_OWNER_ID ?? 1),
    },
  }),
  stdio: ['pipe', 'inherit', 'inherit'],
});
process.exitCode = result.status ?? 1;
