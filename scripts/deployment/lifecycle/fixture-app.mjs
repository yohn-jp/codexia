import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const apiService = 'codexia-api.service';
const executorService = 'codexia-backup-executor.service';
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const schemaBindingQuery = "SELECT obj_description('public'::regnamespace, 'pg_namespace')";
const sentinelQuery = 'SELECT value FROM codexia_lifecycle.sentinel WHERE id = 1';

const readJSON = async path => JSON.parse(await readFile(path, 'utf8'));
const output = async result => (await result).stdout.trim();
const db = (ctx, sql) =>
  output(
    ctx.podman(
      [
        'exec',
        '-i',
        'codexia-db',
        'sh',
        '-ec',
        'export PGPASSWORD="$(cat /run/secrets/admin-password)"; exec psql -X -Aqt -v ON_ERROR_STOP=1 -U codexia_admin -d codexia',
      ],
      { input: `${sql}\n` },
    ),
  );

export async function seedDatabaseSentinel(ctx) {
  // This schema is not managed by pgschema, so it does not compromise drift proof.
  await db(
    ctx,
    `CREATE SCHEMA codexia_lifecycle;
CREATE TABLE codexia_lifecycle.sentinel(id integer PRIMARY KEY, value text NOT NULL);
INSERT INTO codexia_lifecycle.sentinel VALUES (1, 'preserved');`,
  );
}

async function install(ctx, name, contents, destination, mode = '0644') {
  const path = join(ctx.tmp, name);
  await writeFile(path, contents);
  await ctx.run('sudo', ['install', '-o', ctx.fixtureUser, '-g', ctx.fixtureUser, '-m', mode, path, destination]);
}

const schemaMutation =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: interpolation belongs to the guest Node script.
  "import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';\nimport { packagedSchemaFingerprint } from '@codexia/persistence-postgres';\nconst [table, historyTable] = [process.argv[2], process.argv[3]];\nif (!/^[a-z_]+$/u.test(table) || (historyTable !== undefined && !/^[a-z_]+$/u.test(historyTable))) throw new Error('Invalid probe table');\nconst directory = new URL('../schema/', import.meta.resolve('@codexia/persistence-postgres'));\nappendFileSync(new URL('public.sql', directory), `\\nCREATE TABLE ${table} (id uuid PRIMARY KEY, note text NOT NULL);\\n`);\nif (historyTable) appendFileSync(new URL('codexia_job_history.sql', directory), `\\nCREATE TABLE ${historyTable} (id uuid PRIMARY KEY, note text NOT NULL);\\n`);\nconst file = '/app/update-identity.json';\nconst identity = JSON.parse(readFileSync(file, 'utf8'));\nidentity.migrationFingerprint = await packagedSchemaFingerprint();\nwriteFileSync(file, JSON.stringify(identity) + '\\n');\n// Only the disposable fixture image is changed. The native pgschema binary still executes the real first schema;\n// once it commits, SIGKILL terminates the non-PID1 pgschema launch process before the next schema can run.\nconst binary = new URL('../bin/pgschema', import.meta.resolve('@codexia/persistence-postgres'));\nconst native = new URL('pgschema.fixture-real', binary);\n// Do not inherit a previous image's one-scenario fault injection.\nif (existsSync(native)) renameSync(native, binary);\nif (process.env.CODEXIA_FIXTURE_KILL_AFTER_PUBLIC === '1') {\n  renameSync(binary, native);\n  writeFileSync(binary, [\n    '#!/bin/sh',\n    '\"$0.fixture-real\" \"$@\"',\n    'status=$?',\n    'if [ \"$status\" -eq 0 ] && [ \"$1\" = apply ]; then',\n    '  case \" $* \" in',\n    \"    *\\\" --schema public \\\"*) echo \\\"FIXTURE_SIGKILL_AFTER_NATIVE_PUBLIC_APPLY\\\" >&2; sh -c 'kill -KILL \\\"$PPID\\\"' ;;\",\n    '  esac',\n    'fi',\n    'exit \"$status\"',\n  ].join('\\n') + '\\n');\n  chmodSync(binary, 0o755);\n}\n";
