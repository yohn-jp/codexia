// Read-only observation of the deployment target. It never converges, never initializes Podman storage and never turns
// a failed observation into "absent". Classification of database, owner, writer and journal stays in the existing
// `preflight-observe.py` and `preflight-writer-observe.sh`.
import { createHash } from 'node:crypto';
import { access, constants, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import { withExistingHostReadLock } from '../engine/lock.mjs';
import {
  account,
  baseEnvironment,
  check,
  HostFailure,
  lockEnvironment,
  run,
  statOf,
  step,
  targetEnvironment,
  userEnvironment,
} from './common.mjs';
import { databaseImage, verifyDatabaseContainer } from './db-container.mjs';

const repositoryRoot = new URL('../../../', import.meta.url);
const asset = path => new URL(path, repositoryRoot);
const ansibleAsset = name => asset(`deploy/ansible/${name}`);
const postgresAsset = name => asset(`deploy/postgres/${name}`);

export const baseQuadletNames = Object.freeze([
  'codexia.network',
  'codexia-data.network',
  'codexia-postgres.volume',
  'codexia-data.volume',
  'codexia-db.container',
]);
const systemUnitNames = ['codexia-api.socket', 'codexia-api-gate.service', 'codexia-cloudflared.service'];
const tools = ['podman', 'node', 'flock', 'age', 'findmnt', 'loginctl', 'systemctl', 'setfacl', 'curl'];

async function onPath(tool, path = process.env.PATH ?? '') {
  for (const directory of path.split(delimiter).filter(Boolean)) {
    if (
      await access(join(directory, tool), constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return true;
  }
  return false;
}

export function assertSupportedPlatform({ osRelease, arch, systemd, cgroup }) {
  const values = Object.fromEntries(
    osRelease
      .split('\n')
      .map(line => /^([A-Z_]+)="?([^"]*)"?$/u.exec(line))
      .filter(Boolean)
      .map(match => [match[1], match[2]]),
  );
  check(
    values.ID === 'ubuntu' && values.VERSION_ID === '26.04' && arch === 'x64' && systemd,
    'Unsupported host or missing explicit runtime account.',
  );
  check(cgroup, 'The supported baseline requires cgroup v2');
}

const hostSystem = () => ({
  execute: run,
  user: userInfo(),
  arch: process.arch,
  osRelease: () => readFile('/etc/os-release', 'utf8'),
  exists: async file => (await statOf(file)) !== null,
  stat: statOf,
  onPath,
  environment: baseEnvironment(),
  verifyDatabase: verifyDatabaseContainer,
});

/** The baseline facts: platform, account, tools, rootless storage and the presence of the fixed resources. */
export async function inspectHost(system = hostSystem(), serviceAccount) {
  const { execute, user, stat } = system;
  step('Validate the supported host and explicit runtime identity');
  assertSupportedPlatform({
    osRelease: await system.osRelease(),
    arch: system.arch,
    systemd: await system.exists('/run/systemd/system'),
    cgroup: await system.exists('/sys/fs/cgroup/cgroup.controllers'),
  });
  step('Resolve existing service account');
  const service = serviceAccount === undefined ? await account('codexia', execute) : serviceAccount;
  const installed = Object.fromEntries(await Promise.all(tools.map(async tool => [tool, await system.onPath(tool)])));
  const facts = { service, tools: installed, storagePresent: false, linger: false, podman: false };
  if (!service) return facts;
  step('Inspect the existing rootless account');
  check(
    user.username === service.name && user.uid === service.uid && user.homedir === service.home,
    'Run existing-account inspection using the declared runtime SSH identity.',
  );
  const env = { ...system.environment, ...userEnvironment(service) };
  const [storage, linger] = await Promise.all([
    stat(`${service.home}/.local/share/containers/storage`),
    installed.loginctl
      ? execute('loginctl', ['show-user', service.name, '--property=Linger', '--value'], { env, allow: null })
      : { code: 1, stdout: '' },
  ]);
  facts.storagePresent = storage !== null;
  facts.linger = linger.code === 0 && linger.stdout === 'yes';
  // An empty or noncanonical account is never initialized by looking at it.
  facts.podman = Boolean(storage?.isDirectory()) && installed.podman;
  if (!facts.podman) return facts;
  step('Observe existing rootless Podman runtime');
  const mode = await execute('podman', ['info', '--format', '{{.Host.Security.Rootless}}'], { env });
  check(mode.stdout === 'true', 'Unexpected rootless Podman security boundary');
  const present = async (kind, name) => (await execute('podman', [kind, 'exists', name], { env, allow: [0, 1] })).code === 0;
  const [database, api, volume] = await Promise.all([
    present('container', 'codexia-db'),
    present('container', 'codexia-api'),
    present('volume', 'codexia-postgres'),
  ]);
  facts.containers = { database, api };
  facts.databaseVolume = volume;
  return facts;
}

async function verifyRuntime(facts, request, system, env) {
  const { execute } = system;
  const evidence = { drift: false, databaseVerified: false, volumeLayout: null, writer: null };
  if (!facts.service || !facts.podman) return evidence;
  const database = async () => {
    if (!facts.containers.database) return;
    try {
      system.verifyDatabase({
        home: facts.service.home,
        image: databaseImage(await readFile(asset('deploy/quadlet/codexia-db.container'), 'utf8')),
        env,
      });
      evidence.databaseVerified = true;
    } catch {
      evidence.drift = true;
    }
  };
  const volume = async () => {
    if (!facts.databaseVolume) return;
    try {
      const mount = await execute('podman', ['volume', 'inspect', '--format', '{{.Mountpoint}}', 'codexia-postgres'], { env });
      const observed = await execute('podman', ['unshare', process.execPath, '--input-type=module', '-', mount.stdout], {
        env,
        input: await readFile(postgresAsset('check-volume.mjs')),
      });
      evidence.volumeLayout = JSON.parse(observed.stdout).state;
    } catch {
      evidence.drift = true;
    }
  };
  const writer = async () => {
    if (!facts.containers.api) return;
    try {
      const observed = await execute('/bin/bash', ['-s'], {
        input: await readFile(ansibleAsset('preflight-writer-observe.sh')),
        env: { ...env, ...lockEnvironment(request.lockHolderPid, ansibleAsset('host-lock-held.py').pathname) },
      });
      evidence.writer = JSON.parse(observed.stdout);
    } catch {
      evidence.writer = null;
    }
  };
  step('Verify the installed runtime using the existing read-only checks');
  await Promise.all([database(), volume(), writer()]);
  return evidence;
}

export async function observeHost(request, system = hostSystem()) {
  const identity = targetEnvironment(request.target);
  check(typeof request.authSchemaQuery === 'string' && request.authSchemaQuery.length > 0, 'The observation needs its auth query');
  const service = await account('codexia', system.execute);
  if (!service) return observeSnapshot(request, system, identity, service);
  check(
    system.user.username === service.name && system.user.uid === service.uid && system.user.homedir === service.home,
    'Run existing-account inspection using the declared runtime SSH identity.',
  );
  const file = join(service.home, '.local/state/codexia-deploy/host.lock');
  const verifyHolder = request.lockHolderPid
    ? () => system.execute('/usr/bin/python3', ['-I', ansibleAsset('host-lock-held.py').pathname, file, String(request.lockHolderPid)])
    : undefined;
  return withExistingHostReadLock(file, () => observeSnapshot(request, system, identity, service), verifyHolder);
}

async function observeSnapshot(request, system, identity, service) {
  const facts = await inspectHost(system, service);
  const env = {
    ...system.environment,
    ...(facts.service && system.user.username === facts.service.name ? userEnvironment(facts.service) : {}),
    ...identity,
  };
  const evidence = await verifyRuntime(facts, request, system, env);
  const digests = async (directory, names) =>
    Object.fromEntries(
      await Promise.all(
        names.map(async name => [
          name,
          createHash('sha256')
            .update(await readFile(asset(`${directory}/${name}`)))
            .digest('hex'),
        ]),
      ),
    );
  step('Observe missing, setup, installed and recovery state under the existing shared lock');
  const flag = value => (value === true ? 'true' : 'false');
  const { stdout } = await system.execute('/usr/bin/python3', ['-'], {
    input: await readFile(ansibleAsset('preflight-observe.py')),
    env: {
      ...env,
      ...lockEnvironment(request.lockHolderPid, ansibleAsset('host-lock-held.py').pathname),
      CODEXIA_INSPECT_FACTS: JSON.stringify({
        accountPresent: facts.service !== null,
        storagePresent: facts.storagePresent,
        hostReady: Object.values(facts.tools).every(Boolean) && facts.linger,
        baseDrift: evidence.drift,
        volumeLayout: evidence.volumeLayout,
        quadlets: await digests('deploy/quadlet', baseQuadletNames),
        systemUnits: await digests('deploy/systemd', systemUnitNames),
        baseEvidence: { database: evidence.databaseVerified },
      }),
      CODEXIA_WRITER_OBSERVATION: JSON.stringify(evidence.writer),
      CODEXIA_OBSERVE_RECOVERY: flag(request.recovery),
      CODEXIA_OBSERVE_ADOPTION: flag(request.adoption),
      CODEXIA_DEFER_RUNNING_AUTH_VERIFICATION: flag(request.deferRunningAuthVerification),
      CODEXIA_POSTGRES_CLUSTER_QUERY: await readFile(ansibleAsset('observe-postgres-cluster.sql'), 'utf8'),
      CODEXIA_AUTH_SCHEMA_QUERY: request.authSchemaQuery,
    },
  });
  try {
    return JSON.parse(stdout);
  } catch {
    throw new HostFailure('The host observer returned no machine-readable evidence');
  }
}
