#!/usr/bin/env node
// Protected SSH handoff: the certified Backend deployment over the pinned connection of `prepare-deploy-ssh.sh`.
// Usage: deploy-backend.mjs <inventory.yml> <variables.json>
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { actionsRepository } from '../../github/repository.mjs';
import { deployBackendRelease } from '../engine/backend-deployment.mjs';
import { outcomeMessage } from '../engine/backend-outcome.mjs';

const [inventory, variablesFile] = process.argv.slice(2);
const variables = JSON.parse(await readFile(variablesFile, 'utf8'));
const { repository, repositoryId, ownerId } = actionsRepository();
const playbook = fileURLToPath(new URL('../../../deploy/ansible/follow-backup-release.yml', import.meta.url));
const followBackup = () =>
  new Promise((resolve, reject) => {
    const child = spawn('ansible-playbook', ['-i', inventory, playbook], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error('The backup executor did not follow the deployed release'))));
  });
const result = await deployBackendRelease({
  target: { repository, repositoryId, ownerId },
  variables,
  connection: { kind: 'ssh', config: join(process.env.RUNNER_TEMP, 'codexia-ssh/config'), host: 'codexia-target' },
  env: process.env,
  onProgress: ({ task }) => console.log(`STEP [${task}]`),
  followBackup,
});
console.log(outcomeMessage(result));
