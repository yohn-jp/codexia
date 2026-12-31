#!/usr/bin/env node
// Disposable GitHub Actions fixture only: binds the run's image proof to the deployment variables, then runs the same
// Backend deployment as production as the rootless fixture account.
// Usage: fixture-deploy.mjs <inventory.yml> <variables.json> [overrides.json]
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { deployBackendRelease } from '../engine/backend-deployment.mjs';
import { outcomeMessage } from '../engine/backend-outcome.mjs';
import { ansibleCommand } from '../engine/phases.mjs';

const candidateKeys = [
  'head',
  'prior',
  'failed',
  'incompatible',
  'app-update',
  'auth-primary',
  'auth-update',
  'auth-failed',
  'schema-update',
  'schema-failed',
  'schema-resumed',
  'schema-interrupted',
  'epoch-upgrade',
];

export function fixtureVariables(input, evidence, env) {
  const key = input.codexia_lifecycle_candidate_key;
  assert.ok(candidateKeys.includes(key), 'Unknown lifecycle candidate');
  const repositoryId = Number(env.GITHUB_REPOSITORY_ID);
  const ownerId = Number(env.GITHUB_REPOSITORY_OWNER_ID);
  const candidate = evidence.candidates?.[key];
  assert.ok(
    evidence.format === 'codexia-push-app-lifecycle-evidence/v1' &&
      evidence.repository === env.GITHUB_REPOSITORY &&
      evidence.repositoryId === repositoryId &&
      evidence.ownerId === ownerId &&
      evidence.sourceSha === env.CODEXIA_LIFECYCLE_SOURCE_SHA &&
      evidence.runId === Number(env.GITHUB_RUN_ID) &&
      evidence.runAttempt === Number(env.GITHUB_RUN_ATTEMPT) &&
      candidate?.profile === 'full' &&
      candidate.identity?.profile === 'full' &&
      candidate.identity.platform === 'linux/amd64' &&
      /^[a-f0-9]{40}$/u.test(candidate.identity.sourceSha) &&
      /^sha256:[a-f0-9]{64}$/u.test(candidate.identity.migrationFingerprint) &&
      Number.isSafeInteger(candidate.identity.apiEpoch) &&
      Number.isSafeInteger(candidate.identity.persistenceFormat),
    'Lifecycle image is not bound to this run or lacks a complete Full identity.',
  );
  return {
    target: { repository: env.GITHUB_REPOSITORY, repositoryId, ownerId },
    variables: {
      codexia_image: candidate.image,
      codexia_profile: 'full',
      codexia_source_sha: candidate.identity.sourceSha,
      codexia_deployed_ui_epoch: candidate.identity.apiEpoch,
      codexia_deployment_certificate: { identity: candidate.identity },
      ...input,
      codexia_lifecycle_fixture: true,
    },
  };
}

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'The fixture deployment runs only in disposable GitHub Actions');
  assert.ok(['pull_request', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME), 'Unsupported fixture event');
  const [inventory, variablesFile, overridesFile] = process.argv.slice(2);
  const input = {
    ...JSON.parse(await readFile(variablesFile, 'utf8')),
    ...(overridesFile ? JSON.parse(await readFile(overridesFile, 'utf8')) : {}),
  };
  const evidence = JSON.parse(await readFile(input.codexia_lifecycle_verification_file, 'utf8'));
  const { target, variables } = fixtureVariables(input, evidence, process.env);
  const fault = variables.codexia_lifecycle_fault_path;
  const result = await deployBackendRelease({
    target,
    variables,
    connection: { kind: 'sudo', user: 'codexia' },
    env: process.env,
    // sudo's own secure PATH applies unless a fault binary is injected for this run.
    targetEnvironment: { CODEXIA_DISPOSABLE_HOST: 'push-app-lifecycle', ...(fault && { PATH: `${fault}:${process.env.PATH}` }) },
    onProgress: ({ task }) => console.log(`STEP [${task}]`),
    provisionBackupRuntime: async () => {
      assert.ok(inventory, 'Initial backup runtime provisioning requires the disposable fixture inventory');
      const { spawn } = await import('node:child_process');
      await new Promise((resolve, reject) => {
        const { program, args, env } = ansibleCommand({ inventory, stage: 'backup-dormant', target });
        const child = spawn(process.env.ANSIBLE_PLAYBOOK ?? program, [...args, '--extra-vars', 'codexia_lifecycle_profile_backup=true'], {
          stdio: 'inherit',
          env: { ...process.env, ...env },
        });
        child.on('error', reject);
        child.on('close', code => (code === 0 ? resolve() : reject(new Error(`Initial backup runtime provisioning failed (${code})`))));
      });
    },
  });
  console.log(outcomeMessage(result));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
