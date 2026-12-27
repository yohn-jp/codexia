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

test('the Ansible runner passes only the explicit target and variables file, and children inherit the host lock', async () => {
  const dir = scratch();
  try {
    const record = path.join(dir, 'record.json');
    const fake = path.join(dir, 'fake-ansible');
    fs.writeFileSync(
      fake,
      `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, lock: require('fs').existsSync('/proc/self/fd/9') }));\n`,
      { mode: 0o755 },
    );
    const runner = ansibleRunner({
      binary: fake,
      repositoryRoot: dir,
      inventory: '/inv.yml',
      baseEnvironment: { PATH: process.env.PATH, HOME: dir },
    });
    const lock = acquireHostLock(path.join(dir, 'state'));
    try {
      await runner.run('bootstrap', { target, extraVarsFile: '/vars.json' }, lock);
    } finally {
      lock.release();
    }
    const seen = JSON.parse(fs.readFileSync(record, 'utf8'));
    assert.deepEqual(seen.argv, [
      '-i',
      '/inv.yml',
      'deploy/ansible/site.yml',
      '-e',
      'codexia_stage=bootstrap',
      '--extra-vars',
      '@/vars.json',
    ]);
    assert.deepEqual(
      Object.keys(seen.env)
        .filter(name => /^(CODEXIA_|GITHUB_|GH_|RUNNER_)/u.test(name))
        .sort(),
      ['CODEXIA_TARGET_OWNER_ID', 'CODEXIA_TARGET_REPOSITORY', 'CODEXIA_TARGET_REPOSITORY_ID'],
    );
    assert.equal(seen.lock, true, 'the stage runs inside the engine-held host lock');
    fs.writeFileSync(fake, '#!/bin/sh\nexit 2\n', { mode: 0o755 });
    await assert.rejects(runner.run('base', { target, extraVarsFile: '/vars.json' }, null), /base failed/u);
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
      publicProtocolEnabled: false,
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
      publicProtocolEnabled: false,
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
