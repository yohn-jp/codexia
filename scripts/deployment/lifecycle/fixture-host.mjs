import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { must } from './fixture-process.mjs';

const read = file => readFile(file, 'utf8');
const put = (file, data) => writeFile(file, data, { mode: 0o600 });
const exists = file =>
  lstat(file).then(
    () => true,
    error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
const output = async result => (await result).stdout.trim();
const status = async result => (await result).code;
const mountPath = ctx => join(ctx.fixtureHome, '.local/state/codexia-backup-mount');
const sudo = (ctx, args, options) => ctx.run('sudo', args, options);
const keygen = (ctx, path) => ctx.run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path]);
const fail = message => {
  throw new Error(message);
};
async function unavailable(ctx, reason) {
  await ctx.markUnavailable(reason);
  const error = new Error(reason);
  error.exitCode = 78;
  throw error;
}

async function checkHost(ctx) {
  const { env, state, fixtureHome, fixtureUser } = ctx;
  if (env.GITHUB_ACTIONS !== 'true') await unavailable(ctx, 'execution is not on an isolated GitHub Actions runner');
  if ((await output(ctx.run('lsb_release', ['-rs'], { allowFailure: true }))) !== '26.04')
    await unavailable(ctx, 'runner is not Ubuntu 26.04');
  if (!(await exists('/dev/fuse'))) await unavailable(ctx, 'FUSE device is unavailable for the required SSHFS backup endpoint');
  const commands =
    'sudo podman systemctl loginctl ssh ssh-keygen sshfs fusermount3 ansible-playbook age age-keygen newuidmap newgidmap fuse-overlayfs slirp4netns pasta ip findmnt flock sha256sum sync stat getent mountpoint curl lsb_release node';
  for (const name of commands.split(' ')) {
    const candidates = (env.PATH ?? '')
      .split(delimiter)
      .filter(Boolean)
      .map(directory => access(join(directory, name), constants.X_OK));
    if (
      !(await Promise.any(candidates).then(
        () => true,
        () => false,
      ))
    )
      await unavailable(ctx, `${name} unavailable`);
  }
  if ((await status(sudo(ctx, ['-n', 'true'], { allowFailure: true }))) !== 0)
    await unavailable(ctx, 'non-interactive sudo is unavailable for disposable host provisioning');
  const mappings = await Promise.all(['/etc/subuid', '/etc/subgid'].map(read));
  const entries = await Promise.all(
    [
      ['passwd', fixtureUser],
      ['passwd', ctx.fixtureUid],
      ['group', fixtureUser],
      ['group', ctx.fixtureGid],
    ].map(([database, id]) => status(ctx.run('getent', [database, String(id)], { allowFailure: true }))),
  );
  if (
    entries.some(code => code !== 2) ||
    mappings.some(map => /^codexia:/m.test(map)) ||
    (await Promise.all([fixtureHome, state.managerDropinDir, state.environmentGenerator].map(exists))).some(Boolean)
  ) {
    await ctx.setState(
      'fixture_cleanup',
      'NOT_CHECKED',
      'refused to adopt a pre-existing fixture identity, subordinate ID mapping, home or systemd drop-in',
    );
    fail('pre-existing disposable fixture identity');
  }
  if (await exists('/etc/codexia')) {
    await ctx.setState('fixture_cleanup', 'NOT_CHECKED', 'refused to replace pre-existing /etc/codexia state');
    fail('pre-existing /etc/codexia');
  }
}

/** Root-owned proof, written only after checkHost accepted this disposable runner, that verify-uninstall.py demands. */
const DISPOSABLE = '/run/codexia-lifecycle-disposable';

async function markDisposable(ctx) {
  ctx.state.disposableToken = randomUUID();
  const staged = join(ctx.tmp, 'disposable');
  await put(staged, ctx.state.disposableToken);
  await sudo(ctx, ['install', '-m', '0600', '-o', 'root', '-g', 'root', staged, DISPOSABLE]);
}

