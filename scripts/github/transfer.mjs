// Digest-verified download of Actions artifacts and release assets. Selecting which artifact to trust stays with the caller.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createGitHubOctokit } from './octokit.mjs';

export const MAX_ARCHIVE = 16 * 1024 * 1024;

export async function downloadArtifact(
  artifact,
  repository,
  token,
  request = fetch,
  { maxArchive = MAX_ARCHIVE, downloadTimeoutMs = 30_000 } = {},
) {
  assert.match(repository, /^[\w.-]+\/[\w.-]+$/u);
  assert.ok(typeof token === 'string' && token.length > 0, 'Read token required');
  assert.ok(Number.isSafeInteger(artifact.id) && artifact.id > 0);
  assert.match(artifact.digest, /^sha256:[a-f0-9]{64}$/u);
  assert.ok(Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= maxArchive);
  const [owner, repo] = repository.split('/');
  const octokit = createGitHubOctokit({ token, repository, fetchImpl: request, timeout: 15_000 });
  const response = await octokit.rest.actions.downloadArtifact({
    owner,
    repo,
    artifact_id: artifact.id,
    archive_format: 'zip',
    request: { signal: AbortSignal.timeout(15_000) },
  });
  assert.equal(response.status, 302, `Artifact ${artifact.id} redirect unavailable`);
  return downloadRedirected(response, request, {
    kind: 'Artifact',
    id: artifact.id,
    size: artifact.size_in_bytes,
    digest: artifact.digest,
    maxBytes: maxArchive,
    downloadTimeoutMs,
  });
}

export async function downloadReleaseAsset(asset, repository, token, request = fetch, { maxBytes, downloadTimeoutMs = 30_000 }) {
  assert.ok(typeof token === 'string' && token.length > 0, 'Read token required');
  assert.ok(Number.isSafeInteger(asset.id) && asset.id > 0);
  assert.match(asset.digest ?? '', /^sha256:[a-f0-9]{64}$/u, 'Release asset digest missing or invalid');
  assert.ok(Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= maxBytes, 'Invalid release asset size');
  const [owner, repo] = repository.split('/');
  const octokit = createGitHubOctokit({ token, repository, fetchImpl: request, timeout: 15_000 });
  const response = await octokit.rest.repos.getReleaseAsset({
    owner,
    repo,
    asset_id: asset.id,
    headers: { accept: 'application/octet-stream' },
    request: { signal: AbortSignal.timeout(15_000) },
  });
  const expected = { kind: 'Release asset', id: asset.id, size: asset.size, digest: asset.digest, maxBytes, downloadTimeoutMs };
  // GitHub either redirects to signed storage or answers with the bytes.
  if (response.status === 302) return downloadRedirected(response, request, expected);
  assert.equal(response.status, 200, `Release asset ${asset.id} download failed`);
  return assertDownloaded(Buffer.from(response.data), expected);
}

async function downloadRedirected(response, request, { kind, id, size, digest, maxBytes, downloadTimeoutMs }) {
  const location = new URL(response.headers.location ?? '');
  assert.ok(location.protocol === 'https:' && !location.username && !location.password, `Invalid ${kind.toLowerCase()} download redirect`);
  // The GitHub token belongs only at api.github.com, never the signed storage URL.
  assert.ok(
    Number.isSafeInteger(downloadTimeoutMs) && downloadTimeoutMs > 0 && downloadTimeoutMs <= 300_000,
    'Invalid artifact download timeout',
  );
  const stored = await request(location.href, { redirect: 'error', signal: AbortSignal.timeout(downloadTimeoutMs) });
  assert.ok(stored.ok && stored.body, `${kind} ${id} download failed`);
  const chunks = [];
  let received = 0;
  for await (const chunk of stored.body) {
    received += chunk.byteLength;
    assert.ok(received <= size && received <= maxBytes, `${kind} exceeds declared size`);
    chunks.push(chunk);
  }
  return assertDownloaded(Buffer.concat(chunks), { kind, size, digest });
}

function assertDownloaded(bytes, { kind, size, digest }) {
  assert.equal(bytes.length, size, `${kind} size mismatch`);
  assert.equal(`sha256:${createHash('sha256').update(bytes).digest('hex')}`, digest, `${kind} digest mismatch`);
  return bytes;
}
