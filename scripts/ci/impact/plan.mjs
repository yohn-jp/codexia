#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { deploymentConfigIdentity } from '../../deployment/bootstrap/public-env.mjs';
import { actionsRepository } from '../../github/repository.mjs';
import { parsePostgresImage } from '../../shared/postgres-image.mjs';
import {
  isDesignProjectionModel,
  isNonExecutableDocumentation,
  isRequirementsTraceInput,
  ROOT_VERIFICATION_DOCUMENTS,
  taskGroup,
  taskUsesPostgresFixture,
  taskWorkflowJob,
} from '../evidence/task-inputs.mjs';
import {
  BROWSER_SHARDS,
  CONFORMANCE_TASKS,
  changedPaths,
  isFastifyGenerationInput,
  isOpenApiGenerationInput,
  PROFILES,
  TYPECHECK_TARGETS,
  VERIFICATION_GROUPS,
  VERIFICATION_TASKS,
  WORKSPACES,
} from './contract.mjs';
import { readDependencyImpact } from './dependency-impact.mjs';
import { createWorkspaceGraph, workspaceOwner } from './workspace-graph.mjs';

export const FULL_MODEL_OCI_PATHS = Object.freeze([
  'scripts/shared/python-env.sh',
  'scripts/shared/podman.sh',
  'scripts/shared/postgres-image.mjs',
  'deploy/quadlet/codexia-db.container',
  '.dockerignore',
  '.github/workflows/full-model-oci-acceptance.yml',
  'Dockerfile',
  'Dockerfile.backend',
  'app/**',
  'modules/**',
  'package.json',
  'packages/**',
  // Model OCI uses packaged runtime sources, not local unit/contract test fixtures.
  // Ordered negations must match the standalone main-push workflow exactly.
  '!app/**/test/**',
  '!app/**/tests/**',
  '!app/**/*.test.*',
  '!modules/**/test/**',
  '!modules/**/tests/**',
  '!modules/**/*.test.*',
  '!packages/**/test/**',
  '!packages/**/tests/**',
  '!packages/**/*.test.*',
  'app/src/**/test/**',
  'app/src/**/tests/**',
  'modules/**/src/**/test/**',
  'modules/**/src/**/tests/**',
  'packages/**/src/**/test/**',
  'packages/**/src/**/tests/**',
  // api and persistence-contracts package their entire compiled source trees, including tests/specs.
  'packages/api/src/**',
  'packages/persistence-contracts/src/**',
  'profiles/**',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'scripts/ci/impact/plan.mjs',
  'scripts/ci/execution/workspace.mjs',
  'scripts/ci/execution/parallel.mjs',
  'scripts/build/packaging/profile-build.mjs',
  'scripts/shared/read-regular-file.mjs',
  'scripts/build/packaging/profile-package.mjs',
  'scripts/verification/runtime/oci.sh',
  'scripts/verification/runtime/oci-http.mjs',
  'scripts/verification/runtime/better-auth-fixture.sh',
  'scripts/deployment/lifecycle/auth-oidc.mjs',
  'tests/integration/model-oci-lifecycle.acceptance.mjs',
  'tests/integration/model-oci-lifecycle-arguments.mjs',
  'tests/integration/model-oci-lifecycle-arguments.test.mjs',
  'tests/integration/model-oci-lifecycle.container.mjs',
  'tests/integration/model-oci-lifecycle.models.json',
  'tests/integration/model-postgres-fixture.mjs',
  '.github/workflows/verify.yml',
]);

// The API server's internal modules (admission helpers, handlers, lifecycle) are route sources like server.ts itself.
// The Better Auth runtime's internal modules own the plugin endpoints better-auth.ts composes.
const HTTP_CONTRACT_ROUTE_SOURCE_DIRECTORIES = ['packages/api/src/server/', 'packages/api/src/better-auth/'];
const HTTP_CONTRACT_ROUTE_SOURCE_PATHS = new Set([
  'packages/api/src/server.ts',
  'packages/api/src/generated/http-contract.json',
  'packages/api/src/http-contributions.ts',
  'packages/api/package.json',
  'packages/api/src/persistence-routes.ts',
  'packages/api/src/owner-setup.ts',
  'packages/api/src/better-auth.ts',
  'modules/mcp/src/http.ts',
  'modules/mcp/package.json',
  'modules/publishing/src/http.ts',
  'modules/publishing/package.json',
]);

function isHttpContractRouteSource(file) {
  return HTTP_CONTRACT_ROUTE_SOURCE_PATHS.has(file) || HTTP_CONTRACT_ROUTE_SOURCE_DIRECTORIES.some(directory => file.startsWith(directory));
}

/** @param {string} file */
export function matchesFullModelOciPath(file) {
  if (typeof file !== 'string') return false;
  let included = false;
  for (const expression of FULL_MODEL_OCI_PATHS) {
    const exclude = expression.startsWith('!');
    const pattern = exclude ? expression.slice(1) : expression;
    if (path.matchesGlob(file, pattern)) included = !exclude;
  }
  return included;
}

