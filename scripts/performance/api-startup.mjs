import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const phases = [
  'launch_entry',
  'start',
  'core_loaded',
  'auth_runtime_created',
  'auth_schema_verified',
  'auth_verified',
  'profile_loaded',
  'db_schema_verified',
  'db_connected',
  'assignments_verified',
  'projections_verified',
  'history_verified',
  'server_created',
  'listening',
  'first_request',
  'fastify_ready',
  'readiness_entered',
  'first_ready',
];

export function parseMilestones(log) {
  let marks = [];
  for (const line of log.split(/\r?\n/u)) {
    const match = /^CODEXIA_API_STARTUP_V1 phase=([a-z_]+) uptime_ms=(\d{1,12})$/u.exec(line);
    if (!match) continue;
    const [, phase, raw] = match;
    if (!phases.includes(phase)) continue;
    if (phase === phases[0]) marks = [];
    marks.push({ phase, uptimeMs: Number(raw) });
  }
  if (!marks.length) return { status: 'MISSING', milestones: [] };
  const complete =
    marks.length === phases.length &&
    marks.every((mark, index) => mark.phase === phases[index] && (index === 0 || mark.uptimeMs >= marks[index - 1].uptimeMs));
  return {
    status: complete ? 'COMPLETE' : 'INCOMPLETE',
    milestones: marks.slice(0, phases.length).map((mark, index) => ({
      ...mark,
      // The first value includes Node bootstrap and the static import graph.
      durationMs: index === 0 ? mark.uptimeMs : mark.uptimeMs - marks[index - 1].uptimeMs,
    })),
  };
}

export function parseHostTiming(timestamps, unit) {
  const [created, started] = timestamps.split('|').map(value => JSON.parse(value));
  const createMs = Date.parse(created);
  const startMs = Date.parse(started);
  const properties = Object.fromEntries(unit.split(/\r?\n/u).map(line => line.split('=')));
  const from = Number(properties.InactiveExitTimestampMonotonic);
  const to = Number(properties.ActiveEnterTimestampMonotonic);
  return {
    startedAt: started,
    // OCI timestamps are wall-clock diagnostics; systemd uses a monotonic clock.
    ociCreateToStartMs: Number.isFinite(createMs) && Number.isFinite(startMs) && startMs >= createMs ? startMs - createMs : null,
    systemdActivationMs: Number.isSafeInteger(from) && Number.isSafeInteger(to) && from > 0 && to >= from ? (to - from) / 1000 : null,
  };
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const profilePath = outcome => join(dirname(outcome), 'api-startup-profile.json');
const binding = report => ({ sourceSha: report.sourceSha, runId: report.runId, runAttempt: report.runAttempt, scenario: report.scenario });
const sameBinding = (a, b) => Object.entries(binding(a)).every(([key, value]) => b[key] === value);

export function addSample(report, sample) {
  const existing = report.samples.find(item => item.containerId === sample.containerId && item.startedAt === sample.startedAt);
  if (existing) {
    if (existing.imageId !== sample.imageId) throw new Error('Startup observation image identity changed');
    if (!existing.checkpoints.includes(sample.checkpoints[0])) existing.checkpoints.push(sample.checkpoints[0]);
  } else {
    report.samples.push(sample);
  }
}

export function validateProfile(outcome, profile) {
  if (profile.schemaVersion !== 1 || !sameBinding(outcome, profile)) throw new Error('Startup profile run binding mismatch');
  const observations = outcome.observations?.continuity ?? [];
  if (!observations.length) throw new Error('Startup profile has no verified runtime observations');
  for (const observation of observations) {
    if (
      !profile.samples.some(
        sample =>
          sample.containerId === observation.apiContainer &&
          sample.imageId === observation.apiImage &&
          sample.checkpoints.includes(observation.checkpoint),
      )
    ) {
      throw new Error('Startup profile is missing a verified runtime checkpoint');
    }
  }
  const current = profile.samples.filter(sample => sample.imageSourceSha === outcome.sourceSha);
  if (
    !current.length ||
    current.some(sample => sample.status !== 'COMPLETE' || sample.systemdActivationMs === null || sample.ociCreateToStartMs === null)
  ) {
    throw new Error('Current-source API startup profile is incomplete');
  }
  return current.length;
}

function capture(outcomePath, evidencePath, checkpoint, role, containerId, imageId, timestamps, unit) {
  const outcome = readJson(outcomePath);
  const evidence = readJson(evidencePath);
  const candidate = evidence.candidates[role];
  if (
    evidence.sourceSha !== outcome.sourceSha ||
    evidence.runId !== outcome.runId ||
    evidence.runAttempt !== outcome.runAttempt ||
    candidate?.imageId !== imageId ||
    !/^[a-f0-9]{40}$/u.test(candidate.identity?.sourceSha ?? '') ||
    !outcome.observations?.continuity?.some(
      item => item.checkpoint === checkpoint && item.apiContainer === containerId && item.apiImage === imageId,
    )
  ) {
    throw new Error('Startup profile does not match verified runtime identity');
  }
  const path = profilePath(outcomePath);
  let profile;
  try {
    profile = readJson(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    profile = { schemaVersion: 1, ...binding(outcome), samples: [] };
  }
  if (!sameBinding(outcome, profile)) throw new Error('Startup profile run binding mismatch');
  const timing = parseHostTiming(timestamps, unit);
  const metrics = parseMilestones(readFileSync(0, 'utf8'));
  addSample(profile, {
    containerId,
    imageId,
    imageSourceSha: candidate.identity.sourceSha,
    role,
    checkpoints: [checkpoint],
    ...timing,
    ...metrics,
  });
  writeFileSync(path, `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600 });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, outcomePath, ...args] = process.argv.slice(2);
  if (command === 'capture') capture(outcomePath, ...args);
  else if (command === 'validate') {
    const profile = readJson(profilePath(outcomePath));
    const count = validateProfile(readJson(outcomePath), profile);
    console.log(`API startup profile: ${count} complete current-source container starts`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const rows = profile.samples.map(
        sample =>
          `| ${sample.role} | ${sample.checkpoints.join(', ')} | ${sample.status} | ${sample.systemdActivationMs ?? 'N/A'} | ${sample.milestones.find(mark => mark.phase === 'first_ready')?.uptimeMs ?? 'N/A'} |`,
      );
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        [
          '### API startup performance (diagnostic)',
          '',
          '| Image role | Checkpoints | Profile | systemd activation (ms) | Node to first ready (ms) |',
          '| --- | --- | --- | ---: | ---: |',
          ...rows,
          '',
          'Timing clocks are separate. Compare equivalent scenarios and repeated same-host samples; no latency pass threshold is defined.',
          '',
        ].join('\n'),
      );
    }
    for (const sample of profile.samples) {
      console.log(
        `API_STARTUP_SAMPLE role=${sample.role} status=${sample.status} systemd_ms=${sample.systemdActivationMs} checkpoints=${sample.checkpoints.join(',')}`,
      );
      for (const mark of sample.milestones) {
        console.log(`API_STARTUP_PHASE phase=${mark.phase} duration_ms=${mark.durationMs}`);
      }
    }
  } else throw new Error('Unknown API startup profile operation');
}
