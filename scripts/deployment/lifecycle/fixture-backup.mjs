import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { readAuthSchemaQuery } from '../local/environment.mjs';

const socketClient =
  "import assert from 'node:assert/strict';\nimport {createRequire} from 'node:module';\nconst {Client} = createRequire(createRequire(process.argv[2] + '/package.json').resolve('@codexia/api'))('pg');\nconst url = new URL(process.env.CODEXIA_BACKUP_EXECUTOR_DATABASE_URL);\nasync function query(connectionString, sql) {\n  // A missing SCRAM password can reject connect() while the socket is still open.\n  const client = new Client({connectionString, connectionTimeoutMillis: 4000});\n  try {\n    await client.connect();\n    return (await client.query(sql)).rows;\n  } finally {\n    await client.end();\n  }\n}\nassert.deepEqual(await query(url.href, 'SELECT inet_client_addr() IS NULL AS socket'), [{socket:true}]);\nawait assert.rejects(query(url.href, 'CREATE TABLE codexia_backup.ungranted (id integer)'), {code:'42501'});\nurl.password = 'invalid';\nawait assert.rejects(query(url.href, 'SELECT 1'), {code:'28P01'});\nurl.password = '';\nawait assert.rejects(query(url.href, 'SELECT 1'));";
const faultSystemctl =
  '#!/bin/bash\n/usr/bin/systemctl "$@"\nstatus=$?\nif [[ "$status" == 0 && "$*" == \'--user stop codexia-api.service\' ]] &&\n   test -s /home/codexia/.local/state/codexia-deploy/backup-transaction; then\n  kill -KILL "$PPID"\nfi\nexit "$status"\n';
const artifactFiles = ['SHA256SUMS', 'database.dump.age', 'manifest.age'];
const sha256 = data => createHash('sha256').update(data).digest('hex');
const output = async promise => (await promise).stdout.trimEnd();
const config = values => JSON.stringify(values);
const db = (ctx, args = [], input) =>
  ctx.podman(
    [
      'exec',
      '-i',
      'codexia-db',
      'sh',
      '-ec',
      'export PGPASSWORD="$(cat /run/secrets/admin-password)"\n    exec psql -X -qAtw -v ON_ERROR_STOP=1 -U codexia_admin -d codexia "$@"',
      'sh',
      ...args,
    ],
    { input },
  );
const gate = (ctx, operation) => ctx.rootless('sudo', ['-n', '/usr/local/sbin/codexia-api-gate', operation]);
const inspect = (ctx, format) => output(ctx.podman(['inspect', '--format', format, 'codexia-api']));
const install = (ctx, mode, ...paths) => ctx.run('sudo', ['install', '-o', ctx.fixtureUser, '-g', ctx.fixtureUser, '-m', mode, ...paths]);
const put = (ctx, path, value) => ctx.rootless('tee', [path], { input: value });
const candidate = async (ctx, key) => JSON.parse(await readFile(ctx.evidencePath, 'utf8')).candidates[key];