// Reviewed independent inputs: root unit owns script/route/Worker proof;
// dedicated Ansible, audit and static-delivery workflows own
// their corresponding executable integration proofs. New paths fail closed.
export const OPERATIONAL_ROOT_PATHS = Object.freeze([
  '.github/workflows/ansible-base-secrets.yml',
  '.github/workflows/ansible-host.yml',
  '.github/workflows/backend-deployment-handoff.yml',
  '.github/workflows/deployment-config.yml',
  '.github/workflows/apt-publish.yml',
  '.github/workflows/bootstrap-package-release.yml',
  '.github/workflows/bootstrap-release.yml',
  'scripts/release/bootstrap/assemble-release.mjs',
  'scripts/release/bootstrap/resolve-certificate.mjs',
  'scripts/release/bootstrap/resolve-sources.mjs',
  'scripts/release/components/policy.test.mjs',
  '.github/workflows/push-backup.yml',
  '.github/workflows/push-host.yml',
  '.github/workflows/repository-audit.yml',
  'deploy/ansible/codexia-api-gate',
  'deploy/ansible/codexia-api-gate.sudoers.j2',
  'deploy/ansible/prepare-api-gate.yml',
  'deploy/ansible/verify-api-connector.yml',
  'deploy/ansible/connector.yml',
  'deploy/systemd/codexia-cloudflared.service',
  'deploy/ansible/base-runtime.yml',
  'deploy/ansible/base-secrets.yml',
  'deploy/ansible/backup-release.yml',
  'deploy/ansible/backup-runtime.yml',
  'deploy/ansible/check_postgres_volume.py',
  'deploy/ansible/ci-mitogen-playbook.sh',
  'deploy/ansible/deploy.yml',
  'deploy/ansible/preflight-writer-observe.sh',
  'deploy/ansible/test-preflight-writer-observe.sh',
  'deploy/ansible/deploy-prepare.yml',
  'deploy/ansible/deploy-transaction.yml',
  'deploy/ansible/host-contract.py',
  'deploy/ansible/host-validate.yml',
  'deploy/ansible/host.yml',
  'deploy/ansible/inspect.yml',
  'deploy/ansible/inventory.example.yml',
  'deploy/ansible/lifecycle.mjs',
  'scripts/ci/ansible/strategy_env.py',
  'deploy/ansible/requirements.txt',
  'deploy/ansible/restore-drill.yml',
  'deploy/ansible/site.yml',
  'deploy/ansible/test-base-runtime-integration.sh',
  'deploy/ansible/test-publication-gate-fixture.sh',
  'deploy/ansible/test-base-secrets-integration.sh',
  'deploy/ansible/test-base-secrets.sh',
  'deploy/ansible/test-host-integration.sh',
  'deploy/ansible/test-host-validation.sh',
  'deploy/ansible/test-inspect.sh',
  'scripts/deployment/lifecycle/fixture.mjs',
  'scripts/deployment/lifecycle/fixture-app.mjs',
  'scripts/deployment/lifecycle/fixture-auth.mjs',
  'scripts/deployment/lifecycle/fixture-backup.mjs',
  'scripts/deployment/lifecycle/fixture-host.mjs',
  'scripts/deployment/lifecycle/fixture-management.mjs',
  'scripts/deployment/lifecycle/fixture-process.mjs',
  'scripts/deployment/lifecycle/fixture-report.mjs',
  'scripts/deployment/lifecycle/management-ready.py',
  'scripts/deployment/lifecycle/verify-publication-gate.py',
  'deploy/ansible/test-push-host.sh',
  'deploy/ansible/test_host_contract.py',
  'deploy/ansible/test_postgres_volume_layout.py',
  'deploy/ansible/verify-base-db-container.yml',
  'deploy/systemd/codexia-api-gate.service',
  'deploy/systemd/codexia-api.socket',
  'deploy/backup/backup.sh',
  'deploy/cloudflare/identity-probes.json',
  'deploy/cloudflare/public-protocol-paths.json',
  'docs/deployment/ACCESS-POLICY-MIGRATION.sdoc',
  'deploy/cloudflare/ui-routes.json',
  'deploy/postgres/010-create-app-role.sh',
  'deploy/quadlet/codexia-api.container',
  'deploy/quadlet/codexia-data.network',
  'deploy/quadlet/codexia-data.volume',
  'deploy/quadlet/codexia-db.container',
  'deploy/quadlet/codexia-postgres.volume',
  'deploy/quadlet/codexia.network',
  ...ROOT_VERIFICATION_DOCUMENTS,
  'edge/frontend/pnpm-lock.yaml',
  'edge/frontend/package.json',
  'edge/frontend/static/_headers',
  'edge/frontend/static/_redirects',
  'edge/frontend/test/static-smoke.mjs',
  'edge/frontend/test/worker.test.ts',
  'edge/frontend/tsconfig.json',
  'edge/frontend/wrangler.jsonc',
  'scripts/architecture/package.json',
  'scripts/architecture/pnpm-lock.yaml',
  'scripts/audit/export.mjs',
  'scripts/audit/export.test.mjs',
  'scripts/audit/portal.mjs',
  // Reviewed root-only CI contract tests; orchestration implementations still fail closed.
  'scripts/ci/browser/coverage-reporter.test.mjs',
  'scripts/ci/browser/shards.test.mjs',
  'scripts/ci/certification/reuse-merged-pr.test.mjs',
  'scripts/ci/evidence/artifact-selection.test.mjs',
  'scripts/ci/evidence/coverage-inputs.test.mjs',
  'scripts/ci/evidence/download-artifacts.test.mjs',
  'scripts/ci/evidence/input-proof.test.mjs',
  'scripts/ci/evidence/profile-artifact.test.mjs',
  'scripts/ci/evidence/proof-reuse.test.mjs',
  'scripts/ci/evidence/task-inputs.test.mjs',
  'scripts/ci/evidence/validation.test.mjs',
  'scripts/ci/execution/parallel.test.mjs',
  'scripts/ci/execution/typecheck-tests.test.mjs',
  'scripts/ci/execution/workspace.test.mjs',
  'scripts/ci/impact/contract.test.mjs',
  'scripts/ci/impact/dependency-impact.test.mjs',
  'scripts/ci/impact/design-admission.test.mjs',
  'scripts/ci/impact/evidence-checkout.test.mjs',
  'scripts/ci/impact/plan.test.mjs',
  'scripts/ci/impact/security-scan-scope.test.mjs',
  'scripts/ci/impact/security-admission.test.mjs',
  'scripts/pages-api/pack.mjs',
  'scripts/pages-api/pack.test.mjs',
  'scripts/pages-api/pnpm-lock.yaml',
  'scripts/pages-api/package.json',
  'scripts/pages-api/reference-entry.js',
  'scripts/verification/artifacts/pages-smoke.mjs',
  'scripts/verification/artifacts/pages-live-requirements.mjs',
  'scripts/verification/artifacts/pages-live-requirements.test.mjs',
  'scripts/pages-ui/navigation.mjs',
  'scripts/audit/repomix.config.json',
  '.github/workflows/production-preflight.yml',
  'deploy/ansible/preflight-observe.py',
  'deploy/ansible/reset-absent-app-database.py',
  'deploy/ansible/preflight-observe.yml',
  'deploy/ansible/test_preflight_observe.py',
  'deploy/ansible/prepare-api-gate.yml',
  'deploy/ansible/verify-api-connector.yml',
  'deploy/ansible/connector.yml',
  'deploy/systemd/codexia-cloudflared.service',
  'deploy/ansible/prepare-deploy-ssh.sh',
  'scripts/deployment/preflight/observe.mjs',
  'scripts/deployment/preflight/run.mjs',
  'scripts/deployment/preflight/observe.test.mjs',
  'scripts/release/frontend/initial-publication.mjs',
  'scripts/release/frontend/initial-publication.test.mjs',
  'scripts/verification/infrastructure/identity-probe-client.mjs',
  'scripts/verification/artifacts/frontend.mjs',
  'scripts/verification/artifacts/frontend-artifact-name.mjs',
  'scripts/deployment/preflight/evidence-digest.mjs',
  'scripts/deployment/preflight/preservation.mjs',
  'scripts/deployment/preflight/plan.mjs',
  'scripts/deployment/preflight/plan.test.mjs',
  'scripts/deployment/ssh/cloudflared-proxy.sh',
  'scripts/deployment/ssh/install-cloudflared.sh',
  'scripts/deployment/bootstrap/activate-backend.mjs',
  'scripts/deployment/engine/backend-admission.mjs',
  'scripts/deployment/engine/host-observation.mjs',
  'scripts/deployment/bootstrap/activate-backend.test.mjs',
  'scripts/deployment/handoff/backend-contract.test.mjs',
  'scripts/deployment/admission/create-certificates.mjs',
  'scripts/deployment/admission/validate.mjs',
  'scripts/deployment/engine/target.mjs',
  'scripts/deployment/admission/validate.test.mjs',
  'scripts/deployment/recovery/backup.test.mjs',
  'scripts/deployment/admission/certificate.mjs',
  'scripts/deployment/admission/contract.test.mjs',
  'scripts/deployment/recovery/recovery.test.mjs',
  'scripts/deployment/lifecycle/host.test.mjs',
  'scripts/deployment/handoff/verify-push.mjs',
  'scripts/deployment/handoff/verify-push.test.mjs',
  'scripts/verification/infrastructure/deployment-config.mjs',
  'scripts/verification/infrastructure/public-oauth-edge.mjs',
  'scripts/verification/infrastructure/public-oauth-edge.test.mjs',
  'scripts/release/frontend/verify-compatibility.mjs',
  'scripts/release/frontend/verify-compatibility.test.mjs',
  'scripts/ios/verify-linux-swift.sh',
  'scripts/ios/swift-linux-toolchain.json',
]);

