import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserRuntimeRequirements, CHROMIUM_SQUASHFS, PLAYWRIGHT_IMAGE_DIGESTS } from '../browser/image-digests.mjs';
import {
  assertFullModelOutcome,
  BROWSER_SHARDS,
  CERTIFICATION_DEPENDENCIES,
  PROFILES,
  REQUIRED_VERIFICATION_JOBS,
  requiresWorkspacePreparation,
  VERIFICATION_GROUPS,
  VERIFICATION_TASKS,
} from './contract.mjs';
import { createVerificationPlan, matchesFullModelOciPath } from './plan.mjs';
import { synchronizeRepowisePostgres } from './sync-repowise-postgres.mjs';

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const { parse } = require('yaml');
const workflow = parse(readFileSync(new URL('../../../.github/workflows/verify.yml', import.meta.url), 'utf8'));
const profileWorkflow = parse(readFileSync(new URL('../../../.github/workflows/verify-profile.yml', import.meta.url), 'utf8'));
const fullModelWorkflow = parse(readFileSync(new URL('../../../.github/workflows/full-model-oci-acceptance.yml', import.meta.url), 'utf8'));
const ghaExpression = expression => `\${{ ${expression} }}`;

test('CI evidence consumers resolve the frozen dependency before invoking it', () => {
  const directory = new URL('../../../.github/workflows/', import.meta.url);
  // Identify the evidence installation by capability, not a toolchain version or
  // a job/step display name. The actual pnpm version is owned by package.json.
  const installsEvidence = (step, isolated) => {
    const lines = (step.run ?? '').split('\n');
    return lines.some(command => {
      if (!/\bpnpm(?:@[^\s]+)?\b/u.test(command) || !/\binstall\b/u.test(command) || !/--frozen-lockfile\b/u.test(command)) return false;
      const explicitlyFiltered = /--filter\s+['"]?@codexia\/ci-evidence\b/u.test(command);
      if (isolated) return explicitlyFiltered && /--ignore-scripts\b/u.test(command);
      return explicitlyFiltered || !/--filter\s+/u.test(command);
    });
  };
  // These are the evidence-consuming entrypoints, not a list of their
  // containing YAML jobs. Discover consumers even if jobs are renamed or moved.
  const consumers = [
    'scripts/ci/evidence/reuse-coverage-proof.mjs',
    'scripts/ci/execution/group.mjs',
    'scripts/ci/evidence/download-artifacts.mjs',
    'scripts/release/components/source-gate.mjs',
    'scripts/verification/artifacts/frontend.mjs',
    'scripts/release/backend/resolve-promotion.mjs',
    'scripts/verification/artifacts/backend.mjs',
    'scripts/deployment/handoff/verify-push.mjs',
    'scripts/deployment/bootstrap/activate-backend.mjs',
    'scripts/release/components/verify-source.mjs',
    'scripts/verification/artifacts/unpublished-image.mjs',
    'deploy/ansible/test-push-app-lifecycle.sh',
  ];
  const discovered = new Set();
  for (const file of readdirSync(directory).filter(name => /\.ya?ml$/u.test(name))) {
    const definition = parse(readFileSync(new URL(file, directory), 'utf8'));
    for (const [job, { steps = [] }] of Object.entries(definition.jobs ?? {})) {
      for (const [index, step] of steps.entries()) {
        const matches = consumers.filter(entry => (step.run ?? '').includes(entry));
        if (!matches.length) continue;
        for (const entry of matches) discovered.add(entry);
        // Workspace validation may use a full frozen install; proof-only
        // admission and release consumers must use the isolated frozen install.
        const isolated = matches.some(entry => entry !== 'scripts/ci/execution/group.mjs');
        const prior = steps.slice(0, index);
        const checkout = prior.findIndex(candidate => candidate.uses?.startsWith('actions/checkout@'));
        const setup = prior.findIndex(
          (candidate, position) => position > checkout && installsEvidence(candidate, isolated) && candidate['continue-on-error'] !== true,
        );
        assert.ok(checkout >= 0 && setup > checkout, file + ' ' + job + ' requires the frozen evidence dependency before execution');
        if (isolated) {
          assert.equal(prior[setup].env, undefined, file + ' ' + job);
          // A protected deployment may gate both setup and consumption on its
          // enablement decision. Other proof consumers require unconditional setup.
          const condition = prior[setup].if;
          if (condition !== undefined) assert.equal(condition, "steps.deployment-gate.outputs.enabled == 'true'");
        }
      }
    }
  }
  for (const entry of consumers) assert.ok(discovered.has(entry), 'No workflow consumes ' + entry);
});

test('the retired Go CLI has no verification task, workflow or Go toolchain left', () => {
  const retired = 'codexia' + 'ctl';
  assert.ok(!VERIFICATION_TASKS.includes(retired + '-linux'));
  assert.ok(!VERIFICATION_GROUPS['unit-architecture'].includes(retired + '-linux'));
  for (const file of [`cmd/${retired}`, `.github/workflows/publish-${retired}.yml`, `.github/workflows/${retired}-auto-release.yml`]) {
    assert.ok(!existsSync(new URL('../../../' + file, import.meta.url)), file);
  }
  assert.ok(!workflow.jobs.unit.steps.some(step => step.uses?.startsWith('actions/setup-go@')));
  assert.ok(!existsSync(new URL('../../../.github/dependabot.yml', import.meta.url)));
  const oci = parse(readFileSync(new URL('../../../.github/workflows/publish-oci.yml', import.meta.url), 'utf8'));
  assert.deepEqual(oci.on, { push: { tags: ['v*', '!v0.1.*'] } });
  assert.ok(oci.jobs.publish && !oci.jobs.release);
  for (const event of ['pull_request', 'push']) {
    const plan = createVerificationPlan({
      files: ['deploy/systemd/codexia-cloudflared.service'],
      event,
      sha: 'a'.repeat(40),
      base: 'b'.repeat(40),
    });
    assert.ok(plan.tasks.includes('unit-root'), event);
  }
});

test('Biome selects shipped, E2E, active build/test/CI sources and policy inputs', () => {
  const sha = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const check = (file, event = 'pull_request') => createVerificationPlan({ files: [file], event, sha, base });
  for (const file of [
    'app/src/entries/desktop.tsx',
    'packages/api/src/server.ts',
    'modules/story/src/index.ts',
    'edge/frontend/test/static-smoke.mjs',
    'app/index.html',
    'modules/assistant/tests/browser-workflow.html',
    'tests/e2e/core.acceptance.spec.ts',
    'scripts/build/root.mjs',
    'scripts/dev/test-changed-units.test.mjs',
    'scripts/verification/run.mjs',
    'scripts/ci/evidence/task-inputs.test.mjs',
    'scripts/ci/biome/check.mjs',
    'scripts/ci/execution/workspace.mjs',
    'scripts/ci/execution/parallel.test.mjs',
    'scripts/ci/execution/group.mjs',
    'scripts/ci/impact/plan.mjs',
    'scripts/ci/impact/contract.mjs',
    'scripts/ci/impact/contract.test.mjs',
    'scripts/ci/impact/plan.test.mjs',
    'scripts/ci/impact/workspace-graph.mjs',
    'scripts/ci/impact/workspace-graph.test.mjs',
    'scripts/ci/biome/plugins/no-render-ref-write.grit',
    'biome.json',
  ]) {
    const plan = check(file);
    assert.ok(plan.tasks.includes('biome-ci'), file);
    assert.ok(plan.groups.includes('biome'), file);
  }
  assert.ok(!check('ios/CodexiaEditor/Sources/CodexiaEditor/ManuscriptEditor.swift').tasks.includes('biome-ci'));
  // Unclassified CI scripts still fail closed to the full plan and are not added to the narrowed Biome include list.
  const unknown = check('scripts/ci/execution/group.mjs');
  assert.equal(unknown.mode, 'full');
  assert.ok(unknown.tasks.includes('biome-ci'));
  assert.ok(check('scripts/ci/execution/group.mjs', 'push').tasks.includes('biome-ci'));
  const biomeJob = workflow.jobs.biome;
  assert.equal(biomeJob.permissions['security-events'], 'write');
  assert.equal(biomeJob.steps.find(step => step.name === 'Publish Biome Lint results to Code Scanning').with.category, 'biome-lint');
  assert.equal(biomeJob.steps.find(step => step.name === 'Publish Biome Lint results to Code Scanning').if, 'always()');
  assert.equal(
    biomeJob.steps.find(step => step.name === 'Run exact-source Biome CI and emit Lint-only SARIF').run,
    'node scripts/ci/execution/group.mjs biome',
  );
});

test('certification and optional diagnostic uploads have separate roots', () => {
  for (const definition of [workflow, profileWorkflow]) {
    for (const job of Object.values(definition.jobs)) {
      for (const step of job.steps ?? []) {
        const name = step.with?.name;
        if (typeof name !== 'string' || !name.startsWith('ci-evidence-')) continue;
        assert.ok(step.with.path.endsWith('-receipt'), 'Certification consumes only staged receipts');
        assert.equal(step['continue-on-error'], undefined);
        assert.equal(step.with['if-no-files-found'], 'error');
        const diagnostic = job.steps.find(candidate => candidate.with?.name === name.replace('ci-evidence-', 'ci-diagnostics-'));
        assert.ok(diagnostic, 'Diagnostic output remains separately available');
        assert.equal(diagnostic['continue-on-error'], true);
        assert.equal(diagnostic.with['if-no-files-found'], 'ignore');
      }
    }
  }
});

test('selected Full-model OCI result is required by the final certification check', () => {
  assert.doesNotThrow(() => assertFullModelOutcome({ full_model_oci: true }, { full_model_oci: { result: 'success' } }));
  assert.doesNotThrow(() => assertFullModelOutcome({ full_model_oci: false }, { full_model_oci: { result: 'skipped' } }));
  assert.throws(
    () => assertFullModelOutcome({ full_model_oci: true }, { full_model_oci: { result: 'failure' } }),
    /Full-model OCI selected/,
  );
  assert.throws(
    () => assertFullModelOutcome({ full_model_oci: true }, { full_model_oci: { result: 'skipped' } }),
    /Full-model OCI selected/,
  );
  assert.throws(
    () => assertFullModelOutcome({ full_model_oci: false }, { full_model_oci: { result: 'success' } }),
    /Full-model OCI not-selected/,
  );
  assert.throws(() => assertFullModelOutcome({ full_model_oci: false }, {}), /Full-model OCI not-selected/);
});

test('the certified graph covers every declared obligation and admits trace-owned tests within the twenty-two-job cap', () => {
  assert.ok(REQUIRED_VERIFICATION_JOBS.length + 1 <= 22, 'CI-CD.md caps certification at twenty-two jobs');
  assert.ok(CERTIFICATION_DEPENDENCIES.every(id => Object.hasOwn(workflow.jobs, id)));
  assert.ok(Object.hasOwn(workflow.jobs, 'certification'));
  const tasks = Object.values(VERIFICATION_GROUPS).flat();
  assert.equal(new Set(tasks).size, tasks.length);
  assert.deepEqual(tasks.toSorted(), VERIFICATION_TASKS.toSorted());
  assert.ok(VERIFICATION_GROUPS['unit-db'].includes('db-contract'));
  assert.ok(['http-conformance', 'mcp-conformance'].every(task => tasks.includes(task)));
  assert.equal(requiresWorkspacePreparation(['http-conformance']), true);
  assert.equal(requiresWorkspacePreparation(['mcp-conformance']), true);
  assert.equal(requiresWorkspacePreparation(['db-contract']), true);
  assert.ok(VERIFICATION_TASKS.includes('db-contract'));
  assert.match(
    readFileSync(new URL('../execution/group.mjs', import.meta.url), 'utf8'),
    /CODEXIA_CI_REPORT_DIR: path\.join\(reportDirectory, task\)/u,
  );
  assert.ok(VERIFICATION_GROUPS['unit-architecture'].includes('swift-linux'));
  assert.equal(requiresWorkspacePreparation(VERIFICATION_GROUPS['unit-architecture']), false);
  assert.equal(requiresWorkspacePreparation(['unit-root']), true);
  const runner = readFileSync(new URL('../execution/group.mjs', import.meta.url), 'utf8');
  assert.match(runner, /CODEXIA_ARCHITECTURE_EVIDENCE_DIR: path\.join\(reportDirectory, 'architecture'\)/u);
  assert.deepEqual(REQUIRED_VERIFICATION_JOBS, ['plan', ...Object.keys(VERIFICATION_GROUPS), 'certification']);
  for (const [family, axis] of [
    ['unit', 'group'],
    ['types', 'group'],
    ['oci', 'profile'],
  ]) {
    assert.equal(workflow.jobs[family].strategy.matrix[axis], '${{ fromJSON(needs.plan.outputs.' + family + ') }}');
  }
  assert.equal(workflow.jobs.profile_core.uses, './.github/workflows/verify-profile.yml');
  assert.equal(workflow.jobs.profile_full.uses, './.github/workflows/verify-profile.yml');
  assert.equal(workflow.jobs.profile_core.with.profile, 'core');
  assert.equal(workflow.jobs.profile_full.with.profile, 'full');
  assert.equal(workflow.jobs.profile_core.with.browser, '${{ needs.plan.outputs.browser_core }}');
  assert.equal(workflow.jobs.profile_full.with.browser, '${{ needs.plan.outputs.browser_full }}');
  for (const profile of ['core', 'full']) {
    const caller = workflow.jobs[`profile_${profile}`];
    assert.deepEqual(caller.needs, ['plan']);
    assert.equal(
      caller.if,
      `needs.plan.result == 'success' && needs.plan.outputs.reuse != 'true' && contains(fromJSON(needs.plan.outputs.build), '${profile}')`,
    );
  }
  assert.equal(profileWorkflow.jobs.browser.strategy.matrix.include, '${{ fromJSON(inputs.browser) }}');
  const modelJob = workflow.jobs.full_model_oci;
  assert.equal(modelJob.name, 'full-model-oci');
  assert.equal(modelJob.uses, './.github/workflows/full-model-oci-acceptance.yml');
  assert.deepEqual(modelJob.needs, ['plan']);
  assert.equal(modelJob.if, "needs.plan.result == 'success' && needs.plan.outputs.full_model_oci == 'true'");
  assert.equal(modelJob['continue-on-error'], undefined);
  assert.equal(REQUIRED_VERIFICATION_JOBS.includes(modelJob.name), false);
  assert.equal(workflow.jobs.certification.needs.includes('full_model_oci'), true);
  assert.ok(!VERIFICATION_GROUPS['types-tests'].includes('requirements-trace'));
  assert.deepEqual(VERIFICATION_GROUPS['types-trace'], ['requirements-trace']);
  assert.equal(VERIFICATION_TASKS.filter(task => task === 'requirements-trace').length, 1);
  const strictdocSetup = workflow.jobs.types.steps.find(step => step.name === 'Install pinned StrictDoc and Chromium');
  const traceSelected = "matrix.group == 'trace'";
  assert.equal(strictdocSetup.if, traceSelected);
  for (const [files, expected] of [
    [['docs/verification/CI-CD.sdoc'], true],
    [['docs/design/DEVELOPMENT-PAGES-UX.sdoc'], true],
    [['docs/requirements/codexia.sgra'], true],
    [['docs/architecture/diagrams/screen-1.mmd'], true],
    [['docs/design/screen-catalog.json'], true],
    [['packages/persistence-postgres/tests/db-contract/runner.test.mjs'], true],
    [['docs/requirements/STRICTDOC-TRACEABILITY.sdoc'], true],
    [['scripts/strictdoc/verify.mjs'], true],
  ]) {
    assert.equal(
      createVerificationPlan({ files, event: 'pull_request', sha: 'a'.repeat(40), base: 'b'.repeat(40) }).tasks.includes(
        'requirements-trace',
      ),
      expected,
      `StrictDoc admission for ${files.join(', ')}`,
    );
  }
  assert.match(strictdocSetup.run, /bash scripts\/shared\/python-env\.sh create python/u);
  assert.match(strictdocSetup.run, /requirements\.lock\.txt/u);
  assert.doesNotMatch(strictdocSetup.run, /(?:-m pip|\/bin\/pip) install/u);
  assert.match(strictdocSetup.run, /playwright install --with-deps --only-shell chromium/u);
  assert.match(strictdocSetup.run, /wait "\$strictdoc_pid"/u);
  assert.match(strictdocSetup.run, /strictdoc_status != 0 \|\| browser_status != 0/u);
  const python = workflow.jobs.types.steps.find(step => step.uses?.startsWith('actions/setup-python@'));
  assert.equal(python.if, traceSelected);
  assert.ok(python.with['python-version'] || python.with['python-version-file'], 'Python must use a declared toolchain');
  const typesCheckout = workflow.jobs.types.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(typesCheckout.with['fetch-depth'], "${{ matrix.group == 'trace' && '0' || '1' }}");
  const groupRunner = readFileSync(new URL('../execution/group.mjs', import.meta.url), 'utf8');
  assert.match(groupRunner, /CODEXIA_CI_SOURCE_SHA:\s*sha/u);
  assert.match(groupRunner, /CODEXIA_CI_TASK:\s*task/u);
  assert.match(groupRunner, /CODEXIA_CI_REPORT_DIR:\s*path\.join\(reportDirectory, task\)/u);
  assert.equal(Object.hasOwn(fullModelWorkflow.on, 'workflow_call'), true);
  assert.equal(Object.hasOwn(fullModelWorkflow.on, 'pull_request'), false);
  const apiUnitJob = workflow.jobs.unit;
  assert.equal(apiUnitJob.env.CODEXIA_AUTH_TEST_DATABASE_URL, 'postgres://codexia:codexia@127.0.0.1:5432/codexia_auth_test');
  assert.equal(apiUnitJob.env.CODEXIA_AUTH_TEST_DISPOSABLE, '1');
  const dbImage = apiUnitJob.steps.find(step => step.name === 'Materialize pinned DB contract restore image');
  assert.equal(dbImage.if, "matrix.group == 'db' && contains(fromJSON(needs.plan.outputs.plan).tasks, 'db-contract')");
  assert.equal(dbImage['continue-on-error'], true);
  const validations = apiUnitJob.steps.find(step => step.name === 'Run selected validations');
  assert.equal(validations.env.CODEXIA_CI_DB_CONTRACT_IMAGE, '${{ steps.db_contract_image.outcome }}');
  assert.match(groupRunner, /task === 'db-contract'.*CODEXIA_CI_DB_CONTRACT_IMAGE !== 'success'/u);
  for (const [id, task] of [
    ['conformance_python', 'http-conformance'],
    ['mcp_conformance_setup', 'mcp-conformance'],
  ]) {
    assert.equal(
      apiUnitJob.steps.find(step => step.id === id).if,
      `matrix.group == 'db' && contains(fromJSON(needs.plan.outputs.plan).tasks, '${task}')`,
    );
  }
  assert.equal(dbImage.env.image, '${{ needs.plan.outputs.postgres_image }}');
  assert.match(dbImage.run, /podman pull "\$image"/);
  assert.ok(apiUnitJob.steps.indexOf(dbImage) < apiUnitJob.steps.findIndex(step => step.name === 'Run selected validations'));
  const authDatabase = apiUnitJob.steps.find(step => step.name === 'Create isolated Better Auth persistence database');
  assert.equal(authDatabase.if, "matrix.group == 'core' || matrix.group == 'modules' || matrix.group == 'api'");
  assert.equal(authDatabase.env.POSTGRES_CONTAINER, '${{ job.services.postgres.id }}');
  assert.match(authDatabase.run, /createdb -U codexia codexia_auth_test/u);
  const modelJobConfig = fullModelWorkflow.jobs['full-model-oci'];
  assert.ok(!Object.values(modelJobConfig.env).some(value => String(value).includes('${{ runner.')));
  for (const stepName of [
    'Download the real model files from their pinned revisions',
    'Fail on missing or altered model cache files',
    'Run the real Full model OCI lifecycle acceptance',
  ]) {
    const step = modelJobConfig.steps.find(item => item.name === stepName);
    assert.equal(step.env.CODEXIA_P13_MODEL_CACHE, '${{ runner.temp }}/codexia-p13-model-cache', stepName);
  }
  assert.equal(
    modelJobConfig.steps.find(item => item.name === 'Download the real model files from their pinned revisions').env.HF_HOME,
    '${{ runner.temp }}/huggingface-home',
  );
  const manifest = modelJobConfig.steps.find(item => item.id === 'model-manifest');
  assert.match(manifest.run, /sha256sum.*p13-model-files\.tsv/u);
  const restore = modelJobConfig.steps.find(item => item.id === 'model-cache');
  const save = modelJobConfig.steps.find(item => item.uses?.startsWith('actions/cache/save@'));
  assert.ok(restore.with.key.includes('steps.' + manifest.id + '.outputs.digest'), 'Model cache must bind the manifest digest');
  assert.equal(save.with.key, restore.with.key);
  assert.match(
    modelJobConfig.steps.find(item => item.name === 'Fail on missing or altered model cache files').run,
    /sha256sum --check --strict/u,
  );
  assert.equal(
    modelJobConfig.steps.find(item => item.uses?.startsWith('actions/checkout@')).with.ref,
    '${{ github.event.pull_request.head.sha || github.sha }}',
  );
});
test('HTTP contract sources select the dedicated unit and typecheck tasks', () => {
  const plan = createVerificationPlan({
    files: ['packages/http-contract/src/main.tsp'],
    event: 'pull_request',
    sha: 'a'.repeat(40),
    base: 'b'.repeat(40),
  });
  assert.equal(plan.mode, 'affected');
  assert.equal(plan.full_model_oci, true);
  assert.ok(plan.tasks.includes('unit-http-contract'));
  assert.ok(plan.tasks.includes('typecheck-http-contract'));
  assert.ok(plan.tasks.includes('test-types-packages'));
  assert.ok(plan.groups.includes('unit-core'));
  assert.ok(plan.groups.includes('types-sources'));
  assert.ok(plan.tasks.includes('oci-core') && plan.tasks.includes('oci-full'));
  assert.ok(matchesFullModelOciPath('packages/api/src/server.ts'));
  assert.ok(matchesFullModelOciPath('packages/http-contract/openapi/codexia.openapi.yaml'));
});
test('generator inputs select source-to-consumer validation even when generated outputs are absent from the diff', () => {
  for (const file of [
    'packages/http-contract/src/routes-auth.tsp',
    'packages/http-contract/tspconfig.yaml',
    'packages/http-contract/scripts/generate-openapi.mjs',
    'packages/http-contract/scripts/generated-file.mjs',
    'packages/http-contract/scripts/persisted-json-input.mjs',
  ]) {
    const plan = createVerificationPlan({ files: [file], event: 'pull_request', sha: 'a'.repeat(40), base: 'b'.repeat(40) });
    assert.equal(plan.mode, 'affected');
    for (const task of [
      'unit-http-contract',
      'unit-app',
      'unit-api',
      'unit-root',
      'typecheck-app',
      'typecheck-core-api',
      'test-types-app-e2e',
      'test-types-packages',
      'http-conformance',
      'requirements-trace',
      'swift-linux',
      'browser-core-core',
      'browser-full-core',
      'audit-core',
      'oci-core',
      'oci-full',
    ]) {
      assert.ok(plan.tasks.includes(task), file + ' selects ' + task);
    }
  }
});
test('profile callers start from plan and independent reusable profile graphs cannot wait on each other', () => {
  assert.match(workflow.concurrency.group, /github\.event\.pull_request\.number/u);
  assert.match(workflow.concurrency.group, /github\.run_id/u);
  assert.equal(workflow.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.jobs.plan.name, 'plan');
  for (const [id, job] of Object.entries(workflow.jobs).filter(
    ([id]) => !['plan', 'certification', 'full_model_oci', 'biome', 'profile_core', 'profile_full', 'repowise_coverage'].includes(id),
  )) {
    assert.deepEqual(job.needs, ['plan'], id);
    assert.match(job.if, /needs\.plan\.result == 'success'/);
    assert.equal(job['continue-on-error'], undefined, id);
    assert.equal(job.strategy['fail-fast'], false, id);
    assert.ok(job.steps.some(step => step.run?.includes('group.mjs')));
    assert.ok(job.steps.some(step => step.uses?.startsWith('actions/upload-artifact@') && step.if === 'always()'));
  }
  for (const profile of ['core', 'full']) {
    const caller = workflow.jobs[`profile_${profile}`];
    assert.deepEqual(caller.needs, ['plan']);
    assert.equal(caller.with.profile, profile);
    assert.deepEqual(profileWorkflow.jobs.browser.needs, ['build']);
  }
  assert.ok(workflow.jobs.certification.needs.includes('profile_core'));
  assert.ok(workflow.jobs.certification.needs.includes('profile_full'));
  const biome = workflow.jobs.biome;
  assert.deepEqual(biome.needs, ['plan']);
  assert.equal(biome.permissions['security-events'], 'write');
  assert.equal(biome.steps.find(step => step.name === 'Publish Biome Lint results to Code Scanning').with.category, 'biome-lint');
  const gate = workflow.jobs.certification;
  assert.equal(gate.if, '${{ always() && !cancelled() }}');
  assert.deepEqual(gate.needs.toSorted(), CERTIFICATION_DEPENDENCIES.toSorted());
  const planSelector = gate.steps.find(step => step.id === 'select-plan');
  const planDownload = gate.steps.find(step => step.name === 'Download selected plan by exact artifact ID');
  const evidenceSelector = gate.steps.find(step => step.id === 'select-evidence');
  const evidenceDownload = gate.steps.find(step => step.name === 'Download selected execution evidence by exact artifact ID');
  assert.ok(planSelector);
  assert.ok(planDownload);
  assert.match(planSelector.run, /node scripts\/ci\/certification\/select-plan\.mjs/);
  assert.equal(planSelector.env.GITHUB_RUN_ID, '${{ github.run_id }}');
  assert.equal(planSelector.env.CODEXIA_EXPECTED_SHA, '${{ github.event.pull_request.head.sha || github.sha }}');
  assert.ok(evidenceSelector);
  assert.match(evidenceSelector.run, /node scripts\/ci\/certification\/select-evidence\.mjs/);
  assert.equal(evidenceSelector.env.GITHUB_RUN_ID, '${{ github.run_id }}');
  assert.equal(evidenceSelector.env.CODEXIA_CI_INVENTORY_PATH, '${{ steps.select-plan.outputs.inventory-path }}');
  assert.equal(evidenceSelector.env.CODEXIA_EXPECTED_SHA, '${{ github.event.pull_request.head.sha || github.sha }}');
  assert.ok(evidenceDownload);
  for (const download of [planDownload, evidenceDownload]) {
    assert.equal(download.run, 'node scripts/ci/evidence/download-artifacts.mjs');
    assert.equal(download.env.GH_TOKEN, '${{ github.token }}');
    assert.equal(download.env.CODEXIA_EXPECTED_SHA, planSelector.env.CODEXIA_EXPECTED_SHA);
    assert.equal(download.env.CODEXIA_CI_INVENTORY_PATH, '${{ steps.select-plan.outputs.inventory-path }}');
  }
  assert.equal(planDownload.env.CODEXIA_CI_ARTIFACT_IDS, '${{ steps.select-plan.outputs.artifact-id }}');
  assert.equal(planDownload.env.CODEXIA_CI_ARTIFACT_DIR, '${{ runner.temp }}/ci-plan');
  assert.equal(planDownload.env.CODEXIA_CI_ARTIFACT_KIND, 'plan');
  assert.equal(evidenceDownload.env.CODEXIA_CI_ARTIFACT_IDS, '${{ steps.select-evidence.outputs.artifact-ids }}');
  assert.equal(evidenceDownload.env.CODEXIA_CI_ARTIFACT_DIR, '${{ runner.temp }}/ci-evidence');
  assert.equal(evidenceDownload.env.CODEXIA_CI_ARTIFACT_KIND, 'evidence');
  assert.ok(gate.steps.indexOf(planSelector) < gate.steps.indexOf(planDownload));
  assert.ok(gate.steps.indexOf(planDownload) < gate.steps.indexOf(evidenceSelector));
  assert.ok(gate.steps.indexOf(evidenceSelector) < gate.steps.indexOf(evidenceDownload));
});
test('browser groups retain immutable runtime and restore the exact producer before running selected shards', () => {
  const browser = profileWorkflow.jobs.browser;
  const { chromium: chromiumDigest } = PLAYWRIGHT_IMAGE_DIGESTS;
  assert.deepEqual(Object.keys(PLAYWRIGHT_IMAGE_DIGESTS), ['chromium']);
  assert.match(chromiumDigest, /^sha256:[0-9a-f]{64}$/u);
  const runtime = profileWorkflow.jobs.build;
  assert.equal(browser.container, undefined);
  assert.equal(runtime.permissions.packages, undefined);
  assert.equal(browser.permissions.packages, 'read');
  assert.ok(!runtime.steps.some(step => /mksquashfs|chromium\.squashfs/u.test(step.run ?? '')));
  assert.equal(runtime.outputs, undefined);
  assert.equal(CHROMIUM_SQUASHFS.sourceImageDigest, chromiumDigest);
  assert.match(CHROMIUM_SQUASHFS.sha256, /^[0-9a-f]{64}$/u);
  const download = browser.steps.find(step => step.name === 'Pull pinned Chromium SquashFS OCI artifact');
  const mount = browser.steps.find(step => step.name === 'Verify and mount read-only Chromium SquashFS');
  const pins = browser.steps.find(step => step.id === 'chromium-pins');
  const checkout = browser.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  const node = browser.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
  assert.ok(pins, 'Browser setup must project the canonical Chromium pins');
  assert.equal(node.with['node-version-file'], '.node-version');
  assert.ok(browser.steps.indexOf(checkout) < browser.steps.indexOf(node));
  assert.ok(browser.steps.indexOf(node) < browser.steps.indexOf(pins));
  assert.ok(browser.steps.indexOf(pins) < browser.steps.indexOf(download));
  assert.equal(download.env.BUNDLE_REFERENCE, ghaExpression('steps.chromium-pins.outputs.reference'));
  assert.match(CHROMIUM_SQUASHFS.reference, /^ghcr\.io\/yohn-jp\/codexia\/chromium-squashfs@sha256:[0-9a-f]{64}$/u);
  const oras = browser.steps.find(step => step.name === 'Install pinned ORAS');
  assert.ok(browser.steps.indexOf(oras) < browser.steps.indexOf(download));
  assert.match(oras.run, /install-oras\.sh/u);
  assert.match(download.run, /timeout 60s .* pull/u);
  const publication = parse(readFileSync(new URL('../../../.github/workflows/playwright-image-variants.yml', import.meta.url), 'utf8'));
  const publish = publication.jobs.publish;
  const bundleProducer = publish.steps.find(step => step.name === 'Publish Chromium SquashFS OCI artifact');
  assert.equal(publish.permissions.packages, 'write');
  assert.equal(bundleProducer.if, "github.repository == 'yohn-jp/codexia' && github.ref == 'refs/heads/main'");
  assert.match(bundleProducer.run, /publish-squashfs\.sh/u);
  assert.match(bundleProducer.run, /containerimage\.digest/u);
  assert.ok(!publication.jobs['verify-ubuntu'].steps.some(step => step.run?.includes('publish-squashfs.sh')));
  assert.equal(mount.env.EXPECTED_DIGEST, ghaExpression('steps.chromium-pins.outputs.sha256'));
  assert.ok(browser.steps.indexOf(download) < browser.steps.indexOf(mount));
  assert.ok(mount.run.indexOf('sha256sum --check') < mount.run.indexOf('sudo mount'));
  const selected = browser.steps.find(step => step.name === 'Run selected validations');
  assert.equal(mount.id, 'chromium-input');
  assert.ok(browser.steps.indexOf(mount) < browser.steps.indexOf(selected));
  assert.match(
    selected.if,
    /steps\.chromium-input\.outcome == 'success'/u,
    'no browser validation may start after a failed Chromium input',
  );
  assert.match(mount.run, /loop,ro,nodev,nosuid/u);
  assert.deepEqual(browser.services.postgres.ports, ['127.0.0.1:5432:5432']);
  const alias = browser.steps.find(step => step.name === 'Bind canonical PostgreSQL fixture name to loopback');
  assert.match(alias.run, /getent ahosts postgres/u);
  assert.match(alias.run, /127\.0\.0\.1 postgres/u);
  assert.equal(browser.env.CODEXIA_E2E_DATABASE_URL, 'postgres://codexia:codexia@postgres:5432/codexia_test');
  assert.ok(browser.steps.indexOf(alias) < browser.steps.indexOf(download));
  assert.equal(browser.env.CODEXIA_CI_BROWSER_GROUP, '${{ matrix.group }}');
  assert.equal(browser.env.CODEXIA_PLAYWRIGHT_IMAGE_DIGEST, undefined);
  const pinDirectory = mkdtempSync(path.join(tmpdir(), 'codexia-browser-pins-'));
  try {
    const outputs = path.join(pinDirectory, 'output');
    const environment = path.join(pinDirectory, 'env');
    execFileSync('bash', ['-e', '-c', pins.run], {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)),
      env: { ...process.env, GITHUB_OUTPUT: outputs, GITHUB_ENV: environment },
    });
    assert.equal(readFileSync(outputs, 'utf8'), `reference=${CHROMIUM_SQUASHFS.reference}\nsha256=${CHROMIUM_SQUASHFS.sha256}\n`);
    assert.equal(readFileSync(environment, 'utf8'), `CODEXIA_PLAYWRIGHT_IMAGE_DIGEST=${chromiumDigest}\n`);
  } finally {
    rmSync(pinDirectory, { recursive: true, force: true });
  }
  const diagnostics = browser.steps.find(
    step => step.uses?.startsWith('actions/upload-artifact@') && step.with.name.startsWith('playwright-failure-'),
  );
  assert.ok(diagnostics);
  assert.equal(diagnostics.if, 'always()');
  assert.match(
    diagnostics.with.name,
    /playwright-failure-\$\{\{ matrix\.group \}\}-\$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/,
  );
  assert.match(diagnostics.with.path, /tests\/e2e\/test-results\/\*\*\/trace\.zip/);
  assert.match(diagnostics.with.path, /tests\/e2e\/test-results\/\*\*\/error-context\.md/);
  assert.match(diagnostics.with.path, /tests\/e2e\/test-results\/\*\*\/journal-draft-\*-diagnostic\.json/);
  assert.equal(diagnostics.with['if-no-files-found'], 'ignore');
  const runnerIndex = browser.steps.findIndex(step => step.run?.includes('group.mjs'));
  const diagnosticsIndex = browser.steps.indexOf(diagnostics);
  const reportIndex = browser.steps.findIndex(
    step => step.uses?.startsWith('actions/upload-artifact@') && step.with.name.startsWith('ci-evidence-browser-'),
  );
  assert.ok(runnerIndex < diagnosticsIndex && diagnosticsIndex < reportIndex);
  const runner = readFileSync(new URL('../execution/group.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(runner, /(?:apt(?:-get)?\s|playwright install|--with-deps)/);
  assert.equal(browser.if, "needs.build.result == 'success' && inputs.browser != '[]'");
  const restore = browser.steps.find(step => step.id === 'restore-profile');
  assert.ok(restore);
  assert.match(restore.run, /profile-artifact\.mjs restore/);
  assert.equal(browser.permissions['actions'], 'read');
  assert.match(restore.run, /\$CODEXIA_CI_PROFILE_RECEIPT/);
  assert.ok(browser.steps.indexOf(restore) < runnerIndex);
  assert.equal(browser.steps[runnerIndex].env.CODEXIA_CI_PROFILE_RESTORE, '${{ steps.restore-profile.outcome }}');
  assert.equal(restore.env.CODEXIA_CI_PROFILE_RECEIPT, browser.steps[runnerIndex].env.CODEXIA_CI_PROFILE_RECEIPT);
  assert.equal(browser.steps[runnerIndex].env.CODEXIA_CI_PROFILE_RESTORE, '${{ steps.restore-profile.outcome }}');
  assert.ok(browser.steps.indexOf(restore) < runnerIndex);
  const producer = profileWorkflow.jobs.build.steps.find(step => step.run?.includes('profile-artifact.mjs pack'));
  assert.ok(producer);
  assert.ok(
    profileWorkflow.jobs.build.steps.some(
      step => step.uses?.startsWith('actions/upload-artifact@') && step.with.name === 'ci-profile-build-${{ inputs.profile }}',
    ),
  );
  assert.doesNotMatch(runner, /run\('pnpm', \['build'\], \{ CODEXIA_PROFILE: group/);
  assert.match(runner, /run-shard\.mjs.*--prebuilt/);
});

test('every browser runtime requires only Chromium', () => {
  for (const profile of PROFILES) {
    for (const group of Object.keys(VERIFICATION_GROUPS).filter(group => group.startsWith(`browser-${profile}-`))) {
      const requirements = browserRuntimeRequirements(group);
      assert.deepEqual(requirements.projects, new Set(['chromium']));
      assert.equal(requirements.imageDigest, PLAYWRIGHT_IMAGE_DIGESTS.chromium);
    }
    assert.throws(() => browserRuntimeRequirements(`browser-${profile}-webkit`), /Unknown CI browser group/u);
    assert.ok(VERIFICATION_GROUPS[`browser-${profile}-ui-v1`].includes(`browser-${profile}-ui-v1`));
  }
  assert.throws(() => browserRuntimeRequirements('browser-preview-writing'), /Unknown CI browser group/u);
});

test('browser consumers report blocked tasks without launching a child on missing or foreign producer proof', t => {
  const cwd = fileURLToPath(new URL('../../../', import.meta.url));
  const sha = execFileSync('git', ['-c', `safe.directory=${cwd}`, 'rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  const plan = createVerificationPlan({ files: null, event: 'workflow_dispatch', sha });
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-browser-producer-proof-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const planFile = path.join(directory, 'plan.json');
  const receiptFile = path.join(directory, 'profile.json');
  writeFileSync(planFile, JSON.stringify(plan));
  writeFileSync(receiptFile, JSON.stringify({ profile: 'core', sourceSha: '0'.repeat(40) }));

  for (const [restore, failure] of [
    ['failure', /Profile build\/restore prerequisite failed/u],
    ['success', /Profile receipt source mismatch/u],
  ]) {
    const reportDirectory = path.join(directory, restore);
    const result = spawnSync(process.execPath, ['scripts/ci/execution/group.mjs', 'browser-core-writing'], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        CODEXIA_CI_PLAN_PATH: planFile,
        CODEXIA_CI_REPORT_DIR: reportDirectory,
        CODEXIA_CI_PROFILE_RESTORE: restore,
        CODEXIA_CI_PROFILE_RECEIPT: receiptFile,
        CODEXIA_CI_BROWSER_GROUP: 'invalid-test-lane',
        GITHUB_RUN_ID: '7',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'browser',
        GITHUB_WORKFLOW_REF: 'fixture/verify.yml@main',
        GITHUB_WORKFLOW_SHA: sha,
        GITHUB_STEP_SUMMARY: '',
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(readFileSync(path.join(reportDirectory, 'report.json'), 'utf8'));
    assert.ok(report.results.some(task => task.task === 'browser-core-core'));
    assert.deepEqual(report.producerInventory.groupInvocations, []);
    for (const task of report.results) {
      assert.equal(task.status, 'blocked', task.task);
      assert.match(task.error, failure);
      assert.deepEqual(task.invocations, []);
    }
  }
});
test('all source checkouts bind exact PR head/main source without persisted credentials', () => {
  for (const job of Object.values(workflow.jobs).filter(job => !job.uses)) {
    const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.equal(
      checkout.with.ref,
      job.name === 'repowise-coverage'
        ? ghaExpression('github.event.pull_request.head.sha')
        : ghaExpression('github.event.pull_request.head.sha || github.sha'),
    );
    assert.equal(checkout.with['persist-credentials'], false);
    if (job.name === 'repowise-coverage') continue;
    const execution = job.steps.find(step =>
      /node scripts\/ci\/(?:impact\/plan|execution\/group|certification\/certify)\.mjs/.test(step.run ?? ''),
    );
    assert.equal(execution.env.CODEXIA_CI_PLAN_PATH, '${{ runner.temp }}/ci-plan/ci-plan.json');
    for (const step of job.steps.filter(step => step.uses?.startsWith('actions/download-artifact@') && step.with.name === 'ci-plan')) {
      assert.equal(step.with.path, '${{ runner.temp }}/ci-plan');
    }
  }
});

test('every default browser spec is assigned exactly one Chromium shard', () => {
  const directory = fileURLToPath(new URL('../../../tests/e2e/', import.meta.url));
  const discover = current =>
    readdirSync(current, { withFileTypes: true }).flatMap(entry => {
      const full = path.join(current, entry.name);
      return entry.isDirectory() && entry.name !== 'test-results'
        ? discover(full)
        : entry.isFile() && /\.spec\.tsx?$/.test(entry.name)
          ? [path.relative(directory, full)]
          : [];
    });
  const specs = discover(directory);
  assert.deepEqual(
    specs.toSorted(),
    BROWSER_SHARDS.filter(shard => shard.project === 'chromium')
      .map(shard => shard.file)
      .toSorted(),
  );
  assert.deepEqual(new Set(BROWSER_SHARDS.map(shard => shard.project)), new Set(['chromium']));
  const config = readFileSync(new URL('../../../tests/e2e/playwright.config.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(config, /testIgnore/u);
  assert.match(config, /fullyParallel: false/);
  assert.match(config, /workers: 1/);
});

test('browser lanes cover each profile and use compatible browser images', () => {
  for (const profile of PROFILES) {
    const prefix = `browser-${profile}-`;
    const tasks = Object.entries(VERIFICATION_GROUPS)
      .filter(([group]) => group.startsWith(prefix))
      .flatMap(([, tasks]) => tasks);
    assert.deepEqual(tasks.toSorted(), BROWSER_SHARDS.map(shard => prefix + shard.id).toSorted());
  }
});

test('compact PR proof is resolved for main or queue, skips heavy families and independently certifies', async () => {
  const { REUSED_MAIN_SKIPPED_JOBS, REUSED_MAIN_CERT_STEP } = await import('../../release/components/policy.mjs');
  const plan = workflow.jobs.plan;
  const reuse = plan.steps.find(step => step.id === 'reuse');
  assert.equal(
    reuse.if,
    "github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/main' && fromJSON(steps.select.outputs.plan).configurationIdentity == null)",
  );
  assert.match(reuse.if, /configurationIdentity == null/u, 'Production-configured main must never reuse fixture-certified PR proof');
  assert.equal(reuse.run, 'node scripts/ci/certification/reuse-merged-pr.mjs plan');
  assert.equal(plan.permissions.actions, 'read');
  assert.equal(plan.permissions['pull-requests'], 'read');
  const families = CERTIFICATION_DEPENDENCIES.filter(id => id !== 'plan' && id !== 'full_model_oci');
  for (const name of families) assert.match(workflow.jobs[name].if, /needs\.plan\.outputs\.reuse != 'true'/);
  assert.deepEqual(
    REUSED_MAIN_SKIPPED_JOBS,
    ['full_model_oci', ...families].map(name => workflow.jobs[name].name),
  );
  const gate = workflow.jobs.certification;
  assert.equal(gate.permissions['pull-requests'], 'read');
  const reused = gate.steps.find(step => step.name === REUSED_MAIN_CERT_STEP);
  assert.equal(reused.if, "needs.plan.outputs.reuse == 'true' && github.event_name == 'push'");
  const queued = gate.steps.find(step => step.name === 'Certify reused exact-tree queue proof');
  assert.equal(queued.if, "needs.plan.outputs.reuse == 'true' && github.event_name == 'merge_group'");
  assert.equal(queued.run, 'node scripts/ci/certification/reuse-merged-pr.mjs certify');
  assert.equal(reused.run, 'node scripts/ci/certification/reuse-merged-pr.mjs certify');
  assert.equal(reused.env.CODEXIA_REUSE_RECEIPT, undefined);
  assert.equal(
    gate.steps.find(step => step.name === 'Certify every required exact-source matrix element').if,
    "needs.plan.outputs.reuse != 'true'",
  );
  assert.equal(
    gate.steps.some(step => step.with?.name === 'ci-reuse-proof'),
    false,
  );
});

test('independent main verification reuses exact PR proof without disabling PR or manual execution', async () => {
  const { DEDICATED_PROOFS } = await import('../certification/reuse-merged-pr.mjs');
  for (const [filename, proof] of Object.entries(DEDICATED_PROOFS)) {
    const definition = parse(readFileSync(new URL('../../../' + filename, import.meta.url), 'utf8'));
    const job = Object.values(definition.jobs)[0];
    const gate = job.steps.find(step => step.id === 'reuse');
    const install = job.steps.find(step => step.name === 'Install frozen CI evidence dependencies');
    assert.ok(install && job.steps.indexOf(install) < job.steps.indexOf(gate), filename);
    assert.equal(install.if, gate.if);
    assert.equal(gate.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
    assert.equal(gate.run, 'node scripts/ci/certification/reuse-merged-pr.mjs dedicated');
    assert.equal(job.permissions.actions, 'read');
    assert.equal(job.permissions['pull-requests'], 'read');
    for (const step of job.steps.slice(job.steps.indexOf(gate) + 1)) assert.match(step.if, /steps\.reuse\.outputs\.eligible != 'true'/);
    for (const name of proof.steps)
      assert.ok(
        job.steps.some(step => step.name === name),
        name,
      );
    if (!filename.endsWith('full-model-oci-acceptance.yml')) assert.equal(job.name, proof.job);
  }
  assert.deepEqual(workflow.jobs.full_model_oci.permissions, { contents: 'read', actions: 'read', 'pull-requests': 'read' });
});

test('release workflow_run dispatch is main-only while PR artifact builds and main provenance gates remain intact', () => {
  for (const filename of ['backend-release.yml', 'frontend-release.yml']) {
    const definition = parse(readFileSync(new URL('../../../.github/workflows/' + filename, import.meta.url), 'utf8'));
    assert.deepEqual(definition.on.workflow_run.workflows, ['Verify Codexia']);
    assert.deepEqual(definition.on.workflow_run.types, ['completed']);
    assert.deepEqual(definition.on.workflow_run.branches, ['main']);
    assert.deepEqual(definition.on.pull_request.branches, ['main'], 'PR validation must remain enabled');
    const admission = definition.jobs.source;
    for (const required of [
      "github.event_name == 'workflow_run'",
      "github.event.workflow_run.event == 'push'",
      "github.event.workflow_run.head_branch == 'main'",
      "github.event.workflow_run.conclusion == 'success'",
      'github.event.workflow_run.repository.full_name == github.repository',
      'github.event.workflow_run.head_repository.full_name == github.repository',
    ])
      assert.ok(admission.if.includes(required), `${filename} must retain source authorization: ${required}`);
  }
});

test('Passkey bootstrap remains in the canonical browser verification graph', () => {
  assert.ok(VERIFICATION_TASKS.includes('browser-core-passkey-bootstrap'));
  assert.ok(Object.values(VERIFICATION_GROUPS).some(tasks => tasks.includes('browser-core-passkey-bootstrap')));
});

test('active Python installers share the pinned environment recipe and retain their workflow admissions', () => {
  const helper = 'scripts/shared/python-env.sh';
  const readWorkflow = name => parse(readFileSync(new URL('../../../.github/workflows/' + name, import.meta.url), 'utf8'));
  const active = [
    'verify.yml',
    'repository-audit.yml',
    'ansible-base-secrets.yml',
    'ansible-host.yml',
    'push-host.yml',
    'push-app-lifecycle.yml',
    'production-bootstrap.yml',
    'production-preflight.yml',
    'backend-deployment-handoff.yml',
    'deployment-config.yml',
    'full-model-oci-acceptance.yml',
    'ios-api.yml',
    'ios-editor.yml',
  ];
  for (const name of active) {
    const definition = readWorkflow(name);
    const steps = Object.values(definition.jobs).flatMap(job => job.steps ?? []);
    const runs = steps.flatMap(step =>
      ['./.github/actions/generate-swift-api', '$/.github/actions/generate-swift-api'].includes(step.uses)
        ? parse(readFileSync(new URL('../../../.github/actions/generate-swift-api/action.yml', import.meta.url), 'utf8')).runs.steps.map(
            item => item.run ?? '',
          )
        : [step.run ?? ''],
    );
    assert.ok(
      runs.some(run => run.includes(helper)),
      name,
    );
    assert.ok(
      runs.every(run => !/(?:-m pip|\/bin\/pip) install/u.test(run)),
      name,
    );
    for (const event of ['pull_request', 'push']) {
      const paths = definition.on[event]?.paths;
      if (paths) assert.ok(paths.includes(helper), name + ' ' + event);
    }
  }
  const backup = readWorkflow('push-backup.yml');
  for (const event of ['pull_request', 'push']) assert.ok(backup.on[event].paths.includes(helper));
  const s3 = readFileSync(new URL('../../../deploy/backup/install-s3-runtime.sh', import.meta.url), 'utf8');
  assert.ok(s3.includes(helper + '" ensure python3'));
  assert.ok(s3.includes('--require-hashes --reinstall'));
  assert.equal(matchesFullModelOciPath(helper), true);
  const plan = createVerificationPlan({ files: [helper], event: 'pull_request', sha: 'a'.repeat(40), base: 'b'.repeat(40) });
  assert.ok(plan.tasks.includes('requirements-trace'));
  assert.equal(plan.full_model_oci, true);
});

test('all workflow checkouts obey the canonical acquisition and history-exception policy', () => {
  const directory = new URL('../../../.github/workflows/', import.meta.url);
  let count = 0;
  for (const file of readdirSync(directory).filter(name => name.endsWith('.yml'))) {
    const source = readFileSync(new URL(file, directory), 'utf8');
    const definition = parse(source);
    for (const [jobName, job] of Object.entries(definition.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (!String(step.uses ?? '').startsWith('actions/checkout@')) continue;
        count++;
        assert.equal(step.with?.['persist-credentials'], false, file + '/' + jobName + ' must not persist credentials');
        assert.notEqual(step.with?.['allow-unsafe-pr-checkout'], true, file + '/' + jobName + ' cannot opt in to unsafe PR checkout');
        assert.ok(
          !step.with?.filter || !step.with?.['sparse-checkout'],
          file + '/' + jobName + ' cannot combine conflicting action-level blob filters and sparse checkout',
        );
        const depth = step.with?.['fetch-depth'];
        assert.ok(
          depth === undefined || [0, 1, 2].includes(depth) || (typeof depth === 'string' && /^\$\{\{[\s\S]+\}\}$/u.test(depth)),
          file + '/' + jobName + ' uses an undocumented fetch-depth',
        );
      }
    }
    for (const line of source.split('\n')) {
      if (/^\s*fetch-depth:\s*(?:0\b|\$\{\{.*['"]0['"].*\}\})/u.test(line)) {
        assert.match(line, /# checkout-history: \S/u, file + ' must justify every full-history checkout');
      }
    }
  }
  assert.ok(count > 0, 'Expected workflow checkout inventory');

  const audit = parse(readFileSync(new URL('repository-audit.yml', directory), 'utf8'));
  const verify = parse(readFileSync(new URL('verify.yml', directory), 'utf8'));
  for (const job of ['audit', 'architecture', 'reference']) {
    assert.equal(
      audit.jobs[job].steps.find(step => step.uses?.startsWith('actions/checkout@')).with['fetch-depth'],
      1,
      'Current-source-only Pages producer must use shallow checkout: ' + job,
    );
  }
  assert.equal(
    verify.jobs.biome.steps.find(step => step.uses?.startsWith('actions/checkout@')).with['fetch-depth'],
    0,
    'Biome requires the planned comparison base Git object',
  );
  for (const job of ['specification', 'pack']) {
    assert.equal(
      audit.jobs[job].steps.find(step => step.uses?.startsWith('actions/checkout@')).with['fetch-depth'],
      0,
      'Historical Pages proof must retain full history: ' + job,
    );
  }
  for (const job of ['plan', 'certification']) {
    const checkout = verify.jobs[job].steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with['fetch-depth'], 0);
    assert.equal(checkout.with['sparse-checkout'], 'scripts\n.node-version\n');
  }
});

// Workflow-local engine setup must not reintroduce copies of the shared contract.
test('product Podman operations have one owner and GHCR login stays in the common action', () => {
  const root = new URL('../../../', import.meta.url);
  const directory = new URL('.github/workflows/', root);
  const owner = readFileSync(new URL('scripts/shared/podman.sh', root), 'utf8');
  const action = parse(readFileSync(new URL('.github/actions/product-podman/action.yml', root), 'utf8'));
  assert.equal(action.runs.using, 'composite');
  assert.match(action.runs.steps[0].run, /source .*scripts\/shared\/podman\.sh/u);
  assert.match(action.runs.steps[0].run, /codexia_podman_login_ghcr/u);
  assert.match(owner, /podman build --format docker --platform linux\/amd64/u);
  let consumers = 0;
  for (const name of readdirSync(directory).filter(file => /\.ya?ml$/u.test(file))) {
    const definition = parse(readFileSync(new URL(name, directory), 'utf8'));
    for (const job of Object.values(definition.jobs)) {
      for (const step of job.steps ?? []) {
        assert.doesNotMatch(step.run ?? '', /\bpodman login\s+ghcr\.io\b/u, name);
        if (step.uses !== './.github/actions/product-podman') continue;
        if (step.with?.['registry-login'] !== 'true') continue;
        assert.ok(step.env?.GHCR_TOKEN, name + ' must explicitly provide the job-scoped token');
        consumers += 1;
      }
    }
  }
  assert.ok(consumers > 0, 'the common action must have real registry consumers');
});

test('Repowise native service image is deterministically derived from the Quadlet without changing the job', () => {
  const source = readFileSync(new URL('../../../deploy/quadlet/codexia-db.container', import.meta.url), 'utf8');
  const content = readFileSync(new URL('../../../.github/workflows/repowise-runtime-evidence.yml', import.meta.url), 'utf8');
  const expected = /^Image=(docker\.io\/library\/postgres:17-bookworm@sha256:[a-f0-9]{64})$/mu.exec(source)?.[1];
  assert.ok(expected, 'The Quadlet must pin exactly one official PostgreSQL 17 image');
  assert.equal(synchronizeRepowisePostgres(content, source), content, 'Regenerate the native service pin from Quadlet');
  const definition = parse(content);
  const service = definition.jobs['runtime-evidence'].services.postgres;
  assert.equal(service.image, expected);
  // Changing only the source must regenerate this derived service pin.
  const changedSource = source.replace(/^Image=.*$/mu, `Image=docker.io/library/postgres:17-bookworm@sha256:${'f'.repeat(64)}`);
  const generated = synchronizeRepowisePostgres(content, changedSource);
  assert.notEqual(generated, content);
  assert.equal(parse(generated).jobs['runtime-evidence'].services.postgres.image, /^Image=(\S+)$/mu.exec(changedSource)?.[1]);
  assert.throws(() => synchronizeRepowisePostgres(content, source + '\nImage=' + expected), /exactly one/);
  assert.deepEqual(definition.on, { push: { branches: ['main'] }, workflow_dispatch: null });
  assert.ok(definition.jobs['runtime-evidence'].steps.every(step => !/podman run|docker run/u.test(step.run ?? '')));
});
