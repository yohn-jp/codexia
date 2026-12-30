import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readAuthSchemaQuery } from '../local/environment.mjs';

const apiService = 'codexia-api.service';
const executorService = 'codexia-backup-executor.service';
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const schemaBindingQuery = "SELECT obj_description('public'::regnamespace, 'pg_namespace')";
const sentinelQuery = 'SELECT value FROM codexia_lifecycle.sentinel WHERE id = 1';

// A manuscript in the managed schema, written by the installed release, that the upgrade must keep.
const [projectId, documentId, revisionId] = [1, 2, 3].map(index => `00000000-0000-4000-8000-00000000000${index}`);
const manuscriptSeed = `BEGIN;
INSERT INTO project (id, title) VALUES ('${projectId}', 'lifecycle');
INSERT INTO document (project_id, id, kind, title, order_key) VALUES ('${projectId}', '${documentId}', 'scene', 'kept', 'a');
INSERT INTO document_revision (project_id, document_id, id, markdown, sha256, author_id)
  VALUES ('${projectId}', '${documentId}', '${revisionId}', 'kept text', repeat('0', 64), 'codexia-fixture-owner');
UPDATE document SET head_revision_id = '${revisionId}' WHERE id = '${documentId}';
COMMIT;`;
const keptDataQuery = `SELECT jsonb_build_object(
  'projects', (SELECT jsonb_agg(jsonb_build_array(id, title) ORDER BY id) FROM project),
  'documents', (SELECT jsonb_agg(jsonb_build_array(id, title, head_revision_id) ORDER BY id) FROM document),
  'revisions', (SELECT jsonb_agg(jsonb_build_array(id, markdown, sha256, author_id) ORDER BY id) FROM document_revision),
  'users', (SELECT jsonb_agg(jsonb_build_array(id, email) ORDER BY id) FROM codexia_auth."user"),
  'passkeys', (SELECT jsonb_agg(jsonb_build_array(id, "userId", "credentialID", "publicKey") ORDER BY id) FROM codexia_auth.passkey),
  'clients', (SELECT jsonb_agg("clientId" ORDER BY "clientId") FROM codexia_auth."oauthClient"),
  'accounts', COALESCE((SELECT jsonb_agg(jsonb_build_array("providerId", "accountId", "userId") ORDER BY "accountId") FROM codexia_auth.account), '[]'::jsonb))`;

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

const schemaMutation = await readFile(new URL('./fixture-schema-mutation.mjs', import.meta.url), 'utf8');
const interruptController =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: interpolation belongs to the guest Bash fault wrapper.
  '#!/bin/bash\n/usr/bin/systemctl "$@"\nstatus=$?\nif [[ "${1:-}" == --user && "${2:-}" == stop && -f /home/codexia/.local/state/codexia-deploy/deploy-transaction.json ]] && \\\n   grep -q \'"phase":"pending"\' /home/codexia/.local/state/codexia-deploy/deploy-transaction.json; then\n  kill -KILL "$PPID"\nfi\nexit "$status"\n';

// Kills the lifecycle after the approved steps committed, before any failure handler can run.
const killAfterCommit =
  '#!/bin/bash\nif [[ "$*" == *verify-auth-clients.js* ]] && grep -q \'"phase":"pending"\' /home/codexia/.local/state/codexia-deploy/deploy-transaction.json 2>/dev/null; then\n  controller=$(ps -o ppid= -p "$PPID" | tr -d " ")\n  [[ "$controller" =~ ^[0-9]+$ && "$(tr "\\0" " " </proc/$controller/cmdline)" == *lifecycle.mjs* ]] && kill -KILL "$controller"\n  exit 1\nfi\nexec /usr/bin/podman "$@"\n';
// Kills the lifecycle as soon as a held step's candidate has started.
const killAfterStart =
  '#!/bin/bash\n/usr/bin/systemctl "$@"\nstatus=$?\nif [[ "$*" == "--user start codexia-api.service" ]] && grep -q \'"frontendPending":true\' /home/codexia/.local/state/codexia-deploy/deploy-transaction.json 2>/dev/null; then\n  kill -KILL "$PPID"\nfi\nexit "$status"\n';

