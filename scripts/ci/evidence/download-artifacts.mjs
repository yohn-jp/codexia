#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitHubOctokit } from '../../github/octokit.mjs';
import { VERIFICATION_GROUPS } from '../impact/contract.mjs';
import { MAX_ASSET_ARCHIVE, MAX_ASSET_BYTES, withArtifactZip } from './artifact-zip.mjs';

const MAX_ARCHIVE = 16 * 1024 * 1024;
const MAX_JSON = 4 * 1024 * 1024;

export { MAX_ASSET_ARCHIVE, MAX_ASSET_BYTES, readArtifactFiles, validateZipEntryPath } from './artifact-zip.mjs';

export function selectedArtifacts(inventory, ids, identity, kind) {
  assert.ok(kind === 'plan' || kind === 'evidence', 'Invalid artifact kind');
  assert.equal(String(inventory.identity.runId), String(identity.runId), 'Inventory run mismatch');
  assert.equal(inventory.identity.sourceSha, identity.sourceSha, 'Inventory source mismatch');
  assert.ok(Array.isArray(inventory.artifacts), 'Invalid artifact inventory');
  assert.ok(Array.isArray(ids) && ids.length > 0 && ids.every(id => Number.isSafeInteger(id) && id > 0), 'Invalid selected artifact IDs');
  assert.equal(new Set(ids).size, ids.length, 'Duplicate selected artifact ID');
  if (kind === 'plan') assert.equal(ids.length, 1, 'Expected one plan artifact');
  const names = new Set();
  return ids.map(id => {
    const matching = inventory.artifacts.filter(artifact => artifact.id === id);
    assert.equal(matching.length, 1, 'Missing or duplicate selected artifact');
    const artifact = matching[0];
    assert.equal(String(artifact.workflow_run?.id), String(identity.runId), 'Artifact run mismatch');
    assert.equal(artifact.workflow_run?.head_sha, identity.sourceSha, 'Artifact source mismatch');
    assert.equal(artifact.expired, false, 'Artifact expired');
    assert.match(artifact.name, kind === 'plan' ? /^ci-plan$/u : /^ci-evidence-[a-z0-9-]+$/u, 'Invalid artifact name');
    assert.ok(!names.has(artifact.name), 'Duplicate selected artifact name');
    names.add(artifact.name);
    assert.match(artifact.digest, /^sha256:[a-f0-9]{64}$/u, 'Artifact digest missing or invalid');
    assert.ok(
      Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= MAX_ARCHIVE,
      'Invalid artifact size',
    );
    return artifact;
  });
}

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

/**
 * Extracts a verified asset archive without trusting archive paths or link metadata.
 * The caller must verify the complete archive digest before calling this function.
 * @param {Buffer} bytes
 * @param {string} destination
 * @param {{maxArchive?:number,maxUncompressed?:number}} limits
 */
export async function extractArtifactFiles(bytes, destination, { maxArchive = MAX_ASSET_ARCHIVE, maxUncompressed = MAX_ASSET_BYTES } = {}) {
  return withArtifactZip(bytes, { maxArchive, maxUncompressed, maxEntries: 9_999 }, async (entries, readEntry) => {
    assert.ok(
      entries.some(entry => !entry.isDirectory),
      'ZIP archive contains no files',
    );
    const target = path.resolve(destination);
    await mkdir(target, { recursive: true });
    const targetInfo = await lstat(target);
    assert.ok(targetInfo.isDirectory() && !targetInfo.isSymbolicLink(), 'ZIP extraction destination must be a real directory');
    assert.equal((await readdir(target)).length, 0, 'ZIP extraction destination must be empty');

    const written = [];
    for (const { entry, pathname, isDirectory } of entries) {
      const filename = path.join(target, ...pathname.split('/'));
      if (isDirectory) {
        await readEntry(entry, 0);
        await mkdir(filename, { recursive: true });
      } else {
        await mkdir(path.dirname(filename), { recursive: true });
        const file = await open(filename, 'wx', 0o644);
        try {
          try {
            await readEntry(entry, maxUncompressed, chunk => file.writeFile(chunk));
          } finally {
            await file.close();
          }
        } catch (error) {
          await unlink(filename);
          throw error;
        }
        written.push(pathname);
      }
    }
    return written;
  });
}

/** Read the complete, digest-verified asset archive without materializing files on the runner. */
const TRACE_REPORT_ENTRY = 'requirements-trace/strictdoc/trace-report.json';

