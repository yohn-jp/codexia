#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { assertCandidateEpoch } from '../../../packages/http-contract/scripts/breaking-policy.mjs';
import { readGeneratedOpenApi } from '../../../packages/http-contract/scripts/generate-openapi.mjs';
import { readComponentVersion } from '../../release/components/version.mjs';
import { createBuildCommands } from '../packaging/profile-package.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, env: { ...process.env, ...env }, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${String(result.status)}`);
}

async function main() {
  const deploymentConfigIdentity = process.env.CODEXIA_DEPLOYMENT_CONFIG_IDENTITY;
  const deploymentConfigMode = process.env.CODEXIA_DEPLOYMENT_CONFIG_MODE;
  if (
    (deploymentConfigIdentity !== undefined || deploymentConfigMode !== undefined) &&
    (!/^[a-f0-9]{64}$/u.test(deploymentConfigIdentity ?? '') || !['repository', 'fixture', 'candidate'].includes(deploymentConfigMode))
  ) {
    throw new Error('Invalid deployment configuration identity');
  }
  const profileName = process.env.CODEXIA_PROFILE ?? 'core';
  const profile = JSON.parse(await readFile(path.join(root, 'profiles', `${profileName}.json`), 'utf8'));
  const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  if (!/^[a-f0-9]{40}$/u.test(sourceSha) || !['core', 'full'].includes(profileName))
    throw new Error('Invalid standalone frontend identity');
  const version = readComponentVersion('frontend');
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version)) throw new Error('Invalid frontend compatibility version');
  for (const step of createBuildCommands(profileName, profile, { includeApi: false })) {
    run(step.command, step.args, step.env);
  }
  const apiEpoch = assertCandidateEpoch(readGeneratedOpenApi());
  for (const name of ['_headers', '_redirects']) {
    await copyFile(path.join(root, 'edge/frontend/static', name), path.join(root, 'app/dist', name));
  }
  await writeFile(
    path.join(root, 'app/dist/desktop/update-identity.json'),
    `${JSON.stringify({
      format: 'codexia-frontend-identity/v1',
      version,
      sourceSha,
      profile: profileName,
      apiEpoch,
      ...(deploymentConfigIdentity === undefined ? {} : { deploymentConfigIdentity, deploymentConfigMode }),
    })}\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Frontend build failed');
    process.exitCode = 1;
  });
}