// Positive patterns only trigger the job conservatively. Biome itself resolves
// exclusions (including directory and VCS ignores) for the actual check.
const BIOME_CANDIDATE_GLOBS = JSON.parse(readFileSync(new URL('../../../biome.json', import.meta.url), 'utf8')).files.includes.filter(
  pattern => !pattern.startsWith('!'),
);
function isBiomeInput(file) {
  return (
    file === 'biome.json' ||
    file.startsWith('scripts/ci/biome/plugins/') ||
    BIOME_CANDIDATE_GLOBS.some(pattern => path.matchesGlob(file, pattern))
  );
}
// Reviewed Native inputs keep Apple acceptance in the dedicated workflows.
// SwiftPM inputs also select the Linux task below. Unknown inputs fail closed.
export const NATIVE_IOS_WORKFLOW_INPUTS = Object.freeze(['.github/workflows/ios-api.yml', '.github/workflows/ios-editor.yml']);
const NATIVE_IOS_ROOTS = Object.freeze(['ios/CodexiaTransport/', 'ios/CodexiaApp/', 'ios/CodexiaEditor/']);
const NATIVE_IOS_GENERATOR_INPUTS = new Set([
  'ios/CodexiaTransport/check-operation-manifest.py',
  'ios/CodexiaTransport/generate.sh',
  'ios/CodexiaTransport/normalize-openapi.py',
  'ios/CodexiaTransport/openapi-generator-config.yaml',
]);
export function isNativeIosOwnedInput(file) {
  if (NATIVE_IOS_WORKFLOW_INPUTS.includes(file) || file === '.github/actions/generate-swift-api/action.yml') return true;
  if (!NATIVE_IOS_ROOTS.some(root => file.startsWith(root))) return false;
  return (
    /\.(?:swift|entitlements|pbxproj|xcscheme|plist|xcconfig)$/u.test(file) ||
    /\/(?:Package\.swift|Package\.resolved|\.gitignore)$/u.test(file) ||
    NATIVE_IOS_GENERATOR_INPUTS.has(file)
  );
}

const SWIFT_LINUX_INPUTS = new Set([
  '.github/workflows/verify.yml',
  'scripts/ci/certification/certify.mjs',
  'scripts/ci/certification/reuse-merged-pr.mjs',
  'scripts/ci/evidence/package.json',
  'scripts/ci/evidence/task-inputs.mjs',
  'scripts/ci/evidence/validation.mjs',
  'scripts/ci/execution/group.mjs',
  'scripts/ci/execution/parallel.mjs',
  'scripts/ci/impact/contract.mjs',
  'scripts/ci/impact/evidence-checkout.mjs',
  'scripts/ci/impact/plan.mjs',
  'scripts/ios/verify-linux-swift.sh',
  'scripts/ios/swift-linux-toolchain.json',
  'scripts/shared/python-env.sh',
  'packages/http-contract/tspconfig.yaml',
  ...NATIVE_IOS_GENERATOR_INPUTS,
]);

function isSwiftLinuxInput(file) {
  return (
    SWIFT_LINUX_INPUTS.has(file) ||
    isOpenApiGenerationInput(file) ||
    /^ios\/(?:CodexiaEditor|CodexiaTransport)\/(?:Sources\/|Tests\/|Package\.(?:swift|resolved)$)/u.test(file) ||
    file.startsWith('packages/http-contract/openapi/')
  );
}

function isChangedPath(file) {
  return typeof file === 'string' && Boolean(file) && !file.startsWith('/') && !file.split('/').includes('..') && !file.includes('\\');
}

// Shared author fixtures are consumed by browser acceptance and root preview/performance scripts.
// Only reviewed paths may narrow the conservative unknown-input fallback.
const AUTHOR_BROWSER_FIXTURE_INPUTS = new Set([
  'tests/e2e/author-oauth-fixture.ts',
  'tests/e2e/author-oauth-server.ts',
  'tests/e2e/prepared-author-session.ts',
]);
const operationalRootPaths = new Set(OPERATIONAL_ROOT_PATHS);
export const OPERATIONAL_ROOT_PREFIXES = Object.freeze(['scripts/ci/dashboard/', 'scripts/pages-ui/', 'scripts/audit/']);
const DB_CONTRACT_SOURCE_PATHS = new Set([
  'docs/architecture/POSTGRES-CONTRACT-VERIFICATION.sdoc',
  'docs/architecture/DATABASE-DETAIL-CONTRACT.sdoc',
  'docs/architecture/DATA-MODEL.sdoc',
  'docs/requirements/REQUIREMENT-REGISTER.sdoc',
  'docs/verification/SPECIFICATION-TOOLING-ACCEPTANCE.sdoc',
  'deploy/ansible/verify-postgres-roles.sql',
  'packages/api/src/auth-schema.ts',
  'packages/api/src/migrate-auth.ts',
  'packages/persistence-postgres/src/schema.ts',
  'packages/persistence-postgres/src/schema-source.ts',
  'packages/persistence-postgres/scripts/install-pgschema.mjs',
]);

