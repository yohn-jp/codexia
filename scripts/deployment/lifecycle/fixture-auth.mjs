import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function runBetterAuthLifecycle(ctx) {
  const {
    repoRoot,
    tmp,
    evidencePath,
    logsDir,
    sourceSha,
    scenario,
    fixtureHome,
    state,
    run,
    rootless,
    podman,
    systemctl,
    runPlaybook,
    runDeploy,
    setState,
    observeRuntime,
    appendObservation,
  } = ctx;
  const { buildContext, deployPublicKey } = state;
  const { fixtureImageRepository, imageRepository, fixtureUid } = ctx;
  const at = name => path.join(tmp, name);
  const config = path.join(fixtureHome, '.config');
  const deployState = path.join(fixtureHome, '.local/state/codexia-deploy');
  const authContext = path.join(buildContext, 'auth');
  const proxyContext = path.join(buildContext, 'auth-proxy');
  const authDir = path.join(config, 'codexia-auth');
  const release = path.join(deployState, 'deployed-release.json');
  const quadlet = path.join(config, 'containers/systemd/codexia-api.container');
  const transaction = path.join(deployState, 'deploy-transaction.json');
  const origin = 'https://codexia-lifecycle-proxy:4443';
  const ios = 'codexia-fixture-ios';
  const introspection = 'codexia-fixture-introspection';
  const owner = 'codexia-fixture-owner-id';
  const install = (mode, src, dest) => run('sudo', ['install', '-o', 'codexia', '-g', 'codexia', '-m', mode, src, dest]);
  const read = file => readFile(file, 'utf8');
  const privateFile = (name, contents) => writeFile(at(name), contents, { mode: 0o600 });
  const authFixture = (args, input) =>
    podman(['exec', '-i', 'codexia-lifecycle-proxy', 'node', '/fixture/push-auth-lifecycle-oidc.mjs', ...args], { input });
  const db = (args, input) =>
    podman(
      [
        'exec',
        ...(input === undefined ? [] : ['-i']),
        'codexia-db',
        'sh',
        '-ec',
        'export PGPASSWORD="$(cat /run/secrets/admin-password)"; exec psql -X -Aqt -v ON_ERROR_STOP=1 -U codexia_admin -d codexia "$@"',
        'sh',
        ...args,
      ],
      { input },
    );
  const observeDatabase = async () =>
    (
      await db(
        [],
        "BEGIN READ ONLY;\nSELECT COALESCE((SELECT (to_jsonb(r) - 'rolpassword')::text FROM pg_roles r WHERE rolname = 'codexia_auth_runtime'), 'no auth role');\nSELECT COALESCE((SELECT oid || ':' || pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'codexia_auth'), 'no auth schema');\nSELECT COALESCE(string_agg(n.nspname || '.' || c.relname || ':' || c.oid, ',' ORDER BY n.nspname, c.relname), 'no application relations')\nFROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace\nWHERE n.nspname IN ('public', 'codexia_auth');\nSELECT COALESCE(substring(obj_description('public'::regnamespace, 'pg_namespace') from '^codexia-schema:(sha256:[a-f0-9]{64})$'), 'no application schema binding');\nCOMMIT;\n",
      )
    ).stdout.trim();
  const checksums = async (...files) => (await rootless('sha256sum', files)).stdout.trim();
  const log = stage => read(at(`${stage}.log`));
  const play = async (vars, stage, shared) => {
    const result = await runPlaybook(at(vars), stage, { defaultsFile: shared && at(shared) });
    ctx.must(result, stage);
  };
  const missing = file => rootless('test', ['!', '-e', file]);
  async function inactive() {
    const result = await podman(['container', 'exists', 'codexia-api'], { allowFailure: true });
    assert.equal(result.code, 1, 'API container must be absent');
    assert.equal((await systemctl(['show', '--property=ActiveState', '--value', 'codexia-api.service'])).stdout.trim(), 'inactive');
    for (const file of [quadlet, release, transaction]) await missing(file);
  }
  async function rejection(result, name, task) {
    assert.ok(
      Number.isInteger(result.code) && result.code > 0 && !result.signal && !result.error,
      `${name} unexpectedly succeeded or was interrupted`,
    );
    let approval = false;
    for (const line of (await log(name)).split('\n')) {
      if (line.startsWith('TASK [')) approval = line.includes(`[${task}]`);
      if (approval && /^fatal: .*FAILED!/.test(line)) return;
    }
    throw new Error(`${name} failed outside the expected approval gate`);
  }
  await setState('better_auth_activation', 'IN_PROGRESS');
  await run('sudo', ['install', '-d', '-o', 'codexia', '-g', 'codexia', '-m', '0755', authContext, proxyContext]);
  await run(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=codexia-lifecycle-proxy',
      '-addext',
      'subjectAltName=DNS:codexia-lifecycle-proxy,DNS:codexia-auth-registration',
      '-keyout',
      at('auth-tls.key'),
      '-out',
      at('auth-tls.crt'),
    ],
    { stdoutFile: at('auth-certificate.log'), stderrFile: at('auth-certificate.log') },
  );
  for (const directory of [authContext, proxyContext]) await install('0644', at('auth-tls.crt'), path.join(directory, 'tls.crt'));
  await install(
    '0644',
    path.join(repoRoot, 'scripts/deployment/lifecycle/auth-oidc.mjs'),
    path.join(proxyContext, 'push-auth-lifecycle-oidc.mjs'),
  );
  await install('0600', at('auth-tls.key'), path.join(proxyContext, 'tls.key'));
  // The app scenario initializes the disposable database with the published release it then upgrades from.
  const { transition, candidates } = JSON.parse(await read(evidencePath));
  const baseRole = scenario !== 'auth' && transition.kind !== 'test-only-digest' ? 'prior' : 'head';
  const baseImage = candidates[baseRole].image;
  async function build(key) {
    const tag = `${fixtureImageRepository}:${key}-${sourceSha}`;
    const digestFile = path.join(authContext, `${key}.digest`);
    const recipe = path.join(authContext, `${key}.Dockerfile`);
    const dockerfile = 'ARG BASE_IMAGE\nFROM $BASE_IMAGE\nCOPY tls.crt /fixture-ca.crt\nENV NODE_EXTRA_CA_CERTS=/fixture-ca.crt\n';
    await privateFile(`${key}.Dockerfile`, dockerfile + (key === 'auth-failed' ? 'ENTRYPOINT ["/bin/false"]\n' : ''));
    await install('0644', at(`${key}.Dockerfile`), recipe);
    for (const [step, args] of [
      [
        'build',
        [
          'build',
          '--no-cache',
          '--pull=never',
          '--build-arg',
          `BASE_IMAGE=${baseImage}`,
          '--label',
          `org.codexia.lifecycle-scenario=${key}`,
          '--file',
          recipe,
          '-t',
          tag,
          authContext,
        ],
      ],
      ['push', ['push', '--digestfile', digestFile, tag]],
    ]) {
      const raw = at(`${key}-${step}.log`);
      const result = await podman(args, { stdoutFile: raw, stderrFile: raw, allowFailure: true });
      if (result.code !== 0 || result.signal || result.error) {
        await ctx.redactLog(raw, path.join(logsDir, `${key}-${step}-bounded.log`));
        throw new Error(`${key} ${step} failed`);
      }
    }
    const immutable = `${imageRepository}@${(await rootless('cat', [digestFile])).stdout.trim()}`;
    await run(process.execPath, [path.join(repoRoot, 'scripts/deployment/lifecycle/app.mjs'), 'record-auth', key, immutable, baseRole]);
    return immutable;
  }
  const primary = await build('auth-primary');
  const update = scenario === 'auth' ? await build('auth-update') : undefined;
  if (scenario === 'auth') assert.equal(new Set([primary, update, await build('auth-failed')]).size, 3);
  await podman([
    'run',
    '-d',
    '--name',
    'codexia-lifecycle-proxy',
    '--userns=keep-id:uid=1000,gid=1000',
    '--user',
    '1000:1000',
    '--network',
    'codexia',
    '--read-only',
    '--cap-drop=all',
    '--security-opt=no-new-privileges',
    '--volume',
    `${proxyContext}:/fixture:ro`,
    '--volume',
    '/var/lib/codexia-origin:/run/codexia:ro',
    '--env',
    'FIXTURE_API_SOCKET=/run/codexia/api.sock',
    '--entrypoint=node',
    primary,
    '/fixture/push-auth-lifecycle-oidc.mjs',
    'serve',
  ]);
  await podman(['pull', primary]);
  assert.equal((await podman(['secret', 'exists', 'codexia-auth-token'], { allowFailure: true })).code, 1, 'Legacy token must be absent');
  for (const [name, value] of Object.entries({
    'auth-database-url': 'postgresql://codexia_auth_runtime:codexia-fixture-database-32-characters@codexia-db:5432/codexia',
    'auth-secret': 'codexia-fixture-auth-secret-32-characters',
    'auth-oidc-secret': 'codexia-fixture-oidc-secret-32-characters',
    'auth-introspection-secret': 'codexia-fixture-introspection-secret-32-characters',
  }))
    await privateFile(name, value);
  const stage = `codexia_stage: bootstrap
codexia_service_user: codexia
codexia_service_group: codexia
codexia_service_uid: ${fixtureUid}
codexia_service_home: "${fixtureHome}"
codexia_auth_runtime_approved: true
codexia_database_initialization_approved: true
codexia_auth_bootstrap_image: "${primary}"
codexia_oauth_owner_subject: "${owner}"
codexia_auth_database_url_file: "${tmp}/auth-database-url"
codexia_auth_secret_file: "${tmp}/auth-secret"
codexia_oidc_client_secret_file: "${tmp}/auth-oidc-secret"
codexia_oauth_introspection_client_secret_file: "${tmp}/auth-introspection-secret"
codexia_public_origin: "${origin}"
codexia_oidc_issuer: "${origin}/idp"
codexia_oidc_client_id: codexia-fixture-client
codexia_oauth_introspection_client_id: "${introspection}"
codexia_oauth_owner_client_ids: "${ios}"\n`;
  const runtimeStage = stage.replace('codexia_stage: bootstrap', 'codexia_stage: auth-runtime');
  const withoutInitialization = value =>
    value.replace('codexia_database_initialization_approved: true', 'codexia_database_initialization_approved: false');
  await privateFile('auth-stage.yml', stage);
  let databaseBefore = await observeDatabase();
  assert.equal(databaseBefore, 'no auth role\nno auth schema\nno application relations\nno application schema binding');
  await inactive();
  if (scenario === 'auth') {
    await privateFile('auth-stage-unapproved.yml', withoutInitialization(runtimeStage));
    await rejection(
      await runPlaybook(at('auth-stage-unapproved.yml'), 'auth-schema-unapproved'),
      'auth-schema-unapproved',
      'Require explicit approval and a reviewed immutable Full image before initializing application storage',
    );
    assert.equal(await observeDatabase(), databaseBefore);
    await inactive();
  }
  await play('auth-stage.yml', 'auth-stage-owner', 'bootstrap.yml');
  const seed = path.join(authContext, 'seed-owner.mjs');
  await install('0644', path.join(repoRoot, 'scripts/deployment/lifecycle/seed-owner.mjs'), seed);
  const seeded = await podman([
    'run',
    '--rm',
    '--pull=missing',
    '--timeout=300',
    '--userns=keep-id:uid=1000,gid=1000',
    '--user',
    '1000:1000',
    '--network',
    'codexia',
    '--network',
    'codexia-data',
    '--read-only',
    '--cap-drop=all',
    '--security-opt=no-new-privileges',
    '--volume',
    `${seed}:/seed-owner.mjs:ro`,
    '--env-file',
    path.join(authDir, 'runtime.env'),
    '--secret=codexia-auth-database-url,type=env,target=CODEXIA_AUTH_DATABASE_URL',
    '--secret=codexia-auth-secret,type=env,target=CODEXIA_AUTH_SECRET',
    '--secret=codexia-oidc-client-secret,type=env,target=CODEXIA_OIDC_CLIENT_SECRET',
    '--secret=codexia-oauth-introspection-client-secret,type=env,target=CODEXIA_OAUTH_INTROSPECTION_CLIENT_SECRET',
    '--entrypoint=node',
    primary,
    '/seed-owner.mjs',
    ...(scenario === 'app' ? ['--enrolled-owner'] : []),
  ]);
  const record = JSON.parse(seeded.stdout);
  assert.deepEqual([record.iosClientId, record.introspectionClientId, record.ownerSubject], [ios, introspection, owner]);
  await privateFile('auth-final.yml', runtimeStage);
  await play('auth-final.yml', 'auth-stage-final');
  const matchesLog = async (name, condition) => assert.ok(condition.test(await log(name)), `Unexpected Ansible output at ${name}`);
  const zeroChanges = name => matchesLog(name, /localhost\s*:.*changed=0(?:\s|$)/u);
  if (scenario === 'auth') {
    const ownerSetup = runtimeStage.replace(/^codexia_(?:.*oidc_client_secret_file|oidc_[^:]+|oauth_owner_subject):.*\n/gmu, '');
    await privateFile('auth-existing-owner-setup.yml', `${ownerSetup}codexia_owner_setup_install_intent: true\n`);
    const existingDatabase = await observeDatabase();
    const runtimeEnv = path.join(authDir, 'runtime.env');
    const existingRuntime = await checksums(runtimeEnv);
    await rejection(
      await runPlaybook(at('auth-existing-owner-setup.yml'), 'auth-existing-owner-rejected'),
      'auth-existing-owner-rejected',
      'Reject owner setup on an initialized database without installation evidence',
    );
    assert.equal(await checksums(runtimeEnv), existingRuntime);
    assert.equal(await observeDatabase(), existingDatabase);
    await missing(path.join(deployState, 'owner-setup.intent'));
    await inactive();
    await play('auth-stage.yml', 'bootstrap-reapply', 'bootstrap.yml');
    await zeroChanges('bootstrap-reapply');
    assert.equal(await observeDatabase(), existingDatabase);
  }
  await rootless('grep', ['-Fxq', `restrict ${deployPublicKey}`, path.join(fixtureHome, '.ssh/authorized_keys')]);
  await ctx.assertManagement();
  databaseBefore = await observeDatabase();
  assert.doesNotMatch(databaseBefore, /no auth role|no auth schema|no application schema binding/u);
  await inactive();
  if (scenario !== 'auth') {
    await ctx.runApplicationLifecycle();
    await setState('better_auth_activation', 'NOT_CHECKED', 'tested by the separate auth scenario');
    return;
  }
  const rejectDeploy = (key, options) => runDeploy(key, { ...options, allowFailure: true });
  await rejection(
    await rejectDeploy('head', { stage: 'auth-first-install-unapproved' }),
    'auth-first-install-unapproved',
    'Refuse implicit first activation without explicit verified schema approval',
  );
  assert.equal(await observeDatabase(), databaseBefore);
  await inactive();
  await rootless('tee', [release], { input: 'previous release\n' });
  const orphan = await rejectDeploy('head', { approved: true, stage: 'auth-first-install-orphan-record' });
  assert.ok(
    Number.isInteger(orphan.code) && orphan.code > 0 && !orphan.signal && !orphan.error,
    'First-activation approvals replaced an orphaned deployment record',
  );
  await matchesLog('auth-first-install-orphan-record', /first activation requires a clean API target/u);
  assert.equal((await rootless('cat', [release])).stdout.trim(), 'previous release');
  assert.equal(await observeDatabase(), databaseBefore);
  await rootless('rm', ['--', release]);
  await inactive();
  await runDeploy('auth-primary', { approved: true, stage: 'auth-verified-activation' });
  await ctx.seedDatabaseSentinel();
  const session = (await authFixture(['authorize', ios, owner])).stdout;
  const bearer = data => {
    const value = JSON.parse(data).accessToken;
    assert.ok(typeof value === 'string' && value.length > 0, 'missing opaque access token');
    return value;
  };
  let token = bearer(session);
  async function authProof(image) {
    const observed = JSON.parse((await rootless('cat', [release])).stdout);
    assert.equal(observed.authMode, 'better-auth');
    assert.match(observed.authSettingsSha256, /^[a-f0-9]{64}$/u);
    assert.equal(observed.image, image);
    assert.ok(
      JSON.parse((await authFixture(['probe', '-'], token)).stdout).opaqueAccessTokenVerified === true,
      'opaque access token was not verified',
    );
    const schema = await db(['-c', "SELECT oid || chr(58) || pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'codexia_auth';"]);
    const schemaIdentity = schema.stdout.trim();
    assert.match(schemaIdentity, /^[0-9]+:codexia_auth_runtime$/u);
    return { settingsSha256: observed.authSettingsSha256, opaqueAccessTokenVerified: true, schemaIdentity, ownerSessionVerified: true };
  }
  const proof = await authProof(primary);
  async function observe(checkpoint, candidate, image) {
    assert.deepEqual(await authProof(image), proof);
    await observeRuntime(checkpoint, candidate);
    await appendObservation('betterAuth', { checkpoint, image, ...proof });
  }
  await observeRuntime('better-auth-activation', 'auth-primary');
  await appendObservation('betterAuth', { checkpoint: 'better-auth-activation', image: primary, ...proof });
  await setState('better_auth_activation', 'PASS', 'isolated HTTPS OIDC sign-in, opaque OAuth grant and protected owner session verified');
  let prior = await checksums(release, quadlet);
  const running = async () =>
    (await podman(['inspect', '--format', '{{.Id}} {{.State.StartedAt}}', 'codexia-db', 'codexia-api'])).stdout.trim();
  const secrets = async () => (await podman(['secret', 'ls', '--format', '{{.Name}} {{.ID}}'])).stdout.trim().split('\n').sort().join('\n');
  const runningBefore = await running();
  const secretsBefore = await secrets();
  databaseBefore = await observeDatabase();
  await privateFile('bootstrap-online.yml', withoutInitialization(stage));
  await play('bootstrap-online.yml', 'bootstrap-online', 'bootstrap.yml');
  await zeroChanges('bootstrap-online');
  assert.equal(await running(), runningBefore);
  assert.ok((await secrets()) === secretsBefore, 'Bootstrap reapply changed Podman secret identities');
  assert.equal(await observeDatabase(), databaseBefore);
  assert.equal(await checksums(release, quadlet), prior);
  assert.deepEqual(await authProof(primary), proof);
  assert.equal((await rootless('sudo', ['-n', '/usr/local/sbin/codexia-api-gate', 'status'])).stdout.trim(), 'open');
  await ctx.assertManagement();

  await runDeploy('auth-primary', { stage: 'auth-same-digest' });
  await matchesLog('auth-same-digest', /Verified already active image /u);
  assert.equal(await checksums(release, quadlet), prior);
  await observe('better-auth-same-digest', 'auth-primary', primary);
  await setState('better_auth_same_digest', 'PASS', 'same release, settings, auth schema and owner session');
  await ctx.verifyPrivateBackupSocket();
  await observeRuntime('private-backup-socket-restart', 'auth-primary');
  await ctx.activateBackupDestination();
  token = bearer((await authFixture(['refresh', ios, owner], session)).stdout);
  assert.deepEqual(await authProof(primary), proof);

  await runDeploy('auth-update', { stage: 'auth-compatible-update' });
  await observe('better-auth-compatible-update', 'auth-update', update);
  await setState('better_auth_compatible_update', 'PASS', 'alternate OCI digest with the same auth schema and owner session');

  prior = await checksums(release, quadlet);
  const failed = await rejectDeploy('auth-failed', { stage: 'auth-failed-candidate' });
  assert.ok(
    Number.isInteger(failed.code) && failed.code > 0 && !failed.signal && !failed.error,
    'Deliberately failing Better Auth candidate unexpectedly deployed',
  );
  await matchesLog('auth-failed-candidate', /Deployment transaction failed during candidate API (startup|readiness)/u);
  assert.equal(await checksums(release, quadlet), prior);
  await missing(transaction);
  await observe('better-auth-rollback', 'auth-update', update);
  await setState(
    'better_auth_rollback',
    'PASS',
    'failed candidate restored exact Better Auth Quadlet, release, keys, schema and owner session',
  );
}
