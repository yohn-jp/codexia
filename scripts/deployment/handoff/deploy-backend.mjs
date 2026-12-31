#!/usr/bin/env node
// Protected SSH handoff: the certified Backend deployment over the pinned connection of `prepare-deploy-ssh.sh`.
// Usage: deploy-backend.mjs <inventory.yml> <variables.json>
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { actionsRepository } from '../../github/repository.mjs';
import { deployBackendRelease } from '../engine/backend-deployment.mjs';
import { outcomeMessage } from '../engine/backend-outcome.mjs';

const [inventory, variablesFile] = process.argv.slice(2);
const variables = JSON.parse(await readFile(variablesFile, 'utf8'));
const { repository, repositoryId, ownerId } = actionsRepository();
const result = await deployBackendRelease({
  target: { repository, repositoryId, ownerId },
  variables,
  connection: { kind: 'ssh', config: join(process.env.RUNNER_TEMP, 'codexia-ssh/config'), host: 'codexia-target' },
  env: process.env,
  onProgress: ({ task }) => console.log(`STEP [${task}]`),
  provisionAbsentBackupRuntime: async () => {
    const { spawn } = await import('node:child_process');
    await new Promise((resolve, reject) => {
      const child = spawn('ansible-playbook', ['-i', inventory, 'deploy/ansible/prepare-dormant-backup.yml'], { stdio: 'inherit' });
      child.on('error', reject);
      child.on('close', code => (code === 0 ? resolve() : reject(new Error(`Initial backup runtime provisioning failed (${code})`))));
    });
  },
});
console.log(outcomeMessage(result));
