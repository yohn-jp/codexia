import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { admitCertifiedDeployment } from '../engine/admission.mjs';
import { zipOf } from '../engine/zip-fixture.mjs';
import {
  acquireBootstrapRelease,
  BOOTSTRAP_DEFAULT_RELEASE_DESCRIPTOR,
  BOOTSTRAP_RELEASE_BUNDLE,
  BOOTSTRAP_RELEASE_FORMAT,
  BOOTSTRAP_RELEASE_MANIFEST,
  BOOTSTRAP_RELEASE_SIGNER_WORKFLOW,
  BootstrapReleaseError,
  fetchPublicRelease,
  ghAttestationVerifier,
  parseAttestationClaims,
  parseBootstrapManifest,
} from './release.mjs';

// The real acquisition path: a temporary git repository, a real ZIP, a real digest/manifest binding, and a fake
// `gh` executable on PATH that is started through the production spawn runner. Only the GitHub service is faked.

const TAG = 'deployment-v1.0.0';
const target = { repository: 'yohn-jp/codexia', repositoryId: 1450072993, ownerId: 405 };
const digestOf = char => `sha256:${char.repeat(64)}`;
const image = `ghcr.io/yohn-jp/codexia-backend@${digestOf('f')}`;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const roots = [];

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
  };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/yohn-jp/codexia.git');
  const commit = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
    git('add', '-A');
    git('commit', '-q', '-m', text);
    return git('rev-parse', 'HEAD').trim();
  };
  const base = commit('docs/readme.md', 'base');
  const frontend = commit('app/src/main.tsx', 'frontend');
  const backend = commit('packages/api/src/server.ts', 'backend');
  return { dir, git, commit, base, frontend, backend };
}

/** The released main: the Backend source itself, or a later docs-only commit when `repo.main` is set. */
const mainOf = repo => repo.main ?? repo.backend;
const identity = sourceSha => ({
  format: 'codexia-backend-identity/v1',
  version: '0.1.2',
  sourceSha,
  profile: 'full',
  platform: 'linux/amd64',
  migrationFingerprint: digestOf('d'),
  persistenceFormat: 1,
  apiEpoch: 1,
});

function certificateFor(repo) {
  const main = repo.backend;
  return {
    format: 'codexia-backend-deployment-certificate/v1',
    verifiedMainSha: main,
    verifiedMainTree: 'c'.repeat(40),
    verifyRun: { event: 'push', branch: 'main', conclusion: 'success', ...target, headSha: main, id: 100, attempt: 1 },
    producer: {
      event: 'workflow_run',
      sourceSha: main,
      sourceTree: 'c'.repeat(40),
      runId: 101,
      attempt: 1,
      artifactId: 102,
      artifactDigest: digestOf('e'),
      receipt: {
        format: 'codexia-backend-build/v1',
        ...target,
        event: 'workflow_run',
        sourceSha: main,
        sourceTree: 'c'.repeat(40),
        workflowRunId: 101,
        version: '0.1.2',
        artifacts: { full: { id: 102, digest: digestOf('e'), producerAttempt: 1, archiveSha256: 'e'.repeat(64) } },
      },
    },
    image,
    identity: identity(main),
  };
}

/** Builds the release bytes. The signature covers the pristine manifest, so `mutateManifest` is a tampering. */
function buildRelease(repo, { mutateManifest, mutateCertificate } = {}) {
  const certificate = certificateFor(repo);
  mutateCertificate?.(certificate);
  const certBytes = Buffer.from(JSON.stringify(certificate));
  const frontendIdentity = {
    format: 'codexia-frontend-identity/v1',
    version: '0.1.2',
    sourceSha: repo.frontend,
    profile: 'full',
    apiEpoch: 1,
  };
  const archive = zipOf({ 'desktop/update-identity.json': JSON.stringify(frontendIdentity), 'index.html': '<!doctype html>' });
  const manifest = {
    format: BOOTSTRAP_RELEASE_FORMAT,
    repository: target.repository,
    repositoryId: target.repositoryId,
    ownerId: target.ownerId,
    sourceSha: mainOf(repo),
    mainSha: mainOf(repo),
    backend: {
      certificate: { name: 'backend-certificate.json', sha256: sha256(certBytes) },
      image: certificate.image,
      sourceSha: repo.backend,
    },
    frontend: {
      archive: { name: 'frontend.zip', sha256: sha256(archive) },
      sourceSha: repo.frontend,
      producer: { runId: 201, attempt: 1, artifactId: 202, artifactDigest: sha256(archive) },
    },
  };
  const signedManifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  mutateManifest?.(manifest);
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  const files = new Map([
    [BOOTSTRAP_RELEASE_MANIFEST, manifestBytes],
    [BOOTSTRAP_RELEASE_BUNDLE, Buffer.from('{"fixture":"sigstore bundle"}\n')],
    ['backend-certificate.json', certBytes],
    ['frontend.zip', archive],
  ]);
  return { files, signedManifestSha: sha256(signedManifestBytes), archive, certBytes, manifestSha: sha256(manifestBytes) };
}