async function extractJsonEntries(bytes, filenames) {
  const permitted = ['ci-plan.json', 'report.json', 'profile-build.json', 'native-report.json', TRACE_REPORT_ENTRY];
  assert.ok(
    filenames.every(filename => permitted.includes(filename)),
    'Invalid evidence filename',
  );
  return readArtifactJsonEntries(bytes, filenames);
}

async function readArtifactJsonEntries(bytes, filenames) {
  const profile = filenames.includes('profile-build.json');
  const maxArchive = profile ? MAX_ASSET_ARCHIVE : MAX_ARCHIVE;
  const maxJson = profile ? MAX_ASSET_ARCHIVE : MAX_JSON;
  // Diagnostic files still receive ZIP integrity checks but are not materialized.
  const maxUncompressed = MAX_ASSET_BYTES;
  return withArtifactZip(bytes, { maxArchive, maxUncompressed, maxEntries: 0xfffe }, async (entries, readEntry) => {
    const selected = new Map(filenames.map(filename => [filename, []]));
    const seen = new Set();
    for (const item of entries) {
      const chunks = !item.isDirectory && selected.get(item.pathname);
      if (chunks) {
        await readEntry(item.entry, maxJson, chunk => chunks.push(chunk));
        seen.add(item.pathname);
      } else {
        await readEntry(item.entry, maxUncompressed);
      }
    }
    assert.equal(seen.size, selected.size, 'Missing required JSON entry');
    return filenames.map(filename => {
      const json = Buffer.concat(selected.get(filename));
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json));
      return json;
    });
  });
}

export async function extractJsonEntry(bytes, filename) {
  const [json] = await extractJsonEntries(bytes, [filename]);
  return json;
}

export async function readTraceArtifact(bytes) {
  const [report, traceReport] = await extractJsonEntries(bytes, ['report.json', TRACE_REPORT_ENTRY]);
  return { group: JSON.parse(report), trace: JSON.parse(traceReport) };
}

export async function readBrowserArtifact(bytes, groupName) {
  const tasks = VERIFICATION_GROUPS[groupName];
  assert.ok(groupName.startsWith('browser-') && Array.isArray(tasks), 'Invalid browser evidence group');
  const group = JSON.parse(await extractJsonEntry(bytes, 'report.json'));
  assert.equal(group.group, groupName, 'Browser evidence group mismatch');
  const executed = group.results.filter(item => item.status === 'passed').map(item => item.task);
  assert.ok(
    executed.every(task => tasks.includes(task)) && new Set(executed).size === executed.length,
    'Browser artifact contains invalid task identities',
  );
  const entries = executed.length
    ? await readArtifactJsonEntries(
        bytes,
        executed.map(task => `${task}/browser-coverage.json`),
      )
    : [];
  const reports = entries.map((value, index) => {
    const report = JSON.parse(value);
    assert.equal(`browser-${report.profile}-${report.shard}`, executed[index], 'Browser coverage task does not match its artifact entry');
    return report;
  });
  return { group, reports };
}

export function assertTraceArtifact(trace, group, identity, repository) {
  const task = 'requirements-trace';
  const url = `https://github.com/${repository}/actions/runs/${identity.runId}`;
  assert.equal(group.group, 'types-trace', 'Trace evidence producer group mismatch');
  assert.equal(group.sha, identity.sourceSha, 'Trace evidence group source mismatch');
  assert.equal(String(group.workflowRunId), identity.runId, 'Trace evidence group run mismatch');
  assert.ok(Number.isSafeInteger(group.workflowAttempt) && group.workflowAttempt > 0, 'Invalid trace evidence attempt');
  assert.equal(group.workflowJob, 'types', 'Trace evidence producer job mismatch');
  assert.equal(trace.source?.sourceSha, identity.sourceSha, 'Trace report source mismatch');
  assert.equal(trace.source?.worktreeClean, true, 'Trace report must come from a clean checkout');
  const execution = trace.execution;
  assert.deepEqual(
    {
      status: execution?.status,
      repository: execution?.repository,
      sourceSha: execution?.sourceSha,
      runId: execution?.runId,
      runAttempt: execution?.runAttempt,
      job: execution?.job,
      task: execution?.task,
      runUrl: execution?.runUrl,
    },
    {
      status: 'IN_PROGRESS',
      repository,
      sourceSha: identity.sourceSha,
      runId: identity.runId,
      runAttempt: group.workflowAttempt,
      job: group.workflowJob,
      task,
      runUrl: url,
    },
    'Trace report execution identity mismatch',
  );
  assert.ok(
    Array.isArray(trace.caseExecutions) && Array.isArray(trace.requiredCaseIds) && trace.requiredCaseIds.length > 0,
    'Trace report lacks case execution evidence',
  );
  const results = new Map(trace.caseExecutions.map(({ testId, result }) => [testId, result]));
  assert.equal(results.size, trace.caseExecutions.length, 'Trace report contains duplicate TEST IDs');
  for (const testId of trace.requiredCaseIds) {
    assert.equal(results.get(testId), 'PASSED', `Required trace case did not pass: ${testId}`);
  }
  assert.ok(Array.isArray(trace.obligationTrace?.rows), 'Trace report lacks obligation mappings');
  for (const row of trace.obligationTrace.rows) {
    assert.notEqual(row.status, 'VERIFIED', 'Trace execution cannot certify a product obligation');
    assert.ok(
      row.testIds.every(testId => results.has(testId)),
      'Obligation refers to an unknown case execution',
    );
    const passedIds = row.testIds.filter(testId => results.get(testId) === 'PASSED').sort();
    assert.deepEqual(row.exactRuns.map(run => run.testId).sort(), passedIds, 'Obligation exact-run cases do not match observed passes');
    for (const run of row.exactRuns) {
      assert.ok(
        row.testIds.includes(run.testId) && results.get(run.testId) === 'PASSED',
        `Obligation run has no passing case execution: ${run.testId}`,
      );
      assert.deepEqual(
        {
          repository: run.repository,
          sourceSha: run.sourceSha,
          runId: run.runId,
          attempt: run.attempt,
          job: run.job,
          task: run.task,
          url: run.url,
          result: run.result,
        },
        {
          repository,
          sourceSha: identity.sourceSha,
          runId: identity.runId,
          attempt: group.workflowAttempt,
          job: group.workflowJob,
          task,
          url,
          result: 'PASS',
        },
        'Obligation exact-run reference mismatch',
      );
    }
  }
}