let workspaceContext;
function currentWorkspaceContext() {
  if (!workspaceContext) {
    const manifests = new Map(
      WORKSPACES.map(workspace => [
        workspace.id,
        JSON.parse(readFileSync(new URL(`../../../${workspace.path}/package.json`, import.meta.url), 'utf8')),
      ]),
    );
    workspaceContext = {
      graph: createWorkspaceGraph(manifests),
      idByName: new Map([...manifests].map(([id, manifest]) => [manifest.name, id])),
    };
  }
  return workspaceContext;
}
function currentWorkspaceGraph() {
  return currentWorkspaceContext().graph;
}

/** Workspaces packaged by a build profile, from the profile manifest and the workspace dependency graph. */
export function profileWorkspaces(profile) {
  const { graph, idByName } = currentWorkspaceContext();
  const manifest = JSON.parse(readFileSync(new URL(`../../../profiles/${profile}/package.json`, import.meta.url), 'utf8'));
  const roots = Object.keys(manifest.dependencies ?? {}).map(name => {
    const id = idByName.get(name);
    if (id === undefined) throw new Error(`Unknown profile workspace: ${name}`);
    return id;
  });
  return new Set(graph.closure(roots));
}

// Generated HTTP artifacts depend on the contract workspace's own toolchain, so every consumer of its output is selected.
const HTTP_CONTRACT_OWN_TASKS = ['unit-http-contract', 'typecheck-http-contract', 'test-types-packages'];
const HTTP_FASTIFY_CONSUMER_TASKS = [
  'unit-api',
  'typecheck-core-api',
  'http-conformance',
  'build-core',
  'build-full',
  'audit-core',
  'oci-core',
  'oci-full',
];
const HTTP_OPENAPI_CONSUMER_TASKS = ['unit-app', 'unit-root', 'typecheck-app', 'test-types-app-e2e', 'safety'];

const DEPENDENCY_IMPACT_KINDS = new Set(['runtime', 'development']);
function isDependencyImpactClaim(claim, files) {
  const workspaceIds = new Set(WORKSPACES.map(({ id }) => id));
  const inputs = new Set([
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    ...WORKSPACES.map(({ path: workspacePath }) => `${workspacePath}/package.json`),
  ]);
  const sorted = values => values.every((value, index) => index === 0 || values[index - 1] < value);
  return (
    claim !== null &&
    typeof claim === 'object' &&
    Array.isArray(claim.explained) &&
    claim.explained.length > 0 &&
    sorted(claim.explained) &&
    claim.explained.every(file => inputs.has(file) && files.includes(file)) &&
    claim.workspaces !== null &&
    typeof claim.workspaces === 'object' &&
    sorted(Object.keys(claim.workspaces)) &&
    Object.entries(claim.workspaces).every(([id, kind]) => workspaceIds.has(id) && DEPENDENCY_IMPACT_KINDS.has(kind))
  );
}

