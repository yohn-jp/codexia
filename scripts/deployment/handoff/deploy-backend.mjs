#!/usr/bin/env node
// Protected SSH handoff: the certified Backend deployment over the pinned connection of `prepare-deploy-ssh.sh`.
// Usage: deploy-backend.mjs <variables.json>
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { actionsRepository } from '../../github/repository.mjs';
import { deployBackendRelease } from '../engine/backend-deployment.mjs';
import { outcomeMessage } from '../engine/backend-outcome.mjs';

const [variablesFile] = process.argv.slice(2);
const variables = JSON.parse(await readFile(variablesFile, 'utf8'));
const { repository, repositoryId, ownerId } = actionsRepository();
const target = { repository, repositoryId, ownerId };
const result = await deployBackendRelease({
  target,
  variables,
  connection: { kind: 'ssh', config: join(process.env.RUNNER_TEMP, 'codexia-ssh/config'), host: 'codexia-target' },
  env: process.env,
  onProgress: ({ task }) => console.log(`STEP [${task}]`),
});
console.log(outcomeMessage(result));