// Kills the lifecycle between the durable commit of its journal and the journal's removal, where no command runs.
const killAtCommit = `#!/bin/bash
export PATH="\${PATH#*:}"
exec node --require "\${BASH_SOURCE[0]%/*}/fault.cjs" "$@"
`;
const killAtCommitPreload = `const fs = require('node:fs');
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (String(to).endsWith('/deploy-transaction.json') && JSON.parse(fs.readFileSync(to)).phase === 'committed')
    process.kill(process.pid, 'SIGKILL');
};
`;

async function faultBin(ctx, label, program, script) {
  const directory = join(stateDir(ctx), `fault-bin-${label}`);
  await ctx.rootless('mkdir', ['-p', directory]);
  await install(ctx, `fault-${label}`, script, join(directory, program), '0755');
  return directory;
}

async function candidate(ctx, key, base, { baseKey, table, historyTable, failed = false, nextEpoch = false } = {}) {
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
    recipe += `USER root\nCOPY mutate.mjs /app/schema-mutate.mjs\nRUN CODEXIA_FIXTURE_INTERRUPT_CERTIFICATION=${key === 'schema-interrupted' ? '1' : '0'} node /app/schema-mutate.mjs ${table}${historyTable ? ` ${historyTable}` : ''} && rm /app/schema-mutate.mjs\nUSER node\n`;
  }
  if (key === 'app-update') recipe += 'LABEL org.codexia.lifecycle-scenario="app-update"\n';
  if (failed) recipe += 'ENTRYPOINT ["/bin/false"]\n';
  if (nextEpoch) {
    const delta = key === 'epoch-upgrade' ? 2 : 1;
    const edit = `const fs=require("fs"),f="/app/update-identity.json",i=JSON.parse(fs.readFileSync(f));i.apiEpoch+=${delta};fs.writeFileSync(f,JSON.stringify(i))`;
    recipe += `USER root\nRUN node -e '${edit}'\nUSER node\n`;
  }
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
    : key === 'epoch-upgrade'
      ? ['record-incompatible', image, key, baseKey]
      : key === 'failed' || key === 'incompatible'
        ? [`record-${key}`, image]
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

async function expectDeployFailure(ctx, key, { stage, message, varsFile, faultPath, sourceDirectory }) {
  const result = await ctx.runDeploy(key, { stage, varsFile, faultPath, allowFailure: true, sourceDirectory });
  assert.ok(
    !result.error && ((Number.isInteger(result.code) && result.code > 0) || result.signal),
    `Deployment did not produce an expected failure: ${stage}`,
  );
  if (message) assert.ok(message.test(`${result.stdout}\n${result.stderr}`), `Unexpected failure at ${stage}`);
}