export function createVerificationPlan({
  files,
  event,
  sha,
  base = null,
  configurationIdentity,
  swiftWorkflowUnchanged,
  dependencyImpact,
}) {
  if (
    dependencyImpact !== undefined &&
    (event !== 'pull_request' || !Array.isArray(files) || !isDependencyImpactClaim(dependencyImpact, files))
  ) {
    throw new Error('Invalid dependency impact claim');
  }
  const dependencyInputs = new Set(dependencyImpact?.explained);
  if (
    swiftWorkflowUnchanged !== undefined &&
    (swiftWorkflowUnchanged !== true ||
      !['pull_request', 'push', 'merge_group'].includes(event) ||
      !Array.isArray(files) ||
      !files.includes('.github/workflows/verify.yml') ||
      !/^[a-f0-9]{40}$/u.test(base ?? ''))
  ) {
    throw new Error('Invalid Swift workflow equivalence claim');
  }
  if (
    configurationIdentity !== undefined &&
    (!['workflow_dispatch', 'push'].includes(event) || !/^[a-f0-9]{64}$/u.test(configurationIdentity))
  ) {
    throw new Error('Repository configuration recertification is restricted to verified manual main runs');
  }
  if (!/^[a-f0-9]{40}$/.test(sha ?? '') || (base !== null && !/^[a-f0-9]{40}$/.test(base)))
    throw new Error('Invalid verification source identity');
  // A Merge Queue candidate plans all obligations and is bound to its exact group base.
  if (event === 'merge_group' && (base === null || base === sha)) throw new Error('Merge group verification requires an exact base');
  const selected = new Set(['coverage']);
  let full = event !== 'pull_request' || !Array.isArray(files);
  // An unavailable/invalid PR diff cannot prove that the real-model acceptance is irrelevant.
  let fullModelOci =
    event === 'pull_request' &&
    (!Array.isArray(files) || files.some(file => !isChangedPath(file) || (!dependencyInputs.has(file) && matchesFullModelOciPath(file))));
  const swiftLinux =
    !Array.isArray(files) ||
    // The OpenAPI/Swift generator inputs include the contract workspace's resolved toolchain.
    dependencyImpact?.workspaces['http-contract'] !== undefined ||
    files.some(
      file =>
        !isChangedPath(file) ||
        (!dependencyInputs.has(file) && isSwiftLinuxInput(file) && !(swiftWorkflowUnchanged && file === '.github/workflows/verify.yml')),
    );
  const add = (...tasks) => {
    for (const task of tasks) selected.add(task);
  };
  const browser = profiles => {
    for (const profile of profiles) {
      for (const { id } of BROWSER_SHARDS) add(`browser-${profile}-${id}`);
    }
  };
  const typecheckInputs = new Set();
  const runtimeInputs = new Set();
  for (const file of files ?? []) {
    if (!isChangedPath(file)) {
      full = true;
      break;
    }
    // Dependency inputs proven to change only the resolved closure of specific workspaces are selected below.
    if (dependencyInputs.has(file)) {
      if (isBiomeInput(file)) add('biome-ci');
      continue;
    }
    const workspace = workspaceOwner(file);
    const testOnly = /\.(?:test|spec)\.tsx?$/u.test(file);
    if (workspace && !testOnly) typecheckInputs.add(workspace.id);
    // Fail closed on changed JS/TS sources.
    if (isBiomeInput(file)) add('biome-ci');
    // The official product site has its own static-only CI and no application inputs.
    if (file === '.github/workflows/product-site.yml' || file.startsWith('edge/product-site/')) continue;
    if (isRequirementsTraceInput(file) || isHttpContractRouteSource(file)) add('requirements-trace');
    const conformanceTask = Object.entries(CONFORMANCE_TASKS).find(([, entry]) => file.startsWith(`${path.dirname(entry)}/`));
    if (conformanceTask) {
      add(conformanceTask[0]);
      continue;
    }
    if (file === 'docs/verification/SPECIFICATION-TOOLING-ACCEPTANCE.sdoc') add(...Object.keys(CONFORMANCE_TASKS));
    if (
      file === 'docs/architecture/HTTP-PLATFORM-MIGRATION.sdoc' ||
      isHttpContractRouteSource(file) ||
      file.startsWith('packages/http-contract/')
    )
      add('http-conformance');
    if (file === 'docs/architecture/MCP-V2-MIGRATION.sdoc' || file.startsWith('modules/mcp/')) add('mcp-conformance');
    if (isDesignProjectionModel(file)) add('unit-root');
    if (/^packages\/persistence-postgres\/tests\/db-contract\//u.test(file) || file.startsWith('scripts/postgres-contract/')) {
      add('db-contract', 'unit-persistence-postgres', 'typecheck-foundations');
      continue;
    }
    if (DB_CONTRACT_SOURCE_PATHS.has(file) || file.startsWith('packages/persistence-postgres/schema/')) add('db-contract');
    if (file === 'deploy/backup/backup.sh') add('db-contract');
    if (file === 'deploy/quadlet/codexia-db.container') {
      add('oci-core', 'oci-full', ...VERIFICATION_TASKS.filter(taskUsesPostgresFixture));
    }
    if (file.startsWith('scripts/strictdoc/')) {
      add('requirements-trace');
      continue;
    }
    if (
      file.startsWith('docs/architecture/') ||
      file.startsWith('docs/deployment/') ||
      file.startsWith('docs/security/') ||
      file === 'docs/verification/ARCHITECTURE-ATLAS.sdoc' ||
      file.startsWith('scripts/architecture/') ||
      file === 'scripts/architecture-diagrams/pack.mjs' ||
      file === 'scripts/architecture-diagrams/pack.test.mjs'
    )
      add('architecture-g5');
    if (
      operationalRootPaths.has(file) ||
      OPERATIONAL_ROOT_PREFIXES.some(prefix => file.startsWith(prefix) && file.length > prefix.length)
    ) {
      add('unit-root');
      continue;
    }
    if (
      file.startsWith('packages/http-contract/src/') ||
      file.startsWith('packages/http-contract/test/') ||
      file.startsWith('packages/http-contract/scripts/') ||
      file.startsWith('packages/http-contract/openapi/') ||
      file.startsWith('packages/http-contract/baselines/') ||
      file === 'packages/http-contract/tspconfig.yaml' ||
      file === 'packages/http-contract/redocly.yaml' ||
      file === 'packages/http-contract/.redocly.lint-ignore.yaml'
    ) {
      add(...HTTP_CONTRACT_OWN_TASKS);
      // The emitted Fastify routes are packaged in both images. Web builds consume
      // Orval's operations through the app and root deployment route assertions.
      if (isFastifyGenerationInput(file)) add(...HTTP_FASTIFY_CONSUMER_TASKS);
      if (isOpenApiGenerationInput(file) || file.startsWith('packages/http-contract/openapi/')) {
        add(...HTTP_OPENAPI_CONSUMER_TASKS);
        browser(PROFILES);
      }
      continue;
    }
    if (isHttpContractRouteSource(file)) add('unit-http-contract');
    // The canonical deployment route assertion reads the API transport and Orval manifest.
    if (file === 'app/src/api-transport.ts' || file === 'app/src/generated/http/client.operations.ts') add('unit-root');
    if (file === 'packages/api/test/passkey-bootstrap.acceptance.test.ts' || file === 'packages/api/scripts/run-passkey-acceptance.mjs') {
      add('unit-api', 'typecheck-core-api', 'test-types-packages', 'build-core', 'browser-core-passkey-bootstrap');
      continue;
    }
    if (event === 'pull_request' && isNativeIosOwnedInput(file)) {
      // Apple SDK and simulator proof is owned by the manual iOS workflows.
      // Root contract tests and canonical coverage still certify PR admission.
      add('unit-root');
      continue;
    }
    if (isNonExecutableDocumentation(file)) continue;
    if (AUTHOR_BROWSER_FIXTURE_INPUTS.has(file)) {
      add('unit-root', 'test-types-app-e2e');
      browser(PROFILES);
      continue;
    }
    // These packages' build configs exclude the top-level unit tests run by their owning package.
    // Keep broader verification for packaged sources, shared configuration and unknown fixtures.
    if (
      workspace &&
      ['contracts', 'module-runtime', 'persistence-postgres'].includes(workspace.id) &&
      /^src\/[^/]+\.test\.ts$/u.test(file.slice(workspace.path.length + 1))
    ) {
      add(`unit-${workspace.id}`, 'test-types-packages');
      continue;
    }
    // Workspace manifests/configuration, shared contracts and unknown files are global inputs.
    const owner = workspace && file.startsWith(`${workspace.path}/src/`) ? workspace : undefined;
    if (!owner || ['contracts', 'persistence-contracts', 'persistence-postgres', 'module-runtime', 'core', 'api'].includes(owner.id)) {
      const spec = BROWSER_SHARDS.find(item => file === `tests/e2e/${item.file}`);
      if (spec) {
        add('test-types-app-e2e');
        for (const profile of PROFILES) {
          add(`build-${profile}`, `browser-${profile}-${spec.id}`);
        }
        continue;
      }
      // The declared workspace root test/ and tests/ directories are outside
      // the runtime package source tree. Unknown owners remain fail-closed.
      const knownWorkspaceFixture = WORKSPACES.some(
        item => file.startsWith(`${item.path}/test/`) || file.startsWith(`${item.path}/tests/`),
      );
      // The Swift native client is built by its independent iOS lifecycle, not model OCI.
      if (!owner && !knownWorkspaceFixture && event === 'pull_request') fullModelOci = true;
      full = true;
      continue;
    }
    add(
      `unit-${owner.id}`,
      `typecheck-${TYPECHECK_TARGETS.find(item => item.workspaces.includes(owner.id)).id}`,
      owner.id === 'app' ? 'test-types-app-e2e' : 'test-types-modules',
    );
    if (testOnly) continue;
    runtimeInputs.add(owner.id);
    if (owner.id === 'app') {
      add('build-core', 'audit-core', 'build-full', 'safety');
      browser(PROFILES);
    } else if (/\/browser(?:\/|\.|$)/u.test(file)) {
      add('build-full');
      browser(['full']);
    } else {
      // Server modules can participate in runtime composition and other module capabilities.
      full = true;
    }
  }
  if (!full && typecheckInputs.size) {
    try {
      const graph = currentWorkspaceGraph();
      add(...graph.affectedTypechecks(typecheckInputs));
      const consumers = VERIFICATION_TASKS.filter(
        task => (task.startsWith('unit-') && task !== 'unit-root') || task.startsWith('test-types-'),
      );
      if (runtimeInputs.size) add(...graph.affectedTasks(runtimeInputs, consumers));
    } catch {
      full = true;
    }
  }
  if (!full && dependencyImpact) {
    try {
      const { graph } = currentWorkspaceContext();
      const changed = new Set(Object.keys(dependencyImpact.workspaces));
      // Task closures already contain transitive workspace consumers; implicit inputs keep their own rules below.
      add(...graph.affectedTasks(changed, VERIFICATION_TASKS));
      const runtime = new Set(Object.entries(dependencyImpact.workspaces).flatMap(([id, kind]) => (kind === 'runtime' ? [id] : [])));
      for (const id of changed) {
        const manifestPath = `${WORKSPACES.find(item => item.id === id).path}/package.json`;
        if (isHttpContractRouteSource(manifestPath)) add('requirements-trace', 'http-conformance', 'unit-http-contract');
        if (id === 'mcp') add('mcp-conformance');
      }
      if (changed.has('http-contract')) {
        add(...HTTP_CONTRACT_OWN_TASKS, ...HTTP_FASTIFY_CONSUMER_TASKS, ...HTTP_OPENAPI_CONSUMER_TASKS);
        browser(PROFILES);
        fullModelOci ||= event === 'pull_request';
      }
      if (changed.has('app')) {
        add('build-core', 'audit-core', 'build-full', 'safety');
        browser(PROFILES);
      }
      if (runtime.has('app')) fullModelOci = true;
      for (const profile of PROFILES) {
        const packaged = profileWorkspaces(profile);
        if (![...runtime].some(id => packaged.has(id))) continue;
        add(`build-${profile}`, `oci-${profile}`, ...(profile === 'core' ? ['audit-core'] : []));
        browser([profile]);
        fullModelOci = true;
      }
    } catch {
      full = true;
    }
  }
  // A selected browser suite always consumes the same-profile build result.
  for (const profile of PROFILES) if ([...selected].some(task => task.startsWith(`browser-${profile}-`))) add(`build-${profile}`);
  const tasks = VERIFICATION_TASKS.filter(task => (task === 'swift-linux' ? swiftLinux : full || selected.has(task)));
  return {
    version: 3,
    sha,
    base,
    event,
    ...(configurationIdentity === undefined ? {} : { configurationIdentity }),
    ...(swiftWorkflowUnchanged === true ? { swiftWorkflowUnchanged } : {}),
    ...(dependencyImpact === undefined ? {} : { dependencyImpact }),
    mode: full ? 'full' : 'affected',
    files: files ?? null,
    full_model_oci: fullModelOci,
    tasks,
    groups: Object.keys(VERIFICATION_GROUPS).filter(group => VERIFICATION_GROUPS[group].some(task => tasks.includes(task))),
    excluded: VERIFICATION_TASKS.filter(task => !tasks.includes(task)).map(task => ({
      task,
      reason: 'Outside the affected source/profile boundaries',
    })),
  };
}

