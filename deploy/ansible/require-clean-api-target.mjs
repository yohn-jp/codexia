#!/usr/bin/env node
// Read-only, lock-held first-activation guard. Check independent host services in
// parallel; native lstat avoids spawning a shell, grep, and filesystem probes.
import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const privateAuth = args.length === 1 && args[0] === '--private-auth-before-connector';
if (args.length > 0 && !privateAuth) {
  console.error('Unexpected clean API target argument');
  process.exit(1);
}
const home = process.env.HOME;
if (!home?.startsWith('/') || home.includes('\n')) {
  console.error('A canonical service home is required');
  process.exit(1);
}
const state = join(home, '.local/state/codexia-deploy');
const units = join(home, '.config/containers/systemd');
const stale = [
  join(units, 'codexia-tunnel.container'),
  join(units, 'codexia-api.container'),
  join(units, 'default.target.wants/codexia-api.service'),
  ...['deploy-transaction.json', 'deployed-release.json'].flatMap(name => [join(state, name), join(state, `${name}.tmp`)]),
  ...['rollback-api.container', 'rollback-release.json', 'backup-transaction'].map(name => join(state, name)),
];
for (const path of stale) {
  try {
    // lstat also detects dangling symlinks, which must never be admitted.
    if (lstatSync(path, { throwIfNoEntry: false })) {
      console.error(`Initial setup requires a clean API target; installation state exists at ${path}`);
      process.exit(1);
    }
  } catch {
    console.error('Could not inspect the clean API target');
    process.exit(1);
  }
}

function status(command, args) {
  return new Promise(resolve =>
    execFile(command, args, { encoding: 'utf8', timeout: 30000, maxBuffer: 65536 }, (error, stdout) =>
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
        out: stdout.replace(/\n+$/u, ''),
      }),
    ),
  );
}

// These commands are independent, read-only observations under the
// caller's deployment host lock. A timeout or unexpected rc fails closed.
const [gate, connector, api, tunnel, userUnit] = await Promise.all([
  status('sudo', ['-n', '/usr/local/sbin/codexia-api-gate', 'status']),
  privateAuth ? null : status('systemctl', ['is-active', 'codexia-cloudflared.service']),
  status('podman', ['container', 'exists', 'codexia-api']),
  status('podman', ['container', 'exists', 'codexia-tunnel']),
  status('systemctl', ['--user', 'show', '--property=LoadState,ActiveState', 'codexia-api.service']),
]);
const requireState = (condition, message) => {
  if (!condition) {
    console.error(message);
    process.exit(1);
  }
};
requireState(gate.code === 0 && gate.out === 'closed', 'Initial setup requires the system publication gate to be closed');
// R4 stages only the database before IaC can supply the connector; every publication call uses the strict default.
if (!privateAuth) {
  requireState(connector?.code === 0 && connector.out === 'active', 'Initial setup requires the independent host Cloudflare connector');
}
requireState(
  api.code === 1,
  api.code === 0
    ? 'Initial setup requires a clean API target; the API container already exists'
    : 'Could not verify that the API container is absent',
);
requireState(
  tunnel.code === 1,
  tunnel.code === 0
    ? 'Initial setup requires the obsolete rootless application Tunnel to be retired'
    : 'Could not verify that the obsolete application Tunnel is absent',
);
const unitStates = userUnit.out.split('\n');
requireState(
  [0, 4].includes(userUnit.code) && unitStates.includes('LoadState=not-found') && unitStates.includes('ActiveState=inactive'),
  'Initial setup requires a reachable user manager with no API service',
);
