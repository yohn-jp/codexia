import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Canonical verification inventory: workflow matrices, coverage and release eligibility share these names.
export const testFilePattern = /(?:\.(?:test|spec|acceptance|integration|browser)|-acceptance)\.(?:mjs|cjs|js|mts|cts|ts|tsx|jsx)$/u;

// The Biome configuration owns the source inventory. Positive patterns are
// conservative candidates; Biome itself resolves exclusions at execution.
/** @type {string[] | undefined} */
let biomeCandidateGlobs;
/** @param {string} file */
export const matchesBiomeSource = file => {
  biomeCandidateGlobs ??= /** @type {string[]} */ (
    JSON.parse(readFileSync(new URL('../../../biome.json', import.meta.url), 'utf8')).files.includes
  ).filter(pattern => !pattern.startsWith('!'));
  return biomeCandidateGlobs.some(pattern => path.matchesGlob(file, pattern));
};

/** @param {string} file */
export function isBiomePolicyInput(file) {
  if (file.endsWith('/.gitignore')) {
    // A nested ignore only affects its subtree. Read the exact checked-out tree
    // instead of maintaining a second inventory of source directories.
    try {
      const tracked = execFileSync('git', ['--literal-pathspecs', 'ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', path.dirname(file)], {
        cwd: new URL('../../../', import.meta.url),
        encoding: 'utf8',
      });
      return tracked.split('\0').filter(Boolean).some(matchesBiomeSource);
    } catch {
      return true; // Without an inventory, retain the verification obligation.
    }
  }
  return file === '.gitignore' || /(?:^|\/)biome\.jsonc?$/u.test(file) || file.startsWith('scripts/ci/biome/');
}

