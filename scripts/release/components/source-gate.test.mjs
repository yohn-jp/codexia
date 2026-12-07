import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { selectReleaseSource, verifiedReleaseEvent, frontendPushConfigMatches } from './source-gate.mjs';
import { createVerificationPlan } from '../../ci/impact/plan.mjs';
import { deploymentConfigIdentity } from '../../deployment/bootstrap/public-env.mjs';

const sha='a'.repeat(40);
const run={id:123,run_attempt:1,path:'.github/workflows/verify.yml',event:'push',head_branch:'main',
  head_sha:sha,status:'completed',conclusion:'success',
  repository:{full_name:'yohn-jp/codexia', id:100, owner:{id:50}},head_repository:{full_name:'yohn-jp/codexia', id:100, owner:{id:50}}};
const env={GITHUB_EVENT_NAME:'workflow_run',GITHUB_REF:'refs/heads/main',GITHUB_REPOSITORY:'yohn-jp/codexia',
  GITHUB_REPOSITORY_ID:'100', GITHUB_REPOSITORY_OWNER_ID:'50', CODEXIA_SOURCE_SHA:sha,CODEXIA_VERIFY_RUN_ID:'123'};

test('only exact successful main Verify completion can authorize a privileged release',()=>{
  assert.equal(verifiedReleaseEvent({workflow_run:run},env,sha),run);
  for(const altered of [
    {event:'pull_request'}, {head_branch:'feature'}, {path:'.github/workflows/other.yml'},
    {head_sha:'b'.repeat(40)}, {status:'in_progress',conclusion:null},
    {conclusion:'failure'}, {repository:{full_name:'attacker/codexia'}},
    {head_repository:{full_name:'attacker/codexia'}}, {id:124},
  ]) assert.throws(()=>verifiedReleaseEvent({workflow_run:{...run,...altered}},env,sha));
  assert.throws(()=>verifiedReleaseEvent({workflow_run:run},{...env,GITHUB_REF:'refs/pull/123/merge'},sha));
  assert.throws(()=>verifiedReleaseEvent({workflow_run:run},env,'b'.repeat(40)));
});

test('manual full Verify never gains privileged push publication authority', () => {
  const manual = { ...run, event: 'workflow_dispatch' };
  assert.throws(() => verifiedReleaseEvent({ workflow_run: manual }, env, sha));
  assert.equal(verifiedReleaseEvent({ workflow_run: manual }, env, sha,
    { allowFrontendCandidate: true }), manual);
  assert.throws(() => verifiedReleaseEvent({ workflow_run: { ...manual, head_branch: 'feature' } },
    env, sha, { allowFrontendCandidate: true }));
});

test('config-only main changes invalidate earlier push certification without relaxing the source gate', () => {
  const origin = 'https://codexia.example.test';
  const host = 'codexia-ssh.example.test';
  const cfg = { ...env, CODEXIA_PUBLIC_ORIGIN: origin, CODEXIA_MANAGEMENT_HOSTNAME: host };
  const configId = deploymentConfigIdentity({ repositoryId: 100, ownerId: 50 }, origin, host);
  const plan = createVerificationPlan({ files: null, event: 'push', sha, configurationIdentity: configId });
  assert.equal(frontendPushConfigMatches(plan, cfg), true);
  assert.equal(frontendPushConfigMatches(plan, { ...cfg, CODEXIA_MANAGEMENT_HOSTNAME: 'other.example.test' }), false);
  assert.equal(frontendPushConfigMatches(createVerificationPlan({ files: null, event: 'push', sha }), cfg), false);
  assert.equal(frontendPushConfigMatches(createVerificationPlan({ files: null, event: 'pull_request', sha }), cfg), false);
});

