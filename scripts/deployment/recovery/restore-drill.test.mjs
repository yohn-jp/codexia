import assert from 'node:assert/strict';
import test from 'node:test';
import { runRestoreDrill } from './restore-drill.mjs';

const snapshot = 'a'.repeat(64);

test('independent restore requires explicit approval and one exact Restic snapshot', async () => {
  await assert.rejects(
    runRestoreDrill({ approved: false, revision: 1, snapshotId: snapshot }, { HOME: '/home/recovery' }),
    /Explicit restore drill approval/u,
  );
  await assert.rejects(
    runRestoreDrill({ approved: true, revision: 0, snapshotId: snapshot }, { HOME: '/home/recovery' }),
    /positive Restic revision/u,
  );
  await assert.rejects(
    runRestoreDrill({ approved: true, revision: 1, snapshotId: 'latest' }, { HOME: '/home/recovery' }),
    /exact Restic snapshot/u,
  );
});

test('optional candidate and API readiness inputs are admitted as one fixed set', async () => {
  const env = { HOME: '/home/recovery', CODEXIA_IMAGE_REPOSITORY: 'ghcr.io/example/codexia-backend' };
  await assert.rejects(
    runRestoreDrill({ approved: true, revision: 1, snapshotId: snapshot, candidateImage: 'ghcr.io/example/codexia-backend:latest' }, env),
    /fixed Full image digest/u,
  );
  await assert.rejects(
    runRestoreDrill(
      { approved: true, revision: 1, snapshotId: snapshot, candidateImage: `ghcr.io/other/codexia-backend@sha256:${'b'.repeat(64)}` },
      env,
    ),
    /fixed Full image digest/u,
  );
  await assert.rejects(
    runRestoreDrill({ approved: true, revision: 1, snapshotId: snapshot, candidateApiReady: true }, { HOME: '/home/recovery' }),
    /inputs are incomplete/u,
  );
});