function attestation({
  archiveSha256,
  sourceSha,
  repositoryId = target.repositoryId,
  ownerId = target.ownerId,
  repository = target.repository,
  signerWorkflow = `${repository}/${BOOTSTRAP_RELEASE_SIGNER_WORKFLOW}`,
}) {
  return JSON.stringify([
    {
      verificationResult: {
        statement: { subject: [{ name: BOOTSTRAP_RELEASE_MANIFEST, digest: { sha256: archiveSha256 } }] },
        signature: {
          certificate: {
            sourceRepositoryURI: `https://github.com/${repository}`,
            sourceRepositoryDigest: sourceSha,
            sourceRepositoryIdentifier: String(repositoryId),
            sourceRepositoryOwnerIdentifier: String(ownerId),
            buildSignerURI: `https://github.com/${signerWorkflow}@refs/heads/main`,
          },
        },
      },
    },
  ]);
}

/** A fake `gh` that records its argv and serves fixtures; it is a real executable started by the production spawn. */
function writeFakeGh(file, fixture) {
  fs.writeFileSync(
    file,
    `#!/bin/sh
FIX='${fixture}'
echo "$*" >> "$FIX/gh.log"
case "$1 $2" in
  "release view") cat "$FIX/view.json" ;;
  "release download")
    dir=""; prev=""
    for arg in "$@"; do if [ "$prev" = "--dir" ]; then dir="$arg"; fi; prev="$arg"; done
    cp "$FIX"/release/* "$dir"/ || exit 1 ;;
  "attestation verify")
    if [ -f "$FIX/attest.fail" ]; then exit 1; fi
    cat "$FIX/attest.json" ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
}

function world(options = {}) {
  const base = tempDir('bootstrap-release-');
  const repo = makeRepo(path.join(base, 'repo'));
  if (options.docsOnlyAfter) repo.main = repo.commit('docs/later.md', 'docs only after the certified sources');
  const scratch = path.join(base, 'scratch');
  fs.mkdirSync(scratch, { mode: 0o700 });
  const fixture = path.join(base, 'fixture');
  fs.mkdirSync(path.join(fixture, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'release'));
  const release = buildRelease(repo, options);
  const releaseDir = path.join(base, 'release');
  fs.mkdirSync(releaseDir);
  for (const [name, bytes] of release.files) {
    fs.writeFileSync(path.join(releaseDir, name), bytes);
    fs.writeFileSync(path.join(fixture, 'release', name), bytes);
  }
  fs.writeFileSync(
    path.join(fixture, 'attest.json'),
    options.attest ?? attestation({ archiveSha256: release.signedManifestSha, sourceSha: mainOf(repo) }),
  );
  fs.writeFileSync(
    path.join(fixture, 'view.json'),
    JSON.stringify(options.view ?? { tagName: TAG, isDraft: false, isImmutable: true, isPrerelease: false }),
  );
  writeFakeGh(path.join(fixture, 'bin', 'gh'), fixture);
  return { base, repo, scratch, fixture, bin: path.join(fixture, 'bin'), releaseDir, release, log: path.join(fixture, 'gh.log') };
}

async function withPath(dir, fn) {
  const previous = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${previous}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = previous;
  }
}

const ghLog = w => (fs.existsSync(w.log) ? fs.readFileSync(w.log, 'utf8') : '');
const scratchEntries = w => fs.readdirSync(w.scratch);
const fixtureReleaseClient =
  w =>
  async ({ tag }) => {
    const view = JSON.parse(fs.readFileSync(path.join(w.fixture, 'view.json'), 'utf8'));
    if (view.tagName !== tag || view.isImmutable !== true) throw new BootstrapReleaseError('RELEASE_MUTABLE', 'fixture mutable');
    if (view.isDraft !== false || view.isPrerelease !== false) throw new BootstrapReleaseError('RELEASE_NOT_FINAL', 'fixture draft');
    return new Map(fs.readdirSync(w.releaseDir).map(name => [name, fs.readFileSync(path.join(w.releaseDir, name))]));
  };
const acquire = (w, overrides = {}) =>
  acquireBootstrapRelease({
    source: { directory: w.releaseDir },
    target,
    repositoryRoot: w.repo.dir,
    scratchRoot: w.scratch,
    ...(overrides.source?.tag ? { releaseClient: fixtureReleaseClient(w) } : {}),
    ...overrides,
  });
const assertCode = (promise, code) => assert.rejects(promise, error => error instanceof BootstrapReleaseError && error.code === code);

test('a signed Bootstrap Release is acquired, verified by the real gh path and admitted as bootstrap', async () => {
  const w = world();
  const result = await withPath(w.bin, () => acquire(w));
  assert.equal(result.summary.sourceSha, w.repo.backend);
  assert.equal(result.summary.mainSha, w.repo.backend);
  assert.equal(result.summary.frontendVersion, '0.1.2');
  assert.match(ghLog(w), /attestation verify .*--signer-workflow yohn-jp\/codexia\/\.github\/workflows\/bootstrap-release\.yml/u);
  assert.match(ghLog(w), /--source-digest/u);

  const admitted = await admitCertifiedDeployment({ mode: 'bootstrap', target, ...result.admission });
  assert.equal(admitted.bootstrapRelease.archiveSha256, w.release.signedManifestSha);
  assert.ok(Buffer.from(admitted.frontend.archive).equals(w.release.archive), 'the frontend archive bytes are passed unchanged');
  await assertCode(result.admission.verifyRelease({ archiveSha256: '0'.repeat(64) }), 'RELEASE_DIGEST_MISMATCH');
  assert.deepEqual(
    result.admission.frontend.producer,
    { runId: 201, producerAttempt: 1, artifactId: 202, artifactDigest: sha256(w.release.archive) },
    "the Frontend producer receipt is the signed manifest's own, not derived from the Backend",
  );

  result.cleanup();
  assert.deepEqual(scratchEntries(w), []);
});

test('a fork target can derive repository IDs from the signed manifest when only its trusted repository name is supplied', async () => {
  const w = world();
  const forkTarget = { repository: target.repository };
  const result = await withPath(w.bin, () => acquire(w, { target: forkTarget }));
  assert.equal(result.summary.repositoryId, target.repositoryId);
  assert.equal(result.summary.ownerId, target.ownerId);
  result.cleanup();
});

test('a docs-only main after the certified component sources is signed at that main and still admitted', async () => {
  const w = world({ docsOnlyAfter: true });
  assert.notEqual(w.repo.main, w.repo.backend);
  const result = await withPath(w.bin, () => acquire(w));
  assert.equal(result.summary.sourceSha, w.repo.main, 'the signature binds the released main');
  assert.equal(result.summary.mainSha, w.repo.main);
  assert.equal(result.summary.backendSourceSha, w.repo.backend);
  const admitted = await admitCertifiedDeployment({ mode: 'bootstrap', target, ...result.admission });
  assert.equal(admitted.backend.verifiedMainSha, w.repo.backend);
  assert.equal(admitted.bootstrapRelease.sourceSha, w.repo.main);
  result.cleanup();
});

test('without an injected verifier the default gh attestation verifier always runs', async () => {
  const w = world();
  const result = await withPath(w.bin, () => acquire(w, { signer: undefined }));
  assert.match(ghLog(w), /^attestation verify /mu, 'the default verifier must invoke gh attestation verify');
  result.cleanup();
});

test('an injected verifier replaces only the signature mechanism and its claims are still bound', async () => {
  const w = world();
  const calls = [];
  const signer = async input => {
    calls.push(input);
    return { archiveSha256: input.manifestSha256, sourceSha: w.repo.backend, repositoryId: target.repositoryId, ownerId: target.ownerId };
  };
  const result = await acquire(w, { signer });
  assert.equal(calls.length, 1);
  assert.equal(ghLog(w), '', 'gh is not used when an explicit verifier is injected');
  result.cleanup();
  await assertCode(
    acquire(w, {
      signer: async () => ({
        archiveSha256: '0'.repeat(64),
        sourceSha: w.repo.backend,
        repositoryId: target.repositoryId,
        ownerId: target.ownerId,
      }),
    }),
    'RELEASE_SIGNATURE_INVALID',
  );
  assert.deepEqual(scratchEntries(w), [], 'scratch is removed after a refusal');
});

test('signature mismatches are refused and the scratch area is removed', async () => {
  const sourceMismatch = world();
  fs.writeFileSync(
    path.join(sourceMismatch.fixture, 'attest.json'),
    attestation({ archiveSha256: sourceMismatch.release.signedManifestSha, sourceSha: 'd'.repeat(40) }),
  );
  await assertCode(
    withPath(sourceMismatch.bin, () => acquire(sourceMismatch)),
    'RELEASE_SIGNATURE_INVALID',
  );
  assert.deepEqual(scratchEntries(sourceMismatch), []);

  const repoMismatch = world();
  fs.writeFileSync(
    path.join(repoMismatch.fixture, 'attest.json'),
    attestation({ archiveSha256: repoMismatch.release.signedManifestSha, sourceSha: repoMismatch.repo.backend, repositoryId: 1 }),
  );
  await assertCode(
    withPath(repoMismatch.bin, () => acquire(repoMismatch)),
    'RELEASE_SIGNATURE_INVALID',
  );

  const failing = world();
  fs.writeFileSync(path.join(failing.fixture, 'attest.fail'), '');
  await assertCode(
    withPath(failing.bin, () => acquire(failing)),
    'RELEASE_SIGNATURE_INVALID',
  );
  assert.deepEqual(scratchEntries(failing), []);
});

test('a manifest changed after signing is refused by the signature', async () => {
  const w = world();
  const manifest = JSON.parse(fs.readFileSync(path.join(w.releaseDir, BOOTSTRAP_RELEASE_MANIFEST), 'utf8'));
  manifest.frontend.sourceSha = w.repo.frontend;
  manifest.backend.sourceSha = w.repo.base;
  fs.writeFileSync(path.join(w.releaseDir, BOOTSTRAP_RELEASE_MANIFEST), JSON.stringify(manifest, null, 2));
  await assertCode(
    withPath(w.bin, () => acquire(w)),
    'RELEASE_SIGNATURE_INVALID',
  );
  assert.deepEqual(scratchEntries(w), []);
});

test('a manifest with an unknown or missing key is refused before any verifier runs', async () => {
  const w = world({
    mutateManifest: manifest => {
      manifest.extra = true;
    },
  });
  await assertCode(
    withPath(w.bin, () => acquire(w)),
    'RELEASE_MANIFEST_INVALID',
  );
  assert.equal(ghLog(w), '');
});

test('a Frontend producer receipt that does not describe the archive, or a missing one, is refused', async () => {
  for (const mutate of [
    manifest => {
      manifest.frontend.producer.artifactDigest = 'f'.repeat(64);
    },
    manifest => {
      delete manifest.frontend.producer;
    },
    manifest => {
      manifest.frontend.producer.runId = 0;
    },
    manifest => {
      manifest.frontend.producer.extra = 1;
    },
  ]) {
    const w = world({ mutateManifest: mutate });
    await assertCode(
      withPath(w.bin, () => acquire(w)),
      'RELEASE_MANIFEST_INVALID',
    );
    assert.equal(ghLog(w), '');
  }
});

test('a tampered frontend ZIP is refused by digest before any verifier runs', async () => {
  const w = world();
  fs.writeFileSync(path.join(w.releaseDir, 'frontend.zip'), Buffer.concat([w.release.archive, Buffer.from('x')]));
  await assertCode(
    withPath(w.bin, () => acquire(w)),
    'RELEASE_DIGEST_MISMATCH',
  );
  assert.equal(ghLog(w), '');
  assert.deepEqual(scratchEntries(w), []);
});

test('a tampered certificate is refused by digest', async () => {
  const w = world();
  fs.writeFileSync(path.join(w.releaseDir, 'backend-certificate.json'), '{}');
  await assertCode(acquire(w), 'RELEASE_DIGEST_MISMATCH');
});

test('a Release with an extra, missing or unsafe file is refused', async () => {
  const extra = world();
  fs.writeFileSync(path.join(extra.releaseDir, 'extra.txt'), 'x');
  await assertCode(acquire(extra), 'RELEASE_FILE_INVALID');

  const missing = world();
  fs.rmSync(path.join(missing.releaseDir, 'frontend.zip'));
  await assertCode(acquire(missing), 'RELEASE_FILE_INVALID');

  const link = world();
  fs.rmSync(path.join(link.releaseDir, 'frontend.zip'));
  fs.symlinkSync(path.join(link.releaseDir, BOOTSTRAP_RELEASE_MANIFEST), path.join(link.releaseDir, 'frontend.zip'));
  await assertCode(acquire(link), 'RELEASE_FILE_INVALID');
});

test('repository and owner identity must match the deployment target', async () => {
  const w = world();
  await assertCode(acquire(w, { target: { ...target, repositoryId: target.repositoryId + 1 } }), 'RELEASE_IDENTITY_MISMATCH');
  await assertCode(acquire(w, { target: { ...target, ownerId: target.ownerId + 1 } }), 'RELEASE_IDENTITY_MISMATCH');

  const manifestOwner = world({
    mutateManifest: manifest => {
      manifest.ownerId = target.ownerId + 1;
    },
  });
  await assertCode(
    withPath(manifestOwner.bin, () => acquire(manifestOwner)),
    'RELEASE_IDENTITY_MISMATCH',
  );
  assert.equal(ghLog(manifestOwner), '', 'the identity mismatch is refused before any signature verification');
});

test('a mutable Backend image reference is refused', async () => {
  const w = world({
    mutateManifest: manifest => {
      manifest.backend.image = 'ghcr.io/yohn-jp/codexia-backend:latest';
    },
  });
  await assertCode(
    withPath(w.bin, () => acquire(w)),
    'RELEASE_MUTABLE',
  );
  assert.equal(ghLog(w), '');
});

test('a tag source uses the public Release client only for an immutable final Release', async () => {
  const w = world();
  const result = await withPath(w.bin, () => acquire(w, { source: { tag: TAG, repository: target.repository } }));
  assert.match(ghLog(w), /attestation verify/u, 'gh remains only the local Sigstore verifier');
  result.cleanup();

  await assertCode(
    withPath(w.bin, () => acquire(w, { source: { tag: 'latest' } })),
    'RELEASE_MUTABLE',
  );
  await assertCode(
    withPath(w.bin, () => acquire(w, { source: { tag: 'main' } })),
    'RELEASE_MUTABLE',
  );
  await assertCode(
    withPath(w.bin, () => acquire(w, { source: { tag: 'feature/x' } })),
    'RELEASE_SOURCE_INVALID',
  );
  await assertCode(acquire(w, { source: { tag: TAG, repository: 'other/repo' } }), 'RELEASE_SOURCE_INVALID');

  const mutable = world({ view: { tagName: TAG, isDraft: false, isImmutable: false, isPrerelease: false } });
  await assertCode(
    withPath(mutable.bin, () => acquire(mutable, { source: { tag: TAG } })),
    'RELEASE_MUTABLE',
  );
  assert.deepEqual(scratchEntries(mutable), []);

  const draft = world({ view: { tagName: TAG, isDraft: true, isImmutable: true, isPrerelease: false } });
  await assertCode(
    withPath(draft.bin, () => acquire(draft, { source: { tag: TAG } })),
    'RELEASE_NOT_FINAL',
  );
});

test('fetchPublicRelease uses anonymous HTTPS metadata/assets, validates origin, and preserves bounded bytes', async () => {
  const w = world();
  const files = w.release.files;
  const assets = [...files].map(([name, bytes]) => ({
    name,
    size: bytes.length,
    browser_download_url: `https://github.com/${target.repository}/releases/download/${TAG}/${name}`,
  }));
  const calls = [];
  const fetchImpl = async (input, options) => {
    const url = String(input);
    calls.push({ url, options });
    if (url.startsWith('https://api.github.com/'))
      return new Response(JSON.stringify({ tag_name: TAG, draft: false, prerelease: false, immutable: true, assets }));
    const name = decodeURIComponent(new URL(url).pathname.split('/').at(-1));
    return new Response(files.get(name), { status: 200 });
  };
  const downloaded = await fetchPublicRelease({ repository: target.repository, tag: TAG, fetchImpl });
  assert.deepEqual([...downloaded.keys()].sort(), [...files.keys()].sort());
  assert.deepEqual(downloaded.get('frontend.zip'), files.get('frontend.zip'));
  assert.equal(calls.length, 5, 'manifest first, followed by the three related files');
  assert.ok(
    calls.every(call => call.options.headers?.Authorization === undefined),
    'no credential header is sent',
  );
  assert.ok(
    calls.every(call => call.options.redirect === 'manual'),
    'every HTTP redirect is inspected before following',
  );

  const malicious = async input => {
    if (String(input).startsWith('https://api.github.com/'))
      return new Response(
        JSON.stringify({
          tag_name: TAG,
          draft: false,
          prerelease: false,
          immutable: true,
          assets: [...files].map(([name, bytes]) => ({
            name,
            size: bytes.length,
            browser_download_url:
              name === 'frontend.zip'
                ? 'https://evil.example/archive'
                : `https://github.com/${target.repository}/releases/download/${TAG}/${name}`,
          })),
        }),
      );
    throw new Error('must reject before fetching');
  };
  await assertCode(fetchPublicRelease({ repository: target.repository, tag: TAG, fetchImpl: malicious }), 'RELEASE_FILE_INVALID');

  let redirected = false;
  const redirecting = async (input, options) => {
    const url = String(input);
    if (url.startsWith('https://api.github.com/'))
      return new Response(JSON.stringify({ tag_name: TAG, draft: false, prerelease: false, immutable: true, assets }));
    if (new URL(url).hostname === 'release-assets.githubusercontent.com') {
      assert.equal(options.redirect, 'manual');
      return new Response(files.get(BOOTSTRAP_RELEASE_MANIFEST));
    }
    const name = decodeURIComponent(new URL(url).pathname.split('/').at(-1));
    if (!redirected && name === BOOTSTRAP_RELEASE_MANIFEST) {
      redirected = true;
      return new Response(null, {
        status: 302,
        headers: { location: 'https://release-assets.githubusercontent.com/bootstrap-release.json?sig=opaque' },
      });
    }
    assert.equal(options.redirect, 'manual');
    return new Response(files.get(name));
  };
  const throughRedirect = await fetchPublicRelease({ repository: target.repository, tag: TAG, fetchImpl: redirecting });
  assert.deepEqual(throughRedirect.get(BOOTSTRAP_RELEASE_MANIFEST), files.get(BOOTSTRAP_RELEASE_MANIFEST));

  const hostileRedirect = async input => {
    if (String(input).startsWith('https://api.github.com/'))
      return new Response(JSON.stringify({ tag_name: TAG, draft: false, prerelease: false, immutable: true, assets }));
    assert.equal(new URL(input).hostname, 'github.com', 'a rejected redirect must not send another request');
    return new Response(null, { status: 302, headers: { location: 'https://evil.example/manifest?sig=opaque' } });
  };
  await assertCode(fetchPublicRelease({ repository: target.repository, tag: TAG, fetchImpl: hostileRedirect }), 'RELEASE_FILE_INVALID');
});

