import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pythonBackupProbe } from './backup-console-executor.js';

test('a destination probe keeps the reason code reported by the probe script', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'codexia-probe-'));
  try {
    const script = join(directory, 'probe.sh');
    await writeFile(script, `printf '%s\\n' '{"status":"FAILED","reasonCode":"unsupported_aws_region"}'\nexit 1\n`);
    await chmod(script, 0o700);
    const probe = pythonBackupProbe('/bin/sh', script, { destinations: [], maintenanceWindows: [] });
    const destination = {
      provider: 'aws-s3',
      endpoint: 'https://s3.cn-north-1.amazonaws.com',
      region: 'cn-north-1',
      bucket: 'fixture-bucket',
      prefix: 'fixture',
      addressing: 'virtual-hosted-style',
      credentialMode: 'sealed-access-key',
      offVmPolicy: 'required',
      schedule: 'disabled',
    } as const;
    const result = await probe(
      { revision: 1, destination, credential_id: null, key_id: null },
      { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
    );
    assert.deepEqual([result.state, result.reason], ['FAILED', 'unsupported_aws_region']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
