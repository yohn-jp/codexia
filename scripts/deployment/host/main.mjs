#!/usr/bin/env node
// Fixed entry of the target programs: `main.mjs <operation>` with the JSON request on stdin, one JSON result line on stdout.
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { followBackupRelease } from './backup-release.mjs';
import { account, HostFailure, run } from './common.mjs';
import { configureHost, installConnector, verifyConnector } from './configure.mjs';
import { deployBackend } from './deploy.mjs';
import { inspectHost, observeHost } from './observe.mjs';
import { planSchema } from './schema-plan.mjs';

const operations = {
  inspect: () => inspectHost(),
  observe: observeHost,
  'schema-plan': planSchema,
  deploy: deployBackend,
  'configure-host': configureHost,
  connector: installConnector,
  'verify-connector': verifyConnector,
  'backup-release': followBackupRelease,
};

async function readStdin() {
  const parts = [];
  for await (const part of process.stdin) parts.push(part);
  return Buffer.concat(parts).toString('utf8');
}

async function main() {
  const operation = process.argv[2];
  if (!Object.hasOwn(operations, operation)) throw new HostFailure('Unknown host operation');
  const input = await readStdin();
  if (['configure-host', 'connector'].includes(operation) && process.getuid?.() !== 0) {
    const { stdout } = await run('/usr/bin/sudo', ['-n', '--', process.execPath, fileURLToPath(import.meta.url), operation], { input });
    process.stdout.write(`${stdout}\n`);
    return;
  }
  // An administrator observation reads an existing rootless runtime under its owning identity.
  if (operation === 'observe' || operation === 'inspect') {
    const service = await account('codexia');
    if (service && userInfo().username !== service.name) {
      const { stdout } = await run('sudo', ['-n', '-u', service.name, '--', process.execPath, fileURLToPath(import.meta.url), operation], {
        input,
      });
      process.stdout.write(`${stdout}\n`);
      return;
    }
  }
  const result = await operations[operation](input ? JSON.parse(input) : {});
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

try {
  await main();
} catch (error) {
  // Only messages authored by these programs leave the target; anything else may carry command output.
  const message = error instanceof HostFailure ? error.message : `Unclassified host failure (${error?.code ?? error?.name ?? 'Error'})`;
  process.stderr.write(`CODEXIA_FAILURE ${JSON.stringify({ message })}\n`);
  process.exitCode = 1;
}
