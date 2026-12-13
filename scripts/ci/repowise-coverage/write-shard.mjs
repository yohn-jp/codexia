#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { planDigest } from '../impact/plan.mjs';
import { assertCompleteCoveragePlan, assertFirstCoverageAttempt, expectedCoverageTasks, sha256 } from './coverage-contract.mjs';
import { remapRuntimeUrls } from './v8.mjs';

const coverageDirectory = process.env.CODEXIA_V8_COVERAGE_DIR;
const uploadDirectory = process.env.CODEXIA_V8_COVERAGE_UPLOAD_DIR;
const reportDirectory = process.env.CODEXIA_CI_REPORT_DIR;
const planPath = process.env.CODEXIA_CI_PLAN_PATH ?? 'ci-plan.json';
const group = `unit-${process.env.CODEXIA_COVERAGE_GROUP ?? ''}`;
const runId = Number(process.env.GITHUB_RUN_ID);
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
const MAX_INPUT_FILE_BYTES = 256 * 1024 * 1024;
const MAX_INPUT_BYTES = 1024 * 1024 * 1024;
const MAX_RETAINED_BYTES = 96 * 1024 * 1024;
const collectionStarted = performance.now();
assert.ok(coverageDirectory && path.isAbsolute(coverageDirectory), 'Absolute V8 coverage directory is required');
assert.ok(uploadDirectory && path.isAbsolute(uploadDirectory), 'Absolute filtered V8 upload directory is required');
assert.ok(reportDirectory && path.isAbsolute(reportDirectory), 'Absolute unit report directory is required');
assert.match(process.env.CODEXIA_EXPECTED_SHA ?? '', /^[a-f0-9]{40}$/u, 'Exact PR head SHA is required');
assert.ok(Number.isSafeInteger(runId) && runId > 0, 'Workflow run ID is invalid');
assertFirstCoverageAttempt(attempt);
const workspace = process.env.GITHUB_WORKSPACE;
assert.ok(typeof workspace === 'string' && path.isAbsolute(workspace), 'GitHub workspace identity is missing');
const { plan } = assertCompleteCoveragePlan(JSON.parse(await readFile(planPath, 'utf8')), {
  event: process.env.GITHUB_EVENT_NAME,
  expectedSha: process.env.CODEXIA_EXPECTED_SHA,
});
assert.equal(plan.event, 'pull_request', 'Runtime coverage shard is PR-only');
assert.equal(plan.sha, process.env.CODEXIA_EXPECTED_SHA, 'Runtime coverage shard source SHA mismatch');
const expectedTasks = expectedCoverageTasks(plan, group);
assert.ok(expectedTasks.length > 0 && plan.groups.includes(group), 'Runtime coverage shard is not selected');
const checkoutSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
assert.equal(checkoutSha, plan.sha, 'Runtime coverage shard checkout does not match plan');
const report = JSON.parse(await readFile(path.join(reportDirectory, 'report.json'), 'utf8'));
assert.equal(report.group, group, 'Runtime coverage producer report group mismatch');
assert.equal(report.sha, plan.sha, 'Runtime coverage producer report source mismatch');
assert.equal(report.planDigest, planDigest(plan), 'Runtime coverage producer report plan mismatch');
assert.equal(report.workflowRunId, runId, 'Runtime coverage producer report run mismatch');
assert.equal(report.workflowAttempt, attempt, 'Runtime coverage producer report attempt mismatch');
assert.equal(report.workflowJob, 'unit', 'Runtime coverage producer report job mismatch');
assert.deepEqual(
  report.results?.map(item => item.task),
  expectedTasks,
  'Runtime coverage producer task inventory mismatch',
);
assert.ok(
  report.results.every(item => item.status === 'passed'),
  'Runtime coverage producer contains a failed or skipped task',
);
assert.ok(
  expectedTasks.every(task => !report.results.find(item => item.task === task)?.inputProof?.reusedFrom),
  'Runtime coverage shard cannot use reused task evidence',
);