export async function downloadSelectedArtifacts({ inventory, ids, identity, kind, directory, repository, token, request }) {
  const selected = selectedArtifacts(inventory, ids, identity, kind);
  const filename = kind === 'plan' ? 'ci-plan.json' : 'report.json';
  async function materialize(artifact) {
    const bytes = await downloadArtifact(artifact, repository, token, request);
    const hasTrace = kind === 'evidence' && artifact.name === 'ci-evidence-types-trace';
    const [json, trace] = await extractJsonEntries(bytes, hasTrace ? [filename, TRACE_REPORT_ENTRY] : [filename]);
    if (hasTrace) assertTraceArtifact(JSON.parse(trace), JSON.parse(json), identity, repository);
    const destination = kind === 'plan' ? directory : path.join(directory, artifact.name);
    await mkdir(destination, { recursive: true });
    await writeFile(path.join(destination, filename), json, { flag: 'wx', mode: 0o600 });
    console.log(`Downloaded and verified artifact ${artifact.id} (${artifact.name})`);
  }
  // Names and IDs are unique across the validated selection. Bound archive
  // memory and wait for both writes before propagating a download or ZIP error.
  const batchSize = 2;
  for (let start = 0; start < selected.length; start += batchSize) {
    const batch = selected.slice(start, start + batchSize);
    const results = await Promise.allSettled(batch.map(materialize));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {
    GH_TOKEN,
    GITHUB_REPOSITORY,
    GITHUB_RUN_ID,
    CODEXIA_EXPECTED_SHA,
    CODEXIA_CI_INVENTORY_PATH,
    CODEXIA_CI_ARTIFACT_IDS,
    CODEXIA_CI_ARTIFACT_DIR,
    CODEXIA_CI_ARTIFACT_KIND,
  } = process.env;
  assert.match(GITHUB_RUN_ID ?? '', /^\d+$/u);
  assert.match(CODEXIA_EXPECTED_SHA ?? '', /^[a-f0-9]{40}$/u);
  assert.ok(CODEXIA_CI_INVENTORY_PATH && CODEXIA_CI_ARTIFACT_DIR, 'Inventory and output directory required');
  assert.match(CODEXIA_CI_ARTIFACT_IDS ?? '', /^\d+(?:,\d+)*$/u, 'Selected artifact IDs required');
  await downloadSelectedArtifacts({
    inventory: JSON.parse(await readFile(CODEXIA_CI_INVENTORY_PATH, 'utf8')),
    ids: CODEXIA_CI_ARTIFACT_IDS.split(',').map(Number),
    identity: { runId: GITHUB_RUN_ID, sourceSha: CODEXIA_EXPECTED_SHA },
    kind: CODEXIA_CI_ARTIFACT_KIND,
    directory: CODEXIA_CI_ARTIFACT_DIR,
    repository: GITHUB_REPOSITORY,
    token: GH_TOKEN,
  });
}
