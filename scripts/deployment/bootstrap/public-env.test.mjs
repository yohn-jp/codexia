import test from 'node:test';
import assert from 'node:assert/strict';
import { deploymentConfigIdentity, readDeploymentConfiguration, loadPublicEnvironment } from './public-env.mjs';

const expected = 'c479d536b47898ad1a999923e75a1b483b08288c10dab10d4dc634acde80e121';
const repository = { repositoryId: 1450072993, ownerId: 299811358 };
const origin = 'https://codexia.example.test';
const management = 'codexia-ssh.example.test';
const context = {
  GITHUB_REPOSITORY: 'yohn-jp/codexia',
  GITHUB_REPOSITORY_ID: '1450072993',
  GITHUB_REPOSITORY_OWNER_ID: '299811358',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  CODEXIA_CONFIGURATION_MODE: 'repository',
  CODEXIA_PUBLIC_ORIGIN: origin,
  CODEXIA_MANAGEMENT_HOSTNAME: management,
};
const protectedTarget = {
  repository: 'yohn-jp/codexia', ...repository, origin, sshHostname: management,
  configIdentity: expected,
  accountId: 'a'.repeat(32), zoneId: 'b'.repeat(32),
  tunnelId: '10000000-0000-4000-8000-000000000001',
};

test('protected deployment identity is byte-for-byte compatible with the CLI canonical digest', async () => {
  assert.equal(deploymentConfigIdentity(repository, origin, management), expected);
  const selected = await readDeploymentConfiguration({
    ...context, CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: JSON.stringify(protectedTarget),
  });
  assert.equal(selected.identity, expected);
  assert.equal(selected.mode, 'repository');
  const values = await loadPublicEnvironment({
    ...context, CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: JSON.stringify(protectedTarget),
  });
  assert.equal(values.CODEXIA_DEPLOYMENT_CONFIG_IDENTITY, expected);
  assert.equal(values.VITE_CODEXIA_OAUTH_ISSUER, origin + '/api/auth');
});

test('protected deployment rejects absent, foreign and stale target identities', async () => {
  const base = { ...context, CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: JSON.stringify(protectedTarget) };
  for (const value of [
    { CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: '' },
    { CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: '{' },
    { CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: JSON.stringify({ ...protectedTarget, configIdentity: 'c'.repeat(64) }) },
    { CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: JSON.stringify({ ...protectedTarget, repositoryId: 1 }) },
    { CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: JSON.stringify({ ...protectedTarget, ownerId: 1 }) },
    { CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: JSON.stringify({ ...protectedTarget, sshHostname: 'wrong.example.test' }) },
    { CODEXIA_MANAGEMENT_HOSTNAME: 'wrong.example.test' },
    { CODEXIA_PUBLIC_ORIGIN: 'https://wrong.example.test' },
    { GITHUB_REPOSITORY: 'other/codexia' },
    { CODEXIA_CONFIGURATION_MODE: undefined },
  ]) await assert.rejects(() => readDeploymentConfiguration({ ...base, ...value }));
});

test('unprotected main candidate has no protected target and needs downstream attestation', async () => {
  const candidate = {
    ...context, GITHUB_EVENT_NAME: 'workflow_run', CODEXIA_CONFIGURATION_MODE: 'candidate',
    CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: '',
  };
  const proposed = await readDeploymentConfiguration(candidate);
  assert.equal(proposed.identity, expected);
  assert.equal(proposed.mode, 'candidate');
  await assert.rejects(() => readDeploymentConfiguration({
    ...candidate, CODEXIA_DEPLOYMENT_CLOUDFLARE_TARGET: JSON.stringify(protectedTarget),
  }));
  await assert.rejects(() => readDeploymentConfiguration({
    ...candidate, GITHUB_EVENT_NAME: 'workflow_dispatch',
  }));
});

test('fixture is explicit, confined to PR and cannot qualify as production', async () => {
  const fixture = {
    ...context, GITHUB_EVENT_NAME: 'pull_request', CODEXIA_CONFIGURATION_MODE: 'fixture',
  };
  const selected = await readDeploymentConfiguration(fixture);
  assert.equal(selected.mode, 'fixture');
  await assert.rejects(() => readDeploymentConfiguration({ ...fixture, GITHUB_EVENT_NAME: 'workflow_dispatch' }));
  await assert.rejects(() => readDeploymentConfiguration({ ...fixture, CODEXIA_CONFIGURATION_MODE: 'repository' }));
});