export async function verifyPrivateBackupSocket(ctx) {
  const home = ctx.fixtureHome;
  const settings = join(home, '.config/codexia-backup');
  const runtime = join(home, '.local/share/codexia-backup/current');
  const socketParent = join(home, '.local/share/codexia-backup-postgres');
  const destination = join(home, '.local/state/codexia-backup-mount');
  const image = await inspect(ctx, '{{.Image}}');
  await ctx.rootless('test', ['-S', join(socketParent, 'socket/.s.PGSQL.5432')]);
  await ctx.rootless('test', ['!', '-e', join(home, '.config/containers/systemd/codexia-db.container.d/10-backup-socket.conf')]);
  await ctx.rootless('install', ['-d', '-m', '0700', settings]);
  const executor = join(settings, 'executor.json');
  await ctx.rootless('install', ['-m', '0600', '/dev/null', executor]);
  await put(
    ctx,
    executor,
    JSON.stringify({
      privateKeyFiles: [join(settings, 'sealing-private.pem')],
      operatorCredential: { origin: 'https://backup.fixture.invalid', accessKeyId: 'synthetic', secretAccessKey: 'synthetic' },
    }),
  );
  assert.equal(await output(ctx.rootless('stat', ['-c', '%u:%a', executor])), `${ctx.fixtureUid}:600`);
  assert.ok(ctx.state.backupRecipient, 'Missing fixture age recipient');
  await put(ctx, join(settings, 'age-recipient.txt'), `${ctx.state.backupRecipient}\n`);
  await put(
    ctx,
    join(settings, 'policy.json'),
    JSON.stringify({
      destinations: [
        {
          provider: 's3-compatible',
          region: 'us-east-1',
          endpoint: 'https://backup.fixture.invalid',
          bucket: 'codexia-fixture',
          prefix: 'fixture',
          credentialModes: ['operator-role'],
        },
      ],
      maintenanceWindows: [
        {
          id: 'fixture',
          timeZone: 'UTC',
          daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
          start: new Date().toISOString().slice(11, 16),
          durationMinutes: 360,
        },
      ],
    }),
  );
  const vars = join(ctx.tmp, 'backup-provision.yml');
  await writeFile(
    vars,
    config({
      codexia_stage: 'base',
      codexia_backup_runtime_approved: true,
      codexia_backup_staging_directory: destination,
      codexia_backup_secondary_independent_mount: destination,
    }),
  );
  ctx.must(await ctx.runPlaybook(vars, 'backup-provision'), 'backup-provision');
  assert.equal(await output(gate(ctx, 'status')), 'open');
  await ctx.assertManagement();
  const provisionSnapshot = async () => [
    await output(ctx.rootless('sha256sum', [join(settings, 'sealing-private.pem'), join(settings, 'database.env')])),
    await inspect(ctx, '{{.Id}}'),
  ];
  const before = await provisionSnapshot();
  ctx.must(await ctx.runPlaybook(vars, 'backup-provision-reapply'), 'backup-provision-reapply');
  assert.deepEqual(await provisionSnapshot(), before);
  assert.equal(await inspect(ctx, '{{.Image}}'), image);
  const service = 'codexia-backup-executor.service';
  const api = 'codexia-api.service';
  await ctx.systemctl(['is-active', '--quiet', service]);
  await ctx.systemctl(['is-enabled', '--quiet', service]);
  await ctx.podman([
    'exec',
    'codexia-api',
    'sh',
    '-ec',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: interpolation belongs to the guest POSIX shell.
    'test -z "${CODEXIA_BACKUP_EXECUTOR_DATABASE_URL:-}" &&\n    test ! -e /run/codexia-backup-postgresql && test -r "$CODEXIA_BACKUP_PUBLIC_KEY_FILE"',
  ]);
  assert.equal((await ctx.run('sudo', ['-u', 'nobody', 'test', '-x', socketParent], { allowFailure: true })).code, 1);
  const client = () =>
    ctx.rootless(
      join(runtime, 'bin/node'),
      [`--env-file=${join(settings, 'database.env')}`, '--input-type=module', '-', join(runtime, 'app')],
      { input: socketClient },
    );
  let started = ctx.now();
  await client();
  await ctx.phase('private_socket_verify_before_restart', started);
  const prior = await inspect(ctx, '{{.Id}}');
  await ctx.systemctl(['is-active', '--quiet', api]);
  await ctx.systemctl(['is-active', '--quiet', service]);
  assert.equal(await inspect(ctx, '{{.Image}} {{.State.Health.Status}}'), `${image} healthy`);
  await gate(ctx, 'close');
  started = ctx.now();
  await ctx.systemctl(['stop', service, api]);
  for (const [unit, key, value] of [
    [api, 'ActiveState', 'inactive'],
    [api, 'Result', 'success'],
    [service, 'ActiveState', 'inactive'],
  ]) {
    assert.equal(await output(ctx.systemctl(['show', unit, '-p', key, '--value'])), value);
  }
  await ctx.phase('private_socket_stop_api_executor', started);
  started = ctx.now();
  await ctx.systemctl(['restart', 'codexia-db.service']);
  await ctx.podman(['wait', '--condition=healthy', 'codexia-db'], { timeoutMs: 60000 });
  await ctx.phase('private_socket_recover_postgres', started);
  started = ctx.now();
  await client();
  await ctx.phase('private_socket_verify_after_restart', started);
  // Clear the start-limit counter only for the healthy API stopped above.
  await ctx.systemctl(['reset-failed', api]);
  started = ctx.now();
  await ctx.systemctl(['start', api, service]);
  assert.notEqual(await inspect(ctx, '{{.Id}}'), prior);
  assert.equal(await inspect(ctx, '{{.Image}} {{.State.Health.Status}}'), `${image} healthy`);
  await ctx.systemctl(['is-active', '--quiet', service]);
  await ctx.phase('private_socket_start_api_executor', started);
  await ctx.rootless('curl', [
    '--noproxy',
    '*',
    '--fail',
    '--silent',
    '--show-error',
    '--max-time',
    '3',
    '--unix-socket',
    '/var/lib/codexia-origin/api.sock',
    'http://localhost/health/ready',
  ]);
  await gate(ctx, 'open');
  await ctx.assertManagement();
}

export async function activateBackupDestination(ctx) {
  await db(
    ctx,
    [],
    "BEGIN;\nINSERT INTO codexia_backup.revisions (revision, destination)\nSELECT revision, jsonb_build_object('provider', 's3-compatible', 'endpoint', 'https://backup.fixture.invalid',\n  'region', 'us-east-1', 'bucket', 'codexia-fixture', 'prefix', 'fixture', 'credentialMode', 'operator-role',\n  'addressing', 'path-style', 'schedule', 'disabled', 'offVmPolicy', protection)\nFROM (VALUES (1, 'secondary'), (2, 'required')) AS fixture(revision, protection);\nUPDATE codexia_backup.state SET draft_revision = 1, active_revision = 1, active_usable = true, active_health = 'ready';\nCOMMIT;\n",
  );
}