// These tracked inputs replace the generated YAML, Fastify map and client sources in impact decisions.
const httpToolchainInputs = new Set(['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'packages/http-contract/package.json']);
/** @param {string} file */
export function isOpenApiGenerationInput(file) {
  return (
    httpToolchainInputs.has(file) ||
    // The TypeSpec decorators read these business limits.
    file === 'packages/contracts/package.json' ||
    file === 'packages/contracts/src/limits.js' ||
    file === 'packages/http-contract/src/limits.js' ||
    file === 'packages/http-contract/tspconfig.yaml' ||
    (file.startsWith('packages/http-contract/src/') && file.endsWith('.tsp')) ||
    /^packages\/http-contract\/scripts\/(?:generate-openapi|generated-file|persisted-json-input)\.mjs$/u.test(file)
  );
}
/** @param {string} file */
export function isFastifyGenerationInput(file) {
  return (
    isOpenApiGenerationInput(file) ||
    file === 'packages/http-contract/src/fastify-schema.mjs' ||
    file === 'packages/http-contract/scripts/generate-fastify.mjs'
  );
}

export const WORKSPACES = [
  ...['contracts', 'persistence-contracts', 'persistence-postgres', 'module-runtime', 'core', 'api', 'http-contract'].map(id => ({
    id,
    path: `packages/${id}`,
  })),
  { id: 'app', path: 'app' },
  ...['story', 'nlp', 'diagnostics', 'semantic', 'speaker', 'assistant', 'publishing', 'mcp', 'search'].map(id => ({
    id,
    path: `modules/${id}`,
  })),
];
export const UNIT_TARGETS = [...WORKSPACES, { id: 'root', path: '.' }];
export const TYPECHECK_TARGETS = [
  { id: 'foundations', workspaces: ['contracts', 'persistence-contracts', 'persistence-postgres', 'module-runtime'] },
  { id: 'core-api', workspaces: ['core', 'api'] },
  { id: 'http-contract', workspaces: ['http-contract'] },
  { id: 'app', workspaces: ['app'] },
  { id: 'modules-a', workspaces: ['story', 'nlp', 'diagnostics', 'semantic', 'speaker'] },
  { id: 'modules-b', workspaces: ['assistant', 'publishing', 'mcp', 'search'] },
];
export const TEST_TYPECHECK_WORKSPACES = new Map([
  ['app-e2e', ['app']],
  ['packages', WORKSPACES.filter(({ path: workspacePath }) => workspacePath.startsWith('packages/')).map(({ id }) => id)],
  ['modules', WORKSPACES.filter(({ path: workspacePath }) => workspacePath.startsWith('modules/')).map(({ id }) => id)],
]);

export const TEST_TYPECHECK_SCOPES = [...TEST_TYPECHECK_WORKSPACES.keys()];
// These unit suites consume their own output from the shared group build.
export const PREBUILT_UNITS = new Set(['persistence-postgres', 'diagnostics', 'semantic']);
export const PROFILES = ['core', 'full'];
// Only the Full profile is distributed. Core is built and audited to prove the module boundary.
export const DISTRIBUTED_PROFILE = 'full';
export const CONFORMANCE_TASKS = Object.freeze({
  'http-conformance': 'tests/conformance/http/run.mjs',
  'mcp-conformance': 'tests/conformance/mcp/run.mjs',
});
export const BROWSER_SHARDS = [
  { id: 'auth-recovery', project: 'chromium', file: 'auth-recovery.acceptance.spec.ts' },
  { id: 'backup-console', project: 'chromium', file: 'backup-console.acceptance.spec.ts' },
  { id: 'oauth-web', project: 'chromium', file: 'oauth-web.acceptance.spec.ts' },
  { id: 'passkey-bootstrap', project: 'chromium', file: 'passkey-bootstrap.acceptance.spec.ts' },
  ...[
    'core',
    'outline-headings',
    'job-inbox',
    'modular-workspace',
    'native-review',
    'persistence-database',
    'recent-activity',
    'redesign-visual',
    'review-contributions',
    'ui-v1',
  ].map(id => ({ id, project: 'chromium', file: `${id}.acceptance.spec.ts`, templateDatabase: true })),
];
// Workspaces whose built output the root unit target's integration tests import (tests/integration and Story acceptance).
export const ROOT_INTEGRATION_WORKSPACES = ['api', 'story', 'nlp', 'diagnostics', 'semantic', 'speaker', 'assistant', 'publishing', 'mcp'];
// Test sources that no unit target's runner selects are owned by exactly one of the two tables below.
// `coverage` verifies that every entry exists, that its owner still names it, and that no entry is also executed elsewhere.
/** A named CI task or workflow other than a unit target executes the file; the owner must contain the file path or its basename. */
export const CI_OWNED_TESTS = Object.freeze({
  'edge/product-site/publish-contract.test.mjs': '.github/workflows/product-site.yml',
  'scripts/audit/specifications.browser.mjs': '.github/workflows/repository-audit.yml',
  'scripts/ci/repowise-coverage/remap.integration.mjs': '.github/workflows/verify.yml',
  'scripts/strictdoc/verify.browser.mjs': 'scripts/strictdoc/verify.mjs',
  'tests/conformance/http/semantic-preconditions.test.mjs': 'tests/conformance/http/run.mjs',
  'tests/conformance/mcp/product-profile.test.mjs': 'tests/conformance/mcp/run.mjs',
  'packages/api/scripts/run-passkey-acceptance.mjs': 'tests/e2e/passkey-bootstrap.acceptance.spec.ts',
  'scripts/verification/infrastructure/cf-runtime-acceptance.mjs': '.github/workflows/deployment-config.yml',
  'scripts/verification/infrastructure/state-backend-acceptance.mjs': '.github/workflows/deployment-config.yml',
  'tests/integration/model-oci-lifecycle.acceptance.mjs': '.github/workflows/full-model-oci-acceptance.yml',
  'tests/integration/model-oci-lifecycle-arguments.test.mjs': '.github/workflows/full-model-oci-acceptance.yml',
});
/**
 * Not executed by CI. `pnpm verify` runs each entry with `verify: true` in the operator's environment;
 * a missing prerequisite fails there and is never reported as passed. Other entries follow their documented manual procedure.
 * @type {Readonly<Record<string, { reason: string, runner: 'node' | 'node-test', verify: boolean }>>}
 */
export const MANUAL_ONLY_TESTS = Object.freeze({
  'modules/diagnostics/tests/production.acceptance.mjs': {
    runner: 'node-test',
    verify: true,
    reason: 'Needs an external pinned tokenizer cache (CODEXIA_TOKENIZER_MODELS_DIR); see docs/verification/INTEGRATION.sdoc',
  },
  'tests/integration/model-lifecycle.acceptance.mjs': {
    runner: 'node-test',
    verify: false,
    reason: 'Needs the CPU model cache (CODEXIA_P13_MODEL_CACHE); the OCI sibling is owned by the Full-model workflow',
  },
  ...Object.fromEntries(
    [
      'modules/assistant/tests/browser-workflow.acceptance.mjs',
      'modules/publishing/tests/browser-clear.acceptance.mjs',
      'modules/semantic/tests/browser-workflow.acceptance.mjs',
      'modules/speaker/tests/browser-workflow.acceptance.mjs',
    ].map(file => [
      file,
      {
        runner: 'node',
        verify: true,
        reason: 'Needs Chromium, which the unit lanes do not install; no browser lane owns Module UI mounts',
      },
    ]),
  ),
});
export const VERIFICATION_TASKS = [
  ...UNIT_TARGETS.map(({ id }) => `unit-${id}`),
  'db-contract',
  ...Object.keys(CONFORMANCE_TASKS),
  ...TYPECHECK_TARGETS.map(({ id }) => `typecheck-${id}`),
  ...TEST_TYPECHECK_SCOPES.map(id => `test-types-${id}`),
  'safety',
  'build-core',
  'build-full',
  'audit-core',
  'oci-full',
  ...BROWSER_SHARDS.map(({ id }) => `browser-${DISTRIBUTED_PROFILE}-${id}`),
  'coverage',
  'biome-ci',
  'architecture-g5',
  'requirements-trace',
  'swift-linux',
];
// Execution groups batch work without removing any validation obligation.
// Distribute the longest Chromium specs across the three existing lanes. Each
// task owns a separate fixture; the visual measurement runs without any sibling.
export const VERIFICATION_GROUPS = {
  biome: ['biome-ci'],
  // Keep the existing runner budget: move root integration to the module lane,
  // and the longer app/speaker suites to Core to balance the two lanes.
  'unit-core': [
    'unit-contracts',
    'unit-persistence-contracts',
    'unit-module-runtime',
    'unit-persistence-postgres',
    'unit-core',
    'unit-http-contract',
    'unit-app',
    'unit-speaker',
  ],
  // API unit tests and protocol proofs run on separate runners. The DB lane
  // shares their API build prerequisites and serializes its isolated fixtures.
  'unit-api': ['unit-api'],
  'unit-db': ['db-contract', ...Object.keys(CONFORMANCE_TASKS)],
  'unit-modules': [
    'unit-root',
    ...WORKSPACES.filter(item => item.path.startsWith('modules/') && item.id !== 'speaker').map(item => `unit-${item.id}`),
  ],
  'unit-architecture': ['architecture-g5', 'swift-linux'],
  'types-sources': [...TYPECHECK_TARGETS.map(item => `typecheck-${item.id}`), 'safety'],
  'types-tests': [...TEST_TYPECHECK_SCOPES.map(id => `test-types-${id}`), 'coverage'],
  'types-trace': ['requirements-trace'],
  'build-core': ['build-core', 'audit-core'],
  'build-full': ['build-full'],
  'oci-full': ['oci-full'],
  'browser-full-writing': ['core', 'persistence-database'].map(id => `browser-full-${id}`),
  'browser-full-reference': [
    'recent-activity',
    'oauth-web',
    'auth-recovery',
    'backup-console',
    'passkey-bootstrap',
    'review-contributions',
    'redesign-visual',
  ].map(id => `browser-full-${id}`),
  'browser-full-ui-v1': ['ui-v1', 'modular-workspace', 'native-review', 'outline-headings', 'job-inbox'].map(id => `browser-full-${id}`),
};
// A single dependency authority for profile artifact consumers and certification.
/** @param {string} group */
export function requiredBuildProfile(group) {
  if (group.startsWith('browser-')) return group.split('-')[1];
  return null;
}
export const VERIFICATION_LEAF_JOBS = ['plan', ...Object.keys(VERIFICATION_GROUPS)];
export const REQUIRED_VERIFICATION_JOBS = [...VERIFICATION_LEAF_JOBS, 'certification'];
export const CERTIFICATION_DEPENDENCIES = Object.freeze([
  'plan',
  'full_model_oci',
  'biome',
  'unit',
  'types',
  'profile_core',
  'profile_full',
  'oci',
]);

// GitHub emits these literal matrix-name placeholders when entire families are skipped.
export const PR_PROOF_SKIPPED_JOBS = Object.freeze([
  'full-model-oci',
  'biome',
  `unit-\${{ matrix.group }}`,
  `types-\${{ matrix.group }}`,
  'profile-core',
  'profile-full',
  `oci-\${{ matrix.profile }}`,
]);
// Supplemental coverage is PR-only and must be skipped on a protected main push.
// Its presence is optional for historical Verify runs; it is never a release prerequisite.
export const ADVISORY_PR_COVERAGE_JOB = 'repowise-coverage';

/** The optional Full-model workload is not an evidence producer in the certified 22-job inventory.
 * Its selected result must still gate the single required certification check.
 * @param {{ full_model_oci: boolean }} plan
 * @param {{ full_model_oci?: { result?: string } }} needs
 */
export function assertFullModelOutcome(plan, needs) {
  const expected = plan.full_model_oci ? 'success' : 'skipped';
  if (needs?.full_model_oci?.result !== expected) {
    throw new Error(
      `Full-model OCI ${plan.full_model_oci ? 'selected' : 'not-selected'} result must be ${expected}, got ${needs?.full_model_oci?.result ?? 'missing'}`,
    );
  }
}

/** @param {string[]} tasks */
export function requiresWorkspacePreparation(tasks) {
  return tasks.some(
    task =>
      task.startsWith('unit-') ||
      task.startsWith('typecheck-') ||
      task.startsWith('test-types-') ||
      task === 'safety' ||
      task === 'db-contract' ||
      Object.hasOwn(CONFORMANCE_TASKS, task),
  );
}

/** @param {unknown} file */
export function isChangedPath(file) {
  return typeof file === 'string' && Boolean(file) && !file.startsWith('/') && !file.split('/').includes('..') && !file.includes('\\');
}

// The caller owns revision identity, merge semantics and the failure policy.
/**
 * @param {(args: string[]) => string} git
 * @param {...string} revisions
 */
export function changedPaths(git, ...revisions) {
  return git(['diff', '--name-only', '--no-renames', '-z', ...revisions, '--'])
    .split('\0')
    .filter(Boolean);
}