async function plan(ctx, candidateImage, priorImage, held) {
  const prior = await jsonRootless(ctx, releaseFile(ctx));
  assert.equal(prior.image, priorImage);
  const lock = join(stateDir(ctx), 'host.lock');
  const result = await ctx.rootless(
    'bash',
    [
      '-c',
      // The background executor also observes recovery under host.lock. Share the acquired FD with the planner.
      'exec 9<>"$1"; flock --exclusive --timeout 3 9 || exit 75; shift; exec bash "$@"',
      'schema-plan',
      lock,
      join(ctx.repoRoot, 'deploy/ansible/provision-auth-database.sh'),
      'plan-maintenance',
      lock,
      candidateImage,
      prior.identity.migrationFingerprint,
      String(prior.identity.apiEpoch),
      ...(held ? [held.fingerprint, held.stepsDigest, String(held.apiEpoch ?? prior.identity.apiEpoch)] : []),
    ],
    { allowFailure: true },
  );
  if (result.code !== 0) {
    // Planning runs outside Ansible, so its cause is kept with the other bounded logs.
    const log = join(ctx.tmp, 'schema-plan.log');
    await writeFile(log, `${result.stdout}\n${result.stderr}`);
    await ctx.redactLog(log, join(ctx.logsDir, 'schema-plan-bounded.log'));
  }
  ctx.must(result, 'Schema maintenance planning');
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

async function schemaVars(ctx, label, plan, { digest = plan.digest, held, omitBackup = false } = {}) {
  const file = join(ctx.tmp, `schema-vars-${label}.yml`);
  const expected = {
    planDigest: digest,
    from: plan.from,
    target: plan.target,
    steps: plan.steps,
    destructive: plan.destructive,
    receiptRequired: plan.receiptRequired,
    stepsDigest: plan.stepsDigest,
  };
  const authDefinitions = await db(ctx, `BEGIN READ ONLY; SET LOCAL search_path TO codexia_auth; ${await readAuthSchemaQuery()}; COMMIT;`);
  const authCatalog = `sha256:${createHash('sha256')
    .update(JSON.stringify(authDefinitions.split('\n')))
    .digest('hex')}`;
  const base = `codexia_database_schema_change_approved: ${plan.steps > 0}\ncodexia_expected_schema_change: ${JSON.stringify(expected)}\ncodexia_expected_auth_catalog_sha256: ${authCatalog}\n`;
  await writeFile(
    file,
    base +
      (omitBackup ? 'codexia_backup_omission_approved: true\n' : '') +
      (held ? `codexia_expected_held_schema_change: ${JSON.stringify(held)}\n` : ''),
  );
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

/** The same application two API epochs ahead: held after its proof, published once the Frontend epoch matches. */
async function runEpochUpgrade(ctx, baseKey, baseImage) {
  await ctx.setState('api_epoch_upgrade', 'IN_PROGRESS');
  const image = await candidate(ctx, 'epoch-upgrade', baseImage, { baseKey, nextEpoch: true });
  const installed = (await jsonRootless(ctx, releaseFile(ctx))).identity.apiEpoch;
  await expectDeployFailure(ctx, 'epoch-upgrade', {
    stage: 'deploy-epoch-unapproved',
    message: /API epoch or persistence format changed/u,
  });
  await fileMissing(ctx, journalFile(ctx));
  await assertHealthy(ctx, baseImage);

  const approved = 'codexia_api_epoch_upgrade_approved: true\n';
  const oldScreen = join(ctx.tmp, 'epoch-vars-old-screen.yml');
  await writeFile(oldScreen, `${approved}codexia_deployed_ui_epoch: ${installed}\n`);
  await ctx.runDeploy('epoch-upgrade', { stage: 'deploy-epoch-held', varsFile: oldScreen });
  await assertHold(ctx);
  const intent = await jsonRootless(ctx, journalFile(ctx));
  assert.equal(intent.apiEpochUpgrade.frontendPending, true);
  assert.equal((await jsonRootless(ctx, releaseFile(ctx))).image, baseImage);
  // Neither a manual start nor a reboot brings the old release back while it is held.
  await ctx.systemctl(['start', apiService], { allowFailure: true });
  await assertHold(ctx);
  // Recovery alone never restarts either release while the Frontend switch is pending.
  await expectDeployFailure(ctx, baseKey, { stage: 'deploy-epoch-old-release' });
  await assertHold(ctx);

  // The Frontend now serves the candidate epoch; the approved resumption opens publication.
  const resume = join(ctx.tmp, 'epoch-vars-resume.yml');
  const held = { prior: baseImage, backupRunId: intent.backupRunId };
  await writeFile(resume, `${approved}codexia_expected_held_schema_change: ${JSON.stringify(held)}\n`);
  await expectDeployFailure(ctx, 'epoch-upgrade', {
    stage: 'deploy-epoch-resume-killed',
    varsFile: resume,
    faultPath: await faultBin(ctx, 'start', 'systemctl', killAfterStart),
  });
  assert.equal(await gate(ctx), 'closed');
  assert.equal((await jsonRootless(ctx, journalFile(ctx))).apiEpochUpgrade.frontendPending, true);
  // The next playbook invocation recovers the running candidate into the hold and finishes forward, and is cut off
  // once more after its commit.
  const commitFault = await faultBin(ctx, 'committed', 'node', killAtCommit);
  await install(ctx, 'fault-preload', killAtCommitPreload, join(commitFault, 'fault.cjs'));
  await expectDeployFailure(ctx, 'epoch-upgrade', { stage: 'deploy-epoch-commit-killed', varsFile: resume, faultPath: commitFault });
  assert.equal((await jsonRootless(ctx, journalFile(ctx))).phase, 'committed');
  // The committed release serves; the next invocation only verifies it and clears the journal.
  await ctx.runDeploy('epoch-upgrade', { stage: 'deploy-epoch-resumed' });
  await fileMissing(ctx, journalFile(ctx));
  await assertHealthy(ctx, image);
  assert.equal((await jsonRootless(ctx, releaseFile(ctx))).identity.apiEpoch, installed + 2);
  assert.equal(await db(ctx, sentinelQuery), 'preserved');
  await ctx.setState('api_epoch_upgrade', 'PASS', 'approved step held closed until the Frontend epoch matched, then published forward');
  return image;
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
    varsFile: wrong,
  });
  await fileMissing(ctx, journalFile(ctx));
  assert.equal(await db(ctx, schemaBindingQuery), binding);
  assert.equal(await db(ctx, firstAbsent), 't');
  await assertHealthy(ctx, baseImage);

  const approvedFile = await schemaVars(ctx, 'approved', approved);
  const committedFault = await faultBin(ctx, 'commit', 'podman', killAfterCommit);
  await expectDeployFailure(ctx, 'schema-update', {
    stage: 'deploy-schema-killed-after-commit',
    varsFile: approvedFile,
    faultPath: committedFault,
  });
  assert.equal(await db(ctx, firstAbsent), 'f');
  await assertHold(ctx);
  // The installed unit is still the prior one; neither a start nor a reboot may run it on the changed database.
  await ctx.systemctl(['start', apiService], { allowFailure: true });
  await assertHold(ctx);
  const killed = await jsonRootless(ctx, journalFile(ctx));
  const committed = await plan(ctx, update, baseImage, {
    fingerprint: killed.schemaChange.target,
    stepsDigest: killed.schemaChange.stepsDigest,
  });
  assert.equal(committed.from, approved.from);
  assert.equal(committed.steps, 0);
  const committedHeld = { from: approved.from, target: approved.target, prior: baseImage, backupRunId: killed.backupRunId };
  const committedResume = await schemaVars(ctx, 'committed-resume', committed, { held: committedHeld });
  await ctx.runDeploy('schema-update', { stage: 'deploy-schema-approved', varsFile: committedResume });
  await fileMissing(ctx, journalFile(ctx));
  await assertHealthy(ctx, update);
  assert.equal(await db(ctx, firstAbsent), 'f');
  assert.match(
    await db(ctx, schemaBindingQuery),
    new RegExp(`^codexia-schema:${approved.target};full:sha256:[a-f0-9]{64};[a-z0-9,-]*$`, 'u'),
  );
  assert.equal(await db(ctx, sentinelQuery), 'preserved');
  assert.equal((await jsonRootless(ctx, releaseFile(ctx))).image, update);
  await ctx.setState(
    'schema_change_update',
    'PASS',
    'rejected invalid approvals without changes and published only after the approved migration and backup',
  );

  await ctx.setState('schema_change_held_resume', 'IN_PROGRESS');
  const interruptedSchema = { baseKey: 'schema-update', table: 'lifecycle_schema_probe_c', historyTable: 'lifecycle_history_probe_c' };
  const interrupted = await candidate(ctx, 'schema-interrupted', update, interruptedSchema);
  const interruptedPlan = await plan(ctx, interrupted, update);
  assert.equal(interruptedPlan.steps, 2);
  // The interrupted certification consumes the first value.
  await db(ctx, 'CREATE SEQUENCE codexia_lifecycle.certification_fault');
  const interruptedFile = await schemaVars(ctx, 'interrupted', interruptedPlan, { omitBackup: true });
  const revision = await db(ctx, 'SELECT active_revision FROM codexia_backup.state WHERE singleton');
  assert.match(revision, /^[1-9][0-9]*$/u);
  // Fixture-only observation setup: no active destination, not a failed backup.
  await db(ctx, 'UPDATE codexia_backup.state SET active_revision = NULL WHERE singleton');
  await expectDeployFailure(ctx, 'schema-interrupted', {
    stage: 'deploy-schema-interrupted-certification',
    message: /Deployment transaction failed during approved schema maintenance/u,
    varsFile: interruptedFile,
  });
  assert.equal(await db(ctx, "SELECT to_regclass('public.lifecycle_schema_probe_c') IS NOT NULL"), 't');
  const bothCommitted =
    "SELECT to_regclass('public.lifecycle_schema_probe_c') IS NOT NULL AND to_regclass('codexia_job_history.lifecycle_history_probe_c') IS NOT NULL";
  assert.equal(await db(ctx, bothCommitted), 't');
  const migratingMark = await db(ctx, schemaBindingQuery);
  assert.match(
    migratingMark,
    new RegExp(`^codexia-schema-migrating:${interruptedPlan.stepsDigest};full:sha256:[a-f0-9]{64};[a-z0-9,-]*$`, 'u'),
  );
  const intent = await jsonRootless(ctx, journalFile(ctx));
  assert.equal(intent.phase, 'pending');
  await assertHold(ctx);
  assert.equal(intent.schemaChange.stepsDigest, interruptedPlan.stepsDigest);
  assert.equal(intent.backupOmitted, true);
  assert.equal(intent.backupRunId, undefined);
  const held = {
    from: intent.schemaChange.from,
    target: intent.schemaChange.target,
    prior: update,
    backupOmitted: true,
  };
  const { target: fingerprint, stepsDigest, image: heldImage } = intent.schemaChange;
  const interruptedRecord = { fingerprint, stepsDigest, image: heldImage };
  // The committed steps stay; the same release has nothing left but certification.
  const residual = await plan(ctx, interrupted, update, interruptedRecord);
  assert.equal(residual.from, intent.schemaChange.from);
  assert.equal(residual.steps, 0);
  const stale = await schemaVars(ctx, 'interrupted-stale', residual, { digest: `sha256:${'0'.repeat(64)}`, held, omitBackup: true });
  await expectDeployFailure(ctx, 'schema-interrupted', { stage: 'deploy-schema-interrupted-stale', varsFile: stale });
  assert.equal(await gate(ctx), 'closed');
  assert.equal((await jsonRootless(ctx, journalFile(ctx))).schemaChange.image, interrupted);
  assert.equal(await db(ctx, schemaBindingQuery), migratingMark);

  // A corrected release appends its own step to the committed ones and moves forward from there.
  const replacement = await candidate(ctx, 'schema-resumed', interrupted, {
    baseKey: 'schema-interrupted',
    table: 'lifecycle_schema_probe_d',
  });
  const replacementPlan = await plan(ctx, replacement, update, interruptedRecord);
  assert.equal(replacementPlan.from, intent.schemaChange.from);
  assert.equal(replacementPlan.steps, 1);
  const journalTmp = `${journalFile(ctx)}.tmp`;
  const releaseTmp = `${releaseFile(ctx)}.tmp`;
  await ctx.rootless('touch', [journalTmp, releaseTmp]);
  const unapproved = await schemaVars(ctx, 'interrupted-resume-without-approval', replacementPlan, { held });
  await expectDeployFailure(ctx, 'schema-resumed', { stage: 'deploy-schema-omission-not-reapproved', varsFile: unapproved });
  await assertHold(ctx);
  const resume = await schemaVars(ctx, 'interrupted-resume', replacementPlan, { held, omitBackup: true });
  await ctx.runDeploy('schema-resumed', { stage: 'deploy-schema-interrupted-resumed', varsFile: resume });
  for (const path of [journalFile(ctx), journalTmp, releaseTmp]) await fileMissing(ctx, path);
  await assertHealthy(ctx, replacement);
  assert.equal(await db(ctx, bothCommitted), 't');
  assert.equal(await db(ctx, "SELECT to_regclass('public.lifecycle_schema_probe_d') IS NOT NULL"), 't');
  assert.match(
    await db(ctx, schemaBindingQuery),
    new RegExp(`^codexia-schema:${replacementPlan.target};full:sha256:[a-f0-9]{64};[a-z0-9,-]*$`, 'u'),
  );
  assert.equal(await db(ctx, sentinelQuery), 'preserved');
  const omittedRelease = await jsonRootless(ctx, releaseFile(ctx));
  assert.equal(omittedRelease.backupOmitted, true);
  assert.equal(omittedRelease.backupRunId, undefined);
  await db(ctx, `UPDATE codexia_backup.state SET active_revision = ${revision} WHERE singleton`);
  await ctx.setState(
    'schema_change_held_resume',
    'PASS',
    'explicit backup omission, interrupted certification and reapproved forward resume',
  );

  const upgraded = await runEpochUpgrade(ctx, 'schema-resumed', replacement);

  await ctx.setState('schema_change_failure_hold', 'IN_PROGRESS');
  const failedImage = await candidate(ctx, 'schema-failed', upgraded, {
    baseKey: 'epoch-upgrade',
    table: 'lifecycle_schema_probe_b',
    historyTable: 'lifecycle_history_probe_b',
    failed: true,
  });
  const failedPlan = await plan(ctx, failedImage, upgraded);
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
  assert.match(
    await db(ctx, schemaBindingQuery),
    new RegExp(`^codexia-schema:${failedPlan.target};full:sha256:[a-f0-9]{64};[a-z0-9,-]*$`, 'u'),
  );
  await expectDeployFailure(ctx, 'schema-resumed', { stage: 'deploy-schema-hold-recover' });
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

  let sourceDirectory;
  if (from === 'prior') {
    // The already-certified historic image establishes the pre-existing deployment with its own source,
    // not with the new candidate's initialization and receipt contract. No historic helper is used for the update.
    const source = evidence.candidates.prior.identity.sourceSha;
    assert.match(source, /^[a-f0-9]{40}$/u);
    // Mitogen runs as the disposable service user; source is public, fixture secrets are not.
    sourceDirectory = ctx.state.priorSourceDirectory = await mkdtemp(join(ctx.repoRoot, '.codexia-prior-source.'));
    const archive = join(ctx.tmp, 'prior-source.tar');
    await ctx.run('git', ['archive', '--format=tar', '--output', archive, source]);
    await ctx.run('tar', ['-xf', archive, '-C', sourceDirectory]);
    await ctx.run('chmod', ['-R', 'a+rX,go-w', sourceDirectory]);
    // Auth setup ran before the application scenario. Establish the prior release's helper along with its clean API slot.
    await install(
      ctx,
      'prior-auth-helper',
      await readFile(join(sourceDirectory, 'deploy/ansible/provision-auth-database.sh')),
      join(home, '.local/bin/codexia-auth-runtime-bootstrap'),
      '0700',
    );
  }
  await ctx.setState('first_activation', 'IN_PROGRESS');
  await ctx.runDeploy(from, { approved: true, sourceDirectory });
  if (from === 'head')
    assert.match(await db(ctx, schemaBindingQuery), /^codexia-schema:sha256:[a-f0-9]{64};full:sha256:[a-f0-9]{64};[a-z0-9,-]*$/u);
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
  if (evidence.transition.kind === 'published-incompatible') {
    const installed = await inspectApi(ctx, '{{.Id}} {{.State.StartedAt}}');
    await expectDeployFailure(ctx, to, {
      stage: 'deploy-incompatible-published',
      message: /API epoch or persistence format changed/u,
    });
    await fileMissing(ctx, journalFile(ctx));
    assert.equal(await inspectApi(ctx, '{{.Id}} {{.State.StartedAt}}'), installed);
    await ctx.setState('published_pair', 'PASS', 'incompatible published baseline refused before any change (R0); not an upgrade proof');
    return;
  }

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
    sourceDirectory,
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
    sourceDirectory,
    message: /Deployment transaction failed during stale admission/u,
    varsFile: priorVars,
    faultPath: noReadiness,
  });
  await fileMissing(ctx, activation);
  assert.equal(await inspectApi(ctx, '{{.Id}} {{.State.StartedAt}}'), writer);
  assert.equal(await checksums(), release);
  assert.equal(await gate(ctx), 'open');
  await ctx.runDeploy(from, { stage: 'deploy-repair-link', varsFile: priorVars, sourceDirectory });
  await unchanged();
  await ctx.runDeploy(from, { stage: 'deploy-same-digest', varsFile: priorVars, sourceDirectory });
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
  await db(ctx, manuscriptSeed);
  const keptData = await db(ctx, keptDataQuery);
  // A Passkey-enrolled owner does not need any linked OIDC account.
  const { accounts, ...requiredData } = JSON.parse(keptData);
  assert.ok(
    Array.isArray(accounts) && Object.values(requiredData).every(rows => rows?.length > 0),
    'Manuscript or owner identity is missing before the upgrade',
  );
  // A release with migration steps since the published one needs the operator's approved plan for this upgrade.
  const schemaChanged = evidence.candidates[from].identity.migrationFingerprint !== evidence.candidates[to].identity.migrationFingerprint;
  const upgradePlan = await plan(ctx, updateImage, priorImage);
  const upgradeVars =
    schemaChanged || upgradePlan.steps > 0 || upgradePlan.receiptRequired ? await schemaVars(ctx, 'published', upgradePlan) : undefined;
  const admissionFailure = /Deployment transaction failed during off-VM backup admission/u;
  await expectDeployFailure(ctx, to, { stage: 'deploy-executor-missing', message: admissionFailure, varsFile: upgradeVars });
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
  await expectDeployFailure(ctx, to, { stage: 'deploy-console-unconfigured', message: admissionFailure, varsFile: upgradeVars });
  await ctx.observeRuntime('console-unconfigured', from);
  await fileMissing(ctx, journalFile(ctx));
  assert.equal((await artifacts()).length, 0);
  await ctx.activateBackupDestination();
  await ctx.runDeploy(to, { varsFile: upgradeVars });
  await ctx.observeRuntime('compatible-update', to);
  assert.equal(
    await output(ctx.rootless('readlink', ['-e', join(home, '.local/share/codexia-backup/current')])),
    join(home, '.local/share/codexia-backup/releases', updateImage.split(':').at(-1)),
  );
  await ctx.systemctl(['is-active', '--quiet', executorService]);
  assert.equal(await db(ctx, keptDataQuery), keptData, 'The upgrade changed manuscript or owner identity data');
  const proof = evidence.transition.kind === 'published-upgrade' ? 'published upgrade' : 'synthetic image, not an upgrade proof';
  await ctx.setState('compatible_update', 'PASS', `${from} to ${to} (${proof}) kept manuscript and owner identity`);
  if (ctx.scenario === 'app-baseline') {
    assert.equal(evidence.transition.kind, 'published-upgrade', 'The published baseline is not available for this candidate');
    await ctx.setState('published_pair', 'PASS', 'published baseline upgraded');
    return;
  }

  const incompatible = await candidate(ctx, 'incompatible', updateImage, { nextEpoch: true });
  assert.notEqual(incompatible, updateImage);
  await expectDeployFailure(ctx, 'incompatible', {
    stage: 'deploy-incompatible-epoch',
    message: /API epoch or persistence format changed/u,
  });
  await fileMissing(ctx, journalFile(ctx));
  await ctx.observeRuntime('incompatible-refused', to);

  // A migrated database cannot go back to the published writer, so later switches use another build of the same schema.
  let alternate = from;
  if (schemaChanged || from === 'prior') {
    await candidate(ctx, 'app-update', updateImage);
    alternate = 'app-update';
  }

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
  await ctx.verifyBackupHost(to, alternate);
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

  await ctx.setState('production_restore', 'IN_PROGRESS');
  await ctx.verifyProductionRestore(to);
  await ctx.setState(
    'production_restore',
    'PASS',
    'same restore point passed independent receipt, protected R3 denial and publication, and bound healthy writer verification',
  );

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
  await expectDeployFailure(ctx, alternate, { stage: 'deploy-interrupted-controller', faultPath: faultDir });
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
