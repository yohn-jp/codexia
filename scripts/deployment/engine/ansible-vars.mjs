import assert from 'node:assert/strict';
import { ownerSetupFrontendBindings } from '../bootstrap/admission.mjs';

/**
 * Ansible variables derived only from admitted evidence. No caller supplies a separate image, source, certificate,
 * stage list or activation evidence: every value below comes from the Admission result, the reviewed plan or the
 * mode-specific Preflight evidence, so an execution cannot diverge from what was approved.
 */

/** `site.yml` `codexia_stage=bootstrap` variables for the admitted R4 stages (same variables as the Actions path). */
export function bootstrapAnsibleVariables({ admission, image, host, plan, candidateFrontend, edge }) {
  assert.ok(Array.isArray(admission.stages), 'The bootstrap admission has no stages');
  assert.match(image ?? '', /^[^@\s]+@sha256:[a-f0-9]{64}$/u, 'The certified immutable Full image is required');
  const databaseApproved = Array.isArray(plan.requiredApprovals) && plan.requiredApprovals.includes('database-initialization');
  const overrides = {
    // Bootstrap is split into fixed target operations (secrets/base/Auth) and the remaining Ansible host/owner stages.
    // Keep these admitted flags with the concrete request so the phase runner can preserve their order and approval.
    codexia_secrets_approved: true,
    codexia_base_approved: true,
    codexia_auth_runtime_approved: true,
    codexia_managed_bootstrap_secrets: true,
    codexia_bootstrap_stages: admission.stages,
    codexia_bootstrap_host_id: host.hostId,
    codexia_bootstrap_secret_hashes: host.topology?.secretHashes ?? {},
    codexia_owner_setup_install_intent: admission.installIntent,
    codexia_owner_setup_approved: false,
    // The approved exact plan alone authorises database initialization (fresh) or Auth continuation (resume); the reviewed
    // immutable Full image is the certified one the Admission verified.
    codexia_database_initialization_approved: databaseApproved && !plan.observation.bootstrapResume,
    ...(plan.observation.bootstrapResume ? { codexia_auth_continuation_approved: databaseApproved } : {}),
    codexia_auth_bootstrap_image: image,
    // The connector needs the credential of the approved Cloudflare IaC, which needs the State database created by this run.
    codexia_connector_deferred: true,
    ...(admission.installIntent &&
    plan.observation.state.D === 'absent' &&
    (host.database.state === 'missing' || (host.database.state === 'absent' && host.topology?.storagePresent === true))
      ? {
          codexia_expected_absent_database: host.database.state === 'missing' ? host.database.clusterId : 'absent',
        }
      : {}),
    ...(plan.observation.bootstrapResume ? { codexia_expected_bootstrap_resume: plan.observation.bootstrapResume } : {}),
  };
  if (admission.installIntent || admission.route === 'R5') {
    Object.assign(overrides, ownerSetupFrontendBindings(candidateFrontend.identity, edge.origin));
  }
  return overrides;
}
