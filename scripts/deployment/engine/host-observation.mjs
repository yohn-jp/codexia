import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestEvidence } from '../preflight/evidence-digest.mjs';
import { runAnsibleProcess, targetEnvironment } from './ansible-process.mjs';

const repositoryRoot = new URL('../../../', import.meta.url);
const baseQuadletNames = Object.freeze([
  'codexia.network',
  'codexia-data.network',
  'codexia-postgres.volume',
  'codexia-data.volume',
  'codexia-db.container',
]);

export { baseQuadletNames };

/**
 * Read-only host observation through the existing Ansible `preflight-observe.yml`. The execution origin supplies
 * the explicit target, the protected SSH pin text and a private scratch directory; nothing here reads GitHub
 * variables. R4 installs only the permanent base Quadlets: the API slot belongs to setup-only R5 or the certified
 * R6/R8 deployment, not to host base readiness.
 */
export async function observeLifecycleHost({
  context,
  inventory,
  targetHost,
  pin,
  scratchRoot,
  authSchemaQuery,
  environment,
  onProgress = null,
  recovery = false,
  adoption = false,
  deferRunningAuthVerification = false,
  lockHolderPid = null,
}) {
  const { repository, repositoryId, ownerId } = context;
  assert.ok(
    targetHost && pin && authSchemaQuery && environment && typeof environment === 'object',
    'The observation needs its target, pin, auth query and base environment',
  );
  const scratch = await mkdtemp(join(scratchRoot, 'codexia-lifecycle-'));
  try {
    const hostPinSha256 = digestEvidence({ repository, repositoryId, ownerId, target: targetHost, pin });
    const out = join(scratch, 'host.json');
    const vars = join(scratch, 'vars.json');
    const hashOf = async source =>
      createHash('sha256')
        .update(await readFile(new URL(source, repositoryRoot)))
        .digest('hex');
    const quadlets = {};
    for (const name of baseQuadletNames) quadlets[name] = await hashOf(`deploy/quadlet/${name}`);
    const systemUnits = {};
    const systemUnitSources = {
      'codexia-api.socket': 'deploy/systemd/codexia-api.socket',
      'codexia-api-gate.service': 'deploy/systemd/codexia-api-gate.service',
      'codexia-cloudflared.service': 'deploy/systemd/codexia-cloudflared.service',
    };
    for (const [name, source] of Object.entries(systemUnitSources)) systemUnits[name] = await hashOf(source);
    await writeFile(
      vars,
      JSON.stringify({
        codexia_preflight_observation_file: out,
        codexia_preflight_auth_schema_query: authSchemaQuery,
        codexia_preflight_quadlets: quadlets,
        codexia_preflight_system_units: systemUnits,
        codexia_preflight_recovery: recovery,
        codexia_preflight_adoption: adoption,
        codexia_preflight_defer_running_auth_verification: deferRunningAuthVerification,
        ...(lockHolderPid ? { codexia_host_lock_holder_pid: lockHolderPid } : {}),
      }),
      { mode: 0o600, flag: 'wx' },
    );
    // The same target-identity environment the engine's stages use: `repository-vars.yml` reads it before inventory values.
    await runAnsibleProcess({
      label: 'observation',
      program: 'ansible-playbook',
      args: ['-i', inventory, 'deploy/ansible/preflight-observe.yml', '--extra-vars', `@${vars}`],
      cwd: fileURLToPath(repositoryRoot),
      env: { ...environment, ...targetEnvironment(context) },
      timeoutMs: 180_000,
      readOnly: true,
      onProgress,
    });
    return { hostPinSha256, host: JSON.parse(await readFile(out, 'utf8')), authSchemaQuery };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Read-only migration planning for a compatible update (`schema-plan.yml`). Only the digests of the pending and of all
 * steps and the two release bindings return, so the Deployment plan binds exactly what apply runs. `held` is what the
 * retained journal records of an interrupted migration.
 */
export async function planLifecycleSchema({
  context,
  inventory,
  scratchRoot,
  environment,
  candidateImage,
  installed = null,
  held = null,
  sourceAuth,
  lockHolderPid = null,
  onProgress = null,
}) {
  if (sourceAuth !== undefined) {
    assert.match(sourceAuth.settingsSha256 ?? '', /^[a-f0-9]{64}$/u);
    assert.match(sourceAuth.catalogSha256 ?? '', /^sha256:[a-f0-9]{64}$/u);
  }
  const scratch = await mkdtemp(join(scratchRoot, 'codexia-schema-plan-'));
  try {
    const out = join(scratch, 'plan.json');
    const vars = join(scratch, 'vars.json');
    await writeFile(
      vars,
      JSON.stringify({
        codexia_schema_plan_file: out,
        codexia_schema_plan_candidate_image: candidateImage,
        codexia_schema_plan_installed: installed,
        ...(sourceAuth && { codexia_schema_plan_source_auth: sourceAuth }),
        ...(held && { codexia_schema_plan_held: held }),
        ...(lockHolderPid ? { codexia_host_lock_holder_pid: lockHolderPid } : {}),
      }),
      { mode: 0o600, flag: 'wx' },
    );
    await runAnsibleProcess({
      label: 'schema plan',
      program: 'ansible-playbook',
      args: ['-i', inventory, 'deploy/ansible/schema-plan.yml', '--extra-vars', `@${vars}`],
      cwd: fileURLToPath(repositoryRoot),
      env: { ...environment, ...targetEnvironment(context) },
      timeoutMs: 600_000,
      onProgress,
    });
    const plan = JSON.parse(await readFile(out, 'utf8'));
    assert.match(plan.digest ?? '', /^sha256:[a-f0-9]{64}$/u, 'The saved schema plan has no valid digest');
    assert.ok(Number.isSafeInteger(plan.steps) && plan.steps >= 0, 'The saved schema plan has no step count');
    assert.equal(typeof plan.auth, 'boolean', 'The schema plan does not say whether the auth schema changes');
    assert.match(plan.stepsDigest ?? '', /^sha256:[a-f0-9]{64}$/u, 'The saved schema plan has no valid steps digest');
    assert.equal(typeof plan.destructive, 'boolean', 'The schema plan does not say whether it contains a destructive change');
    assert.equal(typeof plan.receiptRequired, 'boolean', 'The schema plan must report whether its receipt needs to be committed');
    assert.deepEqual(plan.verifiedSourceAuth, sourceAuth);
    assert.ok(
      Array.isArray(plan.changes) && plan.changes.every(value => typeof value === 'string') && plan.changes.length === plan.steps,
      'Schema plan changes must identify the planned operations',
    );
    assert.ok(
      Array.isArray(plan.operations) &&
        plan.operations.every(item => item && ['schema', 'type', 'operation', 'path'].every(key => typeof item[key] === 'string')),
      'Schema plan operations must describe the native difference',
    );
    return {
      digest: plan.digest,
      from: plan.from,
      target: plan.target,
      steps: plan.steps,
      auth: plan.auth,
      stepsDigest: plan.stepsDigest,
      destructive: plan.destructive,
      receiptRequired: plan.receiptRequired,
      changes: plan.changes,
      operations: plan.operations.map(({ schema, type, operation, path }) => ({ schema, type, operation, path })),
      ...(sourceAuth && { verifiedSourceAuth: plan.verifiedSourceAuth }),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
