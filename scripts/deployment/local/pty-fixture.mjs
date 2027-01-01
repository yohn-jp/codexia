#!/usr/bin/env node
import fs from 'node:fs';
import { createTerminalApprover } from './approvals.mjs';
import { fixture, fixtureOperatorApprover } from './bootstrap.fixture.mjs';
/**
 * Isolated process/PTY adapter for the Bootstrap terminal acceptance runs.
 * Every external boundary is supplied by bootstrap.fixture.mjs; this entrypoint never contacts Cloudflare,
 * GitHub, OpenTofu, Ansible, SSH, or a deployment host. It is intentionally separate from the production CLI.
 */
import { main } from './bootstrap.mjs';

if (process.env.CODEXIA_PTY_FIXTURE !== '1') {
  process.stderr.write('PTY fixture only: set CODEXIA_PTY_FIXTURE=1 to enable this synthetic adapter.\n');
  process.exitCode = 2;
} else {
  const f = fixture();
  f.seams.operator.authorize = fixtureOperatorApprover(createTerminalApprover({ input: process.stdin, output: process.stdout }));
  const createSession = f.seams.createCloudflareSession;
  f.seams.createCloudflareSession = options => {
    const session = createSession(options);
    const deviceFlow = process.env.CODEXIA_PTY_FIXTURE_DEVICE_FLOW === '1';
    return {
      ...session,
      close: async () => {
        f.calls.push(['cf.close']);
        return session.close();
      },
      ...(deviceFlow
        ? {
            isAuthenticated: async () => false,
            login: async () => {
              options.onDeviceCode?.({
                url: 'https://example.test/device?fixture=1\u001b[2J',
                code: 'ABCD-EFGH',
                expires: new Date(Date.now() + 5 * 60_000).toISOString(),
              });
              return {};
            },
          }
        : {}),
    };
  };
  if (process.env.CODEXIA_PTY_FIXTURE_SIGNAL) {
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.once(name, () => fs.writeFileSync(process.env.CODEXIA_PTY_FIXTURE_SIGNAL, `${name}\n`, { mode: 0o600, flag: 'wx' }));
    }
  }
  try {
    const argv = process.argv.slice(2);
    // Keep the entire synthetic service state beneath the fixture's private temporary directory.
    if (!argv.includes('--service-home')) argv.push('--service-home', f.home);
    process.exitCode = await main(argv, { stdin: process.stdin, stdout: process.stdout }, f.seams);
  } finally {
    f.cleanup();
    if (process.env.CODEXIA_PTY_FIXTURE_RECEIPT) {
      fs.writeFileSync(
        process.env.CODEXIA_PTY_FIXTURE_RECEIPT,
        `${JSON.stringify(
          {
            exitCode: process.exitCode ?? 0,
            fixtureDirectoryRemoved: !fs.existsSync(f.home),
            calls: f.calls.map(call => call.slice(0, 2)),
          },
          null,
          2,
        )}\n`,
        { mode: 0o600, flag: 'wx' },
      );
    }
  }
}