async function grantTraversal(ctx) {
  if (ctx.env.ANSIBLE_STRATEGY !== 'mitogen_linear') fail('Lifecycle CI must use the pinned mitogen_linear strategy');
  for (let path of [join(ctx.repoRoot, 'deploy/ansible'), ctx.tmp]) {
    for (; path !== '/' && path !== '/home'; path = dirname(path)) {
      const info = await lstat(path);
      if (info.isDirectory() && info.uid === process.getuid() && !ctx.state.aclPaths.has(path)) {
        await sudo(ctx, ['setfacl', '-m', `u:${ctx.fixtureUid}:--x`, path]);
        ctx.state.aclPaths.add(path);
      }
    }
  }
}

async function bootstrap(ctx) {
  const { state: s, tmp, fixtureHome: home, fixtureUser: user } = ctx;
  const uid = ctx.fixtureUid;
  const runtimeDir = `/run/user/${uid}`;
  s.inventoryFile = join(tmp, 'inventory.yml');
  await put(
    s.inventoryFile,
    [
      'all:',
      '  children:',
      '    codexia:',
      '      hosts:',
      '        localhost:',
      '          ansible_connection: local',
      '          ansible_python_interpreter: /usr/bin/python3',
      '      vars:',
      `        codexia_service_user: ${user}`,
      `        codexia_service_group: ${user}`,
      `        codexia_service_uid: ${uid}`,
      `        codexia_service_gid: ${ctx.fixtureGid}`,
      `        codexia_service_home: ${home}`,
      '',
    ].join('\n'),
  );
  s.managerConfigured = true;
  await sudo(ctx, ['install', '-d', '-m', '0755', s.managerDropinDir]);
  await sudo(ctx, ['tee', s.managerDropin], {
    input:
      '[Service]\nEnvironment=HOME=' +
      home +
      '\nEnvironment=XDG_CONFIG_HOME=' +
      home +
      '/.config\nEnvironment=XDG_RUNTIME_DIR=' +
      runtimeDir +
      '\n',
  });
  if (!(await exists(s.environmentGeneratorDir))) {
    await sudo(ctx, ['install', '-d', '-m', '0755', s.environmentGeneratorDir]);
    s.environmentGeneratorDirCreated = true;
  }
  await sudo(ctx, ['install', '-m', '0755', '/dev/null', s.environmentGenerator]);
  s.environmentGeneratorInstalled = true;
  await sudo(ctx, ['tee', s.environmentGenerator], {
    input:
      '#!/bin/sh\nif [ "$(id -u)" = "' +
      uid +
      "\" ]; then\n  printf '%s\\n' 'XDG_CONFIG_HOME=" +
      home +
      "/.config' 'XDG_RUNTIME_DIR=" +
      runtimeDir +
      "'\nfi\n",
  });
  await sudo(ctx, ['/usr/bin/systemctl', 'daemon-reload']);
  const secrets = join(tmp, 'secrets');
  await mkdir(secrets, { mode: 0o700 });
  const admin = join(secrets, 'admin'),
    app = join(secrets, 'app');
  await put(admin, '1'.padStart(64, '0'));
  await put(app, `${'2'.padStart(64, '0')}\n`);
  const key = join(tmp, 'deploy_key');
  await keygen(ctx, key);
  s.deployPublicKey = (await read(`${key}.pub`)).trim().split(/\s+/).slice(0, 2).join(' ');
  const vars = join(tmp, 'bootstrap.yml');
  await put(
    vars,
    [
      'codexia_stage: bootstrap',
      'codexia_host_approved: true',
      'codexia_create_service_account: true',
      `codexia_deploy_ssh_public_key: ${JSON.stringify(s.deployPublicKey)}`,
      'codexia_secrets_approved: true',
      `codexia_postgres_admin_password_file: ${JSON.stringify(admin)}`,
      `codexia_postgres_app_password_file: ${JSON.stringify(app)}`,
      'codexia_base_approved: true',
      'codexia_database_initialization_approved: true',
      '',
    ].join('\n'),
  );
  s.systemConfigCreated = true;
  s.userCreated = true;
  s.runtimeReady = true;
  await grantTraversal(ctx);
  await ctx.startManagement();
  const result = await ctx.runPlaybook(vars, 'bootstrap');
  if (result?.code !== 0 || result.signal || result.error) fail('host bootstrap playbook failed');
  if ((await output(ctx.rootless('sudo', ['-n', '/usr/local/sbin/codexia-api-gate', 'status']))) !== 'closed')
    fail('bootstrap opened the publication gate');
  await ctx.assertManagement();
  await ctx.rootless('grep', ['-Fxq', `restrict ${s.deployPublicKey}`, join(home, '.ssh/authorized_keys')]);
  if ((await output(ctx.run('id', ['-u', user]))) !== String(uid)) fail('unexpected fixture service UID');
  if (
    (await status(sudo(ctx, ['/usr/bin/systemctl', 'start', `user@${uid}.service`], { allowFailure: true }))) !== 0 ||
    (await status(ctx.systemctl(['show', '--property=Version'], { allowFailure: true }))) !== 0
  )
    await unavailable(ctx, 'user systemd manager is unavailable for the configured service identity');
  await ctx.systemctl(['import-environment', 'HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR']);
  await ctx.systemctl(['daemon-reload']);
  const environment = (await output(ctx.systemctl(['show-environment']))).split('\n');
  if (!environment.includes(`XDG_CONFIG_HOME=${home}/.config`) || !environment.includes(`XDG_RUNTIME_DIR=${runtimeDir}`))
    fail('systemd user manager did not retain its fixture environment');
  if ((await output(ctx.podman(['info', '--format', '{{.Host.Security.Rootless}}'], { allowFailure: true }))) !== 'true')
    await unavailable(ctx, 'rootless Podman is unavailable for the configured service identity');
  const podman = (await output(ctx.podman(['--version']))).split(/\s+/)[2];
  const systemd = (await output(ctx.systemctl(['--version']))).split('\n')[0];
  const postgres = await output(
    ctx.podman([
      'exec',
      'codexia-db',
      'sh',
      '-ec',
      'export PGPASSWORD="$(cat /run/secrets/admin-password)"; psql -X -qAt -U codexia_admin -d codexia -c "SHOW server_version"',
    ]),
  );
  const wait = await ctx.rootless(
    '/usr/bin/timeout',
    ['120s', '/usr/bin/podman', 'wait', '--interval', '250ms', '--condition', 'healthy', 'codexia-db'],
    { allowFailure: true },
  );
  if (wait.code !== 0 || wait.signal || wait.error) console.warn('PostgreSQL wait did not complete within the startup budget');
  const health = await output(ctx.podman(['inspect', '--format', '{{.State.Health.Status}}', 'codexia-db']));
  if (health !== 'healthy') {
    const history = await output(ctx.podman(['inspect', '--format', '{{json .State.Health}}', 'codexia-db'], { allowFailure: true }));
    const log = join(tmp, 'postgres-health.log');
    await put(log, `${history}\n`);
    await ctx.redactLog(log, join(ctx.logsDir, 'postgres-health-bounded.log'));
    fail('PostgreSQL healthcheck did not become healthy');
  }
  await ctx.updateReport(r => {
    r.updatedAt = new Date().toISOString();
    r.capabilities = {
      host: { distribution: 'Ubuntu 26.04', architecture: process.arch },
      rootlessPodman: { version: podman, rootless: true },
      userSystemd: { version: systemd },
      postgresql: { serverVersion: postgres, health },
      managementConnector: {
        status: 'LOOPBACK_FIXTURE',
        reason: 'host unit and readiness fixture without an external Cloudflare connection',
      },
    };
  });
}

