import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireHostLock } from './lock.mjs';
import { ansibleRunner, initialFrontendPublisher, lifecyclePort, normalFrontendPublisher } from './ports.mjs';
import { zipOf } from './zip-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'engine-ports-'));

test('Bootstrap splits secret and Auth work onto the fixed host program around Ansible host/base stages', async () => {
  const dir = scratch();
  try {
    const record = path.join(dir, 'record.json');
    const fake = path.join(dir, 'fake-ansible');
    fs.writeFileSync(
      fake,
      `#!${process.execPath}\nconst fs=require('fs'); const file=process.argv[process.argv.indexOf('--extra-vars')+1].slice(1); fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), vars: JSON.parse(fs.readFileSync(file)), env: process.env, lock: fs.existsSync('/proc/self/fd/9') })+'\\n');\n`,
      { mode: 0o755 },
    );
    const vars = path.join(dir, 'vars.json');
    fs.writeFileSync(
      vars,
      JSON.stringify({
        codexia_stage: 'bootstrap',
        codexia_bootstrap_stages: ['host', 'secrets', 'base', 'auth-runtime'],
        codexia_managed_bootstrap_secrets: true,
        codexia_auth_runtime_approved: true,
        codexia_bootstrap_host_id: '1'.repeat(64),
        codexia_bootstrap_secret_hashes: {},
        codexia_owner_setup_install_intent: true,
        codexia_database_initialization_approved: true,
        codexia_base_approved: true,
        codexia_host_lock_holder_pid: 1234,
      }),
      { mode: 0o600 },
    );
    const hostCalls = [];
    const runner = ansibleRunner({
      binary: fake,
      repositoryRoot: dir,
      inventory: '/inv.yml',
      baseEnvironment: { PATH: process.env.PATH, HOME: dir },
      hostProgram: async ({ operation, request }) => {
        hostCalls.push({ operation, request });
        return { verified: true };
      },
    });
    const lock = acquireHostLock(path.join(dir, 'state'));
    try {
      await runner.run('bootstrap', { target, extraVarsFile: vars }, lock);
    } finally {
      lock.release();
    }
    const seen = fs
      .readFileSync(record, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.deepEqual(
      seen.map(item => item.argv[item.argv.indexOf('-e') + 1]),
      ['codexia_stage=bootstrap', 'codexia_stage=owner-setup'],
    );
    assert.deepEqual(seen[0].vars.codexia_bootstrap_stages, ['host']);
    assert.equal(seen[1].vars.codexia_stage, 'owner-setup', 'Owner setup receives an unambiguous owner-setup inventory');
    assert.deepEqual(seen[1].vars.codexia_bootstrap_stages, ['owner-setup']);
    assert.ok(
      seen.every(item => item.lock),
      'Ansible host/base stages inherit the engine-held host lock',
    );
    assert.deepEqual(
      hostCalls.map(item => item.operation),
      ['managed-secrets', 'base-runtime', 'auth-runtime'],
    );
    assert.equal(hostCalls[0].request.installing, true);
    assert.equal(hostCalls[1].request.hostLockHolderPid, 1234);
    assert.equal(hostCalls[1].request.baseRuntimeApproved, true);
    const backupVars = path.join(dir, 'backup-vars.json');
    fs.writeFileSync(backupVars, JSON.stringify({ codexia_backup_runtime_approved: true }), { mode: 0o600 });
    const backupHostCalls = [];
    const backupRunner = ansibleRunner({
      binary: fake,
      repositoryRoot: dir,
      inventory: '/inv.yml',
      baseEnvironment: { PATH: process.env.PATH, HOME: dir },
      hostProgram: async request => {
        backupHostCalls.push(request.operation);
        return { verified: true };
      },
    });
    await backupRunner.run('base', { target, extraVarsFile: backupVars }, null);
    assert.deepEqual(backupHostCalls, [], 'backup-runtime stage does not re-run the initial base convergence');
    fs.writeFileSync(fake, '#!/bin/sh\nexit 2\n', { mode: 0o755 });
    await assert.rejects(runner.run('base', { target, extraVarsFile: backupVars }, null), /base failed/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the lifecycle port drives the real lifecycle.mjs: no journal is a no-op, an unverifiable journal stops and is retained', async () => {
  const dir = scratch();
  try {
    const stateDirectory = path.join(dir, 'state');
    const quadletDirectory = path.join(dir, 'quadlet');
    fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    fs.mkdirSync(quadletDirectory);
    const port = lifecyclePort({
      stateDirectory,
      quadletDirectory,
      lifecycleScript: path.resolve(here, '../../../deploy/ansible/lifecycle.mjs'),
      target,
      baseEnvironment: { PATH: process.env.PATH, HOME: dir },
    });
    assert.equal(await port.journalPresent(), false);
    assert.equal(await port.observeRelease(), null);
    await port.recover();
    const image = `ghcr.io/yohn-jp/codexia-backend@sha256:${'a'.repeat(64)}`;
    fs.writeFileSync(path.join(stateDirectory, 'deployed-release.json'), JSON.stringify({ image }), { mode: 0o600 });
    assert.equal(await port.observeRelease(), image);
    fs.writeFileSync(path.join(stateDirectory, 'deploy-transaction.json'), '{"not":"a reviewed intent"}', { mode: 0o600 });
    assert.equal(await port.journalPresent(), true);
    await assert.rejects(port.recover(), /recovery stopped/u);
    assert.equal(await port.journalPresent(), true, 'the journal is kept for the operator');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const identity = { format: 'codexia-frontend-identity/v1', version: '0.1.2', sourceSha: 'd'.repeat(40), profile: 'full', apiEpoch: 1 };
const archiveOf = (overrides = {}, identityFile = identity) =>
  zipOf({
    _headers: 'certified headers',
    _redirects: 'certified redirects',
    'index.html': '<html>certified</html>',
    'desktop/update-identity.json': JSON.stringify(identityFile),
    ...overrides,
  });
const admittedOf = archive => ({
  target,
  frontend: { identity, archive: Uint8Array.from(archive), archiveSha256: createHash('sha256').update(archive).digest('hex') },
});

test('the Frontend publishers upload exactly the verified archive files and refuse any other bytes or identity', async () => {
  const archive = archiveOf();
  const admitted = admittedOf(archive);
  const staged = [];
  const edge = {
    stage: async details => {
      staged.push(details);
      return { versionId: 'v2', tag: 't' };
    },
    deployNormalVersion: async () => {},
    deployForOwnerEnrollment: async () => {},
    observeLifecycle: async () => ({
      routesReady: true,
      backend: null,
      frontendState: 'running',
      deployment: { versionId: 'v2' },
      frontend: identity,
      frontendArtifactDigest: admitted.frontend.archiveSha256,
      ingressDigest: 'i',
    }),
  };
  // R8
  const normal = normalFrontendPublisher({
    edge,
    observeEdge: async () => ({ backend: { name: 'codexia' }, deployment: { versionId: 'v1' } }),
  });
  assert.deepEqual(await normal({ admitted }), { deployed: true });
  assert.equal(staged[0].previousVersionId, 'v1');
  assert.equal(staged[0].artifactDigest, `sha256:${admitted.frontend.archiveSha256}`);
  assert.equal(staged[0].assets.get('index.html').toString(), '<html>certified</html>', 'the verified archive files reach the upload');
  assert.deepEqual([...staged[0].assets.keys()].sort(), ['_headers', '_redirects', 'desktop/update-identity.json', 'index.html']);
  // R5
  const initial = initialFrontendPublisher({
    edge,
    observeEdge: async () => ({
      routesReady: true,
      backend: null,
      frontendState: 'absent',
      deployment: null,
      ingressDigest: 'i',
    }),
    producer: { artifactDigest: admitted.frontend.archiveSha256, runId: 1, producerAttempt: 1, artifactId: 2 },
    recordRelease: async () => {},
    assertCurrentSource: async () => {},
  });
  staged.length = 0;
  await initial({ admitted });
  assert.equal(staged[0].assets.get('index.html').toString(), '<html>certified</html>');
  // other bytes, another identity, or a different producer digest: refused before any edge call
  staged.length = 0;
  const swapped = {
    ...admitted,
    frontend: { ...admitted.frontend, archive: Uint8Array.from(archiveOf({ 'index.html': '<html>local</html>' })) },
  };
  await assert.rejects(normal({ admitted: swapped }), /changed after verification/u);
  await assert.rejects(initial({ admitted: swapped }), /changed after verification/u);
  const otherIdentity = admittedOf(archiveOf({}, { ...identity, version: '9.9.9' }));
  await assert.rejects(normal({ admitted: otherIdentity }), /does not contain the admitted identity/u);
  await assert.rejects(
    initialFrontendPublisher({
      edge,
      observeEdge: async () => ({}),
      producer: { artifactDigest: 'c'.repeat(64) },
      recordRelease: async () => {},
      assertCurrentSource: async () => {},
    })({ admitted }),
    /does not describe the admitted/u,
  );
  await assert.rejects(
    normalFrontendPublisher({ edge, observeEdge: async () => ({ backend: null, deployment: null }) })({ admitted }),
    /running Backend/u,
  );
  await assert.rejects(
    normalFrontendPublisher({
      edge,
      recovery: true,
      observeEdge: async () => ({ backend: { name: 'codexia' }, deployment: { versionId: 'v1' } }),
    })({
      admitted,
    }),
    /unpublished Backend/u,
  );
  assert.deepEqual(staged, [], 'nothing reached the edge');
  // A protected restore replaces the retained screen while the Backend is still unpublished.
  await normalFrontendPublisher({ edge, recovery: true, observeEdge: async () => ({ backend: null, deployment: { versionId: 'v1' } }) })({
    admitted,
  });
  assert.equal(staged[0].previousVersionId, 'v1');
});
