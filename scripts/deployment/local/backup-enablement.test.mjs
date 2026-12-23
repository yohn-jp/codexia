import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { enableBackup } from './backup-enablement.mjs';

const fixture = t => {
  const serviceHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codexia-backup-enable-'));
  t.after(() => fs.rmSync(serviceHome, { recursive: true, force: true }));
  const stateDirectory = path.join(serviceHome, 'state');
  const config = path.join(serviceHome, '.config/codexia-backup');
  const stages = [];
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const run = (approved = true) =>
    enableBackup({
      serviceHome,
      stateDirectory,
      acquireRelease: async () => {},
      approve: async () => approved,
      runStage: async (stage, approvals, variables) => stages.push({ stage, approvals, variables }),
      notice: () => {},
    });
  const activate = () => write(path.join(stateDirectory, 'deployed-release.json'), '{}');
  const supply = () => {
    write(path.join(config, 'age-recipient.txt'), 'age1example\n');
    write(path.join(config, 'policy.json'), '{}');
  };
  return { stages, run, activate, supply };
};

test('enable-backup changes nothing before activation, without the operator inputs, or when declined', async t => {
  const { stages, run, activate, supply } = fixture(t);
  supply();
  await assert.rejects(run(), { code: 'NOT_ACTIVE' });
  const other = fixture(t);
  other.activate();
  await assert.rejects(other.run(), { code: 'BACKUP_INPUT_MISSING' });
  activate();
  await assert.rejects(run(false), { code: 'NOT_APPROVED' });
  assert.deepEqual([...stages, ...other.stages], []);
});

test('enable-backup runs only the base stage with the backup runtime approval', async t => {
  const { stages, run, activate, supply } = fixture(t);
  activate();
  supply();
  assert.equal(await run(), 0);
  assert.deepEqual(stages, [
    {
      stage: 'base',
      approvals: { codexia_backup_runtime_approved: true, codexia_database_initialization_approved: false },
      variables: {
        codexia_backup_expected_age_recipient: 'age1example',
        codexia_backup_expected_policy_sha256: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
      },
    },
  ]);
});