export function validateVerificationPlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('Verification plan is invalid');
  const { coverageReuse, mergedTaskReuse, ...canonical } = plan;
  if (JSON.stringify(canonical) !== JSON.stringify(createVerificationPlan(canonical)))
    throw new Error('Verification plan does not match canonical impact rules');
  if (coverageReuse !== undefined) assertCoverageReuse(plan, coverageReuse);
  if (mergedTaskReuse !== undefined) assertMergedTaskReusePlan(plan, mergedTaskReuse);
  return plan;
}

const INPUT_PROOF_DIMENSIONS = ['source', 'tests', 'dependencies', 'environment', 'toolchain', 'recipe', 'producers'];
// Reuse is an execution optimization, not a reduction of the main obligation set.
function assertMergedTaskReusePlan(plan, reuse) {
  if (
    plan.event !== 'push' ||
    plan.mode !== 'full' ||
    !reuse ||
    !Array.isArray(reuse.proofs) ||
    reuse.proofs.length === 0 ||
    reuse.receipt?.sourceSha !== plan.sha ||
    reuse.receipt.baseSha !== plan.base ||
    reuse.receipt.mode !== 'affected'
  )
    throw new Error('Invalid merged task reuse boundary');
  const receipt = reuse.receipt;
  if (
    ![receipt.headSha, receipt.tree].every(value => /^[a-f0-9]{40}$/u.test(value ?? '')) ||
    !/^[a-f0-9]{64}$/u.test(receipt.planDigest ?? '') ||
    ![receipt.runId, receipt.attempt].every(value => Number.isSafeInteger(value) && value > 0)
  ) {
    throw new Error('Invalid merged task reuse identity');
  }
  const seen = new Set();
  for (const proof of reuse.proofs) {
    if (
      !proof ||
      !plan.tasks.includes(proof.task) ||
      seen.has(proof.task) ||
      !(proof.task.startsWith('typecheck-') || proof.task === 'test-types-modules') ||
      proof.format !== 'codexia-ci-task-input-proof/v2' ||
      proof.mode !== 'task-execution' ||
      proof.status !== 'passed' ||
      proof.reusedFrom !== undefined ||
      proof.sourceSha !== receipt.headSha ||
      proof.planDigest !== receipt.planDigest ||
      proof.workflowRunId !== receipt.runId ||
      proof.workflowAttempt !== receipt.attempt ||
      proof.workflowJob !== taskWorkflowJob(proof.task) ||
      !proof.runtime ||
      !proof.inputClosure ||
      JSON.stringify(Object.keys(proof.inputClosure).sort()) !== JSON.stringify([...INPUT_PROOF_DIMENSIONS].sort()) ||
      Object.values(proof.inputClosure).some(value => !/^[a-f0-9]{64}$/u.test(value))
    ) {
      throw new Error('Invalid merged task reuse proof');
    }
    seen.add(proof.task);
  }
}

