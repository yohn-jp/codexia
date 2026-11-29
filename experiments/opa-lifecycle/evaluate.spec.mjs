import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { bound, counterexamples, expected } from './cases.mjs';
import { evaluateRuntimeContinuity, policySha256 } from '../../scripts/deployment/lifecycle/runtime-continuity-evaluate.mjs';

let validCount = 0;
let deniedCount = 0;
const timings = [];
test('Rego is the sole executable SoT for all 14 independent golden outcomes', () => {
  assert.match(policySha256, /^[a-f0-9]{64}$/u);
  for (const [checkpoint, fixture] of Object.entries(expected)) {
    const proof = evaluateRuntimeContinuity(bound(checkpoint));
    assert.deepEqual(proof.dlvIds, fixture.dlvIds, checkpoint);
    assert.equal(proof.policySha256, policySha256);
    assert.ok(proof.evaluationMs >= 0, 'OPA evaluation duration is missing');
    timings.push(proof.evaluationMs);
    validCount++;
  }
  assert.equal(validCount, 14);
});

test('Rego denies all independent counterexamples, including recovery and wrong release', () => {
  for (const example of counterexamples()) {
    assert.throws(() => evaluateRuntimeContinuity(example.input), /OPA rejected/u,
      `${example.checkpoint}: ${example.label}`);
    deniedCount++;
  }
  assert.ok(deniedCount >= 110, 'Insufficient negative-case coverage');
});

test('absence of the OPA executable fails closed, not as a passed checkpoint', () => {
  const previous = process.env.OPA_BIN;
  process.env.OPA_BIN = '/nonexistent/codexia-opa';
  try {
    assert.throws(() => evaluateRuntimeContinuity(bound('first-activation')), /OPA CLI evaluation failed/u);
  } finally {
    if (previous === undefined) delete process.env.OPA_BIN;
    else process.env.OPA_BIN = previous;
  }
});

test('recorder keeps the run-bound report unchanged when policy refuses', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codexia-opa-continuity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportFile = join(dir, 'report.json');
  const evidenceFile = join(dir, 'evidence.json');
  const runner = fileURLToPath(new URL('../../scripts/deployment/lifecycle/record-runtime-continuity.mjs', import.meta.url));
  const report = { sourceSha: 'a'.repeat(40), runId: 123, runAttempt: 1, observations: {} };
  const evidence = { sourceSha: report.sourceSha, runId: report.runId, runAttempt: report.runAttempt,
    candidates: { prior: { imageId: 'image-a' } } };
  writeFileSync(reportFile, JSON.stringify(report));
  writeFileSync(evidenceFile, JSON.stringify(evidence));
  const run = (value, role = 'prior') => spawnSync(process.execPath,
    [runner, reportFile, evidenceFile, 'first-activation', role],
    { input: JSON.stringify(value), encoding: 'utf8', timeout: 15000 });
  const first = run(expected['first-activation'].current);
  assert.equal(first.status, 0, first.stderr);
  const saved = readFileSync(reportFile, 'utf8');
  const result = JSON.parse(saved);
  assert.deepEqual(result.observations.continuityPolicy[0].dlvIds, ['DLV-R6-01']);
  assert.equal(result.observations.continuityPolicy[0].policySha256, policySha256);
  assert.notEqual(run(expected['first-activation'].current).status, 0);
  assert.notEqual(run(expected['first-activation'].current, 'unknown').status, 0);
  assert.equal(readFileSync(reportFile, 'utf8'), saved);
  writeFileSync(evidenceFile, JSON.stringify({ ...evidence, runAttempt: 2 }));
  assert.notEqual(run(expected['first-activation'].current).status, 0);
  assert.equal(readFileSync(reportFile, 'utf8'), saved);
});

test('native OPA CLI warm-start process cost is recorded separately from app lifecycle', () => {
  for (let i = 0; i < 5; i++) evaluateRuntimeContinuity(bound('better-auth-same-digest'));
  for (let i = 0; i < 80; i++) {
    const input = bound('better-auth-same-digest');
    const start = performance.now();
    evaluateRuntimeContinuity(input);
    timings.push(performance.now() - start);
  }
  const sorted = timings.slice(14).sort((a, b) => a - b);
  const report = {
    format: 'codexia-opa-direct-rego-experiment/v1',
    sourceSha: process.env.CODEXIA_SOURCE_SHA ?? null,
    policySha256,
    positiveCount: validCount,
    negativeCount: deniedCount,
    parityFailures: 0,
    repeats: sorted.length,
    medianProcessEvaluationMs: Number(sorted[Math.floor(sorted.length / 2)].toFixed(3)),
    totalProcessEvaluationMs: Number(sorted.reduce((a, b) => a + b, 0).toFixed(3)),
    note: 'Includes each OPA CLI process startup, JSON serialization, and Rego evaluation; excludes Podman observation.',
  };
  if (process.env.OPA_EXPERIMENT_REPORT)
    writeFileSync(process.env.OPA_EXPERIMENT_REPORT, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify(report) + '\n');
});
