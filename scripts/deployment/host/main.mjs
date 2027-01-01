#!/usr/bin/env node
// Fixed entry of the target programs: `main.mjs <operation>` with the JSON request on stdin, one JSON result line on stdout.
import { userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AQUA_BOOTSTRAP_REMEDY } from '../../shared/aqua.mjs';
import { prepareAuthRuntime } from './auth-runtime.mjs';
import { followBackupRelease } from './backup-release.mjs';
import { provisionBackupRuntime } from './backup-runtime.mjs';
import { convergeBaseRuntime } from './base-runtime.mjs';
import { account, HostFailure, run } from './common.mjs';
import { configureHost, installConnector, verifyConnector } from './configure.mjs';
import { deployBackend } from './deploy.mjs';
import { inspectHost, observeHost } from './observe.mjs';
import { runOwnerSetup } from './owner-setup.mjs';
import { assertHeldSlot, isRootOperation, rootOperation } from './root-operation.mjs';
import { planSchema } from './schema-plan.mjs';
import { convergeBaseSecrets, convergeManagedSecrets } from './secrets.mjs';

const operations = {
  inspect: () => inspectHost(),
  observe: observeHost,
  'schema-plan': planSchema,
  deploy: deployBackend,
  'base-runtime': convergeBaseRuntime,
  'base-secrets': convergeBaseSecrets,
  'managed-secrets': convergeManagedSecrets,
  'auth-runtime': prepareAuthRuntime,
  'configure-host': configureHost,
  connector: installConnector,
  'verify-connector': verifyConnector,
  'backup-release': followBackupRelease,
  'backup-runtime': provisionBackupRuntime,
  owner: runOwnerSetup,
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
  if (isRootOperation(operation)) {
    if (process.getuid?.() !== 0 || process.env.CODEXIA_OPERATOR_HOST_LOCK_FD !== '9')
      throw new HostFailure('R4 root operations require the fixed local operator entry');
    const service = await account('codexia');
    if (!service) throw new HostFailure('The service account is unavailable');
    assertHeldSlot(9, path.join(service.home, '.local/state/codexia-deploy/host.lock'), service.uid);
    const { request } = rootOperation(operation, input ? JSON.parse(input) : {});
    const result = await operations[operation](request);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  // An administrator observation reads an existing rootless runtime under its owning identity.
  if (
    operation === 'observe' ||
    operation === 'inspect' ||
    operation === 'owner' ||
    operation === 'backup-release' ||
    operation === 'backup-runtime'
  ) {
    const service = await account('codexia');
    if (!service && ['backup-release', 'backup-runtime'].includes(operation))
      throw new HostFailure('Backup runtime operation requires the deployment service account');
    if (service && userInfo().username !== service.name) {
      const { stdout } = await run('sudo', ['-n', '-u', service.name, '--', process.execPath, fileURLToPath(import.meta.url), operation], {
        input,
      });
      process.stdout.write(`${stdout}\n`);
      return;
    }
  }
  const request = input ? JSON.parse(input) : {};
  const result = await operations[operation](request);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

try {
  await main();
} catch (error) {
  // Only messages authored by these programs leave the target; anything else may carry command output.
  const message =
    error instanceof HostFailure
      ? error.message
      : error?.code === 'AQUA_BOOTSTRAP_REQUIRED'
        ? AQUA_BOOTSTRAP_REMEDY
        : `Unclassified host failure (${error?.code ?? error?.name ?? 'Error'})`;
  process.stderr.write(
    `CODEXIA_FAILURE ${JSON.stringify({ message, ...(error?.code === 'AQUA_BOOTSTRAP_REQUIRED' && { reason: error.reason }), ...(error?.code === 'AQUA_PACKAGE_EXECUTABLE_UNSAFE' && { reason: error.reason, tool: error.tool }) })}\n`,
  );
  process.exitCode = 1;
}