export async function verifyBackupHost(ctx, priorKey, candidateKey) {
  const state = join(ctx.fixtureHome, '.local/state/codexia-deploy');
  const runner = join(ctx.fixtureHome, '.local/bin/codexia-backup-runner');
  const destination = join(ctx.fixtureHome, '.local/state/codexia-backup-mount');
  const fault = join(state, 'backup-fault-bin');
  const service = 'codexia-backup-executor.service';
  const runId = randomUUID();
  const snapshot = () => output(ctx.rootless('sha256sum', [join(state, 'deployed-release.json')]));
  const before = await snapshot();
  await ctx.rootless('install', ['-d', '-m', '0700', fault]);
  await ctx.systemctl(['stop', service]);
  await db(
    ctx,
    ['-v', `run_id=${runId}`],
    "INSERT INTO codexia_backup.runs (id, request_id, kind, revision, maintenance_window_id)\nVALUES (:'run_id', :'run_id', 'manual', 1, 'fixture');\n",
  );
  assert.equal((await ctx.rootless('flock', ['-xn', join(state, 'host.lock'), runner, runId], { allowFailure: true })).code, 75);
  const queryRun = field => output(db(ctx, ['-c', `SELECT ${field} FROM codexia_backup.runs WHERE id = '${runId}'`]));
  assert.equal(await queryRun('state'), 'QUEUED');
  const shim = join(ctx.tmp, 'backup-fault-systemctl');
  await writeFile(shim, faultSystemctl);
  await install(ctx, '0755', shim, join(fault, 'systemctl'));
  const interrupted = await ctx.rootless(
    'env',
    [
      `PATH=${fault}:${ctx.env.PATH}`,
      `CODEXIA_BACKUP_DESTINATION=${destination}`,
      `CODEXIA_BACKUP_AGE_RECIPIENT=${ctx.state.backupRecipient}`,
      runner,
      runId,
    ],
    { allowFailure: true },
  );
  assert.ok(interrupted.code === 137 || interrupted.signal === 'SIGKILL', 'Backup did not reach injected SIGKILL');
  await ctx.rootless('test', ['-s', join(state, 'backup-transaction')]);
  assert.notEqual((await ctx.systemctl(['is-active', '--quiet', 'codexia-api.service'], { allowFailure: true })).code, 0);
  assert.equal(await output(gate(ctx, 'status')), 'closed');
  await ctx.assertManagement();
  let started = ctx.now();
  await ctx.rootless(runner, ['recover']);
  assert.equal(await output(gate(ctx, 'status')), 'open');
  await ctx.assertManagement();
  assert.equal(await queryRun("state || ':' || reason_code"), 'UNKNOWN:manual_interrupted');
  await ctx.phase('interrupted_backup_api_recovery', started);
  started = ctx.now();
  await ctx.systemctl(['start', service]);
  await ctx.rootless('test', ['!', '-e', join(state, 'backup-transaction')]);
  await ctx.phase('interrupted_backup_start_executor', started);
  await ctx.observeRuntime('backup-interruption-recovery', priorKey);

  await db(ctx, ['-c', "UPDATE codexia_backup.state SET active_revision = 2, active_usable = true, active_health = 'ready'"]);
  const stage = 'deploy-required-off-vm-failure';
  const result = await ctx.runDeploy(candidateKey, { stage, allowFailure: true });
  assert.ok(
    Number.isInteger(result?.code) && result.code > 0 && !result.signal && !result.error,
    'Candidate activated despite required off-VM failure',
  );
  assert.ok(
    /Deployment transaction failed during off-VM backup admission/u.test(await readFile(join(ctx.tmp, `${stage}.log`), 'utf8')),
    'Candidate failed outside required off-VM backup admission',
  );
  const actual = await output(
    db(ctx, [
      '-c',
      "SELECT source_sha || ' ' || image_digest || ' ' || candidate_source_sha || ' ' || candidate_image_digest\n    FROM codexia_backup.runs WHERE revision = 2 AND kind = 'deploy' AND state IN ('UNKNOWN', 'FAILED')\n    AND manifest_sha256 IS NOT NULL AND (evidence->>'offVmMethod') IS NULL",
    ]),
  );
  const prior = await candidate(ctx, priorKey);
  const next = await candidate(ctx, candidateKey);
  assert.equal(actual, [prior.identity.sourceSha, prior.image.split('@')[1], next.identity.sourceSha, next.image.split('@')[1]].join(' '));
  await db(ctx, ['-c', 'UPDATE codexia_backup.state SET active_revision = 1']);
  await ctx.rootless('test', ['!', '-e', join(state, 'deploy-transaction.json')]);
  assert.equal(await output(gate(ctx, 'status')), 'open');
  await ctx.assertManagement();
  assert.equal(await snapshot(), before);
  await ctx.observeRuntime('required-off-vm-backup-failure', priorKey);
  await ctx.appendObservation('backup_host_lifecycle', {
    hostLockContention: true,
    sigkillRecoveredApiAndPublicationGate: true,
    continuousManagement: true,
    failedOffVmVerificationBlockedCandidate: true,
    sourceAndCandidateIdentityBound: true,
  });
}

