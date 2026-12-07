import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zipOf } from '../../deployment/engine/zip-fixture.mjs';
import { acquireBootstrapRelease, parseBootstrapManifest } from '../../deployment/local/release.mjs';
import { assembleBootstrapRelease } from './assemble-release.mjs';

const target = { repository: 'yohn-jp/codexia', repositoryId: 7, ownerId: 9 };
const here = path.dirname(fileURLToPath(import.meta.url));
const roots = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

/** A real repository whose first-parent history is: docs → frontend inputs → backend inputs (the main of the first test). */
function repository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-'));
  roots.push(dir);
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  git('init', '-q', '-b', 'main');
  const commit = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
    git('add', '-A');
    git('commit', '-q', '-m', text);
    return git('rev-parse', 'HEAD').trim();
  };
  commit('docs/readme.md', 'base');
  const frontend = commit('app/src/main.tsx', 'frontend inputs');
  const backend = commit('packages/api/src/server.ts', 'backend inputs');
  return { dir, git, commit, frontend, backend };
}

function inputs(repo, { main = repo.backend, backendSource = repo.backend, frontendSource = repo.frontend, certificate = {}, identity = {} } = {}) {
  const certificateFile = path.join(repo.dir, '..', `c-${backendSource.slice(0, 7)}-${main.slice(0, 7)}.json`);
  const archiveFile = path.join(repo.dir, '..', `f-${frontendSource.slice(0, 7)}-${main.slice(0, 7)}.zip`);
  fs.writeFileSync(certificateFile, JSON.stringify({ format: 'codexia-backend-deployment-certificate/v1', verifiedMainSha: backendSource,
    image: `ghcr.io/yohn-jp/codexia-backend@sha256:${'f'.repeat(64)}`, identity: { sourceSha: backendSource }, ...certificate }));
  fs.writeFileSync(archiveFile, zipOf({ 'desktop/update-identity.json': JSON.stringify({ format: 'codexia-frontend-identity/v1', version: '0.1.2',
    sourceSha: frontendSource, profile: 'full', apiEpoch: 1, ...identity }), 'index.html': 'x' }));
  const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-out-'));
  roots.push(outputDirectory, certificateFile, archiveFile);
  return { certificateFile, archiveFile, outputDirectory: path.join(outputDirectory, 'out'), ...target, mainSha: main, git: repo.git, producer: { runId: 5, attempt: 2, artifactId: 6 } };
}

test('the assembled release is accepted by the consumer parser and carries the Frontend producer receipt of the archive', async () => {
  const repo = repository();
  const input = inputs(repo);
  const { manifest, manifestSha256 } = await assembleBootstrapRelease(input);
  assert.deepEqual(manifest.frontend.producer, { runId: 5, attempt: 2, artifactId: 6, artifactDigest: manifest.frontend.archive.sha256 });
  assert.deepEqual([manifest.sourceSha, manifest.mainSha, manifest.backend.sourceSha, manifest.frontend.sourceSha], [repo.backend, repo.backend, repo.backend, repo.frontend]);
  assert.deepEqual(fs.readdirSync(input.outputDirectory).sort(), ['backend-certificate.json', 'bootstrap-release.json', 'frontend.zip']);
  assert.match(manifestSha256, /^[a-f0-9]{64}$/u);
  assert.ok(acquireBootstrapRelease, 'the consumer entry exists');
});

test('a docs/CI-only main after the certified sources is released: signed at main, components certified at their own sources', async () => {
  const repo = repository();
  const main = repo.commit('docs/later.md', 'docs only');
  const ci = repo.commit('.github/workflows/other.yml', 'ci only');
  assert.notEqual(main, ci);
  const input = inputs(repo, { main: ci });
  const { manifest } = await assembleBootstrapRelease(input);
  assert.equal(manifest.sourceSha, ci, 'the signature source is the released main');
  assert.equal(manifest.mainSha, ci);
  assert.equal(manifest.backend.sourceSha, repo.backend);
  assert.equal(manifest.frontend.sourceSha, repo.frontend);
  parseBootstrapManifest(fs.readFileSync(path.join(input.outputDirectory, 'bootstrap-release.json')));
});

