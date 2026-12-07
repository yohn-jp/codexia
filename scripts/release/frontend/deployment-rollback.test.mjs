import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertSingleDeployment, frontendPublicationContext, reconcileFrontendDeployment, selectRollback } from './deployment-rollback.mjs';

const previous = { deploymentId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  versionId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' };
const candidate = { deploymentId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
  versionId: 'dddddddd-dddd-dddd-dddd-dddddddddddd' };
const expectedTag = 'frontend-' + 'e'.repeat(64);
const cloudflareTarget = {
  accountId: 'a'.repeat(32), zoneId: 'b'.repeat(32), tunnelId: previous.deploymentId,
  authorPolicyId: previous.versionId, ciPolicyId: candidate.versionId, sshPolicyId: previous.deploymentId,
  tunnelTeamName: 'example', publicProtocolEnabled: false,
};

function publicationEnvironment(owner, ownerId, repositoryId, hostname) {
  const sshHostname = `ssh-${hostname}`;
  return {
    GITHUB_REPOSITORY: owner + '/codexia',
    GITHUB_REPOSITORY_OWNER_ID: ownerId,
    GITHUB_REPOSITORY_ID: repositoryId,
    GITHUB_RUN_ID: '1234',
    GITHUB_RUN_ATTEMPT: '1',
    CODEXIA_SOURCE_SHA: 'a'.repeat(40),
    CODEXIA_PUBLIC_ORIGIN: 'https://' + hostname,
    CODEXIA_MANAGEMENT_HOSTNAME: sshHostname,
    CODEXIA_DEPLOYMENT_CONFIG_IDENTITY: 'd'.repeat(64),
    CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: JSON.stringify({
      ...cloudflareTarget, repository: owner + '/codexia', repositoryId: Number(repositoryId),
      ownerId: Number(ownerId), origin: 'https://' + hostname, sshHostname,
      configIdentity: 'd'.repeat(64),
    }),
    CLOUDFLARE_ACCOUNT_ID: cloudflareTarget.accountId,
    CLOUDFLARE_API_TOKEN: 'fixture',
    CODEXIA_FRONTEND_ARTIFACT_DIGEST: expectedTag.slice('frontend-'.length),
  };
}

test('frontend publication refuses a Worker credential for a different protected account', () => {
  for (const [owner, ownerId, repositoryId, hostname] of [
    ['yohn-jp', '100', '1000', 'codexia.yohn.jp'],
    ['example-org', '101', '1001', 'codexia.example.org'],
  ]) {
    const environment = publicationEnvironment(owner, ownerId, repositoryId, hostname);
    assert.equal(frontendPublicationContext(environment).accountId, cloudflareTarget.accountId);
    assert.throws(() => frontendPublicationContext({
      ...environment, CLOUDFLARE_ACCOUNT_ID: 'e'.repeat(32),
    }), /protected Cloudflare account/u);
    assert.throws(() => frontendPublicationContext({
      ...environment, GITHUB_REPOSITORY_ID: '12345',
    }), /different repository or owner/u);
    assert.throws(() => frontendPublicationContext({
      ...environment, CODEXIA_PUBLIC_ORIGIN: 'https://foreign.example.org',
    }), /origin differs/u);
    assert.throws(() => frontendPublicationContext({
      ...environment, CODEXIA_DEPLOYMENT_CONFIG_IDENTITY: 'e'.repeat(64),
    }), /configuration identity differs/u);
    const forged = JSON.parse(environment.CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET);
    forged.configIdentity = 'e'.repeat(64);
    assert.throws(() => frontendPublicationContext({
      ...environment, CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: JSON.stringify(forged),
    }), /configuration identity differs/u);
  }
});

test('frontend recovery refuses a rollback record from another repository or attempt before contacting Cloudflare', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'codexia-frontend-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = publicationEnvironment('example-org', '101', '1001', 'codexia.example.org');
  const state = join(directory, 'rollback.json');
  env.CODEXIA_FRONTEND_ROLLBACK_STATE = state;
  await writeFile(state, JSON.stringify({
    format: 'codexia-frontend-rollback/v2', before: previous, expectedTag,
    context: frontendPublicationContext(env),
  }));
  for (const change of [
    publicationEnvironment('another-org', '102', '2000', 'codexia.example.org'),
    { GITHUB_RUN_ATTEMPT: '2' },
  ]) {
    await assert.rejects(reconcileFrontendDeployment('restore', { ...env, ...change },
      () => assert.fail('a mismatched rollback record must cause zero Cloudflare requests')),
    /different deployment target/u);
  }
});

test('frontend rollback accepts only a version proven to belong to this exact archive', () => {
  assert.equal(selectRollback(previous, candidate, expectedTag, expectedTag), 'rollback');
  assert.throws(() => selectRollback(previous, candidate, 'frontend-' + 'f'.repeat(64), expectedTag),
    /different Worker version/u);
  assert.equal(selectRollback(previous, previous, null, expectedTag), 'unchanged');
});