test('installed release verifies its local proof before downloading only the exact immutable frontend ZIP', async () => {
  const w = world();
  const releaseId = 45231;
  const { repository } = target;
  const packagedDirectory = path.join(w.base, 'packaged');
  fs.mkdirSync(packagedDirectory);
  fs.writeFileSync(path.join(packagedDirectory, BOOTSTRAP_DEFAULT_RELEASE_DESCRIPTOR), JSON.stringify({ repository, tag: TAG, releaseId }));
  const files = w.release.files;
  for (const [name, bytes] of files) if (name !== 'frontend.zip') fs.writeFileSync(path.join(packagedDirectory, name), bytes);
  const assets = [...files].map(([name, bytes]) => ({
    name,
    size: bytes.length,
    browser_download_url: `https://github.com/${repository}/releases/download/${TAG}/${name}`,
  }));
  const metadataUrl = `https://api.github.com/repos/${repository}/releases/tags/${TAG}`;
  const archiveUrl = `https://github.com/${repository}/releases/download/${TAG}/frontend.zip`;
  const options = { source: { packagedDirectory }, target: {}, scratchRoot: w.scratch };
  const fixtureClient = ({ id = releaseId, archive = w.release.archive, immutable = true } = {}) => {
    const calls = [];
    return {
      calls,
      releaseClient: input =>
        fetchPublicRelease({
          ...input,
          fetchImpl: async url => {
            assert.match(ghLog(w), /attestation verify/u, 'the local manifest is verified before the first network request');
            calls.push(String(url));
            if (String(url) === metadataUrl) {
              return Response.json({ id, tag_name: TAG, draft: false, prerelease: false, immutable, assets });
            }
            assert.equal(String(url), archiveUrl, 'no local proof or fallback asset may be fetched');
            return new Response(archive);
          },
        }),
    };
  };
  const valid = fixtureClient();
  const result = await withPath(w.bin, () => acquireBootstrapRelease({ ...options, releaseClient: valid.releaseClient }));
  assert.deepEqual(valid.calls, [metadataUrl, archiveUrl]);
  assert.equal(result.summary.repository, repository);
  assert.equal(result.summary.releaseTag, TAG);
  assert.deepEqual(result.admission.frontend.archive, w.release.archive);
  result.cleanup();

  const mismatch = fixtureClient({ id: releaseId + 1 });
  await assertCode(
    withPath(w.bin, () => acquireBootstrapRelease({ ...options, releaseClient: mismatch.releaseClient })),
    'RELEASE_IDENTITY_MISMATCH',
  );
  assert.deepEqual(mismatch.calls, [metadataUrl]);
  const mutable = fixtureClient({ immutable: false });
  await assertCode(
    withPath(w.bin, () => acquireBootstrapRelease({ ...options, releaseClient: mutable.releaseClient })),
    'RELEASE_MUTABLE',
  );
  assert.deepEqual(mutable.calls, [metadataUrl]);

  const corrupted = Buffer.from(w.release.archive);
  corrupted[0] ^= 1;
  const badBytes = fixtureClient({ archive: corrupted });
  await assertCode(
    withPath(w.bin, () => acquireBootstrapRelease({ ...options, releaseClient: badBytes.releaseClient })),
    'RELEASE_DIGEST_MISMATCH',
  );
  assert.deepEqual(badBytes.calls, [metadataUrl, archiveUrl]);

  const noFetch = fixtureClient();
  await assertCode(
    acquireBootstrapRelease({ ...options, target: { repository: 'another/codexia' }, releaseClient: noFetch.releaseClient }),
    'RELEASE_IDENTITY_MISMATCH',
  );
  await assertCode(
    acquireBootstrapRelease({
      ...options,
      signer: async () => ({ archiveSha256: '0'.repeat(64) }),
      releaseClient: noFetch.releaseClient,
    }),
    'RELEASE_SIGNATURE_INVALID',
  );
  assert.deepEqual(noFetch.calls, []);
  assert.deepEqual(scratchEntries(w), []);
});