const interruptController =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: interpolation belongs to the guest Bash fault wrapper.
  '#!/bin/bash\n/usr/bin/systemctl "$@"\nstatus=$?\nif [[ "${1:-}" == --user && "${2:-}" == stop && -f /home/codexia/.local/state/codexia-deploy/deploy-transaction.json ]] && \\\n   grep -q \'"phase":"pending"\' /home/codexia/.local/state/codexia-deploy/deploy-transaction.json; then\n  kill -KILL "$PPID"\nfi\nexit "$status"\n';

async function candidate(ctx, key, base, { baseKey, table, historyTable, failed = false } = {}) {
  const context = join(ctx.state.buildContext, key);
  const dockerfile = join(context, 'Dockerfile');
  const buildLog = join(ctx.tmp, `${key}-build.log`);
  const pushLog = join(ctx.tmp, `${key}-push.log`);
  await ctx.rootless('mkdir', ['-p', context]);
  let recipe = 'ARG BASE_IMAGE\nFROM $BASE_IMAGE\n';
  if (table) {
    assert.match(table, /^[a-z_]+$/u);
    if (historyTable) assert.match(historyTable, /^[a-z_]+$/u);
    await install(ctx, `${key}.mutate.mjs`, schemaMutation, join(context, 'mutate.mjs'));
    recipe += `USER root\nCOPY mutate.mjs /app/schema-mutate.mjs\nRUN CODEXIA_FIXTURE_KILL_AFTER_PUBLIC=${key === 'schema-interrupted' ? '1' : '0'} node /app/schema-mutate.mjs ${table}${historyTable ? ` ${historyTable}` : ''} && rm /app/schema-mutate.mjs\nUSER node\n`;
  }
  if (key === 'app-update') recipe += 'LABEL org.codexia.lifecycle-scenario="app-update"\n';
  if (failed) recipe += 'ENTRYPOINT ["/bin/false"]\n';
  await install(ctx, `${key}.Dockerfile`, recipe, dockerfile);
  const tag = `${ctx.fixtureImageRepository}:${key === 'failed' ? 'lifecycle-failed' : key}-${ctx.sourceSha}`;
  const options = table ? ['--no-cache', '--label', `org.codexia.lifecycle-scenario=${key}`] : [];
  await ctx.podman(['build', '--pull=never', ...options, '--build-arg', `BASE_IMAGE=${base}`, '-t', tag, '-f', dockerfile, context], {
    stdoutFile: buildLog,
    stderrFile: buildLog,
  });
  const digestFile = join(context, 'digest');
  await ctx.podman(['push', '--digestfile', digestFile, tag], { stdoutFile: pushLog, stderrFile: pushLog });
  const digest = await output(ctx.rootless('cat', [digestFile]));
  assert.match(digest, digestPattern);
  await ctx.rootless('rm', ['-f', digestFile]);
  const image = `${ctx.imageRepository}@${digest}`;
  const record = table
    ? ['record-schema', key, baseKey, image]
    : key === 'failed'
      ? ['record-failed', image]
      : ['record-auth', 'app-update', image];
  await ctx.run(process.execPath, [join(ctx.repoRoot, 'scripts/deployment/lifecycle/app.mjs'), ...record]);
  return image;
}

const stateDir = ctx => join(ctx.fixtureHome, '.local/state/codexia-deploy');
const journalFile = ctx => join(stateDir(ctx), 'deploy-transaction.json');
const releaseFile = ctx => join(stateDir(ctx), 'deployed-release.json');
const fileMissing = (ctx, path) => ctx.rootless('test', ['!', '-e', path]);
const jsonRootless = async (ctx, path) => JSON.parse(await output(ctx.rootless('cat', [path])));
const gate = ctx => output(ctx.rootless('sudo', ['-n', '/usr/local/sbin/codexia-api-gate', 'status']));
const inspectApi = (ctx, format) => output(ctx.podman(['inspect', '--format', format, 'codexia-api']));

async function expectDeployFailure(ctx, key, { stage, message, varsFile, faultPath }) {
  const result = await ctx.runDeploy(key, { stage, varsFile, faultPath, allowFailure: true });
  assert.ok(
    !result.error && ((Number.isInteger(result.code) && result.code > 0) || result.signal),
    `Deployment did not produce an expected failure: ${stage}`,
  );
  if (message) assert.ok(message.test(`${result.stdout}\n${result.stderr}`), `Unexpected failure at ${stage}`);
}

