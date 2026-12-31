import assert from 'node:assert/strict';

/** Deployment variables of the certified Full image for the target program, as the handoff workflow builds them. */
export function deploymentVariables({
  admitted,
  flags = {},
  evidence = null,
  deployedUiEpoch,
  priorImage,
  schemaPlan = null,
  authCatalogSha256 = null,
  schemaChangeApproved = false,
  backupOmissionApproved = false,
  heldSchemaChange = null,
  approvedAuthSettings = null,
  apiEpochUpgradeApproved = false,
}) {
  assert.ok(typeof priorImage === 'string', 'The approved prior release (empty for none) is required');
  const { mode, certificate } = admitted;
  assert.ok(mode !== 'update' || schemaPlan !== null, 'Every update requires a direct live-database schema plan');
  const vars = {
    codexia_image: certificate.image,
    codexia_source_sha: certificate.producer.sourceSha,
    codexia_profile: certificate.identity.profile,
    codexia_verified_main_sha: certificate.verifiedMainSha,
    codexia_deployed_ui_epoch: deployedUiEpoch,
    codexia_deployment_certificate: certificate,
    // The release the approved plan observed; the deployment program refuses to start unless the running API is exactly it.
    codexia_expected_prior_image: priorImage,
    ...(authCatalogSha256 && { codexia_expected_auth_catalog_sha256: authCatalogSha256 }),
    ...(approvedAuthSettings ? { codexia_expected_auth_settings: approvedAuthSettings } : {}),
    codexia_initial_install_approved: mode === 'activation' && flags.initialInstall === true,
    codexia_database_initialization_approved: mode === 'activation' && flags.databaseUse === true,
    codexia_database_adoption_approved: mode === 'adoption' && flags.databaseAdoption === true,
    // The pending migration steps are bound by digest to the reviewed Deployment plan.
    codexia_database_schema_change_approved: schemaPlan !== null && schemaPlan.steps > 0 && schemaChangeApproved === true,
    ...(schemaPlan === null
      ? {}
      : {
          codexia_expected_schema_change: {
            planDigest: schemaPlan.digest,
            from: schemaPlan.from,
            target: schemaPlan.target,
            steps: schemaPlan.steps,
            stepsDigest: schemaPlan.stepsDigest,
            destructive: schemaPlan.destructive,
          },
        }),
  };
  if (backupOmissionApproved) {
    assert.equal(mode, 'update', 'Only an ordinary update may omit backup');
    vars.codexia_backup_omission_approved = true;
  }
  if (apiEpochUpgradeApproved) {
    assert.equal(mode, 'update', 'Only an ordinary update takes an approved API epoch step');
    vars.codexia_api_epoch_upgrade_approved = true;
  }
  if (schemaPlan !== null) {
    assert.equal(typeof schemaPlan.destructive, 'boolean', 'The schema plan destructive classification is required');
    assert.ok(Number.isSafeInteger(schemaPlan.steps) && schemaPlan.steps >= 0, 'The schema plan step count is required');
    assert.ok(schemaPlan.steps === 0 || mode === 'update', 'Only an ordinary update applies an approved schema change');
    assert.ok(
      schemaPlan.steps === 0 || schemaChangeApproved === true,
      'A schema plan with steps needs the explicit database-schema-change approval',
    );
    assert.match(schemaPlan.digest ?? '', /^sha256:[a-f0-9]{64}$/u, 'The approved schema plan digest is required');
    assert.match(schemaPlan.stepsDigest ?? '', /^sha256:[a-f0-9]{64}$/u, 'The approved schema plan steps digest is required');
  }
  if (heldSchemaChange !== null) {
    // An interrupted approved change resumes only as the residual plan, to this or a corrected release, of the exact
    // journal that was observed and approved. A held API epoch step without SQL has no schema bounds.
    const sql = heldSchemaChange.from !== undefined;
    assert.ok(!sql || schemaPlan !== null, 'A held schema change resumes only with its re-planned residual change');
    assert.equal(heldSchemaChange.priorImage, priorImage, 'The held prior release must be the approved prior release');
    // A committed migration changes the live catalog fingerprint. The held journal authenticates the interrupted
    // operation; the newly approved plan is bound to the catalog observed now, including a corrected candidate.
    vars.codexia_expected_held_schema_change = {
      ...(sql && { from: heldSchemaChange.from, target: heldSchemaChange.target }),
      prior: heldSchemaChange.priorImage,
      ...(heldSchemaChange.backupOmitted === true ? { backupOmitted: true } : { backupRunId: heldSchemaChange.backupRunId }),
    };
  }
  const key = {
    activation: 'codexia_expected_first_activation',
    adoption: 'codexia_expected_adopt_activation',
    recovery: 'codexia_expected_recovery_activation',
  }[mode];
  if (key) {
    assert.ok(evidence && typeof evidence === 'object', 'The mode-specific admission evidence is required');
    vars[key] = evidence;
  } else assert.equal(mode, 'update', 'Only an update runs without activation evidence');
  return vars;
}
