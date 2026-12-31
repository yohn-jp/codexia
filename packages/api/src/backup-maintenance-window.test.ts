import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedBackupDestination, allowedBackupMaintenanceWindow, backupPolicySchema } from './backup-console-routes.js';

const destinations = [
  {
    provider: 's3-compatible',
    endpoint: 'https://backup.example.test',
    region: 'us-east-1',
    bucket: 'codexia-fixture',
    prefix: 'backup',
    credentialModes: ['operator-role'],
  },
];

function allowed(timeZone: string, day: number, start: string, at: string): boolean {
  const maintenanceWindows = [{ id: 'window', timeZone, daysOfWeek: [day], start, durationMinutes: 60 }];
  return allowedBackupMaintenanceWindow(backupPolicySchema.parse({ destinations, maintenanceWindows }), 'window', new Date(at));
}

/** Asserts that the window is one unbroken interval from `open` (inclusive) to `close` (exclusive). */
function assertInterval(timeZone: string, day: number, start: string, open: string, close: string): void {
  const from = Date.parse(open);
  const to = Date.parse(close);
  for (let at = from - 90 * 60_000; at < to + 90 * 60_000; at += 60_000) {
    const instant = new Date(at).toISOString();
    assert.equal(allowed(timeZone, day, start, instant), at >= from && at < to, `${timeZone} ${start} at ${instant}`);
  }
}

function hostKey(fill: number) {
  const algorithm = Buffer.from('ssh-ed25519');
  const key = Buffer.alloc(32, fill);
  return `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, algorithm.length]), algorithm, Buffer.from([0, 0, 0, key.length]), key]).toString('base64')}`;
}

test('maintenance windows last their duration in elapsed time', () => {
  assertInterval('UTC', 0, '01:30', '2026-11-01T01:30:00Z', '2026-11-01T02:30:00Z');
  assertInterval('Asia/Tokyo', 0, '02:00', '2026-10-31T17:00:00Z', '2026-10-31T18:00:00Z');
  assertInterval('UTC', 6, '23:30', '2026-10-31T23:30:00Z', '2026-11-01T00:30:00Z');
});

test('a repeated start time opens only at its first occurrence', () => {
  assertInterval('America/New_York', 0, '01:30', '2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z');
});

test('a skipped start time moves forward by the length of the gap', () => {
  assertInterval('America/New_York', 0, '02:30', '2026-03-08T07:30:00Z', '2026-03-08T08:30:00Z');
});

test('SFTP destinations require the policy host key, account, port and prefix', () => {
  const pinnedHostKey = hostKey(7);
  const otherHostKey = hostKey(8);
  const policy = backupPolicySchema.parse({
    destinations: [
      {
        provider: 'sftp',
        host: 'backup.example.test',
        port: 2222,
        username: 'codexia',
        hostKey: pinnedHostKey,
        prefix: 'codexia/restic',
        credentialModes: ['sealed-sftp-key'],
      },
    ],
  });
  const destination = {
    provider: 'sftp',
    host: 'backup.example.test',
    port: 2222,
    username: 'codexia',
    hostKey: pinnedHostKey,
    prefix: 'codexia/restic/repository',
    credentialMode: 'sealed-sftp-key',
    offVmPolicy: 'required',
    schedule: 'disabled',
  } as const;
  assert.equal(allowedBackupDestination(destination, policy), true);
  assert.equal(allowedBackupDestination({ ...destination, hostKey: otherHostKey }, policy), false);
  assert.equal(allowedBackupDestination({ ...destination, port: 22 }, policy), false);
  assert.equal(allowedBackupDestination({ ...destination, prefix: 'outside' }, policy), false);
  assert.throws(() =>
    backupPolicySchema.parse({
      destinations: [
        {
          provider: 'sftp',
          host: 'backup.example.test',
          port: 2222,
          username: 'codexia',
          hostKey: `ssh-rsa ${pinnedHostKey.split(' ')[1]}`,
          prefix: 'codexia/restic',
          credentialModes: ['sealed-sftp-key'],
        },
      ],
    }),
  );
});
