import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zipOf } from '../../deployment/engine/zip-fixture.mjs';
import { acquireBootstrapRelease } from '../../deployment/local/release.mjs';
import { assembleBootstrapRelease } from './assemble-release.mjs';

const main = 'a'.repeat(40);
const target = { repository: 'yohn-jp/codexia', repositoryId: 7, ownerId: 9 };
const here = path.dirname(fileURLToPath(import.meta.url));

function inputs(dir, { certificate = {}, identity = {} } = {}) {
  const certificateFile = path.join(dir, 'c.json'); const archiveFile = path.join(dir, 'f.zip');
  fs.writeFileSync(certificateFile, JSON.stringify({ format: 'codexia-backend-deployment-certificate/v1', verifiedMainSha: main,
    image: `ghcr.io/yohn-jp/codexia-backend@sha256:${'f'.repeat(64)}`, ...certificate }));
  fs.writeFileSync(archiveFile, zipOf({ 'desktop/update-identity.json': JSON.stringify({ format: 'codexia-frontend-identity/v1', version: '0.1.2', sourceSha: main, profile: 'full', apiEpoch: 1, ...identity }), 'index.html': 'x' }));
  return { certificateFile, archiveFile, outputDirectory: path.join(dir, 'out'), ...target, sourceSha: main, mainSha: main, producer: { runId: 5, attempt: 2, artifactId: 6 } };
}

test('the assembled release is accepted by the consumer parser and carries the Frontend producer receipt of the archive', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-'));
  try {
    const { manifest, manifestSha256 } = await assembleBootstrapRelease(inputs(dir));
    assert.deepEqual(manifest.frontend.producer, { runId: 5, attempt: 2, artifactId: 6, artifactDigest: manifest.frontend.archive.sha256 });
    assert.deepEqual(fs.readdirSync(path.join(dir, 'out')).sort(), ['backend-certificate.json', 'bootstrap-release.json', 'frontend.zip']);
    assert.match(manifestSha256, /^[a-f0-9]{64}$/u);
    assert.ok(acquireBootstrapRelease, 'the consumer entry exists');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a certificate for another main, a non-Full Frontend or a malformed producer is refused and nothing is written', async () => {
  for (const [options, message] of [
    [{ certificate: { verifiedMainSha: 'b'.repeat(40) } }, /release main/u],
    [{ identity: { profile: 'minimal' } }, /Full/u],
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-'));
    try {
      await assert.rejects(assembleBootstrapRelease(inputs(dir, options)), message);
      assert.ok(!fs.existsSync(path.join(dir, 'out')));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-'));
  try {
    await assert.rejects(assembleBootstrapRelease({ ...inputs(dir), producer: { runId: 0, attempt: 1, artifactId: 1 } }), /RELEASE_MANIFEST_INVALID|正の/u);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the command line entry writes the release and prints its manifest digest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-'));
  try {
    const i = inputs(dir);
    const out = execFileSync(process.execPath, [path.join(here, 'assemble-release.mjs'), '--certificate', i.certificateFile, '--archive', i.archiveFile, '--out', i.outputDirectory,
      '--repository', target.repository, '--repository-id', '7', '--owner-id', '9', '--source-sha', main, '--main-sha', main,
      '--producer-run-id', '5', '--producer-attempt', '2', '--producer-artifact-id', '6'], { encoding: 'utf8' });
    assert.match(out, /^manifest-sha256=[a-f0-9]{64}\n$/u);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
