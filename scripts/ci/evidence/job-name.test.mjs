import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSkippedProfileBrowserPlaceholder, normalizeVerificationJobName, normalizeVerificationJobs } from './job-name.mjs';

test('normalizes strict profile-prefixed job names and preserves historical canonical names', () => {
  for (const name of ['build-core', 'build-full', 'browser-core-writing', 'browser-full-ui-v1']) {
    assert.equal(normalizeVerificationJobName(name), name);
  }
  assert.equal(normalizeVerificationJobName('profile-core / build-core'), 'build-core');
  assert.equal(normalizeVerificationJobName('profile-full / browser-full-reference'), 'browser-full-reference');
});

test('rejects malformed and cross-profile wrappers instead of guessing a logical job', () => {
  for (const name of [
    'profile-core / build-full',
    'profile-full / browser-core-writing',
    'profile-other / build-core',
    'profile-core/build-core',
  ]) assert.equal(normalizeVerificationJobName(name), null);
});

test('normalizes copied API jobs while retaining their GitHub display names', () => {
  const source = [{ name: 'profile-core / build-core', id: 42 }];
  const normalized = normalizeVerificationJobs(source);
  assert.deepEqual(normalized, [{ name: 'build-core', originalName: 'profile-core / build-core', id: 42 }]);
  assert.equal(source[0].name, 'profile-core / build-core');
});

test('recognizes only literal empty reusable browser-matrix placeholders', () => {
  for (const name of ['profile-core / browser', 'profile-full / browser-', 'profile-core / browser-${{ matrix.group }}']) {
    assert.equal(isSkippedProfileBrowserPlaceholder(name), true);
  }
  assert.equal(isSkippedProfileBrowserPlaceholder('profile-core / browser-full-writing'), false);
});

test('normalizeVerificationJobs refuses a non-array inventory and unrecognized profile wrappers', () => {
  for (const jobs of [undefined, null, {}, 'build-core'])
    assert.throws(() => normalizeVerificationJobs(jobs), { message: 'Invalid verification job inventory' });
  for (const name of ['profile-core / build-full', 'profile-full / browser-core-writing', 'profile-core / unknown'])
    assert.throws(() => normalizeVerificationJobs([{ name }]), { message: 'Unrecognized or cross-profile verification job name: ' + name });
  // A skipped matrix placeholder and non-profile names pass through untouched.
  const kept = [{ name: 'profile-core / browser', conclusion: 'skipped' }, { name: 'plan' }, { name: 7 }, null];
  assert.deepEqual(normalizeVerificationJobs(kept), kept);
  assert.throws(() => normalizeVerificationJobs([{ name: 'profile-core / browser', conclusion: 'success' }]),
    { message: 'Unrecognized or cross-profile verification job name: profile-core / browser' });
});
