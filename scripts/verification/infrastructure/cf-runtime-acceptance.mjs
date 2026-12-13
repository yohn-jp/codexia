// Supply-chain and command-surface acceptance of the pinned official cf CLI, for a network-reachable CI runner.
// It drives the production path (`prepareCfRuntime`): approval record, committed lock digests, `npm ci --ignore-scripts`,
// `npm audit signatures` (registry signatures, provenance attestations, Sigstore/Rekor/TUF) and the tmpfs-only credential store.
// Any failure or unreachable verification fails the run. It never logs in and never contacts Cloudflare.
// Real Cloudflare authentication and VM tmpfs measurements are Phase F acceptance, not covered here.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CF_PINNED_VERSION, loadCfApproval, prepareCfRuntime } from '../../deployment/local/cf-runtime.mjs';
import { createCredentialStore } from '../../deployment/local/credential-store.mjs';

const supplyDirectory = fileURLToPath(new URL('../../../deploy/opentofu/supply', import.meta.url));
const REQUIRED = [
  [
    ['auth', 'login'],
    ['--device', '--no-browser', '--no-use-keyring', '--scopes'],
  ],
  [['auth', 'whoami'], ['--json']],
  [['auth', 'logout'], []],
  [
    ['accounts', 'tokens', 'create'],
    ['--policies', '--expires-on'],
  ],
  [['accounts', 'tokens', 'list'], []],
  [['accounts', 'tokens', 'get'], []],
  [['accounts', 'tokens', 'verify'], []],
  [['accounts', 'tokens', 'delete'], ['--force']],
  [['accounts', 'tokens', 'permission-groups', 'list'], []],
  [['zones', 'list'], []],
];

const scratch = mkdtempSync(join(tmpdir(), 'cf-acceptance-'));
let runtime;
let store;
try {
  assert.ok(process.env.XDG_RUNTIME_DIR, 'XDG_RUNTIME_DIR must be a tmpfs mount (the CI step mounts one)');
  store = createCredentialStore({ notice: line => console.log(line) });
  const approval = await loadCfApproval({ file: join(supplyDirectory, 'cf-approval.json') });
  runtime = await prepareCfRuntime({ approval, credentialStore: store, directory: scratch, supplyDirectory });
  console.log(`PASS supply-chain  cf ${runtime.version} installed from the committed lock; npm audit signatures verified (fail closed)`);
  assert.equal(runtime.version, CF_PINNED_VERSION);
  for (const [command, flags] of REQUIRED) {
    const { stdout } = await runtime.run([...command, '--help']);
    for (const flag of flags) assert.ok(stdout.includes(flag), `cf ${command.join(' ')} must support ${flag}`);
    console.log(`PASS command       cf ${command.join(' ')}${flags.length ? ` (${flags.join(' ')})` : ''}`);
  }
  console.log('NOT-RUN            Cloudflare authentication, OAuth server-side revocation, VM tmpfs/swap: Phase F acceptance');
} finally {
  await runtime?.cleanup();
  store?.remove();
  rmSync(scratch, { recursive: true, force: true });
}
