import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { assertRuntimeContinuity } from './runtime-continuity.mjs';

// The observer emits exactly one normalized JSON observation on stdin. No
// positional field mapping or JSON assembly belongs in the shell fixture.
const [reportPath, evidencePath, checkpoint, role] = process.argv.slice(2);
assert.ok(
  reportPath && evidencePath && checkpoint && role && process.argv.length === 6,
  'Expected report, evidence, checkpoint and run-bound candidate role',
);
const current = JSON.parse(readFileSync(0, 'utf8'));
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
assert.equal(report.sourceSha, evidence.sourceSha, 'Lifecycle report and image proof source mismatch');
assert.equal(report.runId, evidence.runId, 'Lifecycle report and image proof run mismatch');
assert.equal(report.runAttempt, evidence.runAttempt, 'Lifecycle report and image proof attempt mismatch');
const previous = report.observations?.continuity?.at(-1) ?? null;
const proof = assertRuntimeContinuity({
  checkpoint,
  expectedImageId: evidence.candidates?.[role]?.imageId,
  current,
  previous,
});
report.observations ||= {};
report.observations.continuity ||= [];
report.observations.continuityPolicy ||= [];
report.observations.continuity.push({ checkpoint, ...current });
report.observations.continuityPolicy.push({
  checkpoint,
  dlvIds: proof.dlvIds,
  policySha256: proof.policySha256,
  sourceSha: report.sourceSha,
  runId: report.runId,
  runAttempt: report.runAttempt,
});
report.updatedAt = new Date().toISOString();
// Only write after all checks pass. Real host test failures never become PASS.
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
