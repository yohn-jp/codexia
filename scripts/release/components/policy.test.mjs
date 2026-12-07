import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REQUIRED_VERIFICATION_JOBS } from '../../ci/impact/contract.mjs';
import { assertReleaseIdentity, assertVerificationJobs, assertVerificationLeafJobs, assertVerificationRunJobs, releaseVerificationState, verifiedSourceRun } from './policy.mjs';

const sha = 'a'.repeat(40);
const run = { id: 1, head_sha: sha, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success' };
test('release eligibility requires the exact successful main push source', () => {
  assert.equal(verifiedSourceRun([run], sha), run);
  for (const change of [{ head_sha: 'b'.repeat(40) }, { head_branch: 'other' }, { event: 'pull_request' }, { conclusion: 'failure' }, { status: 'in_progress' }, { conclusion: 'cancelled' }]) {
    assert.throws(() => verifiedSourceRun([{ ...run, ...change }], sha));
  }
  assert.throws(() => verifiedSourceRun([], sha));
  assert.throws(() => verifiedSourceRun({}, sha));
});
test('release eligibility rejects moved tags and malformed version names', () => {
  assert.doesNotThrow(() => assertReleaseIdentity('v0.3.3', sha, sha));
  assert.throws(() => assertReleaseIdentity('v0.3.3', sha, 'b'.repeat(40)));
  assert.throws(() => assertReleaseIdentity('main', sha, sha));
});

test('release gate requires the exact successful job set including every matrix element and certification', () => {
  const jobs = REQUIRED_VERIFICATION_JOBS.map(name => ({ name, status: 'completed', conclusion: 'success' }));
  assert.doesNotThrow(() => assertVerificationJobs(jobs));
  assert.doesNotThrow(() => assertVerificationLeafJobs(jobs.filter(job => job.name !== 'certification')));
  assert.throws(() => assertVerificationLeafJobs(jobs), /Unexpected release verification job/);
  for (const required of ['plan', 'browser-core-ui-v1', 'browser-full-ui-v1', 'certification']) {
    assert.ok(jobs.some(job => job.name === required), required + ' is a release obligation');
    assert.throws(() => assertVerificationJobs(jobs.filter(job => job.name !== required)), /exact required job set/);
  }
  for (const conclusion of ['failure', 'cancelled', 'skipped']) {
    const rejected = jobs.map((job, index) => index === 1 ? { ...job, conclusion } : job);
    assert.throws(() => assertVerificationJobs(rejected), /did not succeed/);
  }
  assert.throws(() => assertVerificationJobs(jobs.map((job, index) => index === 1 ? { ...job, status: 'in_progress', conclusion: null } : job)), /did not succeed/);
  assert.throws(() => assertVerificationJobs(jobs.map((job, index) => index === 1 ? { ...job, conclusion: null } : job)), /did not succeed/);
  assert.throws(() => assertVerificationJobs([...jobs, { name: 'unit-future', status: 'completed', conclusion: 'success' }]), /Unexpected release verification job/);
  assert.throws(() => assertVerificationJobs([...jobs, { ...jobs[0] }]), /Duplicate release verification job/);
  assert.throws(() => assertVerificationJobs([...jobs, { name: 'unexpected', status: 'completed', conclusion: 'cancelled' }]), /Unexpected release verification job/);
});

test('release gate normalizes reusable profile jobs but rejects cross-profile aliases', () => {
  const jobs = REQUIRED_VERIFICATION_JOBS.map(name => {
    if (name === 'build-core' || name.startsWith('browser-core-')) return { name: 'profile-core / ' + name, status: 'completed', conclusion: 'success' };
    if (name === 'build-full' || name.startsWith('browser-full-')) return { name: 'profile-full / ' + name, status: 'completed', conclusion: 'success' };
    return { name, status: 'completed', conclusion: 'success' };
  });
  assert.doesNotThrow(() => assertVerificationJobs(jobs));
  assert.throws(() => assertVerificationJobs([...jobs,
    { name: 'profile-core / build-full', status: 'completed', conclusion: 'success' },
  ]), /cross-profile/u);
  assert.throws(() => assertVerificationJobs([...jobs,
    { name: 'profile-core / browser', status: 'completed', conclusion: 'success' },
  ]), /cross-profile/u);
});

test('main release verification permits only a skipped supplemental Full-model OCI caller job', () => {
  const jobs = REQUIRED_VERIFICATION_JOBS.map(name => ({ name, status: 'completed', conclusion: 'success' }));
  assert.doesNotThrow(() => assertVerificationJobs([...jobs, { name: 'full-model-oci', status: 'completed', conclusion: 'skipped' }]));
  for (const supplemental of [
    { name: 'full-model-oci', status: 'completed', conclusion: 'success' },
    { name: 'full-model-oci', status: 'completed', conclusion: 'failure' },
    { name: 'full-model-oci', status: 'in_progress', conclusion: null },
    { name: 'full-model-oci', status: 'completed', conclusion: 'cancelled' },
  ]) assert.throws(() => assertVerificationJobs([...jobs, supplemental]), /must be skipped/);
  assert.throws(() => assertVerificationJobs([...jobs,
    { name: 'full-model-oci', status: 'completed', conclusion: 'skipped' },
    { name: 'full-model-oci', status: 'completed', conclusion: 'skipped' },
  ]), /Duplicate release verification job/);
  assert.throws(() => assertVerificationLeafJobs([...jobs.filter(job => job.name !== 'certification'), { name: 'full-model-oci', status: 'completed', conclusion: 'skipped' }]), /Unexpected release verification job/);
});

test('OCI publication refuses existing image tags and fails closed on registry uncertainty', async () => {
  const { assertImageTagAbsent } = await import('./policy.mjs');
  for (const code of ['MANIFEST_UNKNOWN', 'NAME_UNKNOWN']) {
    await assert.doesNotReject(assertImageTagAbsent(Response.json({ errors: [{ code, message: 'absent' }] }, { status: 404 })));
  }
  for (const response of [
    Response.json({ schemaVersion: 2 }),
    Response.json({ errors: [{ code: 'UNAUTHORIZED' }] }, { status: 401 }),
    Response.json({ errors: [{ code: 'DENIED' }] }, { status: 403 }),
    Response.json({ errors: [{ code: 'MANIFEST_UNKNOWN' }] }, { status: 503 }),
    Response.json({ errors: [{ code: 'OTHER' }] }, { status: 404 }),
    Response.json({ errors: [] }, { status: 404 }),
    new Response('not registry JSON', { status: 404 }),
  ]) await assert.rejects(assertImageTagAbsent(response));
});

test('main release polling stops on terminal exact-source failure without accepting it', () => {
  const failed = {...run, conclusion:'failure'};
  const cancelled = {...run, conclusion:'cancelled'};
  const active = {...run, id:2, status:'in_progress', conclusion:null};
  assert.equal(releaseVerificationState([], sha), 'waiting');
  assert.equal(releaseVerificationState([failed], sha), 'failed');
  assert.equal(releaseVerificationState([cancelled], sha), 'failed');
  assert.equal(releaseVerificationState([failed, active], sha), 'waiting');
  assert.equal(releaseVerificationState([failed, run], sha), 'ready');
  assert.equal(releaseVerificationState([{...failed, head_sha:'b'.repeat(40)}, {...failed,event:'pull_request'}], sha), 'waiting');
  assert.throws(() => verifiedSourceRun([failed,cancelled],sha));
});



test('compact main release requires positive reuse certification and the exact skipped family inventory', async () => {
  const { REUSED_MAIN_SKIPPED_JOBS, REUSED_MAIN_CERT_STEP } = await import('./policy.mjs');
  const jobs = [
    { name: 'plan', status: 'completed', conclusion: 'success' },
    ...REUSED_MAIN_SKIPPED_JOBS.map(name => ({ name, status: 'completed', conclusion: 'skipped' })),
    { name: 'certification', status: 'completed', conclusion: 'success', steps: [
      { name: REUSED_MAIN_CERT_STEP, status: 'completed', conclusion: 'success' },
      { name: 'Certify every required exact-source matrix element', status: 'completed', conclusion: 'skipped' },
    ] },
  ];
  assert.doesNotThrow(() => assertVerificationJobs(jobs));
  assert.throws(() => assertVerificationJobs(jobs.slice(1)));
  assert.throws(() => assertVerificationJobs(jobs.filter(job => job.name !== 'full-model-oci')));
  assert.throws(() => assertVerificationJobs(jobs.map(job => job.name === 'plan' ? { ...job, conclusion: 'skipped' } : job)));
  assert.throws(() => assertVerificationJobs(jobs.map(job => job.name === 'certification' ? { ...job, steps: [] } : job)));
  assert.throws(() => assertVerificationJobs(jobs.map(job => job.name === 'certification' ? { ...job, steps: job.steps.map(step => ({ ...step, conclusion: 'success' })) } : job)));
  assert.throws(() => assertVerificationJobs([...jobs, { name: 'unknown', status: 'completed', conclusion: 'skipped' }]));
  assert.throws(() => assertVerificationJobs(jobs.map(job => job.name === 'certification' ? { ...job, conclusion: 'failure' } : job)));
});

test('compact release reader retains the historical matrix-placeholder inventory', async () => {
  const { LEGACY_REUSED_MAIN_SKIPPED_JOBS, REUSED_MAIN_CERT_STEP } = await import('./policy.mjs');
  const jobs = [
    { name: 'plan', status: 'completed', conclusion: 'success' },
    ...LEGACY_REUSED_MAIN_SKIPPED_JOBS.map(name => ({ name, status: 'completed', conclusion: 'skipped' })),
    { name: 'certification', status: 'completed', conclusion: 'success', steps: [
      { name: REUSED_MAIN_CERT_STEP, status: 'completed', conclusion: 'success' },
      { name: 'Certify every required exact-source matrix element', status: 'completed', conclusion: 'skipped' },
    ] },
  ];
  assert.doesNotThrow(() => assertVerificationJobs(jobs));
  const mixed = jobs.map(job => job.name === 'build-${{ matrix.profile }}'
    ? { ...job, name: 'profile-core' } : job);
  assert.throws(() => assertVerificationJobs(mixed));
});

const firstLine = error => String(error.message).split('\n')[0];
const rejectsWith = (call, expected, label) => assert.throws(call, error => {
  assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error));
  return true;
}, label);

