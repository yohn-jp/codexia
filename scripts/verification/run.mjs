#!/usr/bin/env node
/** Local verification only. Does not invoke CI, publish images, or deploy. */
import { spawn } from 'node:child_process';
import { MANUAL_ONLY_TESTS } from '../ci/impact/contract.mjs';

// No test list lives here. `pnpm test` runs every unit target and root integration test; Core is build-and-audit only;
// tests no CI task can run come from the ledger's manual-only table and fail, never skip, when their prerequisites are absent.
const full = { CODEXIA_PROFILE: 'full' };
const coreCommands = [
  ['pnpm', ['build'], { CODEXIA_PROFILE: 'core' }],
  ['pnpm', ['audit:core'], { CODEXIA_PROFILE: 'core' }],
];
const fullCommands = [
  ['pnpm', ['build'], full],
  ['pnpm', ['exec', 'playwright', 'test', '--config', 'tests/e2e/playwright.config.ts'], full],
  [
    'bash',
    ['scripts/verification/runtime/oci.sh'],
    { ...full, CODEXIA_OCI_IMAGE: process.env.CODEXIA_OCI_FULL_IMAGE ?? 'codexia:verification-full' },
  ],
];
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
