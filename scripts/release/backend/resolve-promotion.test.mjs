import assert from 'node:assert/strict';
import test from 'node:test';
import { assertBackendPromotionVersion, backendPromotionReceiptIdentity, selectBackendPromotionRun } from './resolve-promotion.mjs';

const sha='a'.repeat(40), branch='feature/backend-change';
const proof={headSha:sha,headRef:branch,prNumber:23,mergedAt:'2026-11-19T12:00:00Z'};
const repository={id:9};
function run(patch={}) { return {id:12,run_number:88,run_attempt:2,workflow_id:31,path:'.github/workflows/backend-release.yml',
  event:'pull_request',head_sha:sha,head_branch:branch,status:'completed',conclusion:'success',updated_at:'2026-11-19T11:00:00Z',
  repository,head_repository:repository,...patch}; }

test('backend producer selection uses the latest successful same-repository attempt completed before merge',()=>{
  const selected=selectBackendPromotionRun([run({id:10,run_number:86}),run()],proof,9,31);
  assert.equal(selected.id,12);
  for(const patch of [
    {event:'push'}, {head_branch:'other'}, {head_repository:{id:10}}, {status:'in_progress'},
    {conclusion:'failure'}, {updated_at:'2026-11-19T13:00:00Z'},
  ]) assert.throws(()=>selectBackendPromotionRun([run(patch)],proof,9,31));
  assert.throws(()=>selectBackendPromotionRun([run()],proof,9,32),/No same-repository/);
  assert.throws(()=>selectBackendPromotionRun([run(),run({id:13})],proof,9,31),/Ambiguous/);
});

test('backend PR promotion requires a strict SemVer advance over published backend releases',()=>{
  assert.ok(assertBackendPromotionVersion('0.1.90','0.1.89'));
  assert.ok(assertBackendPromotionVersion('1.0.0','0.99.99'));
  assert.ok(assertBackendPromotionVersion('0.1.0',null));
  for(const version of ['0.1.89','0.1.88','latest','01.2.3']) assert.throws(()=>assertBackendPromotionVersion(version,'0.1.89'));
});

test('promotion receipt retains the complete validated OCI identity schema',()=>{
  const identity={format:'codexia-backend-identity/v1',version:'0.1.88',sourceSha:sha,profile:'full',platform:'linux/amd64',
    migrationFingerprint:'sha256:'+'b'.repeat(64),apiEpoch:1,persistenceFormat:1};
  assert.deepEqual(backendPromotionReceiptIdentity(identity),identity);
  assert.throws(()=>backendPromotionReceiptIdentity({...identity,format:'codexia-backend-identity/v0'}),/Invalid backend update identity/);
});

const firstLine = error => String(error.message).split('\n')[0];
const rejectsWith = (call, expected, label) => assert.throws(call, error => {
  assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error));
  return true;
}, label);

test('PR producer run selection refuses every identity, ordering and completion defect by reason', () => {
  rejectsWith(() => selectBackendPromotionRun(undefined, proof, 9, 31), /Invalid backend PR producer run inventory/u, 'inventory');
  rejectsWith(() => selectBackendPromotionRun({}, proof, 9, 31), /Invalid backend PR producer run inventory/u, 'object inventory');
  for (const [name, patch] of [
    ['workflow', { workflow_id: 32 }], ['path', { path: '.github/workflows/other.yml' }], ['event', { event: 'push' }],
    ['head SHA', { head_sha: 'b'.repeat(40) }], ['head ref', { head_branch: 'other' }],
    ['repository', { repository: { id: 10 } }], ['head repository', { head_repository: { id: 10 } }],
  ]) rejectsWith(() => selectBackendPromotionRun([run(patch)], proof, 9, 31), /No same-repository backend PR producer run/u, name);
  rejectsWith(() => selectBackendPromotionRun([null, undefined, 'x'], proof, 9, 31), /No same-repository backend PR producer run/u, 'non-record runs');
  for (const [name, patch] of [['id', { id: 0 }], ['fractional id', { id: 1.5 }], ['run number', { run_number: 0 }]]) {
    rejectsWith(() => selectBackendPromotionRun([run(patch)], proof, 9, 31), /Backend PR producer run (ID|number) is invalid/u, name);
  }
  rejectsWith(() => selectBackendPromotionRun([run(), run({ run_number: 89 })], proof, 9, 31), /Ambiguous backend PR producer run inventory/u, 'duplicate id');
  rejectsWith(() => selectBackendPromotionRun([run(), run({ id: 13 })], proof, 9, 31), /Ambiguous backend PR producer run inventory/u, 'duplicate number');
  // The newest run decides: an older success cannot hide a newer failure or unfinished attempt.
  rejectsWith(() => selectBackendPromotionRun([run({ id: 10, run_number: 86 }), run({ conclusion: 'failure' })], proof, 9, 31), /Latest backend PR producer run failed/u, 'newest failure');
  rejectsWith(() => selectBackendPromotionRun([run({ id: 10, run_number: 86 }), run({ status: 'in_progress', conclusion: null })], proof, 9, 31), /Latest backend PR producer run is unfinished/u, 'newest unfinished');
  assert.equal(selectBackendPromotionRun([run({ id: 10, run_number: 86, conclusion: 'failure' }), run()], proof, 9, 31).id, 12, 'an older failure is superseded');
  rejectsWith(() => selectBackendPromotionRun([run({ run_attempt: 0 })], proof, 9, 31), /Backend PR producer attempt is invalid/u, 'attempt');
  for (const [name, patch, changed] of [
    ['after merge', { updated_at: '2026-11-19T12:00:01Z' }, proof],
    ['invalid completion time', { updated_at: 'never' }, proof],
    ['invalid merge time', {}, { ...proof, mergedAt: 'never' }],
  ]) rejectsWith(() => selectBackendPromotionRun([run(patch)], changed, 9, 31), /did not finish before merge/u, name);
  assert.equal(selectBackendPromotionRun([run({ updated_at: proof.mergedAt })], proof, 9, 31).id, 12, 'completion at the merge instant is accepted');
});

