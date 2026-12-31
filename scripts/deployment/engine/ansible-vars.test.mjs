import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrapAnsibleVariables } from './ansible-vars.mjs';
import { deploymentVariables } from './deployment-variables.mjs';

const image = `ghcr.io/o/codexia-backend@sha256:${'a'.repeat(64)}`;
const base = ({ requiredApprovals, bootstrapResume }) => ({
  admission: { stages: ['host', 'secrets', 'base'], installIntent: true, route: 'R4' },
  image,
  host: { hostId: 'h', topology: {}, database: { state: 'absent' } },
  plan: { requiredApprovals, observation: { state: { D: 'absent' }, ...(bootstrapResume ? { bootstrapResume } : {}) } },
  candidateFrontend: { identity: { format: 'codexia-frontend-identity/v1' } },
  edge: { origin: 'https://example.test' },
});
const vars = input => {
  try {
    return bootstrapAnsibleVariables(input);
  } catch (error) {
    return error;
  }
};

test('the approved exact plan alone authorises database initialization, with the certified immutable Full image', () => {
  const result = vars(base({ requiredApprovals: ['database-initialization'] }));
  assert.ok(!(result instanceof Error), result.message);
  assert.equal(result.codexia_database_initialization_approved, true);
  assert.equal(result.codexia_auth_bootstrap_image, image);
  assert.deepEqual(result.codexia_bootstrap_stages, ['secrets', 'base']);
  assert.equal(result.codexia_native_host_stage, true);
  assert.equal(result.codexia_auth_continuation_approved, undefined);
});

test('without the approval nothing is authorised, and a bad image is refused', () => {
  const result = vars(base({ requiredApprovals: [] }));
  assert.ok(!(result instanceof Error), result.message);
  assert.equal(result.codexia_database_initialization_approved, false);
  assert.ok(vars({ ...base({ requiredApprovals: [] }), image: 'ghcr.io/o/b:latest' }) instanceof Error);
});

const admittedFor = mode => ({
  mode,
  certificate: {
    image: `ghcr.io/o/codexia-backend@sha256:${'a'.repeat(64)}`,
    verifiedMainSha: 'b'.repeat(40),
    producer: { sourceSha: 'c'.repeat(40) },
    identity: { profile: 'full' },
  },
});
const updateBase = {
  deployedUiEpoch: 3,
  priorImage: `ghcr.io/o/codexia-backend@sha256:${'d'.repeat(64)}`,
};
const schemaPlan = {
  digest: `sha256:${'e'.repeat(64)}`,
  from: `sha256:${'1'.repeat(64)}`,
  target: `sha256:${'2'.repeat(64)}`,
  steps: 2,
  destructive: false,
  stepsDigest: `sha256:${'f'.repeat(64)}`,
};

test('every ordinary update carries a direct live-database plan, including a zero diff', () => {
  assert.throws(() => deploymentVariables({ ...updateBase, admitted: admittedFor('update') }), /direct live-database schema plan/u);
  const vars = deploymentVariables({
    ...updateBase,
    admitted: admittedFor('update'),
    schemaPlan: { ...schemaPlan, steps: 0 },
  });
  assert.equal(vars.codexia_database_schema_change_approved, false);
  assert.equal(vars.codexia_expected_schema_change.steps, 0);
});

test('the approved live-to-candidate plan digest and identities reach the transaction', () => {
  const vars = deploymentVariables({ ...updateBase, admitted: admittedFor('update'), schemaPlan, schemaChangeApproved: true });
  assert.equal(vars.codexia_database_schema_change_approved, true);
  assert.deepEqual(vars.codexia_expected_schema_change, {
    planDigest: schemaPlan.digest,
    from: schemaPlan.from,
    target: schemaPlan.target,
    steps: 2,
    destructive: false,
    stepsDigest: schemaPlan.stepsDigest,
  });
});