test('full main verification persists the real push boundary as release evidence', t => {
  const directory=mkdtempSync(path.join(tmpdir(),'codexia-verification-boundary-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const eventPath=path.join(directory,'event.json');
  const planPath=path.join(directory,'plan.json');
  const before='b'.repeat(40);
  writeFileSync(eventPath,JSON.stringify({before,after:sha,ref:'refs/heads/main'}));
  execFileSync(process.execPath,[fileURLToPath(new URL('../../ci/impact/plan.mjs',import.meta.url))],{env:{
    ...process.env, CODEXIA_EXPECTED_SHA:sha, CODEXIA_CI_PLAN_PATH:planPath, GITHUB_EVENT_PATH:eventPath,
    GITHUB_EVENT_NAME:'push', GITHUB_OUTPUT:'', GITHUB_STEP_SUMMARY:'',
  }});
  const plan=JSON.parse(readFileSync(planPath,'utf8'));
  assert.equal(plan.base,before);
  assert.equal(plan.sha,sha);
  assert.equal(plan.mode,'full');
  assert.deepEqual(plan.excluded,[]);
});

test('only a newer change to the same component supersedes an affected source', t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'codexia-release-source-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Codexia CI fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  const commit = (file, contents) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), contents);
    git('add', '--', file);
    git('commit', '-m', file);
    return git('rev-parse', 'HEAD').trim();
  };
  const initial = commit('README.md', 'initial');
  const frontend = commit('app/src/source.ts', 'initial frontend');
  const backend = commit('deploy/backend/config.json', 'backend only');
  const unrelated = commit('docs/notes.md', 'documentation');
  assert.equal(selectReleaseSource('frontend', frontend, unrelated, git).affected, true);
  assert.equal(selectReleaseSource('frontend', unrelated, unrelated, git).affected, false);
  assert.equal(selectReleaseSource('backend', unrelated, unrelated, git, frontend).affected, true,
    'A single push may include a backend change before its final documentation commit');
  assert.equal(selectReleaseSource('frontend', unrelated, unrelated, git, frontend).affected, false);
  assert.equal(selectReleaseSource('frontend', unrelated, unrelated, git, null).affected, true,
    'A missing push plan cannot silently drop a release');
  assert.equal(selectReleaseSource('backend', backend, unrelated, git).affected, true);

  const updated = commit('app/src/source.ts', 'new frontend');
  const reverted = commit('app/src/source.ts', 'initial frontend');
  assert.equal(selectReleaseSource('frontend', frontend, reverted, git, initial).affected, true,
    'A later push with no net frontend delta leaves the earlier affected push eligible');
  assert.equal(selectReleaseSource('frontend', reverted, reverted, git, unrelated).affected, false,
    'The later change and revert arrived in a single push with no frontend impact');
  assert.equal(selectReleaseSource('frontend', frontend, updated, git).affected, false);
  assert.equal(selectReleaseSource('frontend', updated, reverted, git).affected, false);
  assert.equal(selectReleaseSource('frontend', reverted, reverted, git, updated).affected, true,
    'A revert pushed separately is itself affected and may release');
  assert.equal(selectReleaseSource('backend', backend, reverted, git).affected, true);

  const releaseRecord = commit('scripts/release/components/record-model.mjs', 'new publication model');
  assert.equal(selectReleaseSource('backend', releaseRecord, releaseRecord, git).affected, true);
  assert.equal(selectReleaseSource('backend', backend, releaseRecord, git).affected, false);

  git('checkout', '-b', 'fixture', frontend);
  const side = commit('app/src/side.ts', 'unmerged');
  git('checkout', 'main');
  git('merge', '--no-ff', '--no-edit', 'fixture');
  const merged = git('rev-parse', 'HEAD').trim();
  assert.equal(selectReleaseSource('frontend', merged, merged, git).affected, true);
  assert.throws(() => selectReleaseSource('frontend', side, merged, git), /first-parent/);
  // A publisher may finish out of order. Run the production entry point with
  // its certified checkout and the main ref fetched inside the deployment job.
  const workflowOutput = path.join(cwd, 'deployment-outputs');
  const summary = path.join(cwd, 'deployment-summary');
  const checkDeployment = (certified, head) => {
    git('checkout', '--detach', certified);
    git('update-ref', 'refs/remotes/origin/main', head);
    writeFileSync(workflowOutput, '');
    execFileSync(process.execPath, [fileURLToPath(new URL('./source-gate.mjs', import.meta.url)), 'backend-deployment'], {
      env: { ...process.env, GIT_DIR: path.join(cwd, '.git'), GIT_WORK_TREE: cwd,
        CODEXIA_VERIFIED_MAIN_SHA: certified, GITHUB_OUTPUT: workflowOutput, GITHUB_STEP_SUMMARY: summary },
    });
    return readFileSync(workflowOutput, 'utf8').trim();
  };
  assert.equal(checkDeployment(frontend, backend), 'current=false');
  assert.match(readFileSync(summary, 'utf8'), /newer backend inputs/u);
  assert.equal(checkDeployment(backend, unrelated), 'current=true');
});

test('the actual manual Verify selector rejects a forged configuration input before any certification', t => {
  const directory=mkdtempSync(path.join(tmpdir(), 'codexia-manual-identity-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const eventPath=path.join(directory,'event.json');
  const planPath=path.join(directory,'plan.json');
  const origin='https://codexia.example.test';
  const host='codexia-ssh.example.test';
  const digest=deploymentConfigIdentity({ repositoryId: 100, ownerId: 50 }, origin, host);
  const env={
    ...process.env, GITHUB_REPOSITORY:'yohn-jp/codexia', GITHUB_REPOSITORY_ID:'100',
    GITHUB_REPOSITORY_OWNER_ID:'50', GITHUB_REF:'refs/heads/main', CODEXIA_PUBLIC_ORIGIN:origin,
    CODEXIA_MANAGEMENT_HOSTNAME:host, CODEXIA_EXPECTED_SHA:sha, CODEXIA_CI_PLAN_PATH:planPath,
    GITHUB_EVENT_PATH:eventPath, GITHUB_EVENT_NAME:'workflow_dispatch',
    GITHUB_OUTPUT:'', GITHUB_STEP_SUMMARY:'',
  };
  writeFileSync(eventPath,JSON.stringify({ inputs:{ configuration_identity:digest } }));
  execFileSync(process.execPath,[fileURLToPath(new URL('../../ci/impact/plan.mjs',import.meta.url))],{env});
  const plan=JSON.parse(readFileSync(planPath,'utf8'));
  assert.equal(plan.configurationIdentity,digest);
  assert.equal(plan.mode,'full');
  writeFileSync(eventPath,JSON.stringify({ inputs:{ configuration_identity:'f'.repeat(64) } }));
  assert.throws(()=>execFileSync(process.execPath,
    [fileURLToPath(new URL('../../ci/impact/plan.mjs',import.meta.url))],{env,stdio:'pipe'}),
    /Manual Verify configuration input/u);
});

const firstLine = error => String(error.message).split('\n')[0];
const rejectsWith = (call, expected, label) => assert.throws(call, error => {
  assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error));
  return true;
}, label);