test('frontend rollback refuses ambiguous traffic, missing identities, and external changes', () => {
  assert.deepEqual(assertSingleDeployment({
    id: candidate.deploymentId, strategy: 'percentage',
    versions: [{ version_id: candidate.versionId, percentage: 100 }],
  }), candidate);
  assert.throws(() => assertSingleDeployment({
    id: candidate.deploymentId, strategy: 'percentage',
    versions: [{ version_id: candidate.versionId, percentage: 50 },
      { version_id: previous.versionId, percentage: 50 }],
  }), /one pinned version/u);
  assert.throws(() => selectRollback(previous,
    { ...candidate, versionId: previous.versionId }, expectedTag, expectedTag), /without a new version/u);
});

const firstLine = error => String(error.message).split('\n')[0];
const rejectsWith = (call, expected, label) => assert.throws(call, error => {
  assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error));
  return true;
}, label);

test('rollback identities, deployments and publication context reject each malformed field for its own reason', () => {
  const environment = publicationEnvironment('yohn-jp', '100', '1000', 'codexia.yohn.jp');
  for (const [name, change, expected] of [
    ['run id', { GITHUB_RUN_ID: '0' }, /requires the certified source and current Actions run/u],
    ['run attempt', { GITHUB_RUN_ATTEMPT: undefined }, /requires the certified source and current Actions run/u],
    ['source SHA', { CODEXIA_SOURCE_SHA: 'A'.repeat(40) }, /requires the certified source and current Actions run/u],
  ]) rejectsWith(() => frontendPublicationContext({ ...environment, ...change }), expected, name);
  assert.deepEqual(frontendPublicationContext(environment).runId, '1234');

  const single = { id: candidate.deploymentId, strategy: 'percentage', versions: [{ version_id: candidate.versionId, percentage: 100 }] };
  for (const [name, change] of [
    ['missing', null], ['deployment id', { ...single, id: 'x' }], ['strategy', { ...single, strategy: 'canary' }],
    ['no versions', { ...single, versions: [] }], ['not an array', { ...single, versions: {} }],
    ['version id', { ...single, versions: [{ version_id: 'x', percentage: 100 }] }],
    ['percentage', { ...single, versions: [{ version_id: candidate.versionId, percentage: 99 }] }],
  ]) rejectsWith(() => assertSingleDeployment(change), /exactly one pinned version at 100%/u, name);

  const bad = { deploymentId: 'x', versionId: previous.versionId };
  rejectsWith(() => selectRollback(null, candidate, expectedTag, expectedTag), /Missing pinned pre-deploy Worker identity/u, 'missing before');
  rejectsWith(() => selectRollback(bad, candidate, expectedTag, expectedTag), /Missing pinned pre-deploy Worker identity/u, 'bad before');
  rejectsWith(() => selectRollback(previous, undefined, expectedTag, expectedTag), /Missing observed post-deploy Worker identity/u, 'missing current');
  rejectsWith(() => selectRollback(previous, { ...candidate, versionId: 'x' }, expectedTag, expectedTag), /Missing observed post-deploy Worker identity/u, 'bad current');
});

test('rollback reconciliation validates credentials, operation and the stored record before any Cloudflare request', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'codexia-frontend-rollback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = publicationEnvironment('example-org', '101', '1001', 'codexia.example.org');
  const state = join(directory, 'rollback.json');
  env.CODEXIA_FRONTEND_ROLLBACK_STATE = state;
  const calls = [];
  const fetchImpl = async url => { calls.push(String(url)); throw new Error('network attempted'); };
  const record = { format: 'codexia-frontend-rollback/v2', before: previous, expectedTag, context: frontendPublicationContext(env) };
  const reconcile = (mode, change = {}) => reconcileFrontendDeployment(mode, { ...env, ...change }, fetchImpl);
  const expectRejected = async (promise, expected, label) => assert.rejects(promise, error => {
    assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error));
    return true;
  }, label);

  for (const [name, change] of [
    ['token', { CLOUDFLARE_API_TOKEN: '' }], ['artifact digest', { CODEXIA_FRONTEND_ARTIFACT_DIGEST: 'sha256:' + 'e'.repeat(64) }],
    ['state path', { CODEXIA_FRONTEND_ROLLBACK_STATE: 'relative.json' }],
    ['missing state path', { CODEXIA_FRONTEND_ROLLBACK_STATE: undefined }],
  ]) await expectRejected(reconcile('capture', change), /Rollback requires approved Worker account, credentials/u, name);
  for (const mode of ['plan', undefined, 'Restore']) await expectRejected(reconcile(mode), /Unsupported frontend rollback operation/u, 'mode ' + mode);

  for (const [name, stored, expected] of [
    ['format', { ...record, format: 'codexia-frontend-rollback/v1' }, /strictly equal|Expected values/u],
    ['expected tag', { ...record, expectedTag: 'frontend-' + 'f'.repeat(64) }, /strictly equal|Expected values/u],
    ['context', { ...record, context: { ...record.context, runId: '1' } }, /different deployment target/u],
  ]) {
    await writeFile(state, JSON.stringify(stored));
    await expectRejected(reconcile('restore'), expected, name);
  }
  assert.deepEqual(calls, [], 'a refused record causes zero Cloudflare requests');
  await writeFile(state, JSON.stringify(record));
  await assert.rejects(reconcile('restore'), error => {
    assert.doesNotMatch(firstLine(error), /different deployment target|strictly equal|Unsupported|Rollback requires/u, 'control: a valid record passes every pre-network check: ' + firstLine(error));
    return true;
  });
});