test('a zero diff carries observation data without requesting schema approval', () => {
  const vars = deploymentVariables({ ...updateBase, admitted: admittedFor('update'), schemaPlan: { ...schemaPlan, steps: 0 } });
  assert.equal(vars.codexia_database_schema_change_approved, false);
  assert.equal(vars.codexia_expected_schema_change.steps, 0);
});

test('a schema change is applied only by an ordinary update, with a tagged digest and the explicit approval', () => {
  assert.throws(
    () => deploymentVariables({ ...updateBase, admitted: admittedFor('activation'), evidence: {}, schemaPlan, schemaChangeApproved: true }),
    /ordinary update/u,
  );
  assert.throws(
    () =>
      deploymentVariables({
        ...updateBase,
        admitted: admittedFor('update'),
        schemaPlan: { ...schemaPlan, digest: 'e'.repeat(64) },
        schemaChangeApproved: true,
      }),
    /digest/u,
  );
  assert.throws(
    () => deploymentVariables({ ...updateBase, admitted: admittedFor('update'), schemaPlan }),
    /explicit database-schema-change approval/u,
  );
});

test('a zero-diff schema observation is valid during first activation without schema-change approval', () => {
  const vars = deploymentVariables({
    ...updateBase,
    admitted: admittedFor('activation'),
    evidence: {},
    schemaPlan: { ...schemaPlan, steps: 0 },
  });
  assert.equal(vars.codexia_database_schema_change_approved, false);
  assert.equal(vars.codexia_expected_schema_change.steps, 0);
});

test('a destructive schema plan requires both approvals to omit backup', () => {
  const input = {
    ...updateBase,
    admitted: admittedFor('update'),
    schemaPlan: { ...schemaPlan, destructive: true },
    backupOmissionApproved: true,
  };
  assert.throws(() => deploymentVariables(input));
  const vars = deploymentVariables({ ...input, schemaChangeApproved: true });
  assert.equal(vars.codexia_backup_omission_approved, true);
  assert.equal(vars.codexia_database_schema_change_approved, true);
  assert.equal(vars.codexia_expected_schema_change.destructive, true);
});

test('a held schema change resumes only as the residual plan of the exact retained journal', () => {
  const held = {
    from: schemaPlan.from,
    target: schemaPlan.target,
    priorImage: updateBase.priorImage,
    backupRunId: '00000000-0000-4000-8000-000000000001',
  };
  const vars = deploymentVariables({
    ...updateBase,
    admitted: admittedFor('update'),
    schemaPlan,
    schemaChangeApproved: true,
    heldSchemaChange: held,
  });
  assert.deepEqual(vars.codexia_expected_held_schema_change, {
    from: held.from,
    target: held.target,
    prior: held.priorImage,
    backupRunId: held.backupRunId,
  });
  assert.throws(
    () => deploymentVariables({ ...updateBase, admitted: admittedFor('update'), heldSchemaChange: held }),
    /direct live-database schema plan/u,
  );
  const interrupted = deploymentVariables({
    ...updateBase,
    admitted: admittedFor('update'),
    schemaPlan: { ...schemaPlan, from: `sha256:${'3'.repeat(64)}` },
    schemaChangeApproved: true,
    heldSchemaChange: held,
  });
  assert.equal(interrupted.codexia_expected_schema_change.from, `sha256:${'3'.repeat(64)}`);
  assert.equal(interrupted.codexia_expected_held_schema_change.from, held.from);
  assert.throws(
    () =>
      deploymentVariables({
        ...updateBase,
        admitted: admittedFor('update'),
        schemaPlan,
        schemaChangeApproved: true,
        heldSchemaChange: { ...held, priorImage: `ghcr.io/o/codexia-backend@sha256:${'9'.repeat(64)}` },
      }),
    /approved prior release/u,
  );
  assert.equal(
    'codexia_expected_held_schema_change' in
      deploymentVariables({ ...updateBase, admitted: admittedFor('update'), schemaPlan: { ...schemaPlan, steps: 0 } }),
    false,
  );
});
