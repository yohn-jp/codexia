#!/usr/bin/env node
// Disposable-CI adapter for the production base-runtime operation. It supplies a test identity only on isolated runners.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convergeBaseRuntimeForFixture } from '../../scripts/deployment/host/base-runtime.mjs';
import { HostFailure } from '../../scripts/deployment/host/common.mjs';
import { databaseImage } from '../../scripts/deployment/host/db-container.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

try {
  const provided = await readStdin();
  const request = {
    baseRuntimeApproved: true,
    databaseInitializationApproved: process.env.CODEXIA_TEST_DATABASE_APPROVAL === 'true',
    connectorDeferred: process.env.CODEXIA_TEST_CONNECTOR_DEFERRED === 'true',
    databaseImage: databaseImage(await readFile(path.join(repositoryRoot, 'deploy/quadlet/codexia-db.container'), 'utf8')),
    ...(provided ? JSON.parse(provided) : {}),
    hostLockHolderPid: process.pid,
  };
  const result = await convergeBaseRuntimeForFixture(request, process.env.CODEXIA_SERVICE_USER);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  const message =
    error instanceof HostFailure ? error.message : `Unclassified base runtime fixture failure (${error?.code ?? error?.name ?? 'Error'})`;
  process.stderr.write(`CODEXIA_FAILURE ${JSON.stringify({ message })}\n`);
  process.exitCode = 1;
}