function assertCoverageReuse(plan, receipt) {
  const fields = [
    'task',
    'sourceSha',
    'proofSourceSha',
    'planDigest',
    'workflowRunId',
    'workflowAttempt',
    'workflowId',
    'repositoryId',
    'jobId',
    'workflowJob',
    'artifactId',
    'artifactName',
    'artifactDigest',
    'inputClosure',
    'runtime',
    'certification',
  ];
  if (
    !receipt ||
    typeof receipt !== 'object' ||
    Array.isArray(receipt) ||
    JSON.stringify(Object.keys(receipt).sort()) !== JSON.stringify(fields.sort())
  ) {
    throw new Error('Invalid coverage reuse receipt schema');
  }
  if (plan.event !== 'pull_request' || !plan.tasks.includes('coverage'))
    throw new Error('Coverage proof reuse is only valid for a selected PR coverage task');
  const assertReceipt = (proof, task, { taskExecution = false } = {}) => {
    if (!proof || typeof proof !== 'object' || Array.isArray(proof) || proof.task !== task || proof.sourceSha !== plan.base) {
      throw new Error(`Invalid exact-base ${task} proof identity`);
    }
    if (!/^[a-f0-9]{40}$/u.test(proof.sourceSha ?? '') || !/^[a-f0-9]{40}$/u.test(proof.proofSourceSha ?? ''))
      throw new Error('Invalid task proof source');
    if (!/^[a-f0-9]{64}$/u.test(proof.planDigest ?? '')) throw new Error('Invalid task proof plan digest');
    for (const key of ['workflowRunId', 'workflowAttempt', 'workflowId', 'repositoryId', 'jobId', 'artifactId']) {
      if (!Number.isSafeInteger(proof[key]) || proof[key] < 1) throw new Error(`Invalid task proof ${key}`);
    }
    const group = taskExecution ? taskGroup(task) : 'types-tests';
    const workflowJob = taskExecution ? taskWorkflowJob(task) : 'types';
    if (proof.workflowJob !== workflowJob || proof.artifactName !== `ci-evidence-${group}`)
      throw new Error('Invalid task proof producer identity');
    if (!/^sha256:[a-f0-9]{64}$/u.test(proof.artifactDigest ?? '')) throw new Error('Invalid task proof artifact digest');
    if (
      !proof.inputClosure ||
      typeof proof.inputClosure !== 'object' ||
      Array.isArray(proof.inputClosure) ||
      JSON.stringify(Object.keys(proof.inputClosure).sort()) !== JSON.stringify([...INPUT_PROOF_DIMENSIONS].sort()) ||
      Object.values(proof.inputClosure).some(value => !/^[a-f0-9]{64}$/u.test(value))
    )
      throw new Error('Incomplete task proof input closure');
    const runtime = proof.runtime;
    if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) throw new Error('Missing task proof runtime');
    for (const key of ['platform', 'arch', 'nodeVersion', 'execPath', 'cwd'])
      if (typeof runtime[key] !== 'string' || !runtime[key]) throw new Error(`Invalid task proof runtime ${key}`);
    if (!/^(?:\/|[A-Za-z]:\\)/u.test(runtime.execPath) || !/^(?:\/|[A-Za-z]:\\)/u.test(runtime.cwd))
      throw new Error('Task proof runtime paths must be absolute');
    for (const key of ['imageOS', 'imageVersion'])
      if (runtime[key] !== null && typeof runtime[key] !== 'string') throw new Error(`Invalid task proof runtime ${key}`);
    const certification = proof.certification;
    if (
      !certification ||
      typeof certification !== 'object' ||
      certification.sourceSha !== plan.base ||
      !['Certify every required exact-source matrix element', 'Certify reused merged PR proof'].includes(certification.step)
    ) {
      throw new Error('Invalid main task proof certification');
    }
    for (const key of ['workflowRunId', 'workflowAttempt', 'workflowId', 'repositoryId', 'jobId']) {
      if (!Number.isSafeInteger(certification[key]) || certification[key] < 1)
        throw new Error(`Invalid main task proof certification ${key}`);
    }
  };
  assertReceipt(receipt, 'coverage');
}

/** Read the immutable change boundary used by impact selection and certification. */
export function readVerificationFiles({ event, base, sha, cwd }) {
  if (!['pull_request', 'push', 'merge_group'].includes(event) || !/^[a-f0-9]{40}$/u.test(base ?? '')) return null;
  const range = event === 'pull_request' ? `${base}...${sha}` : `${base}..${sha}`;
  try {
    return changedPaths(args => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, cwd }), range);
  } catch {
    // Missing history must run full verification, never an empty selection.
    return null;
  }
}

// A changed shared workflow is normally a Swift execution input. Only a proven
// unchanged Swift execution/admission recipe can narrow that obligation.
const INDEPENDENT_VERIFY_JOBS = new Set(['biome', 'types', 'profile_core', 'profile_full', 'oci', 'full_model_oci', 'repowise_coverage']);

export function readSwiftWorkflowUnchanged({ files, event, base, sha, cwd }) {
  if (
    !Array.isArray(files) ||
    !files.includes('.github/workflows/verify.yml') ||
    files.some(file => !isChangedPath(file) || (file !== '.github/workflows/verify.yml' && isSwiftLinuxInput(file))) ||
    !['pull_request', 'push', 'merge_group'].includes(event) ||
    !/^[a-f0-9]{40}$/u.test(base ?? '') ||
    !/^[a-f0-9]{40}$/u.test(sha ?? '')
  ) {
    return false;
  }
  try {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1024 * 1024, ...(cwd ? { cwd } : {}) });
    const previous = event === 'pull_request' ? git('merge-base', '--all', base, sha).trim() : base;
    if (!/^[a-f0-9]{40}$/u.test(previous)) return false;
    const { parseDocument } = createRequire(new URL('../evidence/package.json', import.meta.url))('yaml');
    const projection = revision => {
      const doc = parseDocument(git('show', `${revision}:.github/workflows/verify.yml`), { strict: true, uniqueKeys: true });
      if (doc.errors.length || doc.warnings.length) throw new Error('Unrecognized Verify workflow');
      const workflow = doc.toJS({ maxAliasCount: 0 });
      const jobs = workflow?.jobs;
      if (
        !jobs?.plan ||
        !jobs.unit ||
        !jobs.certification ||
        jobs.plan.needs !== undefined ||
        !isDeepStrictEqual(jobs.unit.needs, ['plan'])
      ) {
        throw new Error('Unrecognized Swift execution dependencies');
      }
      return {
        ...workflow,
        jobs: Object.fromEntries(Object.entries(jobs).map(([name, job]) => [name, INDEPENDENT_VERIFY_JOBS.has(name) ? null : job])),
      };
    };
    return isDeepStrictEqual(projection(previous), projection(sha));
  } catch {
    // Missing history, parser, unsupported workflow or ambiguous YAML cannot exclude Swift.
    return false;
  }
}

export function assertExactSwiftWorkflowImpact(plan, inputs) {
  if (
    plan.swiftWorkflowUnchanged &&
    (plan.event !== inputs.event ||
      plan.base !== inputs.base ||
      plan.sha !== inputs.sha ||
      !readSwiftWorkflowUnchanged({ ...inputs, files: plan.files }))
  ) {
    throw new Error('Swift workflow equivalence does not match the exact source');
  }
}

