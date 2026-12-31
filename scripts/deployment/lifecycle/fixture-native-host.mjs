#!/usr/bin/env node
import { HostFailure } from '../host/common.mjs';
import { configureHostForLifecycleFixture } from '../host/configure.mjs';

const parts = [];
try {
  for await (const part of process.stdin) parts.push(part);
  const request = parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {};
  const result = await configureHostForLifecycleFixture({ deployPublicKey: request.deployPublicKey });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  const message =
    error instanceof HostFailure ? error.message : `Unclassified lifecycle host fixture failure (${error?.code ?? error?.name ?? 'Error'})`;
  process.stderr.write(`CODEXIA_FAILURE ${JSON.stringify({ message })}\n`);
  process.exitCode = 1;
}