test('backend promotion versions are strict SemVer and strictly newer, with each side refused by its own reason', () => {
  rejectsWith(() => assertBackendPromotionVersion('0.1.2', 'x'), /Existing backend release version is invalid/u, 'existing version');
  rejectsWith(() => assertBackendPromotionVersion('0.1.2', '0.1'), /Existing backend release version is invalid/u, 'existing partial');
  for (const candidate of ['x', '', '0.1', '0.1.2-rc1', '00.1.2', undefined]) {
    rejectsWith(() => assertBackendPromotionVersion(candidate, null), /Backend producer version is invalid|string/u, 'candidate ' + candidate);
  }
  rejectsWith(() => assertBackendPromotionVersion('0.1.2', '0.1.3'), /not strictly newer/u, 'older');
  rejectsWith(() => assertBackendPromotionVersion('0.1.2', '0.1.2'), /not strictly newer/u, 'equal');
  rejectsWith(() => backendPromotionReceiptIdentity({}), /./u, 'empty identity');
});

test('the promotion command records a fallback reason for each unmet promotion precondition and never promotes', async t => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const directory = mkdtempSync(path.join(tmpdir(), 'codexia-promotion-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('./resolve-promotion.mjs', import.meta.url));
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: path.dirname(script), encoding: 'utf8' }).stdout.trim();
  const base = { GITHUB_REPOSITORY: 'yohn-jp/codexia', GITHUB_REPOSITORY_ID: '100', GITHUB_REPOSITORY_OWNER_ID: '50',
    GITHUB_EVENT_NAME: 'workflow_run', GITHUB_REF: 'refs/heads/main', CODEXIA_SOURCE_SHA: head, GH_TOKEN: 'token' };
  let counter = 0;
  const run = (change = {}) => {
    const output = path.join(directory, 'output-' + counter++);
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [script], {
      cwd: path.dirname(script), env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_OUTPUT: output, ...base, ...change },
      encoding: 'utf8', timeout: 60_000,
    });
    return { result, output: readFileSync(output, 'utf8') };
  };
  const reason = ({ output }) => /^reason=(.*)$/mu.exec(output)?.[1] ?? '';
  for (const [name, change, expected] of [
    ['event', { GITHUB_EVENT_NAME: 'push' }, /Backend promotion is only selected after completed Verify/u],
    ['ref', { GITHUB_REF: 'refs/heads/feature' }, /Backend promotion requires main/u],
    ['checkout', { CODEXIA_SOURCE_SHA: 'b'.repeat(40) }, /Backend promotion checkout differs from verified main/u],
    ['token', { GH_TOKEN: '' }, /GitHub Actions read token required/u],
    ['repository identity', { GITHUB_REPOSITORY_ID: '' }, /Missing Actions repository or owner ID/u],
  ]) {
    const observed = run(change);
    assert.equal(observed.result.status, 0, name);
    assert.match(observed.output, /^promoted=false$/mu, name);
    assert.match(reason(observed), /^Using exact main-source backend build: /u, name);
    assert.match(reason(observed), expected, name);
  }
  // Control: a satisfied precondition set moves on to the promotion proof, which is unavailable offline.
  const control = run({ CODEXIA_FRONTEND_VERIFY_RUN_ID: undefined });
  assert.match(control.output, /^promoted=false$/mu);
  assert.doesNotMatch(reason(control), /only selected after completed Verify|requires main|checkout differs|read token required/u);
  const noOutput = spawnSync(process.execPath, [script], { cwd: path.dirname(script),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...base }, encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(noOutput.status, 0, 'a missing GITHUB_OUTPUT is an error rather than a silent fallback');
});
