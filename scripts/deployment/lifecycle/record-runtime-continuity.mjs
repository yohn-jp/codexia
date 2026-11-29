import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { assertRuntimeContinuity } from './runtime-continuity.mjs';

// The shell records live Podman, systemd, PostgreSQL and volume observations.
// Only the deterministic comparison runs here; the shell still performs
// readiness, management-channel and live resource checks at each checkpoint.
const args = process.argv.slice(2);
assert.equal(args.length, 23, 'Invalid runtime continuity observation argument count');
const [
  reportPath, evidencePath, checkpoint, role,
  apiContainer, apiImage, apiHealth, apiUnit, quadletSha, releaseSha,
  dbContainer, dbImage, pgVolume, pgMount, pgCreated,
  dataVolume, dataMount, dataCreated, historyVolume, historyMount,
  historyCreated, apiCount, sentinel,
] = args;

const report = JSON.parse(readFileSync(reportPath, 'utf8'));
const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
const current = {
  apiContainer, apiImage, apiHealth, apiUnit, quadletSha, releaseSha,
  dbContainer, dbImage,
  volumes: {
    postgres: { name: pgVolume, mountpoint: pgMount, createdAt: pgCreated },
    data: { name: dataVolume, mountpoint: dataMount, createdAt: dataCreated },
    history: { name: historyVolume, mountpoint: historyMount, createdAt: historyCreated },
  },
  apiWriterCount: Number(apiCount),
  databaseSentinel: sentinel,
};
const previous = report.observations?.continuity?.at(-1) ?? null;
assertRuntimeContinuity({
  checkpoint, expectedImageId: evidence.candidates?.[role]?.imageId, current, previous,
});
report.observations ||= {};
(report.observations.continuity ||= []).push({ checkpoint, ...current });
report.updatedAt = new Date().toISOString();
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