async function plan(ctx, candidateImage, priorImage) {
  const result = await output(
    ctx.rootless(join(ctx.fixtureHome, '.local/bin/codexia-auth-runtime-bootstrap'), [
      'plan-maintenance',
      join(stateDir(ctx), 'host.lock'),
      candidateImage,
      priorImage,
    ]),
  );
  return JSON.parse(result.split('\n').at(-1));
}

async function schemaVars(ctx, label, plan, { digest = plan.digest, held } = {}) {
  const file = join(ctx.tmp, `schema-vars-${label}.yml`);
  const expected = { planDigest: digest, from: plan.from, target: plan.target, steps: plan.steps };
  const base = `codexia_database_schema_change_approved: true\ncodexia_expected_schema_change: ${JSON.stringify(expected)}\n`;
  await writeFile(file, base + (held ? `codexia_expected_held_schema_change: ${JSON.stringify(held)}\n` : ''));
  return file;
}

async function assertHold(ctx) {
  assert.equal(await gate(ctx), 'closed');
  const service = await ctx.systemctl(['is-active', '--quiet', apiService], { allowFailure: true });
  assert.notEqual(service.code, 0, 'A writer remained active on a changed database');
  await ctx.rootless('test', ['-e', journalFile(ctx)]);
}

async function assertHealthy(ctx, image) {
  assert.equal(await inspectApi(ctx, '{{.State.Health.Status}} {{.ImageName}}'), `healthy ${image}`);
  assert.equal(await gate(ctx), 'open');
}