async function mountBackup(ctx) {
  const { state: s, tmp, fixtureHome: home, fixtureUser: user, env } = ctx;
  const install = (mode, from, dest) => sudo(ctx, ['install', '-o', user, '-g', user, '-m', mode, from, dest]);
  await ctx.podman(['network', 'create', 'codexia-lifecycle-backup']);
  const key = join(tmp, 'backup_key');
  await keygen(ctx, key);
  s.buildContext = join(home, '.local/state/codexia-lifecycle-build');
  const fixtureDir = env.CODEXIA_LIFECYCLE_FIXTURE_DIR;
  if (!fixtureDir) fail('SSHFS fixture archive is required');
  await ctx.run(process.execPath, [join(ctx.repoRoot, 'scripts/verification/artifacts/sshfs-fixture.mjs'), fixtureDir]);
  const manifest = JSON.parse(await read(join(fixtureDir, 'manifest.json')));
  await ctx.rootless('mkdir', ['-p', s.buildContext]);
  const authorized = join(s.buildContext, 'authorized_keys');
  const archive = join(s.buildContext, 'sshfs-fixture.tar');
  await install('0600', `${key}.pub`, authorized);
  await ctx.podman(['unshare', 'chown', '1000:1000', authorized]);
  await install('0644', join(fixtureDir, 'sshfs-fixture.tar'), archive);
  await ctx.podman(['load', '--input', archive], { stdoutFile: join(tmp, 'sshfs-load.log'), stderrFile: join(tmp, 'sshfs-load.log') });
  const imageId = await output(ctx.podman(['image', 'inspect', manifest.image, '--format', '{{.Id}}']));
  if (!/^(sha256:)?[a-f0-9]{64}$/.test(imageId) || imageId.replace(/^sha256:/, '') !== manifest.imageId.replace(/^sha256:/, ''))
    fail('Imported SSHFS image ID differs from producer');
  const container = 'codexia-backup-sshfs';
  const alias = 'codexia-backup-fixture';
  s.backupMount = mountPath(ctx);
  await ctx.podman([
    'run',
    '-d',
    '--name',
    container,
    '--network',
    'codexia-lifecycle-backup',
    '-p',
    '127.0.0.1:2222:2222',
    '--volume',
    `${authorized}:/home/codexia-backup/.ssh/authorized_keys:ro`,
    '--health-cmd',
    'test -s /etc/ssh/fixture-host-keys/ssh_host_ed25519_key.pub',
    '--health-interval',
    '1s',
    '--health-start-period',
    '5s',
    '--health-retries',
    '3',
    manifest.image,
  ]);
  await ctx.rootless('mkdir', ['-p', join(home, '.ssh'), s.backupMount]);
  await ctx.rootless('chmod', ['0700', join(home, '.ssh')]);
  await install('0600', key, join(home, '.ssh/codexia-backup-key'));
  const ssh = join(tmp, 'ssh-config');
  await put(
    ssh,
    [
      `Host ${alias}`,
      '  HostName 127.0.0.1',
      '  Port 2222',
      '  User codexia-backup',
      `  IdentityFile ${join(home, '.ssh/codexia-backup-key')}`,
      '  IdentitiesOnly yes',
      `  HostKeyAlias ${alias}`,
      `  UserKnownHostsFile ${join(home, '.ssh/known_hosts')}`,
      '  StrictHostKeyChecking yes',
      '',
    ].join('\n'),
  );
  const config = join(home, '.ssh/config');
  await install('0600', ssh, config);
  const pub = '/etc/ssh/fixture-host-keys/ssh_host_ed25519_key.pub';
  if (
    (await status(
      ctx.rootless('/usr/bin/timeout', ['30s', '/usr/bin/podman', 'wait', '--interval', '250ms', '--condition', 'healthy', container], {
        allowFailure: true,
      }),
    )) !== 0 ||
    (await status(ctx.podman(['exec', container, 'test', '-s', pub], { allowFailure: true }))) !== 0
  ) {
    const result = await ctx.podman(['logs', '--tail', '50', container], { allowFailure: true });
    const log = join(tmp, 'sshfs-key.log');
    await put(log, result.stdout + result.stderr);
    await ctx.redactLog(log, join(ctx.logsDir, 'sshfs-key-bounded.log'));
    fail('Prebuilt SSHFS fixture did not generate its SSH host key');
  }
  const knownHosts = join(tmp, 'known_hosts');
  await put(knownHosts, `${alias} ${await output(ctx.podman(['exec', container, 'cat', pub]))}\n`);
  await install('0600', knownHosts, join(home, '.ssh/known_hosts'));
  await ctx.rootless('ssh', ['-F', config, '-o', 'BatchMode=yes', alias, 'true']);
  s.fixtureIp = await output(ctx.podman(['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', container]));
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(s.fixtureIp)) {
    s.fixtureIp = '';
    fail('SSHFS container has no verifiable isolated address');
  }
  await sudo(ctx, ['tee', '-a', '/etc/hosts'], { input: `${s.fixtureIp} ${alias}\n` });
  if (!(await output(ctx.run('getent', ['ahosts', alias]))).split('\n').some(line => line.split(/\s+/)[0] === s.fixtureIp))
    fail('SSHFS fixture hostname did not resolve to its isolated container address');
  const sshfs = await ctx.rootless(
    'sshfs',
    [`codexia-backup@${alias}:/backups`, s.backupMount, '-o', 'reconnect', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'],
    { allowFailure: true },
  );
  if (sshfs.code !== 0) {
    const log = join(tmp, 'sshfs.log');
    await put(log, sshfs.stderr);
    await ctx.redactLog(log, join(ctx.logsDir, 'sshfs-bounded.log'));
    if (/fuse|operation not permitted|permission denied/i.test(sshfs.stderr))
      await unavailable(ctx, 'SSHFS mount capability is unavailable on this hosted runner');
    fail('SSHFS mounting failed');
  }
  s.backupMounted = true;
  await ctx.rootless('mountpoint', ['-q', s.backupMount]);
  await ctx.setState(
    'backup_remote_filesystem',
    'IN_PROGRESS',
    'isolated SSHFS container mounted; waiting for the canonical deployment backup',
  );
  return manifest;
}

