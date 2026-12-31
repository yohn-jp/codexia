import assert from 'node:assert/strict';
import { digestEvidence } from '../preflight/evidence-digest.mjs';
import { runHostProgram } from './host-program.mjs';
import { deploymentTarget } from './target.mjs';

export { baseQuadletNames } from '../host/observe.mjs';

/**
 * Read-only host observation by the target program (`host/observe.mjs`). The execution origin supplies the connection
 * to the target and the protected SSH pin text; nothing here reads GitHub variables. R4 installs only the permanent base
 * Quadlets: the API slot belongs to setup-only R5 or the certified R6/R8 deployment, not to host base readiness.
 */
export async function observeLifecycleHost({
  context,
  connection,
  targetHost,
  pin,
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
  const hostPinSha256 = digestEvidence({ repository, repositoryId, ownerId, target: targetHost, pin });
  const host = await runHostProgram({
    operation: 'observe',
    request: {
      target: deploymentTarget(context),
      authSchemaQuery,
      recovery,
      adoption,
      deferRunningAuthVerification,
      lockHolderPid,
    },
    connection,
    env: environment,
    timeoutMs: 180_000,
    onProgress,
  });
  return { hostPinSha256, host, authSchemaQuery };
}

/**
 * Read-only migration planning for a compatible update. Only the digests of the pending and of all steps and the
 * transient catalog fingerprint return, so the Deployment plan binds exactly what apply runs. `held` is what the
 * retained journal records of an interrupted migration.
 */
export async function planLifecycleSchema({
  context,
  connection,
  environment,
  candidateImage,
  sourceAuth,
  lockHolderPid = null,
  onProgress = null,
}) {
  if (sourceAuth !== undefined) {
    assert.match(sourceAuth.settingsSha256 ?? '', /^[a-f0-9]{64}$/u);
    assert.match(sourceAuth.catalogSha256 ?? '', /^sha256:[a-f0-9]{64}$/u);
  }
  const plan = await runHostProgram({
    operation: 'schema-plan',
    request: { target: deploymentTarget(context), candidateImage, sourceAuth, lockHolderPid },
    connection,
    env: environment,
    timeoutMs: 600_000,
    onProgress,
  });
  return verifiedSchemaPlan(plan, sourceAuth);
}

/** The saved plan contract of `plan-maintenance`; anything short of it is no plan. */
export function verifiedSchemaPlan(plan, sourceAuth) {
  assert.match(plan.digest ?? '', /^sha256:[a-f0-9]{64}$/u, 'The saved schema plan has no valid digest');
  assert.ok(Number.isSafeInteger(plan.steps) && plan.steps >= 0, 'The saved schema plan has no step count');
  assert.equal(typeof plan.auth, 'boolean', 'The schema plan does not say whether the auth schema changes');
  assert.match(plan.stepsDigest ?? '', /^sha256:[a-f0-9]{64}$/u, 'The saved schema plan has no valid steps digest');
  assert.equal(typeof plan.destructive, 'boolean', 'The schema plan does not say whether it contains a destructive change');
  assert.match(plan.from ?? '', /^sha256:[a-f0-9]{64}$/u, 'The live database catalog fingerprint is missing');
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
    changes: plan.changes,
    operations: plan.operations.map(({ schema, type, operation, path }) => ({ schema, type, operation, path })),
    ...(sourceAuth && { verifiedSourceAuth: plan.verifiedSourceAuth }),
  };
}
