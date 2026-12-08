#!/usr/bin/env node
/** Local verification only. Does not invoke CI, publish images, or deploy. */
import { spawn } from 'node:child_process';
import { MANUAL_ONLY_TESTS, PROFILES } from '../ci/impact/contract.mjs';

// No test list lives here. `pnpm test` runs every unit target and root integration test; profiles come from the CI contract;
// tests no CI task can run come from the ledger's manual-only table and fail, never skip, when their prerequisites are absent.
const profileCommands = profile => {
  const environment = { CODEXIA_PROFILE: profile };
  return [
    ['pnpm', ['build'], environment],
    ...(profile === 'core' ? [['pnpm', ['audit:core'], environment]] : []),
    ['pnpm', ['exec', 'playwright', 'test', '--config', 'tests/e2e/playwright.config.ts'], environment],
    [
      'bash',
      ['scripts/verification/runtime/oci.sh'],
      { ...environment, CODEXIA_OCI_IMAGE: process.env[`CODEXIA_OCI_${profile.toUpperCase()}_IMAGE`] ?? `codexia:verification-${profile}` },
    ],
  ];
};
const [coreCommands, fullCommands] = PROFILES.map(profileCommands);
const commands = [
  ['pnpm', ['install', '--frozen-lockfile']],
  ['pnpm', ['typecheck']],
  ['pnpm', ['typecheck:tests']],
  ['pnpm', ['typecheck:safety']],
  ['pnpm', ['test']],
  ...coreCommands,
  ...fullCommands.slice(0, -1),
  ...Object.entries(MANUAL_ONLY_TESTS)
    .filter(([, { verify }]) => verify)
    .map(([file, { runner }]) => ['node', runner === 'node-test' ? ['--test', file] : [file]]),
  fullCommands.at(-1),
];
for (const [command, args, overrides = {}] of commands) {
  const profile = overrides.CODEXIA_PROFILE;
  console.info(`\nRunning ${command} ${args.join(' ')}${profile ? ` (profile=${profile})` : ''}`);
  const code = await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, ...overrides } });
    child.on('error', reject);
    child.on('exit', (status, signal) => resolve(status ?? (signal ? 1 : 0)));
  });
  if (code !== 0) {
    console.error(`Verification stopped: ${command} ${args.join(' ')} exited ${code}`);
    process.exitCode = code;
    break;
  }
}