async function prepareAgeRecipient(ctx) {
  const { state: s, tmp } = ctx;
  const identity = join(tmp, 'age-identity');
  await ctx.run('age-keygen', ['-o', identity]);
  s.backupRecipient = (await read(identity)).match(/^# public key: (.+)$/m)?.[1];
  if (!s.backupRecipient) fail('backup age key did not include a public recipient');
}

async function mirror(ctx, manifest) {
  const { state: s, tmp, fixtureUser: user, fixtureHome: home } = ctx;
  const lifecycle = join(ctx.repoRoot, 'scripts/deployment/lifecycle/app.mjs');
  const candidateStarted = ctx.now();
  await ctx.run(process.execPath, [lifecycle, 'prepare']);
  await ctx.phase('backend_candidate', candidateStarted);
  const registryStarted = ctx.now();
  await ctx.podman(['pull', 'docker.io/library/registry:2']);
  const repoDigests = JSON.parse(
    await output(ctx.podman(['image', 'inspect', '--format', '{{json .RepoDigests}}', 'docker.io/library/registry:2'])),
  );
  const registry = repoDigests.find(digest => /^docker\.io\/library\/registry@sha256:[a-f0-9]{64}$/.test(digest));
  if (!registry) fail('Disposable registry repository digest missing');
  await ctx.podman(['run', '-d', '--name', 'codexia-lifecycle-registry', '-p', '127.0.0.1:5000:5000', registry]);
  const config = join(tmp, 'registries.conf');
  await put(
    config,
    [
      'unqualified-search-registries = ["docker.io"]',
      '[[registry]]',
      `prefix = ${JSON.stringify(ctx.imageRepository)}`,
      `location = ${JSON.stringify(ctx.fixtureImageRepository)}`,
      'insecure = true',
      '[[registry]]',
      'prefix = "localhost:5000"',
      'location = "localhost:5000"',
      'insecure = true',
      '',
    ].join('\n'),
  );
  s.registryConfigured = true;
  await sudo(ctx, ['install', '-o', user, '-g', user, '-m', '0600', config, join(home, '.config/containers/registries.conf')]);
  await ctx.run('curl', [
    '--fail',
    '--silent',
    '--retry',
    '20',
    '--retry-all-errors',
    '--retry-connrefused',
    '--retry-delay',
    '1',
    '--connect-timeout',
    '2',
    '--max-time',
    '3',
    'http://127.0.0.1:5000/v2/',
  ]);
  await ctx.run(process.execPath, [lifecycle, 'mirror']);
  await ctx.phase('registry_mirror', registryStarted);
  const inspect = field => output(ctx.podman(['inspect', '--format', field, 'codexia-db']));
  const imageInspect = (image, field) => output(ctx.podman(['image', 'inspect', '--format', field, image]));
  const dbName = await inspect('{{.ImageName}}');
  const dbId = await inspect('{{.Image}}');
  const dbDigests = JSON.parse(await imageInspect(dbName, '{{json .RepoDigests}}'));
  const sshfsId = await imageInspect(manifest.image, '{{.Id}}');
  const registryId = await imageInspect(registry, '{{.Id}}');
  await ctx.updateReport(r => {
    r.updatedAt = new Date().toISOString();
    r.infrastructureImages = [
      {
        role: 'postgres',
        image: dbName,
        imageId: dbId,
        repoDigests: dbDigests,
        sourceIdentity: 'deploy/quadlet/codexia-db.container pinned upstream OCI reference',
      },
      {
        role: 'backup-sshfs-server',
        image: manifest.image,
        imageId: sshfsId,
        sourceIdentity: {
          kind: 'same-run prebuilt artifact',
          sourceSha: manifest.sourceSha,
          runId: manifest.runId,
          runAttempt: manifest.runAttempt,
          archiveSha256: manifest.archiveSha256,
          baseImage: manifest.baseImage,
          dockerfileSha256: manifest.dockerfileSha256,
          entrypointSha256: manifest.entrypointSha256,
        },
      },
      { role: 'disposable-registry', image: registry, imageId: registryId, sourceIdentity: 'upstream OCI immutable digest' },
    ];
  });
}

export async function setupHost(ctx) {
  const { state: s, tmp, env } = ctx;
  // This module provisions only the one fixed disposable identity. Production tooling never calls it.
  if (ctx.fixtureUser !== 'codexia' || ctx.fixtureHome !== '/home/codexia' || ctx.fixtureUid !== 22001 || ctx.fixtureGid !== 22001)
    fail('unexpected disposable lifecycle identity');
  Object.assign(s, {
    managerDropinDir: `/run/systemd/system/user@${ctx.fixtureUid}.service.d`,
    environmentGeneratorDir: '/run/systemd/user-environment-generators',
    aclPaths: new Set(),
  });
  s.managerDropin = join(s.managerDropinDir, '10-codexia-lifecycle-ci.conf');
  s.environmentGenerator = join(s.environmentGeneratorDir, `99-codexia-lifecycle-xdg-${ctx.fixtureUid}`);
  await ctx.setState('first_activation', 'NOT_CHECKED', 'runtime fixture not started');
  const started = ctx.now();
  await checkHost(ctx);
  await markDisposable(ctx);
  env.CODEXIA_LIFECYCLE_PREFETCH_DIR = join(tmp, 'backend-prefetch');
  const prefetchStarted = ctx.now();
  s.backendPrefetch = await ctx.start(process.execPath, [join(ctx.repoRoot, 'scripts/deployment/lifecycle/app.mjs'), 'prefetch'], {
    allowFailure: true,
    stdoutFile: join(tmp, 'backend-prefetch.log'),
    stderrFile: join(tmp, 'backend-prefetch.stderr.log'),
  });
  await bootstrap(ctx);
  await ctx.phase('host_bootstrap', started);
  const sshfsStarted = ctx.now();
  const manifest = await mountBackup(ctx);
  await ctx.phase('sshfs_fixture', sshfsStarted);
  await prepareAgeRecipient(ctx);
  const prefetchWaitStarted = ctx.now();
  const prefetched = await s.backendPrefetch.wait();
  s.backendPrefetch = undefined;
  if (prefetched.code !== 0) {
    const sources = ['backend-prefetch.log', 'backend-prefetch.stderr.log'].map(name => join(tmp, name));
    const merged = join(tmp, 'backend-prefetch-result.log');
    await put(merged, (await Promise.all(sources.map(path => exists(path).then(found => (found ? read(path) : ''))))).join('\n'));
    await ctx.redactLog(merged, join(ctx.logsDir, 'backend-prefetch-bounded.log'));
    fail('Exact-source Backend prefetch failed');
  }
  await ctx.phase('backend_prefetch_elapsed', prefetchStarted);
  await ctx.phase('backend_prefetch_join_wait', prefetchWaitStarted);
  await mirror(ctx, manifest);
}

/** After the lifecycle succeeded, the product removal runs on the same real host: refusal, removal and rerun. */
export async function verifyUninstall(ctx) {
  const { state: s } = ctx;
  if (s.backupMounted) {
    await ctx.rootless('fusermount3', ['-u', mountPath(ctx)]);
    s.backupMounted = false;
  }
  const script = join(ctx.repoRoot, 'scripts/deployment/lifecycle/verify-uninstall.py');
  const argv = ['/usr/bin/python3', '-I', script, String(ctx.fixtureUid), String(ctx.fixtureGid), s.disposableToken];
  const result = await sudo(ctx, argv, { allowFailure: true });
  process.stdout.write(result.stdout);
  // A refused or failed removal states its reason only on stderr.
  if (result.code !== 0) process.stderr.write(result.stderr);
  must(result, 'uninstall acceptance');
  // The account, its containers and its files are gone: cleanup only removes what the fixture itself added.
  s.runtimeReady = false;
  s.registryConfigured = false;
}

export async function cleanupHost(ctx) {
  const { state: s, fixtureHome: home, fixtureUser: user } = ctx;
  const errors = [];
  const best = { allowFailure: true };
  const run = (file, args) => status(ctx.run(file, args, best));
  const rootless = (file, args) => status(ctx.rootless(file, args, best));
  const superuser = args => status(sudo(ctx, args, best));
  const podman = args => status(ctx.podman(args, best));
  const check = async (description, fn) => {
    try {
      if (!(await fn())) errors.push(description);
    } catch {
      errors.push(description);
    }
  };
  const attempt = async fn => {
    try {
      await fn();
    } catch {
      /* verified by the postcondition */
    }
  };
  if (s.backendPrefetch) {
    await attempt(() => s.backendPrefetch.kill('SIGTERM'));
    await attempt(() => s.backendPrefetch.wait());
    s.backendPrefetch = undefined;
  }
  if (s.backupMounted || (s.runtimeReady && (await rootless('mountpoint', ['-q', mountPath(ctx)])) === 0)) {
    await check('SSHFS unmount', async () => (await rootless('fusermount3', ['-u', mountPath(ctx)])) === 0);
    await check('SSHFS mount remains', async () => (await rootless('mountpoint', ['-q', mountPath(ctx)])) !== 0);
  }
  await check('publication-gate fixture removal', async () => {
    const v = await ctx.cleanupManagement();
    return v !== false && !v?.code;
  });
  if (s.runtimeReady && (await run('getent', ['passwd', user])) === 0) {
    await attempt(() => ctx.systemctl(['stop', 'codexia-backup-executor.service', 'codexia-api.service', 'codexia-db.service'], best));
    const containers = [
      'codexia-api',
      'codexia-db',
      'codexia-lifecycle-registry',
      'codexia-backup-sshfs',
      'codexia-auth-registration',
      'codexia-lifecycle-proxy',
    ];
    await attempt(() => podman(['rm', '--force', '--ignore', ...containers]));
    for (const name of containers)
      await check(`${name} container absence verification`, async () => (await podman(['container', 'exists', name])) === 1);
    for (const [kind, names] of [
      ['volume', ['codexia-postgres', 'codexia-data']],
      ['network', ['codexia-data', 'codexia', 'codexia-lifecycle-backup']],
      [
        'secret',
        [
          'codexia-backup-api-database-url',
          'codexia-postgres-admin-password',
          'codexia-postgres-app-password',
          'codexia-auth-database-url',
          'codexia-auth-secret',
          'codexia-oidc-client-secret',
          'codexia-oauth-introspection-client-secret',
        ],
      ],
    ]) {
      for (const name of names) {
        if ((await podman([kind, 'exists', name])) === 0)
          await check(`${name} ${kind} removal`, async () => (await podman([kind, 'rm', name])) === 0);
        await check(`${name} ${kind} absence verification`, async () => (await podman([kind, 'exists', name])) === 1);
      }
    }
    if (s.buildContext && (await rootless('test', ['-d', s.buildContext])) === 0) {
      await check('build context removal', async () => (await rootless('rm', ['-r', s.buildContext])) === 0);
      await check('build context absence verification', async () => (await rootless('test', ['!', '-e', s.buildContext])) === 0);
    }
  }
  if (s.fixtureIp) {
    const ip = s.fixtureIp.replaceAll('.', '\\.');
    await check(
      'SSHFS fixture host mapping removal',
      async () => (await superuser(['sed', '-i', `/^${ip} codexia-backup-fixture$/d`, '/etc/hosts'])) === 0,
    );
    await check(
      'SSHFS fixture host mapping remains',
      async () => !(await read('/etc/hosts')).split('\n').includes(`${s.fixtureIp} codexia-backup-fixture`),
    );
  }
  if (s.registryConfigured) {
    const config = join(home, '.config/containers/registries.conf');
    await check('registry map removal', async () => (await rootless('rm', ['-f', config])) === 0);
    await check(
      'registry map absence verification',
      async () => (await rootless('test', ['!', '-e', config])) === 0 && (await rootless('test', ['!', '-L', config])) === 0,
    );
  }
  if (s.environmentGeneratorInstalled) {
    await check('environment generator removal', async () => (await superuser(['rm', '-f', '--', s.environmentGenerator])) === 0);
    await check('environment generator absence verification', async () => !(await exists(s.environmentGenerator)));
  }
  if (s.environmentGeneratorDirCreated) {
    await check('environment generator directory removal', async () => (await superuser(['rmdir', '--', s.environmentGeneratorDir])) === 0);
    await check('environment generator directory absence verification', async () => !(await exists(s.environmentGeneratorDir)));
  }
  if (s.managerConfigured) {
    if (await exists(s.managerDropin))
      await check('manager drop-in removal', async () => (await superuser(['rm', '-f', '--', s.managerDropin])) === 0);
    if (await exists(s.managerDropinDir))
      await check('manager drop-in directory removal', async () => (await superuser(['rmdir', '--', s.managerDropinDir])) === 0);
    await check('systemd manager reload', async () => (await superuser(['/usr/bin/systemctl', 'daemon-reload'])) === 0);
    await check(
      'manager drop-in absence verification',
      async () => !(await exists(s.managerDropin)) && !(await exists(s.managerDropinDir)),
    );
  }
  if (s.userCreated) {
    if ((await run('getent', ['passwd', user])) === 0) {
      await check('fixture user linger disable', async () => (await superuser(['loginctl', 'disable-linger', user])) === 0);
      await attempt(() => superuser(['/usr/bin/systemctl', 'stop', `user@${ctx.fixtureUid}.service`]));
      await attempt(() => superuser(['loginctl', 'kill-user', user]));
      await check('fixture user removal', async () => (await superuser(['userdel', '--remove', user])) === 0);
    }
    if ((await run('getent', ['group', user])) === 0)
      await check('fixture group removal', async () => (await superuser(['groupdel', user])) === 0);
    await check(
      'fixture subordinate ID removal',
      async () => (await superuser(['sed', '-i', '/^codexia:/d', '/etc/subuid', '/etc/subgid'])) === 0,
    );
    for (const [database, id] of [
      ['passwd', user],
      ['passwd', ctx.fixtureUid],
      ['group', user],
      ['group', ctx.fixtureGid],
    ]) {
      await check(`${database} ${id} absence verification`, async () => (await run('getent', [database, String(id)])) === 2);
    }
    await check('fixture home absence verification', async () => !(await exists(home)));
    await check(
      'fixture subordinate ID absence verification',
      async () => !(await Promise.all(['/etc/subuid', '/etc/subgid'].map(read))).some(value => /^codexia:/m.test(value)),
    );
  }
  if (s.systemConfigCreated) {
    await check('fixture system config removal', async () => (await superuser(['rm', '-rf', '--', '/etc/codexia'])) === 0);
    await check('fixture system config absence verification', async () => !(await exists('/etc/codexia')));
  }
  for (const directory of s.aclPaths ?? [])
    await check(
      'Mitogen directory traversal ACL removal',
      async () => (await superuser(['setfacl', '-x', `u:${ctx.fixtureUid}`, directory])) === 0,
    );
  return { status: errors.length ? 1 : 0, errors };
}
