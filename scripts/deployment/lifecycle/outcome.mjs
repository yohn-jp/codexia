import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Each host lane forms its own prerequisites and must prove every owned state.
// Required initial activations are repeated deliberately in independent hosts.
export const REQUIRED_LIFECYCLE_PROOFS = Object.freeze({
  app: ['first_activation', 'same_digest_reapply', 'compatible_update', 'backup_remote_filesystem'],
  'app-recovery': ['first_activation', 'failed_candidate_rollback', 'durable_interruption_recovery',
    'database_volume_writer_quadlet_release_continuity'],
  auth: ['better_auth_activation', 'better_auth_same_digest'],
  'auth-update': ['better_auth_activation', 'better_auth_compatible_update', 'better_auth_rollback'],
});

export function finalizeLifecycleOutcome(report, exitCode, cleanupCode) {
  const result = structuredClone(report);
  const cleanupPassed = cleanupCode === 0;
  result.cleanup = { status: cleanupPassed ? 'PASS' : 'FAIL', exitCode: cleanupCode };
  result.states ??= {};
  result.states.fixture_cleanup = {
    status: cleanupPassed ? 'PASS' : 'FAIL',
    detail: cleanupPassed ? 'fixture resources removed' : 'fixture cleanup left a resource or mount',
  };
  if (exitCode !== 0 && result.states.backup_remote_filesystem?.status === 'IN_PROGRESS') {
    result.states.backup_remote_filesystem = {
      status: 'NOT_CHECKED', detail: 'deployment did not reach backup artifact creation',
    };
  }
  if (!cleanupPassed) result.status = 'FAIL';
  else if (exitCode === 78) result.status = 'NOT_CHECKED';
  else if (exitCode !== 0) result.status = result.status === 'NOT_CHECKED' ? 'NOT_CHECKED' : 'FAIL';
  else {
    const required = REQUIRED_LIFECYCLE_PROOFS[result.scenario];
    result.status = required?.every(key => result.states[key]?.status === 'PASS') ? 'PASS' : 'NOT_CHECKED';
  }
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, exitArg, cleanupArg] = process.argv.slice(2);
  const exitCode = Number(exitArg), cleanupCode = Number(cleanupArg);
  if (!Number.isSafeInteger(exitCode) || !Number.isSafeInteger(cleanupCode)) {
    throw new Error('Lifecycle exit and cleanup codes must be integers');
  }
  const report = JSON.parse(readFileSync(file, 'utf8'));
  const result = finalizeLifecycleOutcome(report, exitCode, cleanupCode);
  result.logs = readdirSync(dirname(file)).filter(name => name.endsWith('-bounded.log'))
    .map(name => ({ file: name, redacted: true }));
  writeFileSync(file, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
}