export async function verifyS3Restore(ctx, candidateKey, sourceArtifact, label = 's3-lifecycle') {
  const inputs = join(ctx.tmp, `${label}-input`);
  const outputs = join(ctx.tmp, `${label}-output`);
  const drill = join(ctx.fixtureHome, `.local/state/codexia-restore-fixture-${label}`);
  const {
    image,
    identity: { sourceSha, migrationFingerprint: ledger },
  } = await candidate(ctx, candidateKey);
  const runtimeSettings = await output(
    ctx.rootless('sed', ['-n', 's/^EnvironmentFile=//p', join(ctx.fixtureHome, '.config/containers/systemd/codexia-api.container')]),
  );
  await mkdir(inputs, { mode: 0o700 });
  await mkdir(outputs, { mode: 0o700 });
  const archive = join(inputs, basename(sourceArtifact));
  await mkdir(archive, { mode: 0o700 });
  for (const file of artifactFiles) {
    await ctx.rootless('cat', [join(sourceArtifact, file)], { stdoutFile: join(archive, file) });
  }
  const manifest = await readFile(join(archive, 'SHA256SUMS'));
  const digest = sha256(manifest);
  const log = join(ctx.tmp, `${label}-transfer.log`);
  const onFailure = async (result, name, error) => {
    if (result.code === 0) return;
    const bounded = join(ctx.logsDir, `${name}-bounded.log`);
    await ctx.redactLog(join(ctx.tmp, `${name}.log`), bounded);
    const diagnostic = (await readFile(bounded, 'utf8')).trimEnd().split('\n').slice(-30).join('\n');
    throw new Error(`${error}\n${diagnostic}`);
  };
  const transfer = await ctx.run(
    'bash',
    [join(ctx.repoRoot, 'deploy/backup/s3-fixture.sh'), '--transfer-only', archive, sourceSha, outputs],
    {
      env: { ...ctx.env, CODEXIA_S3_PREPARED_DIR: ctx.state.s3Prepared ?? join(ctx.tmp, 's3-prepared') },
      stdoutFile: log,
      stderrFile: log,
      allowFailure: true,
    },
  );
  await onFailure(transfer, `${label}-transfer`, 'S3 lifecycle transfer failed');
  console.log('S3 lifecycle transfer verified');
  const received = (await readdir(outputs, { withFileTypes: true })).filter(file => file.isDirectory() && file.name.startsWith('codexia-'));
  assert.equal(received.length, 1);
  assert.deepEqual(await readFile(join(outputs, received[0].name, 'SHA256SUMS')), manifest);
  const backupId = basename(archive).slice('codexia-'.length);
  const receipt = join(outputs, `receipt-${backupId}.json`);
  const handle = await open(receipt, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let receiptBytes;
  try {
    const meta = await handle.stat();
    assert.ok(meta.isFile());
    assert.equal(meta.mode & 0o7777, 0o600);
    receiptBytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const parsed = JSON.parse(receiptBytes);
  assert.equal(parsed.format, 'codexia-backup-receipt/v1');
  assert.equal(parsed.sourceIdentity, sourceSha);
  assert.equal(parsed.backupId, backupId);
  assert.equal(parsed.sha256sumsSha256, digest);
  assert.deepEqual(Object.keys(parsed.objects).sort(), artifactFiles);
  await ctx.rootless('install', ['-d', '-m', '0700', drill, join(drill, 'backup')]);
  for (const file of artifactFiles) {
    await install(ctx, '0600', join(outputs, received[0].name, file), join(drill, 'backup', file));
  }
  await install(ctx, '0600', join(ctx.tmp, 'age-identity'), join(drill, 'identity'));
  await install(ctx, '0600', join(ctx.tmp, 'auth-introspection-secret'), join(drill, 'introspection-secret'));
  await install(ctx, '0600', join(ctx.tmp, 'auth-secret'), join(drill, 'auth-secret'));
  const vars = join(drill, 'vars.yml');
  const restoreReceipt = join(drill, 'restore-receipt.json');
  await put(
    ctx,
    vars,
    config({
      codexia_stage: 'restore-drill',
      codexia_restore_drill_approved: true,
      codexia_backup_directory: join(drill, 'backup'),
      codexia_recovery_identity_file: join(drill, 'identity'),
      codexia_restore_candidate_image: image,
      codexia_restore_candidate_ledger: ledger,
      codexia_restore_candidate_settings: runtimeSettings,
      codexia_restore_candidate_introspection_secret_file: join(drill, 'introspection-secret'),
      codexia_restore_candidate_auth_secret_file: join(drill, 'auth-secret'),
      codexia_restore_receipt_output_file: restoreReceipt,
    }),
  );
  const playLog = join(ctx.tmp, `${label}-drill.log`);
  const restored = await ctx.rootless(
    'env',
    [
      `CODEXIA_PUSH_STATE_DIR=${drill}`,
      'ANSIBLE_STRATEGY=linear',
      `ANSIBLE_LOCAL_TEMP=${join(drill, 'ansible-local')}`,
      ctx.env.ANSIBLE_PLAYBOOK ?? 'ansible-playbook',
      '-i',
      'localhost,',
      '-c',
      'local',
      join(ctx.repoRoot, 'deploy/ansible/site.yml'),
      '--extra-vars',
      `@${vars}`,
    ],
    { stdoutFile: playLog, stderrFile: playLog, allowFailure: true },
  );
  await onFailure(restored, `${label}-drill`, 'S3 lifecycle candidate restore failed');
  assert.equal(await output(ctx.rootless('stat', ['-Lc', '%a', '--', restoreReceipt])), '600');
  const proof = JSON.parse(await output(ctx.rootless('cat', [restoreReceipt])));
  assert.equal(proof.format, 'codexia-restore-receipt/v1');
  assert.equal(proof.checksumManifestSha256, digest);
  assert.equal(proof.readyImageDigest, image.split('@').at(-1));
  assert.equal(proof.verifiedLedger, ledger);
  assert.match(proof.databaseLogicalSha256, /^[a-f0-9]{64}$/);
  const restoreDigest = (await output(ctx.rootless('sha256sum', [restoreReceipt]))).split(' ')[0];
  console.log('S3 lifecycle candidate restore and API readiness verified');
  await ctx.rootless('rm', ['-r', '--', drill]);
  const evidence = {
    sourceSha,
    image,
    ledger,
    manifestSha256: digest,
    provider: 'Silo',
    backupFormat: 'codexia-backup/v4',
    databaseSha256: proof.databaseLogicalSha256,
    transferReceiptSha256: sha256(receiptBytes),
    restoreReceiptSha256: restoreDigest,
    apiReady: true,
    physicalIndependence: 'NOT_PROVEN_BY_CI_FIXTURE',
  };
  if (label === 's3-lifecycle') await ctx.appendObservation('s3_restore_lifecycle', evidence);
  return evidence;
}

// backup.sh holds the host lock itself for the restore; a backup is taken under the caller's lock, as in deployment.
const backupUnderHostLock = `set -euo pipefail
lock="$HOME/.local/state/codexia-deploy/host.lock"
exec 9>"$lock"
flock --nonblock 9
"$HOME/.local/bin/codexia-backup" backup-locked "$1" "$2" --approved --lock-file "$lock" --lock-fd 9`;

export async function verifyProductionRestore(ctx, key) {
  const home = ctx.fixtureHome;
  const state = join(home, '.local/state/codexia-deploy');
  const work = join(home, '.local/state/codexia-production-restore');
  const services = ['codexia-backup-executor.service', 'codexia-api.service'];
  const {
    image,
    identity: { sourceSha, migrationFingerprint: ledger },
  } = await candidate(ctx, key);
  const sql = query => output(db(ctx, ['-c', query]));
  const oid = () => sql("SELECT oid FROM pg_database WHERE datname = 'codexia'");

  const oldWriter = await inspect(ctx, '{{.Id}} {{.ImageName}}');
  await gate(ctx, 'close');
  await ctx.systemctl(['stop', ...services]);
  await ctx.systemctl(['disable', services[0]]);
  // Restored one-time authority grants must not be published again. Other verification state is retained.
  await sql(
    `INSERT INTO codexia_auth.verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
      VALUES ('restore-code', 'restore-code', '{ "userId":"fixture", "type":"authorization_code" }', now() + interval '1 day', now(), now()),
             ('restore-owner-enrollment', 'codexia:first-owner-passkey:v1', 'digest-enrollment', now() + interval '1 day', now(), now()),
             ('restore-owner-recovery', 'codexia:owner-passkey-recovery:v1:fixture-owner', 'digest-recovery', now() + interval '1 day', now(), now()),
             ('restore-other-verification', 'unrelated-state', 'preserve-this', now() + interval '1 day', now(), now()),
             ('restore-other-json', 'unrelated-json', '{"nested":{"type":"authorization_code"}}', now() + interval '1 day', now(), now())`,
  );
  const committed = await output(
    ctx.rootless('bash', ['-s', '--', join(home, '.local/state/codexia-backup-mount'), ctx.state.backupRecipient], {
      input: backupUnderHostLock,
    }),
  );
  const archive = committed.match(/^Encrypted backup committed: (.+)$/mu)?.[1];
  const artifactHash = committed.match(/^Published checksum manifest sha256: ([a-f0-9]{64})$/mu)?.[1];
  assert.ok(archive && artifactHash, 'Restore point backup was not published');
  // The exact second backup (not the earlier deployment-generated artifact) needs its own transfer and isolated restore receipts.
  const independent = await verifyS3Restore(ctx, key, archive, 'r3-restore');
  assert.equal(independent.manifestSha256, artifactHash);
  await sql('CREATE TABLE codexia_lifecycle.after_restore_point (id integer)');
  const replaced = await oid();
  const clusterId = await sql('SELECT system_identifier FROM pg_control_system()');
  const writerStatus = await output(ctx.systemctl(['show', '--property=ActiveState', '--value', services[1]]));
  const executorStatus = await output(ctx.systemctl(['show', '--property=ActiveState,UnitFileState', services[0]]));
  assert.equal(writerStatus, 'inactive');
  assert.ok(executorStatus.includes('ActiveState=inactive') && executorStatus.includes('UnitFileState=disabled'));
  assert.equal(await output(gate(ctx, 'status')), 'closed');
  const stopped = { oldWriter, writerStatus, executorStatus, clusterId, replaced };
  const recordDigest = async (name, value) => {
    const bytes = JSON.stringify(value);
    await writeFile(join(ctx.tmp, `restore-${name}.json`), bytes, { mode: 0o600, flag: 'wx' });
    return sha256(bytes);
  };
  const writerStoppedEvidenceSha256 = await recordDigest('writer-stopped', stopped);
  await ctx.rootless('install', ['-d', '-m', '0700', work]);
  await install(ctx, '0600', join(ctx.tmp, 'age-identity'), join(work, 'identity'));
  const operationId = 'fixture-restore';
  const restored = await ctx.rootless(
    'env',
    [
      `CODEXIA_IMAGE_REPOSITORY=${ctx.imageRepository}`,
      join(home, '.local/bin/codexia-backup'),
      'restore',
      archive,
      join(work, 'identity'),
      '--approved',
      ...['--operation-id', operationId, '--artifact-sha256', artifactHash],
      ...['--cluster-id', clusterId],
      ...['--quarantine-database-oid', replaced, '--writer-stopped-evidence-sha256', writerStoppedEvidenceSha256],
      '--discard-later-writes',
      ...['--release-image', image, '--release-ledger', ledger],
    ],
    { allowFailure: true },
  );
  const log = join(ctx.tmp, 'production-restore.log');
  await writeFile(log, `${restored.stdout}\n${restored.stderr}`);
  await ctx.redactLog(log, join(ctx.logsDir, 'production-restore-bounded.log'));
  ctx.must(restored, 'Production database restore');

  assert.notEqual(await oid(), replaced);
  assert.equal(await sql("SELECT to_regclass('codexia_lifecycle.after_restore_point') IS NULL"), 't');
  assert.equal(await sql(`SELECT datallowconn FROM pg_database WHERE oid = ${Number(replaced)}`), 'f');
  await ctx.rootless('test', ['!', '-e', join(state, 'deploy-transaction.json')]);
  const evidencePath = join(state, `restore-${operationId}.json`);
  const uid = await output(ctx.rootless('id', ['-u']));
  const assertProtectedRecord = async path => {
    const parent = await output(ctx.rootless('stat', ['-c', '%u:%a:%F', state]));
    assert.equal(parent, `${uid}:700:directory`, 'Protected deployment state directory metadata');
    const attributes = await output(ctx.rootless('stat', ['-c', '%u:%a:%h:%s:%F', path]));
    const [owner, mode, links, size, type] = attributes.split(':');
    assert.equal(`${owner}:${mode}:${links}`, `${uid}:600:1`, `Protected record metadata: ${attributes}`);
    assert.equal(type, 'regular file');
    assert.ok(Number(size) > 0 && Number(size) <= 16 * 1024);
  };
  await assertProtectedRecord(evidencePath);
  const evidence = JSON.parse(await output(ctx.rootless('cat', [evidencePath])));
  assert.equal(evidence.artifactSha256, artifactHash);
  assert.equal(evidence.databaseFingerprint, independent.databaseSha256);
  assert.equal(evidence.writerStoppedEvidenceSha256, writerStoppedEvidenceSha256);
  assert.equal(evidence.quarantinedOid, replaced);
  assert.ok(evidence.revoked.authorizationCodes >= 1);
  assert.equal(evidence.revoked.firstOwnerGrants, 1);
  assert.equal(evidence.revoked.ownerRecoveryGrants, 1);
  assert.match(evidence.retainedFingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(await sql("SELECT count(*) FROM codexia_auth.verification WHERE id = 'restore-code'"), '0');
  assert.equal(
    await sql("SELECT count(*) FROM codexia_auth.verification WHERE id IN ('restore-owner-enrollment', 'restore-owner-recovery')"),
    '0',
  );
  assert.equal(
    await sql("SELECT count(*) FROM codexia_auth.verification WHERE id = 'restore-other-verification' AND value = 'preserve-this'"),
    '1',
  );
  assert.equal(await sql("SELECT count(*) FROM codexia_auth.verification WHERE id = 'restore-other-json'"), '1');
  assert.equal(await sql('SELECT count(*) FROM codexia_auth.session'), '0');
  assert.equal(await output(gate(ctx, 'status')), 'closed');
  // Make a disposable clean target, not a production reset procedure. Retain the previous release and unit
  // as fence evidence in this fixture's private directory, under the existing host lock.
  await ctx.rootless('flock', ['--nonblock', join(state, 'host.lock'), 'bash', '-s', '--', work], {
    input: `set -euo pipefail
units="$HOME/.config/containers/systemd"
state="$HOME/.local/state/codexia-deploy"
rc=0
podman container exists codexia-api || rc=$?
if [[ "$rc" == 0 ]]; then
  [[ "$(podman inspect --format '{{.State.Running}}' codexia-api)" == false ]]
  podman rm codexia-api
else
  [[ "$rc" == 1 ]]
fi
mv -- "$units/codexia-api.container" "$1/prior-api.container"
mv -- "$units/default.target.wants/codexia-api.service" "$1/prior-api.service"
mv -- "$state/deployed-release.json" "$1/prior-release.json"
systemctl --user daemon-reload
"$HOME/.local/bin/codexia-require-clean-api-target"`,
  });
  const sourceObserver = join(ctx.repoRoot, 'deploy/ansible/preflight-observe.py');
  const installedObserver = join(home, '.local/bin/codexia-preflight-observe');
  const authSchemaQuery = await readAuthSchemaQuery();
  // Derive the actual target binding from the same reviewed read-only observer used by R3.
  const readTarget = async (observer = sourceObserver) =>
    JSON.parse(
      await output(
        ctx.rootless('python3', [
          '-c',
          `
import json, runpy, sys
from pathlib import Path
o = runpy.run_path(sys.argv[1])
print(json.dumps(dict(
    hostId=o["machine_identity"](), ledgerSha256=o["digest"](o["read_schema_fingerprint"]()),
    authSchemaSha256=o["read_auth_schema_fingerprint"](sys.argv[2]),
    secretSetSha256=o["digest"](o["secret_identities"]()),
    **o["json_sql"]("codexia", "SELECT json_build_object('clusterId', system_identifier::text, 'databaseOid', (SELECT oid::text FROM pg_database WHERE datname=current_database())) FROM pg_control_system();"),
    **o["restored_owner_settings"](Path.home() / ".config/codexia-auth")
)))`,
          observer,
          authSchemaQuery,
        ]),
      ),
    );
  const target = await readTarget();
  assert.equal(target.clusterId, clusterId);
  assert.equal(target.databaseOid, evidence.databaseOid);
  const now = Date.now();
  const window = { id: operationId, notBefore: new Date(now).toISOString(), notAfter: new Date(now + 15 * 60_000).toISOString() };
  const credentialsRecordSha256 = (await output(ctx.rootless('sha256sum', [join(state, `restore-${operationId}.json`)]))).split(' ')[0];
  const handoff = {
    format: 'codexia-recovery-handoff/v1',
    operationId,
    environment: 'codexia-production',
    repository: ctx.env.GITHUB_REPOSITORY,
    repositoryId: Number(ctx.env.GITHUB_REPOSITORY_ID),
    ownerId: Number(ctx.env.GITHUB_REPOSITORY_OWNER_ID),
    backup: {
      id: evidence.backupId,
      sourceHostId: target.hostId,
      sourceClusterId: clusterId,
      sourceDatabaseOid: replaced,
      manifestSha256: artifactHash,
      transferReceiptSha256: independent.transferReceiptSha256,
      restoreReceiptSha256: independent.restoreReceiptSha256,
      databaseFingerprint: evidence.databaseFingerprint,
    },
    target,
    // Frontend certification and live Worker proof are covered by the R3 engine/edge integration, not this isolated host fixture.
    release: { image, sourceSha, frontendArtifactSha256: sha256(JSON.stringify({ fixture: 'host-only-no-frontend', sourceSha })) },
    window,
    writerFence: {
      kind: 'write-access-revoked',
      recordSha256: await recordDigest('writer-fence', { ...stopped, quarantinedOid: replaced, datallowconn: false }),
    },
    executorFenceSha256: await recordDigest('executor-fence', { executorStatus }),
    credentialsRecordSha256,
    postBackupWritesRecordSha256: await recordDigest('later-writes', {
      operationId,
      artifactHash,
      discardLaterWrites: true,
      quarantinedOid: replaced,
    }),
  };
  const handoffPath = join(state, 'recovery-handoff.json');
  await ctx.rootless('test', ['!', '-e', handoffPath]);
  await ctx.rootless('install', ['-m', '0600', '/dev/null', handoffPath]);
  await put(ctx, handoffPath, JSON.stringify(handoff));
  await assertProtectedRecord(handoffPath);
  const handoffDigest = (await output(ctx.rootless('sha256sum', [handoffPath]))).split(' ')[0];
  const varsFile = join(ctx.tmp, 'approved-recovery.json');
  const activation = {
    ...target,
    operationId,
    evidenceSha256: handoffDigest,
    authSchemaQuery,
    notBeforeMs: now,
    notAfterMs: now + 15 * 60_000,
  };
  const writeApproval = evidenceSha256 =>
    writeFile(
      varsFile,
      JSON.stringify({
        codexia_expected_recovery_activation: { ...activation, evidenceSha256 },
      }),
      { mode: 0o600 },
    );
  // A restored PostgreSQL history can reuse a version even though the persistent API volume still holds its old derived index.
  const cacheFixture = `
    import assert from 'node:assert/strict';
    import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const root = '/data/module-cache';
    const indexes = path.join(root, 'semantic', 'semantic', 'indexes');
    const oldIndex = path.join(indexes, 'discarded-v10.json');
    const model = path.join(root, 'semantic', 'semantic', 'models', 'keep-fixture');
    const other = path.join(root, 'nlp', 'keep-fixture');
    for (const [file, value] of [[model, 'model'], [other, 'other module']]) {
      if (process.argv[1] === 'seed') {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, value);
      } else assert.equal(readFileSync(file, 'utf8'), value);
    }
    if (process.argv[1] === 'seed') {
      mkdirSync(indexes, { recursive: true });
      writeFileSync(oldIndex, 'discarded v10');
      mkdirSync(path.join(indexes, 'discarded-v10.zvec'));
    } else if (process.argv[1] === 'denied') {
      assert.equal(readFileSync(oldIndex, 'utf8'), 'discarded v10');
      assert.equal(existsSync(path.join(indexes, 'discarded-v10.zvec')), true);
    } else {
      assert.equal(existsSync(indexes), false, 'no stale native index may survive restored publication');
    }
  `;
  const checkUnpublishedCache = mode =>
    ctx.podman([
      'run',
      '--rm',
      '--pull=never',
      '--network',
      'none',
      '--read-only',
      '--cap-drop',
      'all',
      '--security-opt',
      'no-new-privileges',
      '--volume',
      'codexia-data:/data:rw,nocopy',
      '--entrypoint',
      'node',
      image,
      '--input-type=module',
      '-e',
      cacheFixture,
      mode,
    ]);
  await checkUnpublishedCache('seed');
  await writeApproval('0'.repeat(64));
  const denied = await ctx.runDeploy(key, { varsFile, stage: 'restore-r3-denied', allowFailure: true });
  assert.ok(Number.isInteger(denied.code) && denied.code > 0);
  await ctx.rootless(join(home, '.local/bin/codexia-require-clean-api-target'), []);
  assert.equal(await output(gate(ctx, 'status')), 'closed');
  assert.deepEqual(await readTarget(), target);
  await assertProtectedRecord(handoffPath);
  await assertProtectedRecord(evidencePath);
  // Reuse the installed production guard and retained-fingerprint helper under the same real host lock.
  // In case of refusal emit only the reviewed Python guard name and source line, never SQL or record contents.
  const lockedProof = await ctx.rootless(
    'bash',
    ['-s', '--', installedObserver, handoffDigest, operationId, image, sourceSha, authSchemaQuery],
    {
      input: `set -euo pipefail
lock="$HOME/.local/state/codexia-deploy/host.lock"
exec 9<>"$lock"
flock --nonblock 9
expected="$(CODEXIA_AUTH_SCHEMA_QUERY="$6" python3 - "$1" "$2" "$3" "$4" "$5" <<'PY'
import json, runpy, sys, traceback
from pathlib import Path
source = Path(sys.argv[1]).resolve()
observer = runpy.run_path(str(source))
try:
    result = observer["verify_recovery_handoff"](*sys.argv[2:], lock_fd=9)
except Exception as error:
    frames = [frame for frame in traceback.extract_tb(error.__traceback__) if Path(frame.filename).resolve() == source and frame.name != "require"]
    frame = frames[-1] if frames else None
    print("R3_GUARD=" + (f"{frame.name}:{frame.lineno}" if frame else "unknown"), file=sys.stderr)
    sys.exit(1)
print(json.dumps(result, separators=(",", ":")))
PY
)"
actual="$("$HOME/.local/bin/codexia-backup" fingerprint-restored-target --lock-file "$lock" --lock-fd 9)" || { echo R3_GUARD=fingerprint-command >&2; exit 1; }
[[ "$expected" == "$actual" ]] || { echo R3_GUARD=fingerprint-mismatch >&2; exit 1; }`,
      allowFailure: true,
    },
  );
  const guard = lockedProof.stderr.match(/^R3_GUARD=[A-Za-z0-9_-]+(?::[0-9]+)?$/mu)?.[0] ?? 'R3_GUARD=unknown';
  assert.equal(lockedProof.code, 0, guard);
  assert.match(denied.stdout, /restored R3 handoff admission/u);
  await checkUnpublishedCache('denied');
  await writeApproval(handoffDigest);
  await ctx.runDeploy(key, { varsFile, stage: 'restore-r3-publication' });
  await ctx.podman(['exec', 'codexia-api', 'node', '--input-type=module', '-e', cacheFixture, 'published']);
  // The normal recovery deploy prepares the installed observer. Before that phase the fixture reads the
  // checked-out source, not a helper that an ordinary first/update deployment does not install.
  const [sourceSha256, installedSha256] = (await output(ctx.rootless('sha256sum', [sourceObserver, installedObserver])))
    .split('\n')
    .map(line => line.split(' ')[0]);
  assert.match(sourceSha256, /^[a-f0-9]{64}$/u);
  assert.equal(installedSha256, sourceSha256);
  const published = JSON.parse(await output(ctx.rootless('cat', [join(state, 'deployed-release.json')])));
  assert.equal(published.recoveryOperationId, operationId);
  assert.equal(published.recoveryEvidenceSha256, handoffDigest);
  assert.equal(published.image, image);
  assert.equal(await oid(), evidence.databaseOid);
  assert.equal(await sql(`SELECT datallowconn FROM pg_database WHERE oid = ${Number(replaced)}`), 'f');
  assert.equal(await output(ctx.systemctl(['show', '--property=ActiveState', '--value', services[0]])), 'inactive');
  assert.equal(await output(ctx.systemctl(['show', '--property=UnitFileState', '--value', services[0]])), 'disabled');
  assert.deepEqual(await readTarget(installedObserver), target);
  // Observe the real fixture writer without claiming production mirror/Cloudflare identity. The actual
  // protected observer checks the committed operation, current writer settings and retained receipt.
  const live = JSON.parse(
    await output(
      ctx.podman([
        'exec',
        'codexia-api',
        'node',
        '-e',
        `
    const { createHash } = require('node:crypto');
    process.stdout.write(JSON.stringify({
      identity: JSON.parse(require('node:fs').readFileSync('/app/update-identity.json')),
      authMode: process.env.CODEXIA_AUTH_MODE,
      settingsSha256: 'sha256:' + process.env.CODEXIA_AUTH_SETTINGS_SHA256,
      ownerBindingSha256: 'sha256:' + createHash('sha256').update(process.env.CODEXIA_OAUTH_OWNER_SUBJECT).digest('hex')
    }))`,
      ]),
    ),
  );
  const writer = { ...live, image: await inspect(ctx, '{{.ImageName}}') };
  assert.equal(await inspect(ctx, '{{.State.Running}} {{.State.Health.Status}}'), 'true healthy');
  const gateState = await output(gate(ctx, 'status'));
  await ctx.rootless('python3', [
    '-c',
    `
import json, runpy, sys
from pathlib import Path
o = runpy.run_path(sys.argv[1])
directory = Path(sys.argv[2])
record, digest = o["read_recovery_handoff"](directory)
o["assert_published_recovery"](directory, record, digest, {"state": "running", "writer": json.loads(sys.argv[3])}, {"gateState": sys.argv[4]})
o["require_revocation_complete"](directory, record, observe_live=False)
`,
    installedObserver,
    state,
    JSON.stringify(writer),
    gateState,
  ]);
  await ctx.observeRuntime('protected-restore-publication', key);
  await ctx.appendObservation('production_restore', {
    artifactSha256: artifactHash,
    databaseFingerprint: evidence.databaseFingerprint,
    recoveryOperationId: operationId,
    recoveryEvidenceSha256: handoffDigest,
    transferReceiptSha256: independent.transferReceiptSha256,
    restoreReceiptSha256: independent.restoreReceiptSha256,
    physicalIndependence: 'NOT_PROVEN_BY_CI_FIXTURE',
    frontendEvidence: 'NOT_PROVEN_BY_HOST_FIXTURE',
  });
  // Later fixture cases exercise ordinary deployment; enabling its executor is a separate fixture operation, not part of R3.
  await ctx.systemctl(['enable', '--now', services[0]]);
}