test('release source and polling readers refuse a malformed SHA or run inventory by reason', () => {
  const bad = /Invalid release source or verification response/u;
  for (const reader of [verifiedSourceRun, releaseVerificationState]) {
    assert.ok(reader([run], sha) !== undefined, 'control: ' + reader.name);
    for (const badSha of ['', 'A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41) + '\n', undefined]) {
      rejectsWith(() => reader([run], badSha), bad, reader.name + ' sha ' + badSha);
    }
    for (const badRuns of [undefined, null, {}, 'runs']) rejectsWith(() => reader(badRuns, sha), bad, reader.name + ' runs ' + badRuns);
  }
  // Malformed run records are ignored, never accepted as the verification.
  for (const malformed of [null, 'x', [], { ...run, id: 0 }, { ...run, id: 1.5 }, { ...run, head_branch: 1 }, { ...run, conclusion: undefined }]) {
    rejectsWith(() => verifiedSourceRun([malformed], sha), /no successful main verification/u, 'record ' + JSON.stringify(malformed));
    assert.equal(releaseVerificationState([malformed], sha), 'waiting');
  }
});

test('release verification jobs refuse malformed inventories and every ambiguous or conflicting reuse certification', async () => {
  const { REUSED_MAIN_CERT_STEP, REUSED_MAIN_SKIPPED_JOBS } = await import('./policy.mjs');
  const jobs = REQUIRED_VERIFICATION_JOBS.map(name => ({ name, status: 'completed', conclusion: 'success' }));
  for (const bad of [undefined, null, {}, 'jobs']) {
    rejectsWith(() => assertVerificationJobs(bad), /Invalid release verification jobs response/u, 'jobs ' + bad);
    rejectsWith(() => assertVerificationLeafJobs(bad), /Invalid release verification jobs response/u, 'leaf jobs ' + bad);
  }
  for (const bad of [null, 'job', [], { name: '' }, { name: 7 }]) {
    rejectsWith(() => assertVerificationJobs([...jobs, bad]), /Invalid release verification job\b|Unexpected release verification job|Cannot|Invalid/u, 'job ' + JSON.stringify(bad));
  }

  const compact = () => [
    { name: 'plan', status: 'completed', conclusion: 'success' },
    ...REUSED_MAIN_SKIPPED_JOBS.map(name => ({ name, status: 'completed', conclusion: 'skipped' })),
    { name: 'certification', status: 'completed', conclusion: 'success', steps: [
      { name: REUSED_MAIN_CERT_STEP, status: 'completed', conclusion: 'success' },
      { name: 'Certify every required exact-source matrix element', status: 'completed', conclusion: 'skipped' },
    ] },
  ];
  assert.doesNotThrow(() => assertVerificationJobs(compact()), 'control');
  const withSteps = steps => compact().map(job => job.name === 'certification' ? { ...job, steps } : job);
  const reuse = { name: REUSED_MAIN_CERT_STEP, status: 'completed', conclusion: 'success' };
  const normal = { name: 'Certify every required exact-source matrix element', status: 'completed', conclusion: 'skipped' };
  rejectsWith(() => assertVerificationJobs(withSteps([reuse, reuse, normal])), /Ambiguous reused main certification/u, 'duplicate reuse step');
  rejectsWith(() => assertVerificationJobs(withSteps([{ ...reuse, status: 'in_progress' }, { ...reuse, conclusion: 'failure' }, normal])), /Ambiguous reused main certification/u, 'unfinished reuse step');
  rejectsWith(() => assertVerificationJobs(withSteps([reuse])), /Conflicting main certification modes/u, 'missing normal step');
  rejectsWith(() => assertVerificationJobs(withSteps([reuse, normal, normal])), /Conflicting main certification modes/u, 'duplicate normal step');
  rejectsWith(() => assertVerificationJobs(withSteps([reuse, { ...normal, status: 'in_progress' }])), /Conflicting main certification modes/u, 'unfinished normal step');
  rejectsWith(() => assertVerificationJobs(withSteps([reuse, { ...normal, conclusion: 'success' }])), /Conflicting main certification modes/u, 'both modes ran');
  rejectsWith(() => assertVerificationJobs([...compact(), null]), /Invalid release verification job|Incomplete compact main verification inventory/u, 'null job in compact inventory');
  rejectsWith(() => assertVerificationJobs([...compact(), { name: 'deployment-cutover', status: 'completed', conclusion: 'skipped' }, { name: 'extra', status: 'completed', conclusion: 'skipped' }]), /Unexpected release verification job: extra/u, 'extra job');
});

test('selected Verify run job attempts are bound to that run, source and certification attempt', () => {
  const jobs = REQUIRED_VERIFICATION_JOBS.map(name => ({ name, status: 'completed', conclusion: 'success', run_id: 9, head_sha: sha, run_attempt: 2 }));
  const selected = { id: 9, head_sha: sha, run_attempt: 2 };
  assert.doesNotThrow(() => assertVerificationRunJobs(jobs, selected), 'control');
  for (const attempt of [0, 1.5, '2', undefined]) {
    rejectsWith(() => assertVerificationRunJobs(jobs, { ...selected, run_attempt: attempt }), /Invalid Verify job inventory or workflow attempt/u, 'run attempt ' + attempt);
  }
  rejectsWith(() => assertVerificationRunJobs(undefined, selected), /Invalid Verify job inventory/u, 'inventory');
  const mutate = patch => jobs.map((job, index) => index === 0 ? { ...job, ...patch } : job);
  for (const [name, patch] of [
    ['run id', { run_id: 10 }], ['source', { head_sha: 'b'.repeat(40) }], ['future attempt', { run_attempt: 3 }],
    ['zero attempt', { run_attempt: 0 }], ['fractional attempt', { run_attempt: 1.5 }], ['string attempt', { run_attempt: '2' }],
  ]) rejectsWith(() => assertVerificationRunJobs(mutate(patch), selected), /Verify job run, source or attempt mismatch/u, name);
  rejectsWith(() => assertVerificationRunJobs([...jobs, null], selected), /Verify job run, source or attempt mismatch/u, 'non-record job');
  const stale = jobs.map(job => job.name === 'certification' ? { ...job, run_attempt: 1 } : job);
  rejectsWith(() => assertVerificationRunJobs(stale, selected), /Verify certification attempt mismatch/u, 'stale certification attempt');
  // An older attempt for another job is legitimate, because GitHub reuses finished jobs on re-run.
  assert.doesNotThrow(() => assertVerificationRunJobs(mutate({ run_attempt: 1 }), selected));
});

test('remote release tags resolve annotated chains to a commit that binds the verified source', async () => {
  const { assertRemoteReleaseTag } = await import('./policy.mjs');
  const input = { owner: 'yohn-jp', repo: 'codexia', tag: 'v1.2.3', sha };
  const github = (ref, tags = {}) => ({ rest: { git: {
    getRef: async () => ({ data: { object: ref } }),
    getTag: async ({ tag_sha }) => ({ data: { object: tags[tag_sha] } }),
  } } });
  await assertRemoteReleaseTag(github({ type: 'commit', sha }), input);
  await assertRemoteReleaseTag(github({ type: 'tag', sha: 'b'.repeat(40) }, { ['b'.repeat(40)]: { type: 'commit', sha } }), input);
  await assertRemoteReleaseTag(github({ type: 'tag', sha: 'b'.repeat(40) }, {
    ['b'.repeat(40)]: { type: 'tag', sha: 'c'.repeat(40) }, ['c'.repeat(40)]: { type: 'commit', sha } }), input);
  const rejects = async (ref, tags, expected, label) => assert.rejects(assertRemoteReleaseTag(github(ref, tags), input),
    error => { assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error)); return true; }, label);
  await rejects({ type: 'tag', sha: 'not-a-sha' }, {}, /Invalid annotated tag object/u, 'annotated sha');
  await rejects({ type: 'tag', sha: undefined }, {}, /Invalid annotated tag object/u, 'missing annotated sha');
  await rejects({ type: 'tag', sha: 'b'.repeat(40) }, { ['b'.repeat(40)]: { type: 'tree', sha } }, /does not resolve to a commit/u, 'tree');
  await rejects({ type: 'tree', sha }, {}, /does not resolve to a commit/u, 'direct tree');
  await rejects(undefined, {}, /does not resolve to a commit/u, 'missing object');
  await rejects({ type: 'commit', sha: 'd'.repeat(40) }, {}, /does not bind the verified immutable source/u, 'moved tag');
  const loop = { type: 'tag', sha: 'e'.repeat(40) };
  await rejects(loop, { ['e'.repeat(40)]: loop }, /does not resolve to a commit/u, 'annotated chain deeper than eight');
});

test('an existing OCI version tag is reported as immutable rather than as registry uncertainty', async () => {
  const { assertImageTagAbsent } = await import('./policy.mjs');
  await assert.rejects(assertImageTagAbsent(Response.json({ schemaVersion: 2 })), /Existing OCI version tag is immutable/u);
  await assert.rejects(assertImageTagAbsent(Response.json({}, { status: 503 })), /Cannot establish OCI tag absence \(HTTP 503\)/u);
});