async function runSchemaLifecycle(ctx, baseKey, baseImage) {
  await ctx.setState('schema_change_update', 'IN_PROGRESS');
  const update = await candidate(ctx, 'schema-update', baseImage, { baseKey, table: 'lifecycle_schema_probe_a' });
  assert.notEqual(update, baseImage);
  const approved = await plan(ctx, update, baseImage);
  assert.ok(approved.steps > 0);
  assert.match(approved.digest, digestPattern);
  // Re-observing the same physical change must yield the same plan digest.
  assert.equal((await plan(ctx, update, baseImage)).digest, approved.digest);
  const binding = await db(ctx, schemaBindingQuery);
  const firstAbsent = "SELECT to_regclass('public.lifecycle_schema_probe_a') IS NULL";
  assert.equal(await db(ctx, firstAbsent), 't');
  await expectDeployFailure(ctx, 'schema-update', {
    stage: 'deploy-schema-unapproved',
    message: /database schema changed without an approved plan/u,
  });
  assert.equal(await db(ctx, schemaBindingQuery), binding);
  await fileMissing(ctx, journalFile(ctx));

  const wrong = await schemaVars(ctx, 'wrong', approved, { digest: `sha256:${'0'.repeat(64)}` });
  await expectDeployFailure(ctx, 'schema-update', {
    stage: 'deploy-schema-wrong-digest',
    message: /Deployment transaction failed during approved schema maintenance/u,
    varsFile: wrong,
  });
  await fileMissing(ctx, journalFile(ctx));
  assert.equal(await db(ctx, schemaBindingQuery), binding);
  assert.equal(await db(ctx, firstAbsent), 't');
  await assertHealthy(ctx, baseImage);

  const approvedFile = await schemaVars(ctx, 'approved', approved);
  await ctx.runDeploy('schema-update', { stage: 'deploy-schema-approved', varsFile: approvedFile });
  await fileMissing(ctx, journalFile(ctx));
  await assertHealthy(ctx, update);
  assert.equal(await db(ctx, firstAbsent), 'f');
  assert.equal(await db(ctx, schemaBindingQuery), `codexia-schema:${approved.target}`);
  assert.equal(await db(ctx, sentinelQuery), 'preserved');
  assert.equal((await jsonRootless(ctx, releaseFile(ctx))).image, update);
  await ctx.setState(
    'schema_change_update',
    'PASS',
    'rejected invalid approvals without changes and published only after native apply and backup',
  );

  await ctx.setState('schema_change_held_resume', 'IN_PROGRESS');
  const interruptedSchema = { baseKey: 'schema-update', table: 'lifecycle_schema_probe_c', historyTable: 'lifecycle_history_probe_c' };
  const interrupted = await candidate(ctx, 'schema-interrupted', update, interruptedSchema);
  const interruptedPlan = await plan(ctx, interrupted, update);
  assert.ok(interruptedPlan.steps >= 2);
  const interruptedFile = await schemaVars(ctx, 'interrupted', interruptedPlan);
  const secondAbsent = "SELECT to_regclass('codexia_job_history.lifecycle_history_probe_c') IS NULL";
  await expectDeployFailure(ctx, 'schema-interrupted', {
    stage: 'deploy-schema-real-sigkill',
    message: /Deployment transaction failed during approved schema maintenance/u,
    varsFile: interruptedFile,
  });
  assert.equal(await db(ctx, "SELECT to_regclass('public.lifecycle_schema_probe_c') IS NOT NULL"), 't');
  assert.equal(await db(ctx, secondAbsent), 't');
  assert.equal(await db(ctx, `${schemaBindingQuery} IS NULL`), 't');
  const intent = await jsonRootless(ctx, journalFile(ctx));
  assert.equal(intent.phase, 'pending');
  await assertHold(ctx);
  const residual = await plan(ctx, interrupted, update);
  assert.ok(residual.steps > 0);
  assert.equal(residual.from, intent.schemaChange.from);
  assert.notEqual(residual.digest, interruptedPlan.digest);
  const held = { from: intent.schemaChange.from, target: residual.target, prior: update, backupRunId: intent.backupRunId };
  const stale = await schemaVars(ctx, 'interrupted-stale', interruptedPlan, { held });
  await expectDeployFailure(ctx, 'schema-interrupted', { stage: 'deploy-schema-interrupted-stale', varsFile: stale });
  assert.equal(await gate(ctx), 'closed');
  await ctx.rootless('test', ['-e', journalFile(ctx)]);
  assert.equal(await db(ctx, secondAbsent), 't');

  const replacement = await candidate(ctx, 'schema-resumed', update, interruptedSchema);
  assert.notEqual(replacement, interrupted);
  const replacementPlan = await plan(ctx, replacement, update);
  assert.equal(replacementPlan.target, residual.target);
  const replacementFile = await schemaVars(ctx, 'interrupted-wrong-image', replacementPlan, { held });
  await expectDeployFailure(ctx, 'schema-resumed', {
    stage: 'deploy-schema-interrupted-wrong-image',
    message: /Deployment transaction failed during held schema change admission/u,
    varsFile: replacementFile,
  });
  assert.equal((await jsonRootless(ctx, journalFile(ctx))).schemaChange.image, interrupted);
  assert.equal(await gate(ctx), 'closed');
  const journalTmp = `${journalFile(ctx)}.tmp`;
  const releaseTmp = `${releaseFile(ctx)}.tmp`;
  await ctx.rootless('touch', [journalTmp, releaseTmp]);
  const resume = await schemaVars(ctx, 'interrupted-resume', residual, { held });
  await ctx.runDeploy('schema-interrupted', { stage: 'deploy-schema-interrupted-resumed', varsFile: resume });
  for (const path of [journalFile(ctx), journalTmp, releaseTmp]) await fileMissing(ctx, path);
  await assertHealthy(ctx, interrupted);
  assert.equal(
    await db(
      ctx,
      "SELECT to_regclass('public.lifecycle_schema_probe_c') IS NOT NULL AND to_regclass('codexia_job_history.lifecycle_history_probe_c') IS NOT NULL",
    ),
    't',
  );
  assert.equal(await db(ctx, schemaBindingQuery), `codexia-schema:${residual.target}`);
  assert.equal(await db(ctx, sentinelQuery), 'preserved');
  await ctx.setState('schema_change_held_resume', 'PASS', 'real SIGKILL, stale and different-image rejection, exact approved resume');

  await ctx.setState('schema_change_failure_hold', 'IN_PROGRESS');
  const failedImage = await candidate(ctx, 'schema-failed', interrupted, {
    baseKey: 'schema-interrupted',
    table: 'lifecycle_schema_probe_b',
    historyTable: 'lifecycle_history_probe_b',
    failed: true,
  });
  const failedPlan = await plan(ctx, failedImage, interrupted);
  assert.ok(failedPlan.steps > 0);
  const failedFile = await schemaVars(ctx, 'failed', failedPlan);
  await expectDeployFailure(ctx, 'schema-failed', {
    stage: 'deploy-schema-failed-candidate',
    message: /Deployment transaction failed during candidate API (startup|readiness)/u,
    varsFile: failedFile,
  });
  const failedIntent = await jsonRootless(ctx, journalFile(ctx));
  assert.equal(failedIntent.phase, 'pending');
  assert.equal(failedIntent.schemaChange.planDigest, failedPlan.digest);
  await assertHold(ctx);
  assert.equal(await db(ctx, "SELECT to_regclass('public.lifecycle_schema_probe_b') IS NOT NULL"), 't');
  assert.equal(await db(ctx, schemaBindingQuery), `codexia-schema:${failedPlan.target}`);
  await expectDeployFailure(ctx, 'schema-interrupted', { stage: 'deploy-schema-hold-recover' });
  await assertHold(ctx);
  await ctx.setState('schema_change_failure_hold', 'PASS', 'closed publication and held changed database without restarting prior writer');
}