/** Recompute a dependency impact claim from the exact merge-base and candidate trees; a forged or stale claim is rejected. */
export function assertExactDependencyImpact(plan, inputs) {
  if (plan.dependencyImpact === undefined) return;
  const exact = readDependencyImpact({ ...inputs, files: plan.files });
  if (
    plan.event !== inputs.event ||
    plan.base !== inputs.base ||
    plan.sha !== inputs.sha ||
    !isDeepStrictEqual(exact, plan.dependencyImpact)
  ) {
    throw new Error('Dependency impact does not match the exact source');
  }
}

export function assertExactPrImpact(plan, expectedBase, changedFiles) {
  validateVerificationPlan(plan);
  if (plan.event !== 'pull_request') throw new Error('Exact PR impact verification requires a PR plan');
  if (!/^[a-f0-9]{40}$/u.test(expectedBase ?? '') || plan.base !== expectedBase) {
    throw new Error('Impact plan PR base does not match the event');
  }
  if (JSON.stringify(plan.files) !== JSON.stringify(changedFiles)) {
    throw new Error('Impact plan does not match the exact PR diff');
  }
}

/** Bind a Merge Queue plan to the exact candidate: full mode, event base and generated diff. */
export function assertExactMergeGroupImpact(plan, expectedBase, changedFiles) {
  validateVerificationPlan(plan);
  if (plan.event !== 'merge_group') throw new Error('Exact merge group verification requires a merge group plan');
  if (plan.mode !== 'full') throw new Error('Merge group verification must execute every obligation');
  if (!/^[a-f0-9]{40}$/u.test(expectedBase ?? '') || plan.base !== expectedBase) {
    throw new Error('Impact plan merge group base does not match the event');
  }
  if (JSON.stringify(plan.files) !== JSON.stringify(changedFiles)) {
    throw new Error('Impact plan does not match the exact merge group diff');
  }
}

export function planDigest(plan) {
  const { coverageReuse: _coverageReuse, mergedTaskReuse: _mergedTaskReuse, ...canonical } = validateVerificationPlan(plan);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function verificationPlanOutputs(plan) {
  validateVerificationPlan(plan);
  const browserMatrix = profile =>
    JSON.stringify(
      ['writing', 'reference', 'ui-v1']
        .filter(id => plan.groups.includes(`browser-${profile}-${id}`))
        .map(id => {
          const group = `${profile}-${id}`;
          const visualTask = `browser-${profile}-redesign-visual`;
          const captureUiReview = VERIFICATION_GROUPS[`browser-${group}`].includes(visualTask) && plan.tasks.includes(visualTask);
          return { group, profile, captureUiReview };
        }),
    );
  return {
    plan: JSON.stringify(plan),
    biome: String(plan.groups.includes('biome')),
    unit: JSON.stringify(plan.groups.filter(group => group.startsWith('unit-')).map(group => group.slice(5))),
    types: JSON.stringify(plan.groups.filter(group => group.startsWith('types-')).map(group => group.slice(6))),
    build: JSON.stringify(PROFILES.filter(id => plan.groups.includes(`build-${id}`))),
    oci: JSON.stringify(PROFILES.filter(id => plan.groups.includes(`oci-${id}`))),
    browser_core: browserMatrix('core'),
    browser_full: browserMatrix('full'),
    full_model_oci: String(plan.full_model_oci),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sha = process.env.CODEXIA_EXPECTED_SHA ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const event = process.env.GITHUB_EVENT_NAME ?? 'workflow_dispatch';
  const payload = process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : {};
  const pushBase =
    event === 'push' && payload.after === sha && /^[a-f0-9]{40}$/u.test(payload.before ?? '') && !/^0{40}$/u.test(payload.before)
      ? payload.before
      : null;
  let mergeGroupBase = null;
  if (event === 'merge_group') {
    const group = payload.merge_group;
    // Missing or mismatched queue identity rejects; it never narrows or fakes success.
    if (group?.head_sha !== sha || !/^[a-f0-9]{40}$/u.test(group?.base_sha ?? '')) {
      throw new Error('Merge group event does not identify the exact candidate');
    }
    mergeGroupBase = group.base_sha;
  }
  const base = payload.pull_request?.base?.sha ?? mergeGroupBase ?? pushBase;
  const files = readVerificationFiles({ event, base, sha });
  const supplied = payload.inputs?.configuration_identity;
  let configurationIdentity;
  if (event === 'workflow_dispatch' && supplied) {
    if (process.env.GITHUB_REF !== 'refs/heads/main') throw new Error('Only protected main may certify repository configuration');
    const expected = deploymentConfigIdentity(
      actionsRepository(process.env),
      process.env.CODEXIA_PUBLIC_ORIGIN,
      process.env.CODEXIA_MANAGEMENT_HOSTNAME,
    );
    if (supplied !== expected) throw new Error('Manual Verify configuration input does not match the selected repository values');
    configurationIdentity = expected;
  }
  if (event === 'push' && process.env.GITHUB_REF === 'refs/heads/main') {
    const origin = process.env.CODEXIA_PUBLIC_ORIGIN;
    const management = process.env.CODEXIA_MANAGEMENT_HOSTNAME;
    if (origin || management) {
      configurationIdentity = deploymentConfigIdentity(actionsRepository(process.env), origin, management);
    }
  }
  const swiftWorkflowUnchanged = readSwiftWorkflowUnchanged({ files, event, base, sha }) || undefined;
  const dependencyImpact = readDependencyImpact({ files, event, base, sha }) ?? undefined;
  const plan = createVerificationPlan({ files, event, sha, base, configurationIdentity, swiftWorkflowUnchanged, dependencyImpact });
  const planPath = process.env.CODEXIA_CI_PLAN_PATH ?? 'ci-plan.json';
  mkdirSync(path.dirname(planPath), { recursive: true });
  writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries({
        ...verificationPlanOutputs(plan),
        postgres_image: parsePostgresImage(readFileSync(new URL('../../../deploy/quadlet/codexia-db.container', import.meta.url), 'utf8')),
      })
        .map(([key, value]) => `${key}=${value}\n`)
        .join(''),
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `Verification plan: **${plan.mode}**, ${plan.tasks.length}/${VERIFICATION_TASKS.length} validations in ${plan.groups.length} execution groups at ${sha}.\n\n` +
        `Full model OCI acceptance: **${plan.full_model_oci ? 'SELECTED' : 'NOT_SELECTED'}**.\n\n` +
        plan.excluded.map(item => `- NOT_SELECTED: ${item.task}: ${item.reason}\n`).join(''),
    );
  console.log(JSON.stringify(plan));
}
