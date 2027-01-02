// Pure classification of specification, design model and requirements trace inputs.
import { isTraceTestSource } from './test-source-path.mjs';

export const ROOT_VERIFICATION_DOCUMENTS = Object.freeze([
  'docs/deployment/ANSIBLE-PUSH-DEPLOYMENT.sdoc',
  'docs/deployment/BACKUP.sdoc',
  'docs/deployment/IAC.sdoc',
  'docs/deployment/IOS-CLIENT.sdoc',
  'docs/deployment/PUSH-DEPLOYMENT.sdoc',
  'docs/deployment/PUSH-HOST-CI.sdoc',
  'docs/deployment/DEPLOYMENT-REFERENCE.sdoc',
]);
export function isNativeSpecification(file) {
  return /^docs\/.*\.(?:sdoc|sgra)$/u.test(file) || /^docs\/.*\/_assets\//u.test(file);
}
export function isDesignProjectionModel(file) {
  return /^docs\/(?:architecture\/diagrams\/[^/]+\.(?:mmd|json)|design\/screen-(?:catalog|journeys)\.json)$/u.test(file);
}
const rootVerificationDocuments = new Set(ROOT_VERIFICATION_DOCUMENTS);
// These native bootstrap sources select both root verification and the requirements trace.
export const BOOTSTRAP_TRACE_INPUTS = Object.freeze([
  'deploy/ansible/host-lock-held.py',
  'deploy/postgres/010-create-app-role.sh',
  'deploy/postgres/check-volume.mjs',
  'deploy/postgres/provision-state-database.sql',
  'deploy/postgres/recover-app-role.sql',
  'deploy/postgres/reset-absent-app-database.py',
  'deploy/postgres/state-backend-files.py',
  'deploy/postgres/verify-roles.sql',
  'deploy/product-contract.json',
  'deploy/tools/aqua.yaml',
  'deploy/tools/aqua-checksums.json',
  'deploy/tools/bootstrap-pin.json',
  'scripts/shared/aqua.mjs',
  'deploy/quadlet/codexia-db.container',
  'deploy/quadlet/codexia-postgres.volume',
  'deploy/quadlet/codexia.network',
  'deploy/quadlet/codexia-data.network',
  'deploy/quadlet/codexia-data.volume',
  'deploy/systemd/codexia-api-gate',
  'deploy/systemd/codexia-api-gate.service',
  'deploy/systemd/codexia-api.socket',
  'deploy/systemd/codexia-cloudflared.service',
  'scripts/deployment/engine/host-program.mjs',
  'scripts/deployment/engine/ports.mjs',
  'scripts/deployment/host/base-runtime.mjs',
  'scripts/deployment/host/backup-runtime.mjs',
  'scripts/deployment/host/backup-database.mjs',
  'scripts/deployment/engine/host-vars.mjs',
  'deploy/backup/database-login.sql',
  'deploy/backup/database-socket-policy.sql',
  'deploy/backup/database-state.sql',
  'deploy/backup/prepare-console-roles.sql',
  'deploy/backup/sealing-key-state.sql',
  'deploy/backup/verify-dispatch.sql',
  'scripts/deployment/host/configure.mjs',
  'scripts/deployment/host/auth-runtime.mjs',
  'scripts/deployment/host/secrets.mjs',
  'scripts/deployment/host/state-backend.mjs',
  'scripts/deployment/host/db-container.mjs',
  'scripts/deployment/host/main.mjs',
  'scripts/deployment/host/observe.mjs',
  'scripts/deployment/local/bootstrap.mjs',
  'scripts/deployment/local/environment.mjs',
  'scripts/deployment/local/operator.mjs',
  'scripts/deployment/local/operator-protocol.mjs',
  'scripts/deployment/local/operator-uninstall.mjs',
  'scripts/deployment/host/root-operation.mjs',
  'scripts/deployment/package/build-deb.mjs',
]);
export const REQUIREMENTS_TRACE_SURFACE_FILES = Object.freeze([
  ...BOOTSTRAP_TRACE_INPUTS,
  '.github/workflows/backend-deployment-handoff.yml',
  '.github/workflows/backend-release.yml',
  '.github/workflows/push-backup.yml',
  'deploy/ansible/lifecycle.mjs',
  'scripts/deployment/recovery/restore-drill.mjs',
  'deploy/backup/backup.sh',
  'deploy/backup/backup-extract-runtime.sh',
  'deploy/backup/follow-release.sh',
  'deploy/cloudflare/public-protocol-paths.json',
  'deploy/cloudflare/ui-routes.json',
  'packages/http-contract/openapi/codexia.openapi.yaml',
  'packages/http-contract/scripts/generate-fastify.mjs',
  'packages/api/src/generated/http-contract.json',
  'packages/api/src/http-contributions.ts',
  'packages/api/package.json',
  'modules/mcp/package.json',
  'modules/publishing/package.json',
  'packages/http-contract/test/fixtures/admitted-routes.json',
]);
const requirementsTraceSurfaces = new Set(REQUIREMENTS_TRACE_SURFACE_FILES);

// Publication modules that scripts/strictdoc/verify.mjs runs to check the rendered links.
const requirementsTracePublicationModules = new Set([
  'scripts/audit/pages-links.mjs',
  'scripts/audit/pages-origin.mjs',
  'scripts/audit/specifications.mjs',
  'scripts/strictdoc/output-links.mjs',
  'scripts/pages-ui/navigation.mjs',
  'scripts/shared/html-document.mjs',
]);

// HTTP contract generation inputs are added by the verification contract that consumes this.
export function isRequirementsTraceSource(file) {
  return (
    isNativeSpecification(file) ||
    isDesignProjectionModel(file) ||
    file === 'app/DESIGN.md' ||
    requirementsTraceSurfaces.has(file) ||
    requirementsTracePublicationModules.has(file) ||
    isTraceTestSource(file) ||
    (file.startsWith('ios/') && /\.swift$/u.test(file)) ||
    (/^app\/src\/.*\.[jt]sx?$/u.test(file) && !/\.test\./u.test(file))
  );
}

export function isNonExecutableDocumentation(file) {
  if (rootVerificationDocuments.has(file)) return false;
  return (
    file === 'AGENTS.md' ||
    file === 'CONTRIBUTING.md' ||
    file === 'LICENSE' ||
    isNativeSpecification(file) ||
    isDesignProjectionModel(file) ||
    /^docs\/.*\.md$/u.test(file) ||
    /^README(?:\.[a-z-]+)?\.md$/iu.test(file)
  );
}