const rawFiles = [];
let inputBytes = 0;
let retainedBytes = 0;
let scriptCount = 0;
let inputScriptCount = 0;
await mkdir(uploadDirectory, { recursive: false, mode: 0o700 });
for (const entry of await readdir(coverageDirectory, { withFileTypes: true })) {
  assert.ok(entry.isFile() && !entry.isSymbolicLink(), 'V8 coverage shard contains a non-regular entry');
  assert.match(entry.name, /^coverage-[A-Za-z0-9-]+\.json$/u, 'V8 coverage file name is invalid');
  const absolute = path.join(coverageDirectory, entry.name);
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes;
  try {
    const info = await handle.stat();
    assert.ok(info.isFile() && info.size > 0, 'V8 coverage file is empty or unsafe');
    assert.ok(
      info.size <= MAX_INPUT_FILE_BYTES,
      `V8 input file is too large to process safely: ${entry.name}=${info.size} bytes (limit ${MAX_INPUT_FILE_BYTES})`,
    );
    assert.ok(
      inputBytes + info.size <= MAX_INPUT_BYTES,
      `V8 input shard exceeds the bounded processing limit: ${inputBytes + info.size} bytes (limit ${MAX_INPUT_BYTES})`,
    );
    bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      assert.ok(bytesRead > 0, 'V8 coverage file changed while being read');
      offset += bytesRead;
    }
    const growthProbe = Buffer.alloc(1);
    const { bytesRead: extraBytes } = await handle.read(growthProbe, 0, 1, info.size);
    assert.equal(extraBytes, 0, 'V8 coverage file grew while being read');
    assert.ok(bytes.length === info.size && bytes.length <= MAX_INPUT_FILE_BYTES, 'V8 coverage file changed or is too large');
  } finally {
    await handle.close();
  }
  const parsed = JSON.parse(bytes.toString('utf8'));
  assert.ok(Array.isArray(parsed.result) && parsed.result.length > 0, 'V8 coverage file contains no script records');
  assert.ok(
    parsed.result.every(script => typeof script.url === 'string' && Array.isArray(script.functions)),
    'V8 coverage file schema is invalid',
  );
  inputBytes += bytes.length;
  inputScriptCount += parsed.result.length;
  const retainedScripts = remapRuntimeUrls(parsed, workspace, workspace);
  if (retainedScripts === 0) continue;
  const retained = Buffer.from(`${JSON.stringify(parsed)}\n`);
  assert.ok(
    retainedBytes + retained.length <= MAX_RETAINED_BYTES,
    `Reportable V8 coverage shard exceeds the artifact limit: ${retainedBytes + retained.length} bytes (limit ${MAX_RETAINED_BYTES})`,
  );
  retainedBytes += retained.length;
  scriptCount += retainedScripts;
  await writeFile(path.join(uploadDirectory, entry.name), retained, { flag: 'wx', mode: 0o600 });
  rawFiles.push({ path: entry.name, bytes: retained.length, sha256: sha256(retained), scripts: retainedScripts });
}
assert.ok(rawFiles.length > 0 && retainedBytes <= MAX_RETAINED_BYTES, 'V8 coverage shard has no bounded, reportable runtime data');
rawFiles.sort((a, b) => a.path.localeCompare(b.path));
const manifest = {
  format: 'codexia-repowise-coverage-shard/v1',
  sourceSha: plan.sha,
  planDigest: planDigest(plan),
  workflowRunId: runId,
  workflowAttempt: attempt,
  workflowJob: 'unit',
  group,
  tasks: expectedTasks,
  workspace,
  reportDigest: createHash('sha256').update(JSON.stringify(report)).digest('hex'),
  rawFileCount: rawFiles.length,
  scriptCount,
  totalBytes: retainedBytes,
  rawFiles,
};
await writeFile(path.join(uploadDirectory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
const collectionMs = Math.round(performance.now() - collectionStarted);
console.log(
  `Validated optional runtime coverage shard ${group}: retained ${scriptCount}/${inputScriptCount} scripts across ${rawFiles.length} files (${retainedBytes}/${inputBytes} bytes, ${collectionMs} ms).`,
);
