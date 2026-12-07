import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BackupConsoleControl } from './backup-console-control.js';

const runId = '11111111-1111-4111-8111-111111111111';
const sha = 'a'.repeat(40);
const digest = `sha256:${'b'.repeat(64)}`;
const manifest = 'c'.repeat(64);

function control() {
  let uses = 0;
  const trap = () => {
    uses += 1;
    throw new Error('pool must not be used');
  };
  const instance = new BackupConsoleControl({
    pool: { connect: trap, query: trap } as never,
    policy: {} as never,
    config: {} as never,
    python: 'python3',
    transferScript: '/nonexistent/transfer.py',
    receiptDirectory: '/nonexistent/receipts',
    backupScript: '/nonexistent/backup.sh',
  });
  return { instance, uses: () => uses };
}

test('backup control rejects malformed identities and paths before touching PostgreSQL', async () => {
  const { instance, uses } = control();
  const rejects = (action: Promise<unknown>, message: string) => assert.rejects(action, { message });
  const deployIdentity = 'Deployment identity is invalid';
  await rejects(instance.deployStart('x', sha, digest, sha, digest), deployIdentity);
  await rejects(instance.deployStart(runId, 'x', digest, sha, digest), deployIdentity);
  await rejects(instance.deployStart(runId, sha, 'sha256:x', sha, digest), deployIdentity);
  await rejects(instance.deployStart(runId, sha, digest, 'x', digest), deployIdentity);
  await rejects(instance.deployStart(runId, sha, digest, sha, 'sha256:x'), deployIdentity);
  const manual = 'Manual run identity is invalid';
  await rejects(instance.manualStart('x', sha, digest), manual);
  await rejects(instance.manualStart(runId, 'x', digest), manual);
  await rejects(instance.manualStart(runId, sha, 'x'), manual);
  const receipt = 'Backup receipt input is invalid';
  await rejects(instance.finish('x', '/abs', manifest, 'manual'), receipt);
  await rejects(instance.finish(runId, 'relative', manifest, 'manual'), receipt);
  await rejects(instance.finish(runId, '/abs', 'short', 'manual'), receipt);
  const termination = 'Backup run termination input is invalid';
  await rejects(instance.terminate('x', 'manual', 'FAILED', 'reason_code'), termination);
  for (const reason of ['', 'A', 'Bad-code', '1abc', 'a'.repeat(65)]) {
    await rejects(instance.terminate(runId, 'manual', 'FAILED', reason), termination);
  }
  await rejects(instance.deployFinished('x'), 'Backup run input is invalid');
  await rejects(instance.recordRestore('x', '/abs'), 'Restore receipt input is invalid');
  await rejects(instance.recordRestore(runId, 'relative'), 'Restore receipt input is invalid');
  await rejects(instance.reconcileRestoredAbsence('relative', manifest), 'Restore evidence path must be absolute');
  await rejects(instance.reconcileRestoredJournal('relative', manifest, manifest), 'Restore evidence path must be absolute');
  await assert.rejects(instance.reconcileRestoredJournal('/abs', manifest, 'short'));
  assert.equal(uses(), 0);
});

test('restore evidence must match its approved digest before any journal access', async () => {
  const { instance, uses } = control();
  const directory = await mkdtemp(path.join(tmpdir(), 'backup-evidence-'));
  const file = path.join(directory, 'evidence.json');
  await writeFile(file, '{}', { mode: 0o600 });
  await assert.rejects(instance.reconcileRestoredAbsence(file, manifest), {
    message: 'Restore receipt digest does not match the approved evidence',
  });
  await assert.rejects(instance.reconcileRestoredAbsence(file, 'short'));
  assert.equal(uses(), 0);
});