test('public tag acquisition does not require authenticated gh access', async () => {
  const w = world();
  const empty = path.join(w.base, 'empty-bin');
  fs.mkdirSync(empty);
  const previous = process.env.PATH;
  process.env.PATH = empty;
  try {
    const result = await acquire(w, {
      source: { tag: TAG },
      signer: async input => ({
        archiveSha256: input.manifestSha256,
        sourceSha: w.repo.backend,
        repositoryId: target.repositoryId,
        ownerId: target.ownerId,
      }),
      git: w.repo.git,
    });
    result.cleanup();
  } finally {
    process.env.PATH = previous;
  }
  assert.deepEqual(scratchEntries(w), []);
});

test('parseAttestationClaims accepts identical verified claims and rejects conflicting claims', () => {
  const repository = target.repository;
  const signerWorkflow = `${repository}/${BOOTSTRAP_RELEASE_SIGNER_WORKFLOW}`;
  const one = attestation({ archiveSha256: 'a'.repeat(64), sourceSha: 'b'.repeat(40) });
  assert.deepEqual(parseAttestationClaims(one, { repository, signerWorkflow }), {
    archiveSha256: 'a'.repeat(64),
    sourceSha: 'b'.repeat(40),
    repositoryId: target.repositoryId,
    ownerId: target.ownerId,
  });
  const two = JSON.stringify([JSON.parse(one)[0], JSON.parse(one)[0]]);
  assert.deepEqual(
    parseAttestationClaims(two, { repository, signerWorkflow }),
    parseAttestationClaims(one, { repository, signerWorkflow }),
  );
  const conflicting = JSON.stringify([
    JSON.parse(one)[0],
    JSON.parse(attestation({ archiveSha256: 'c'.repeat(64), sourceSha: 'b'.repeat(40) }))[0],
  ]);
  assert.throws(
    () => parseAttestationClaims(conflicting, { repository, signerWorkflow }),
    error => error.code === 'RELEASE_SIGNATURE_INVALID',
  );
  const otherSigner = attestation({
    archiveSha256: 'a'.repeat(64),
    sourceSha: 'b'.repeat(40),
    signerWorkflow: `${repository}/.github/workflows/other.yml`,
  });
  assert.throws(
    () => parseAttestationClaims(otherSigner, { repository, signerWorkflow }),
    error => error.code === 'RELEASE_SIGNATURE_INVALID',
  );
  assert.throws(
    () => parseAttestationClaims('not json', { repository, signerWorkflow }),
    error => error.code === 'RELEASE_SIGNATURE_INVALID',
  );
});

