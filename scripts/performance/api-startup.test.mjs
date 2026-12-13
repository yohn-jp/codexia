import assert from 'node:assert/strict';
import test from 'node:test';
import { addSample, parseHostTiming, parseMilestones, phases, validateProfile } from './api-startup.mjs';

const lines = phases.map((phase, index) => `CODEXIA_API_STARTUP_V1 phase=${phase} uptime_ms=${100 + index * 10}`);
test('profiles only fixed ordered process milestones and computes interval durations', () => {
  const parsed = parseMilestones(['private message', ...lines, 'unrelated output'].join('\n'));
  assert.equal(parsed.status, 'COMPLETE');
  assert.deepEqual(
    parsed.milestones.map(mark => mark.durationMs),
    [100, ...phases.slice(1).map(() => 10)],
  );
  assert.equal(parseMilestones(lines.slice(0, -1).join('\n')).status, 'INCOMPLETE');
  assert.equal(parseMilestones([...lines, lines[0]].join('\n')).status, 'INCOMPLETE');
  assert.equal(parseMilestones('no profile').status, 'MISSING');
  assert.equal(
    parseMilestones(lines.map((line, index) => (index === 2 ? line.replace('120', '5') : line)).join('\n')).status,
    'INCOMPLETE',
  );
});
test('OCI and systemd clock domains stay separate; missing host data is null', () => {
  const timestamps = '"2026-01-01T00:00:00.000Z"|"2026-01-01T00:00:00.100Z"';
  assert.deepEqual(parseHostTiming(timestamps, 'InactiveExitTimestampMonotonic=1000\nActiveEnterTimestampMonotonic=501000'), {
    startedAt: '2026-01-01T00:00:00.100Z',
    ociCreateToStartMs: 100,
    systemdActivationMs: 500,
  });
  assert.equal(parseHostTiming(timestamps, '').systemdActivationMs, null);
});
test('same-digest observations do not inflate samples and current-source missing evidence fails', () => {
  const outcome = {
    sourceSha: 'head',
    runId: 1,
    runAttempt: 2,
    scenario: 'app',
    observations: {
      continuity: [
        { checkpoint: 'first', apiContainer: 'a', apiImage: 'i' },
        { checkpoint: 'reapply', apiContainer: 'a', apiImage: 'i' },
        { checkpoint: 'prior', apiContainer: 'b', apiImage: 'j' },
      ],
    },
  };
  const profile = { schemaVersion: 1, sourceSha: 'head', runId: 1, runAttempt: 2, scenario: 'app', samples: [] };
  const sample = {
    containerId: 'a',
    imageId: 'i',
    imageSourceSha: 'head',
    startedAt: 'now',
    checkpoints: ['first'],
    status: 'COMPLETE',
    systemdActivationMs: 500,
    ociCreateToStartMs: 100,
  };
  addSample(profile, sample);
  addSample(profile, { ...sample, checkpoints: ['reapply'] });
  addSample(profile, { ...sample, containerId: 'b', imageId: 'j', imageSourceSha: 'prior', checkpoints: ['prior'], status: 'MISSING' });
  assert.equal(profile.samples.length, 2);
  assert.equal(validateProfile(outcome, profile), 1);
  assert.throws(() => validateProfile(outcome, { ...profile, runAttempt: 3 }), /binding/);
  assert.throws(() => validateProfile(outcome, { ...profile, samples: profile.samples.slice(0, 1) }), /checkpoint/);
  sample.status = 'MISSING';
  assert.throws(() => validateProfile(outcome, profile), /incomplete/);
});
