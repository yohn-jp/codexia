import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { evaluateRuntimeContinuity } from './runtime-continuity-evaluate.mjs';

// Report/evidence provenance and host observation remain outside the policy;
// only executable acceptance conditions live in Rego.
const [reportPath, evidencePath, checkpoint, role] = process.argv.slice(2);
assert.ok(reportPath && evidencePath && checkpoint && role && process.argv.length === 6,
  'Expected report, evidence, checkpoint and run-bound candidate role');
const current = JSON.parse(readFileSync(0, 'utf8'));
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
assert.equal(report.sourceSha, evidence.sourceSha, 'Lifecycle report and image proof source mismatch');
assert.equal(report.runId, evidence.runId, 'Lifecycle report and image proof run mismatch');
assert.equal(report.runAttempt, evidence.runAttempt, 'Lifecycle report and image proof attempt mismatch');
const previous = report.observations?.continuity?.at(-1) ?? null;
const proof = evaluateRuntimeContinuity({
  checkpoint, expectedImageId: evidence.candidates?.[role]?.imageId,
  current, previous,
});
report.observations ||= {};
(report.observations.continuity ||= []).push({ checkpoint, ...current });
(report.observations.continuityPolicy ||= []).push({
  checkpoint, dlvIds: proof.dlvIds, policySha256: proof.policySha256,
  evaluationMs: proof.evaluationMs,
  sourceSha: report.sourceSha, runId: report.runId, runAttempt: report.runAttempt,
});
report.updatedAt = new Date().toISOString();
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