test('a component certified before newer inputs of the same component, or outside main, is refused and nothing is written', async () => {
  const repo = repository();
  const newerBackend = repo.commit('packages/api/src/later.ts', 'newer backend inputs');
  const supersededBackend = inputs(repo, { main: newerBackend });
  await assert.rejects(assembleBootstrapRelease(supersededBackend), /Backend source has been superseded/u);
  assert.ok(!fs.existsSync(supersededBackend.outputDirectory));
  const newerFrontend = repo.commit('app/src/later.tsx', 'newer frontend inputs');
  const supersededFrontend = inputs(repo, { main: newerFrontend, backendSource: newerBackend });
  await assert.rejects(assembleBootstrapRelease(supersededFrontend), /Frontend source has been superseded/u);
  assert.ok(!fs.existsSync(supersededFrontend.outputDirectory));
  const foreign = inputs(repo, { main: newerFrontend, backendSource: 'e'.repeat(40) });
  await assert.rejects(assembleBootstrapRelease(foreign));
  assert.ok(!fs.existsSync(foreign.outputDirectory));
});

test('a Backend certificate whose identity differs from its source, a non-Full Frontend or a malformed producer is refused', async () => {
  const repo = repository();
  for (const [options, message] of [
    [{ certificate: { identity: { sourceSha: 'b'.repeat(40) } } }, /identity differs/u],
    [{ identity: { profile: 'minimal' } }, /Full/u],
  ]) {
    const input = inputs(repo, options);
    await assert.rejects(assembleBootstrapRelease(input), message);
    assert.ok(!fs.existsSync(input.outputDirectory));
  }
  await assert.rejects(assembleBootstrapRelease({ ...inputs(repo), producer: { runId: 0, attempt: 1, artifactId: 1 } }), /RELEASE_MANIFEST_INVALID|正の/u);
});

test('the command line entry writes the release from the exact main checkout and prints its manifest digest', () => {
  const repo = repository();
  repo.commit('docs/later.md', 'docs only');
  const main = repo.git('rev-parse', 'HEAD').trim();
  const i = inputs(repo, { main });
  const run = mainSha => execFileSync(process.execPath, [path.join(here, 'assemble-release.mjs'), '--certificate', i.certificateFile, '--archive', i.archiveFile, '--out', i.outputDirectory,
    '--repository', target.repository, '--repository-id', '7', '--owner-id', '9', '--main-sha', mainSha,
    '--producer-run-id', '5', '--producer-attempt', '2', '--producer-artifact-id', '6'], { encoding: 'utf8', cwd: repo.dir, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.throws(() => run(repo.backend), /not the release main/u, 'a checkout other than the release main is refused');
  assert.match(run(main), /^manifest-sha256=[a-f0-9]{64}\n$/u);
});

test('each Backend certificate, release main and Frontend archive defect is refused for its own reason before anything is written', async () => {
  const repo = repository();
  const refuse = async (input, pattern, label) => {
    await assert.rejects(assembleBootstrapRelease(input), error => {
      assert.match(String(error.message).split('\n')[0], pattern, label);
      return true;
    }, label);
    assert.ok(!fs.existsSync(input.outputDirectory), label + ': nothing is written');
  };
  await refuse(inputs(repo, { certificate: { format: 'codexia-backend-deployment-certificate/v2' } }), /The Backend certificate format is unknown/u, 'format');
  await refuse({ ...inputs(repo), mainSha: 'A'.repeat(40) }, /The release main is invalid/u, 'main');
  await refuse({ ...inputs(repo), mainSha: undefined }, /The release main is invalid/u, 'missing main');
  await refuse(inputs(repo, { certificate: { verifiedMainSha: 'z'.repeat(40) } }), /The Backend certificate source is invalid/u, 'certificate source');
  const noIdentity = inputs(repo);
  fs.writeFileSync(noIdentity.archiveFile, zipOf({ 'index.html': 'x' }));
  await refuse(noIdentity, /The Frontend archive carries no identity/u, 'identity file');
});
