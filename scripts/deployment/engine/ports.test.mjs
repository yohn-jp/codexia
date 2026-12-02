import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { acquireHostLock } from './lock.mjs';
import { ansibleRunner, initialFrontendPublisher, lifecyclePort } from './ports.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'engine-ports-'));

test('the Ansible runner passes only the explicit target and variables file, and children inherit the host lock', async () => {
  const dir = scratch();
  try {
    const record = path.join(dir, 'record.json');
    const fake = path.join(dir, 'fake-ansible');
    fs.writeFileSync(fake, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, lock: require('fs').existsSync('/proc/self/fd/9') }));\n`, { mode: 0o755 });
    const runner = ansibleRunner({ binary: fake, repositoryRoot: dir, inventory: '/inv.yml', baseEnvironment: { PATH: process.env.PATH, HOME: dir } });
    const lock = acquireHostLock(path.join(dir, 'state'));
    try { await runner.run('bootstrap', { target, extraVarsFile: '/vars.json' }, lock); } finally { lock.release(); }
    const seen = JSON.parse(fs.readFileSync(record, 'utf8'));
    assert.deepEqual(seen.argv, ['-i', '/inv.yml', 'deploy/ansible/site.yml', '-e', 'codexia_stage=bootstrap', '--extra-vars', '@/vars.json']);
    assert.deepEqual(Object.keys(seen.env).filter(name => /^(CODEXIA_|GITHUB_|GH_|RUNNER_)/u.test(name)).sort(),
      ['CODEXIA_TARGET_OWNER_ID', 'CODEXIA_TARGET_REPOSITORY', 'CODEXIA_TARGET_REPOSITORY_ID']);
    assert.equal(seen.lock, true, 'the stage runs inside the engine-held host lock');
    fs.writeFileSync(fake, '#!/bin/sh\nexit 2\n', { mode: 0o755 });
    await assert.rejects(runner.run('base', { target, extraVarsFile: '/vars.json' }, null), /base failed/u);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the lifecycle port drives the real lifecycle.mjs: no journal is a no-op, an unverifiable journal stops and is retained', async () => {
  const dir = scratch();
  try {
    const stateDirectory = path.join(dir, 'state'); const quadletDirectory = path.join(dir, 'quadlet');
    fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 }); fs.mkdirSync(quadletDirectory);
    const port = lifecyclePort({ stateDirectory, quadletDirectory, lifecycleScript: path.resolve(here, '../../../deploy/ansible/lifecycle.mjs'),
      target, baseEnvironment: { PATH: process.env.PATH, HOME: dir } });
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
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the initial Frontend publisher publishes only the admitted archive through the existing implementation', async () => {
  const identity = { format: 'codexia-frontend-identity/v1', version: '0.1.2', sourceSha: 'd'.repeat(40), profile: 'full', apiEpoch: 1,
    oauthConfigIdentity: 'unused' };
  const admitted = { target, frontend: { identity, archiveSha256: 'b'.repeat(64) } };
  const calls = [];
  const edge = { stage: async () => { calls.push('stage'); return {}; }, deployForOwnerEnrollment: async () => { calls.push('deploy'); },
    observeLifecycle: async () => ({ routesReady: true, publicProtocolEnabled: false, backend: null, frontendState: 'running',
      deployment: { versionId: 'v' }, frontend: identity, ingressDigest: 'i' }) };
  const publisher = producer => initialFrontendPublisher({ edge, observeEdge: async () => ({ routesReady: true, publicProtocolEnabled: false, backend: null,
    frontendState: 'absent', deployment: null, ingressDigest: 'i' }), producer, recordRelease: async () => calls.push('record'), assertCurrentSource: async () => {} });
  const bytes = Buffer.from('verified frontend archive');
  const verified = { target, frontend: { identity, archive: Uint8Array.from(bytes), archiveSha256: createHash('sha256').update(bytes).digest('hex') } };
  const staged = [];
  const checking = initialFrontendPublisher({ edge: { ...edge, stage: async arguments_ => { staged.push(arguments_); return {}; } }, observeEdge: async () => ({ routesReady: true,
    publicProtocolEnabled: false, backend: null, frontendState: 'absent', deployment: null, ingressDigest: 'i' }),
  producer: { artifactDigest: verified.frontend.archiveSha256, runId: 1, producerAttempt: 1, artifactId: 2 }, recordRelease: async () => {}, assertCurrentSource: async () => {} });
  await checking({ admitted: verified });
  assert.equal(Buffer.from(staged[0].archive).toString(), 'verified frontend archive', 'the verified bytes reach the publication');
  const tampered = { ...verified, frontend: { ...verified.frontend, archive: Uint8Array.from(Buffer.from('another archive')) } };
  staged.length = 0;
  await assert.rejects(checking({ admitted: tampered }), /changed after verification/u);
  assert.deepEqual(staged, [], 'bytes that no longer match the verified digest are never staged');
  calls.length = 0;
  await assert.rejects(publisher({ artifactDigest: 'c'.repeat(64), runId: 1, producerAttempt: 1, artifactId: 2 })({ admitted }), /does not describe the admitted/u);
  assert.deepEqual(calls, [], 'a different archive digest is refused before any edge call');
  assert.ok(typeof publisher({ artifactDigest: 'b'.repeat(64), runId: 1, producerAttempt: 1, artifactId: 2 }) === 'function');
});
