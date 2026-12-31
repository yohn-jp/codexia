#!/usr/bin/env node
// Protected SSH handoff: the certified Backend deployment over the pinned connection of `prepare-deploy-ssh.sh`.
// Usage: deploy-backend.mjs <inventory.yml> <variables.json>
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { actionsRepository } from '../../github/repository.mjs';
import { deployBackendRelease } from '../engine/backend-deployment.mjs';
import { outcomeMessage } from '../engine/backend-outcome.mjs';
import { ansibleCommand } from '../engine/phases.mjs';

const [inventory, variablesFile] = process.argv.slice(2);
const variables = JSON.parse(await readFile(variablesFile, 'utf8'));
const { repository, repositoryId, ownerId } = actionsRepository();
const target = { repository, repositoryId, ownerId };
const result = await deployBackendRelease({
  target,
  variables,
  connection: { kind: 'ssh', config: join(process.env.RUNNER_TEMP, 'codexia-ssh/config'), host: 'codexia-target' },
  env: process.env,
  onProgress: ({ task }) => console.log(`STEP [${task}]`),
  provisionBackupRuntime: async () => {
    const { spawn } = await import('node:child_process');
    await new Promise((resolve, reject) => {
      const { program, args, env } = ansibleCommand({ inventory, stage: 'backup-dormant', target });
      const child = spawn(program, args, { stdio: 'inherit', env: { ...process.env, ...env } });
      child.on('error', reject);
      child.on('close', code => (code === 0 ? resolve() : reject(new Error(`Initial backup runtime provisioning failed (${code})`))));
    });
  },
});
console.log(outcomeMessage(result));