test('every field of the completed Verify event is refused for its own reason', () => {
  const event = (change = {}, environment = env, checkout = sha, options) =>
    () => verifiedReleaseEvent({ workflow_run: { ...run, ...change } }, environment, checkout, options);
  assert.equal(event()().id, 123, 'control');
  const cases = [
    ['event name', event({}, { ...env, GITHUB_EVENT_NAME: 'push' }), /Release requires a completed Verify event/u],
    ['ref', event({}, { ...env, GITHUB_REF: 'refs/heads/feature' }), /Release event must run on main/u],
    ['repository identity', event({}, { ...env, GITHUB_REPOSITORY_ID: undefined }), /Missing Actions repository or owner ID/u],
    ['workflow path', event({ path: '.github/workflows/other.yml' }), /Unexpected verification workflow/u],
    ['run event', event({ event: 'pull_request' }), /Only exact main push verification/u],
    ['dispatch without candidate', event({ event: 'workflow_dispatch' }), /Only exact main push verification/u],
    ['branch', event({ head_branch: 'feature' }), /Release verification must come from main/u],
    ['status', event({ status: 'in_progress' }), /Release verification is not complete/u],
    ['conclusion', event({ conclusion: 'failure' }), /Unsuccessful verification cannot authorize release/u],
    ['repository', event({ repository: { full_name: 'attacker/codexia', id: 100, owner: { id: 50 } } }), /Verification repository mismatch/u],
    ['head repository', event({ head_repository: { full_name: 'fork/codexia', id: 101, owner: { id: 51 } } }), /Verification repository mismatch/u],
    ['run id', event({ id: 0 }, { ...env, CODEXIA_VERIFY_RUN_ID: '0' }), /Invalid verification run ID/u],
    ['fractional run id', event({ id: 1.5 }, { ...env, CODEXIA_VERIFY_RUN_ID: '1.5' }), /Invalid verification run ID/u],
    ['attempt', event({ run_attempt: 0 }), /Invalid verification run attempt/u],
    ['attempt type', event({ run_attempt: '1' }), /Invalid verification run attempt/u],
    ['head SHA format', event({ head_sha: 'A'.repeat(40) }, { ...env, CODEXIA_SOURCE_SHA: 'A'.repeat(40) }, 'A'.repeat(40)), /Invalid verified commit/u],
    ['source SHA', event({}, { ...env, CODEXIA_SOURCE_SHA: 'b'.repeat(40) }), /Release source SHA differs from verification event/u],
    ['run id binding', event({}, { ...env, CODEXIA_VERIFY_RUN_ID: '124' }), /Release verification run ID mismatch/u],
    ['checkout', event({}, env, 'b'.repeat(40)), /Release checkout differs from verification source/u],
  ];
  for (const [name, call, expected] of cases) rejectsWith(call, expected, name);
  rejectsWith(() => verifiedReleaseEvent(undefined, env, sha), /Unexpected verification workflow/u, 'missing payload');
  rejectsWith(() => verifiedReleaseEvent({}, env, sha), /Unexpected verification workflow/u, 'missing run');
  assert.equal(event({ event: 'workflow_dispatch' }, env, sha, { allowFrontendCandidate: true })().event, 'workflow_dispatch', 'candidate control');
});

test('the release gate command refuses an unknown gate and an uncertified deployment checkout', () => {
  const script = fileURLToPath(new URL('./source-gate.mjs', import.meta.url));
  const run = (args, environment = {}) => spawnSync(process.execPath, [script, ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...environment }, encoding: 'utf8', timeout: 60_000,
  });
  for (const args of [[], ['worker'], ['frontend', 'extra'], ['backend-deployment', 'extra']]) {
    const result = run(args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.match(result.stderr, /Specify a release gate/u, JSON.stringify(args));
  }
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.dirname(script), encoding: 'utf8' }).trim();
  const wrong = run(['backend-deployment'], { CODEXIA_VERIFIED_MAIN_SHA: 'b'.repeat(40) });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /Deployment checkout differs from the certified main revision/u);
  const missing = run(['backend-deployment']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Deployment checkout differs from the certified main revision/u);
  const bound = run(['backend-deployment'], { CODEXIA_VERIFIED_MAIN_SHA: head });
  assert.doesNotMatch(bound.stderr, /Deployment checkout differs|Specify a release gate/u, 'control: the matching checkout passes the binding check');
});
