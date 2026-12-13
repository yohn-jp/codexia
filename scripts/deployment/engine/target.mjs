import assert from 'node:assert/strict';
import { releaseRepositoryBinding } from '../../github/repository.mjs';

/**
 * Explicit deployment-target input of the common deployment engine. The engine
 * never reads GitHub Actions variables: every adapter (local Bootstrap, Ansible
 * playbooks, the Actions workflows) supplies this same value.
 */
export function deploymentTarget(value) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), 'Deployment target is missing');
  return Object.freeze(
    releaseRepositoryBinding({
      repository: value.repository,
      repositoryId: value.repositoryId,
      ownerId: value.ownerId,
    }),
  );
}

const positiveInteger = /^[1-9][0-9]{0,15}$/u;

/** The neutral CODEXIA_TARGET_* variables Ansible already exports to the host tools. */
export function targetFromEnvironment(env) {
  for (const name of ['CODEXIA_TARGET_REPOSITORY_ID', 'CODEXIA_TARGET_OWNER_ID']) {
    assert.match(env[name] ?? '', positiveInteger, 'Missing or invalid deployment target identity');
  }
  return deploymentTarget({
    repository: env.CODEXIA_TARGET_REPOSITORY,
    repositoryId: Number(env.CODEXIA_TARGET_REPOSITORY_ID),
    ownerId: Number(env.CODEXIA_TARGET_OWNER_ID),
  });
}
