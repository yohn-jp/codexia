import assert from 'node:assert/strict';
import test from 'node:test';
import { actionsRepository, assertBackendImageDigest, backendImageName, matchesRunRepository } from './repository.mjs';

test('an upstream or fork run must match its Actions repository and owner IDs', () => {
  for (const [name, id, ownerId] of [['yohn-jp/codexia', 10, 20], ['Fork-Owner/codexia', 30, 40]]) {
    const target = actionsRepository({
      GITHUB_REPOSITORY: name, GITHUB_REPOSITORY_ID: String(id), GITHUB_REPOSITORY_OWNER_ID: String(ownerId),
    });
    const repository = { full_name: name, id, owner: { id: ownerId } };
    const run = { repository, head_repository: repository };
    assert.ok(matchesRunRepository(run, target));
    assert.equal(matchesRunRepository({ ...run, head_repository: { ...repository, id: id + 1 } }, target), false);
    assert.equal(matchesRunRepository({ ...run, repository: { ...repository, owner: { id: ownerId + 1 } } }, target), false);
    assert.equal(matchesRunRepository({ ...run, repository: { ...repository, full_name: 'previous-owner/codexia' } }, target), false);
  }
});

test('only the validated target owner namespace can supply a Backend digest', () => {
  const image = 'ghcr.io/fork-owner/codexia-backend@sha256:' + 'a'.repeat(64);
  assert.equal(backendImageName('Fork-Owner/codexia'), 'ghcr.io/fork-owner/codexia-backend');
  assert.doesNotThrow(() => assertBackendImageDigest(image, 'Fork-Owner/codexia'));
  assert.throws(() => assertBackendImageDigest(image, 'yohn-jp/codexia'));
  assert.throws(() => backendImageName('fork-owner/not-codexia'));
});

const firstLine = error => String(error.message).split('\n')[0];
const rejectsWith = (call, expected, label) => assert.throws(call, error => {
  assert.ok(expected.test(firstLine(error)), label + ': ' + firstLine(error));
  return true;
}, label);

test('repository identity, Actions IDs and artifact producer binding are refused by reason', async () => {
  const { assertArtifactRunRepository, assertReleaseRepositoryBinding, deploymentRepository, releaseRepositoryBinding } = await import('./repository.mjs');
  assert.deepEqual(deploymentRepository('yohn-jp/codexia'), { repository: 'yohn-jp/codexia', owner: 'yohn-jp', repo: 'codexia' });
  for (const bad of [undefined, null, 1, {}]) rejectsWith(() => deploymentRepository(bad), /Missing Codexia repository identity/u, 'type ' + String(bad));
  for (const bad of ['', 'codexia', 'yohn-jp/other', 'yohn-jp/codexia/extra', '-owner/codexia', 'owner-/codexia', 'a'.repeat(40) + '/codexia', 'yohn_jp/codexia']) {
    rejectsWith(() => deploymentRepository(bad), /Invalid Codexia repository identity/u, 'repository ' + bad);
  }

  const env = { GITHUB_REPOSITORY: 'yohn-jp/codexia', GITHUB_REPOSITORY_ID: '100', GITHUB_REPOSITORY_OWNER_ID: '50' };
  assert.deepEqual(actionsRepository(env), { repository: 'yohn-jp/codexia', owner: 'yohn-jp', repo: 'codexia', repositoryId: 100, ownerId: 50 });
  for (const [name, change] of [
    ['missing repository ID', { GITHUB_REPOSITORY_ID: undefined }], ['empty repository ID', { GITHUB_REPOSITORY_ID: '' }],
    ['zero repository ID', { GITHUB_REPOSITORY_ID: '0' }], ['leading zero', { GITHUB_REPOSITORY_ID: '01' }],
    ['signed', { GITHUB_REPOSITORY_OWNER_ID: '-5' }], ['text owner ID', { GITHUB_REPOSITORY_OWNER_ID: 'abc' }],
    ['missing owner ID', { GITHUB_REPOSITORY_OWNER_ID: undefined }],
  ]) rejectsWith(() => actionsRepository({ ...env, ...change }), /Missing Actions repository or owner ID/u, name);
  rejectsWith(() => actionsRepository({ ...env, GITHUB_REPOSITORY_ID: '9'.repeat(20) }), /Invalid Actions repository or owner ID/u, 'unsafe integer');
  rejectsWith(() => actionsRepository({ ...env, GITHUB_REPOSITORY_OWNER_ID: '9'.repeat(17) }), /Invalid Actions repository or owner ID/u, 'unsafe owner integer');
  rejectsWith(() => actionsRepository({ ...env, GITHUB_REPOSITORY: undefined }), /Missing Codexia repository identity/u, 'missing repository');

  const run = { repository: { id: 100 }, head_repository: { id: 101 } };
  const artifact = { workflow_run: { repository_id: 100, head_repository_id: 101 } };
  assert.doesNotThrow(() => assertArtifactRunRepository(artifact, run), 'control');
  rejectsWith(() => assertArtifactRunRepository({ workflow_run: { ...artifact.workflow_run, repository_id: 200 } }, run), /Artifact repository ID mismatch/u, 'repository');
  rejectsWith(() => assertArtifactRunRepository({ workflow_run: { ...artifact.workflow_run, head_repository_id: 200 } }, run), /Artifact source repository ID mismatch/u, 'head repository');
  rejectsWith(() => assertArtifactRunRepository({}, run), /Artifact repository ID mismatch/u, 'missing artifact run');
  rejectsWith(() => assertArtifactRunRepository(artifact, { repository: { id: 100 } }), /producer repository identity is missing/u, 'missing head');
  rejectsWith(() => assertArtifactRunRepository(artifact, undefined), /producer repository identity is missing/u, 'missing run');
  rejectsWith(() => assertArtifactRunRepository(artifact, { repository: { id: 1.5 }, head_repository: { id: 101 } }), /producer repository identity is missing/u, 'fractional');

  const context = { repository: 'yohn-jp/codexia', repositoryId: 100, ownerId: 50 };
  assert.deepEqual(releaseRepositoryBinding(context), context);
  for (const change of [{ repositoryId: 0 }, { ownerId: -1 }, { repositoryId: 1.5 }, { ownerId: undefined }, { repositoryId: '100' }]) {
    rejectsWith(() => releaseRepositoryBinding({ ...context, ...change }), /Release repository identity is incomplete/u, JSON.stringify(change));
  }
  assert.doesNotThrow(() => assertReleaseRepositoryBinding({ ...context }, context));
  for (const change of [{ repository: 'other/codexia' }, { repositoryId: 101 }, { ownerId: 51 }]) {
    rejectsWith(() => assertReleaseRepositoryBinding({ ...context, ...change }, context), /different repository or owner/u, JSON.stringify(change));
  }
  rejectsWith(() => assertReleaseRepositoryBinding(undefined, context), /different repository or owner/u, 'missing proof');
});