export async function runApplicationLifecycle(ctx) {
  const s3Start = ctx.now();
  ctx.state.s3Prepared = join(ctx.tmp, 's3-prepared');
  const s3Log = join(ctx.tmp, 's3-prepare.log');
  const preparation = ctx.start('bash', [join(ctx.repoRoot, 'deploy/backup/s3-fixture.sh'), '--prepare-transfer', ctx.state.s3Prepared], {
    timeoutMs: 180_000,
    stdoutFile: s3Log,
    stderrFile: s3Log,
  });
  // Preserve ownership of the background child if any earlier assertion fails.
  const prepared = Promise.resolve(preparation.wait()).then(
    result => ({ result }),
    error => ({ error }),
  );
  let evidence = await readJSON(ctx.evidencePath);
  if (evidence.transition.kind === 'test-only-digest') {
    await candidate(ctx, 'app-update', evidence.candidates.head.image);
    evidence = await readJSON(ctx.evidencePath);
  }
  const { from, to } = evidence.transition;
  assert.ok((from === 'prior' && to === 'head') || (from === 'head' && to === 'app-update'));
  const priorImage = evidence.candidates[from].image;
  const updateImage = evidence.candidates[to].image;
  assert.notEqual(priorImage, updateImage);
  const home = ctx.fixtureHome;
  const quadlet = join(home, '.config/containers/systemd/codexia-api.container');
  const activation = join(home, '.config/containers/systemd/default.target.wants/codexia-api.service');
  const artifacts = async () =>
    (
      await output(
        ctx.rootless('find', [
          join(home, '.local/state/codexia-backup-mount'),
          '-mindepth',
          '1',
          '-maxdepth',
          '1',
          '-type',
          'd',
          '-name',
          'codexia-*',
          '-print',
        ]),
      )
    )
      .split('\n')
      .filter(Boolean);
  const checksums = () => output(ctx.rootless('sha256sum', [releaseFile(ctx), quadlet]));

  await ctx.setState('first_activation', 'IN_PROGRESS');
  await ctx.runDeploy(from, { approved: true });
  await ctx.observeRuntime('first-activation', from);
  assert.equal((await artifacts()).length, 0);
  await fileMissing(ctx, join(home, '.config/codexia-backup/executor.env'));
  assert.equal(await output(ctx.systemctl(['show', executorService, '--property=ActiveState', '--value'])), 'inactive');
  assert.equal(await output(ctx.systemctl(['show', executorService, '--property=UnitFileState', '--value'])), 'disabled');
  await ctx.setState(
    'first_activation',
    'PASS',
    'fresh schema and API readiness verified without backup inputs, artifacts or prior writer',
  );

  const readActivation = () => output(ctx.rootless('readlink', ['--', activation]));
  assert.equal(await readActivation(), '../codexia-api.service');
  const writer = await inspectApi(ctx, '{{.Id}} {{.State.StartedAt}}');
  const release = await checksums();
  const unchanged = async () => {
    assert.equal(await readActivation(), '../codexia-api.service');
    assert.equal(await inspectApi(ctx, '{{.Id}} {{.State.StartedAt}}'), writer);
    assert.equal(await checksums(), release);
  };
  const priorVars = join(ctx.tmp, 'approved-prior.yml');
  await writeFile(priorVars, JSON.stringify({ codexia_expected_prior_image: updateImage }));
  await expectDeployFailure(ctx, from, {
    stage: 'deploy-stale-prior',
    message: /The running API is not the release that the approved deployment plan observed\./u,
    varsFile: priorVars,
  });
  await unchanged();
  await fileMissing(ctx, journalFile(ctx));
  assert.equal(await gate(ctx), 'open');
  await writeFile(priorVars, JSON.stringify({ codexia_expected_prior_image: priorImage }));
  await ctx.rootless('rm', ['--', activation]);
  const noReadiness = join(stateDir(ctx), 'no-readiness');
  await ctx.rootless('mkdir', ['-p', noReadiness]);
  await install(ctx, 'fault-curl', '#!/bin/sh\nexit 7\n', join(noReadiness, 'curl'), '0755');
  await expectDeployFailure(ctx, from, {
    stage: 'deploy-no-readiness',
    message: /Deployment transaction failed during stale admission/u,
    varsFile: priorVars,
    faultPath: noReadiness,
  });
  await fileMissing(ctx, activation);
  assert.equal(await inspectApi(ctx, '{{.Id}} {{.State.StartedAt}}'), writer);
  assert.equal(await checksums(), release);
  assert.equal(await gate(ctx), 'open');
  await ctx.runDeploy(from, { stage: 'deploy-repair-link', varsFile: priorVars });
  await unchanged();
  await ctx.runDeploy(from, { stage: 'deploy-same-digest', varsFile: priorVars });
  await unchanged();
  const timings = await readFile(join(ctx.logsDir, 'deploy-transaction-timings-bounded.log'), 'utf8');
  for (const stage of ['deploy-repair-link', 'deploy-same-digest']) {
    for (const phase of ['lock_acquire', 'locked_admission', 'reapply']) {
      assert.ok(timings.includes(`stage=${stage} phase=${phase} duration_ms=`));
    }
  }
  await ctx.observeRuntime('same-digest-reapply', from);
  await ctx.setState('same_digest_reapply', 'PASS', 'same immutable digest remained healthy with stable Quadlet and release record');

  await seedDatabaseSentinel(ctx);
  const admissionFailure = /Deployment transaction failed during off-VM backup admission/u;
  await expectDeployFailure(ctx, to, { stage: 'deploy-executor-missing', message: admissionFailure });
  await ctx.observeRuntime('missing-executor', from);
  await ctx.verifyPrivateBackupSocket();
  await ctx.observeRuntime('private-backup-socket-restart', from);
  if (ctx.env.CODEXIA_BENCHMARK_BACKUP_RUNTIME === 'true') {
    const start = ctx.now();
    const helper = await output(ctx.rootless('mktemp', [join(home, '.local/state/backup-extractor.XXXXXXXX')]));
    try {
      await ctx.rootless('tee', [helper], { input: await readFile(join(ctx.repoRoot, 'deploy/ansible/backup-extract-runtime.sh')) });
      const result = await ctx.rootless('python3', ['-', helper], {
        input: await readFile(join(ctx.repoRoot, 'deploy/ansible/benchmark-backup-extraction.py')),
      });
      const log = join(ctx.tmp, 'backup-extraction.log');
      await writeFile(log, result.stdout);
      await ctx.redactLog(log, join(ctx.logsDir, 'backup-extraction-bounded.log'));
    } finally {
      await ctx.rootless('rm', ['--', helper]);
    }
    ctx.state.extractionBenchmarkMs = ctx.now() - start;
    await ctx.phase('backup_extraction_comparison', start);
  }
  await expectDeployFailure(ctx, to, { stage: 'deploy-console-unconfigured', message: admissionFailure });
  await ctx.observeRuntime('console-unconfigured', from);
  await fileMissing(ctx, journalFile(ctx));
  assert.equal((await artifacts()).length, 0);
  await ctx.activateBackupDestination();
  await ctx.runDeploy(to);
  await ctx.observeRuntime('compatible-update', to);
  assert.equal(
    await output(ctx.rootless('readlink', ['-e', join(home, '.local/share/codexia-backup/current')])),
    join(home, '.local/share/codexia-backup/releases', updateImage.split(':').at(-1)),
  );
  await ctx.systemctl(['is-active', '--quiet', executorService]);
  await ctx.setState('compatible_update', 'PASS', `${from} to ${to} activated the verified digest as the sole healthy API writer`);

  const backups = await artifacts();
  assert.equal(backups.length, 1);
  const [archive] = backups;
  const admitted = (await jsonRootless(ctx, releaseFile(ctx))).backupRunId;
  assert.match(admitted, /^[A-Za-z0-9_-]+$/u);
  assert.equal(
    await db(
      ctx,
      `SELECT state || ':' || (evidence->>'offVmMethod') || ':' || (evidence->>'s3Status')
      FROM codexia_backup.runs WHERE id = '${admitted}' AND revision = 1 AND kind = 'deploy'`,
    ),
    'FAILED:independent_mount:failed',
  );
  const validation = await output(ctx.rootless(join(home, '.local/bin/codexia-backup'), ['validate-artifact', archive]));
  const checksum = (await output(ctx.rootless('sha256sum', [join(archive, 'SHA256SUMS')]))).split(/\s/u)[0];
  await ctx.updateReport(report => {
    report.backupEvidence = {
      filesystem: 'sshfs',
      remoteAlias: 'codexia-backup-fixture',
      artifactPath: archive,
      validatedBy: 'deploy/backup/backup.sh validate-artifact',
      validation: validation.slice(0, 300),
      sha256SumsFile: checksum,
      physicalIndependence: 'NOT_PROVEN_BY_CI_FIXTURE',
    };
  });
  await ctx.setState(
    'backup_remote_filesystem',
    'PASS',
    'canonical deploy transaction created and validated encrypted backup on isolated SSHFS server',
  );
  await ctx.setState('backup_host_lifecycle', 'IN_PROGRESS');
  await ctx.verifyBackupHost(to, from);
  await ctx.setState('backup_host_lifecycle', 'PASS', 'host lock, interrupted backup recovery and required off-VM failure verified');

  const waitStart = ctx.now();
  const { result, error } = await prepared;
  if (error || result.code !== 0 || result.signal || result.error) {
    await ctx.redactLog(s3Log, join(ctx.logsDir, 's3-prepare-bounded.log')).catch(() => {});
    if (error) throw error;
    ctx.must(result, 'S3 fixture preparation');
  }
  await ctx.phase('s3_prepare_elapsed', s3Start);
  await ctx.phase('s3_prepare_join_wait', waitStart);
  await ctx.setState('s3_restore_lifecycle', 'IN_PROGRESS');
  await ctx.verifyS3Restore(from, archive);
  await ctx.setState('s3_restore_lifecycle', 'PASS', 'deployment-generated ciphertext transferred and isolated database/API restored');

  await candidate(ctx, 'failed', updateImage, { failed: true });
  const releaseChecksum = () => output(ctx.rootless('sha256sum', [releaseFile(ctx)]));
  const beforeFailure = await releaseChecksum();
  await expectDeployFailure(ctx, 'failed', {
    stage: 'deploy-failed-candidate',
    message: /Deployment transaction failed during candidate API (startup|readiness)/u,
  });
  await fileMissing(ctx, journalFile(ctx));
  await ctx.observeRuntime('failed-candidate-rollback', to);
  assert.equal(await releaseChecksum(), beforeFailure);
  await ctx.setState('failed_candidate_rollback', 'PASS', 'candidate start failure restored the previous digest and release record');

  const faultDir = join(stateDir(ctx), 'fault-bin');
  await ctx.rootless('mkdir', ['-p', faultDir]);
  await install(ctx, 'fault-systemctl', interruptController, join(faultDir, 'systemctl'), '0755');
  await expectDeployFailure(ctx, from, { stage: 'deploy-interrupted-controller', faultPath: faultDir });
  assert.equal((await jsonRootless(ctx, journalFile(ctx))).phase, 'pending');
  await ctx.runDeploy(to);
  await ctx.observeRuntime('interrupted-recovery', to);
  await fileMissing(ctx, journalFile(ctx));
  await ctx.setState(
    'durable_interruption_recovery',
    'PASS',
    'the next canonical invocation recovered and cleared the durable pending transaction',
  );
  await ctx.setState(
    'database_volume_writer_quadlet_release_continuity',
    'PASS',
    'database sentinel, volume IDs, sole writer, Quadlet and release record were observed after transitions',
  );
  await runSchemaLifecycle(ctx, to, updateImage);
}