test('ghAttestationVerifier is the only default and runs the offline verification with the fixed signer workflow', async () => {
  const calls = [];
  const verify = ghAttestationVerifier({
    run: async (file, args) => {
      calls.push([file, args]);
      return attestation({ archiveSha256: 'a'.repeat(64), sourceSha: 'b'.repeat(40) });
    },
    repository: target.repository,
  });
  const claims = await verify({ manifestPath: '/x/m.json', bundlePath: '/x/b.jsonl', sourceSha: 'b'.repeat(40) });
  assert.equal(claims.sourceSha, 'b'.repeat(40));
  const [file, args] = calls[0];
  assert.equal(file, 'gh');
  assert.deepEqual(args.slice(0, 2), ['attestation', 'verify']);
  assert.ok(args.includes('--bundle') && args.includes('/x/b.jsonl'));
  assert.ok(args.includes('--signer-workflow') && args.includes(`${target.repository}/${BOOTSTRAP_RELEASE_SIGNER_WORKFLOW}`));
});

test('manifest parsing rejects a digest-less image, a non-owner image and a bad source SHA', () => {
  const manifest = JSON.parse(buildRelease(makeFakeRepo()).files.get(BOOTSTRAP_RELEASE_MANIFEST).toString('utf8'));
  assert.doesNotThrow(() => parseBootstrapManifest(Buffer.from(JSON.stringify(manifest))));
  const tagged = structuredClone(manifest);
  tagged.backend.image = 'ghcr.io/yohn-jp/codexia-backend:1';
  assert.throws(
    () => parseBootstrapManifest(Buffer.from(JSON.stringify(tagged))),
    error => error.code === 'RELEASE_MUTABLE',
  );
  const foreign = structuredClone(manifest);
  foreign.backend.image = `ghcr.io/other/codexia-backend@${digestOf('f')}`;
  assert.throws(
    () => parseBootstrapManifest(Buffer.from(JSON.stringify(foreign))),
    error => error.code === 'RELEASE_MANIFEST_INVALID',
  );
  const badSha = structuredClone(manifest);
  badSha.sourceSha = 'XYZ';
  assert.throws(
    () => parseBootstrapManifest(Buffer.from(JSON.stringify(badSha))),
    error => error.code === 'RELEASE_MANIFEST_INVALID',
  );
});

function makeFakeRepo() {
  return { backend: 'a'.repeat(40), frontend: 'b'.repeat(40), base: 'c'.repeat(40) };
}
