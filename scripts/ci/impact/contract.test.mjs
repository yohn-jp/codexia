import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserRuntimeRequirements, PLAYWRIGHT_IMAGE_DIGESTS } from '../browser/image-digests.mjs';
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
  const sarif = biomeJob.steps.find(step => step.uses?.startsWith('github/codeql-action/upload-sarif@'));
  assert.equal(sarif?.with.category, 'biome-lint');
  assert.equal(sarif.if, 'always()');
  assert.equal(sarif.with.sha, `\${{ github.event.pull_request.head.sha || github.sha }}`);
  assert.ok(
    biomeJob.steps
      .slice(0, biomeJob.steps.indexOf(sarif))
      .some(
        step => step.env?.CODEXIA_CI_REPORT_DIR && sarif.with.sarif_file === `${step.env.CODEXIA_CI_REPORT_DIR}/biome-ci/biome-lint.sarif`,
      ),
  );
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
    assert.equal(workflow.jobs[family].strategy.matrix[axis], `\${{ fromJSON(needs.plan.outputs.${family}) }}`);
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
  const strictdocSetup = workflow.jobs.types.steps.find(step => step.run?.includes('scripts/strictdoc/requirements.lock.txt'));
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
  // Exercise the workflow shell without installing either dependency.
  for (const [strictdoc, chromium] of [
    [0, 0],
    [17, 0],
    [0, 23],
  ]) {
    const result = spawnSync(
      'bash',
      [
        '-c',
        `
      PATH=/nonexistent
      bash() { return "$STRICTDOC_EXIT"; }
      pnpm() { return "$CHROMIUM_EXIT"; }
      ${strictdocSetup.run}
    `,
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          STRICTDOC_EXIT: String(strictdoc),
          CHROMIUM_EXIT: String(chromium),
          RUNNER_TEMP: '/isolated-runner',
          GITHUB_ENV: '/dev/null',
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status === 0, strictdoc === 0 && chromium === 0, `StrictDoc=${strictdoc}, Chromium=${chromium}: ${result.stderr}`);
  }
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
  const dbImage = apiUnitJob.steps.find(step => step.id === 'db_contract_image');
  assert.equal(dbImage.if, "matrix.group == 'db' && contains(fromJSON(needs.plan.outputs.plan).tasks, 'db-contract')");
  assert.equal(dbImage['continue-on-error'], true);
  const validations = apiUnitJob.steps.find(step => step.env?.CODEXIA_CI_DB_CONTRACT_IMAGE);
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
  assert.ok(apiUnitJob.steps.indexOf(dbImage) < apiUnitJob.steps.indexOf(validations));
  const authDatabase = apiUnitJob.steps.find(step => step.env?.POSTGRES_CONTAINER);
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
  assert.ok(restore.with.key.includes(`steps.${manifest.id}.outputs.digest`), 'Model cache must bind the manifest digest');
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
      assert.ok(plan.tasks.includes(task), `${file} selects ${task}`);
    }
  }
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

// Workflow-local engine setup must not reintroduce copies of the shared contract.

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
  assert.throws(() => synchronizeRepowisePostgres(content, `${source}\nImage=${expected}`), /exactly one/);
  assert.deepEqual(definition.on, { push: { branches: ['main'] }, workflow_dispatch: null });
  assert.ok(definition.jobs['runtime-evidence'].steps.every(step => !/podman run|docker run/u.test(step.run ?? '')));
});
