// Admission and preparation of one certified Backend deployment on the target, as the rootless service identity.
// Apply, rollback, recovery, journal and release commit stay in `lifecycle.mjs`, which receives the admitted plan on stdin.
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { assertPushDeploymentAdmission, validatePushDeploymentCertificate } from '../admission/validate.mjs';
import { readCandidateIdentity } from './candidate-identity.mjs';
import {
  baseEnvironment,
  check,
  HostFailure,
  imagePattern,
  installFile,
  lockEnvironment,
  run,
  statOf,
  step,
  targetEnvironment,
  userEnvironment,
} from './common.mjs';
import { databaseImage, verifyDatabaseContainer } from './db-container.mjs';
import { baseQuadletNames } from './observe.mjs';

const repositoryRoot = new URL('../../../', import.meta.url);
const asset = path => new URL(path, repositoryRoot);
const text = path => readFile(asset(path), 'utf8');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const sourceSha = /^[a-f0-9]{40}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const authSecrets = ['codexia-auth-database-url', 'codexia-auth-secret', 'codexia-oauth-introspection-client-secret'];
const authSettingNames = [
  'CODEXIA_PUBLIC_ORIGIN',
  'CODEXIA_OIDC_ALLOWED_ORIGINS',
  'CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID',
  'CODEXIA_OAUTH_OWNER_SUBJECT',
  'CODEXIA_OAUTH_OWNER_CLIENT_IDS',
  'CODEXIA_API_AUDIENCE',
];

const lines = (content, pattern) => [...content.matchAll(pattern)].map(match => match[1] ?? match[0]);

/** The staged nonsecret Better Auth configuration: complete, unambiguous and free of secret material. */
export function assertAuthSettings(content) {
  const names = lines(content, /^([A-Z][A-Z0-9_]*)=/gmu);
  const clients = (lines(content, /^CODEXIA_OAUTH_OWNER_CLIENT_IDS=([^\r\n]*)$/gmu)[0] ?? '').split(',');
  const introspection = lines(content, /^CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID=([^\r\n]*)$/gmu)[0] ?? '';
  const count = pattern => lines(content, pattern).length;
  check(
    count(/^CODEXIA_PUBLIC_ORIGIN=https:\/\/[^/\s]+$/gmu) === 1 &&
      count(/^CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID=[a-zA-Z0-9._:/|+-]+$/gmu) === 1 &&
      count(/^CODEXIA_OAUTH_OWNER_SUBJECT=[a-zA-Z0-9._@:/|+-]+$/gmu) === 1 &&
      count(/^CODEXIA_OAUTH_OWNER_CLIENT_IDS=[a-zA-Z0-9._:/|+-]+(,[a-zA-Z0-9._:/|+-]+)*$/gmu) === 1 &&
      count(/^(?!#|$).+$/gmu) === count(/^CODEXIA_[A-Z0-9_]+=[!-~]*$/gmu) &&
      new Set(names).size === names.length &&
      names.every(name => authSettingNames.includes(name)) &&
      count(/^CODEXIA_API_AUDIENCE=/gmu) === count(/^CODEXIA_API_AUDIENCE=https:\/\/[^/\s]+\/api$/gmu) &&
      new Set(clients).size === clients.length &&
      !clients.includes(introspection),
    'Better Auth runtime settings are incomplete or include secret values; activation fails closed.',
  );
}

export const renderApiQuadlet = (template, { image, profile, home, settingsSha256 }) =>
  template
    .replaceAll('CODEXIA_BACKEND_IMAGE', image)
    .replaceAll('CODEXIA_BACKEND_PROFILE', profile)
    .replaceAll('/home/codexia/.config/codexia-auth/runtime-', `${home}/.config/codexia-auth/runtime-`)
    .replaceAll('AUTH_SETTINGS_DIGEST_PLACEHOLDER', settingsSha256);

/** Checks of the deployment variables that need no host state. */
export function assertDeploymentRequest(variables, { target, fixture }) {
  const certificate = variables.codexia_deployment_certificate;
  const identity = targetEnvironment(target);
  const image = variables.codexia_image;
  check(
    imagePattern(identity.CODEXIA_IMAGE_REPOSITORY).test(image ?? '') &&
      sourceSha.test(variables.codexia_source_sha ?? '') &&
      variables.codexia_profile === 'full' &&
      Number.isSafeInteger(variables.codexia_deployed_ui_epoch) &&
      variables.codexia_deployed_ui_epoch > 0,
    'Deployment requires the codexia SSH identity, certified immutable Full digest, exact-main certificate, and compatible deployed UI.',
  );
  // The disposable fixture binds its image to the run evidence instead of a signed release certificate.
  if (fixture) return;
  const verifiedMainSha = variables.codexia_verified_main_sha;
  try {
    validatePushDeploymentCertificate(certificate, verifiedMainSha, target);
  } catch (error) {
    throw new HostFailure(`The authenticated release certificate is invalid: ${error.message}`);
  }
  const epoch = variables.codexia_deployed_ui_epoch;
  check(
    certificate.producer.sourceSha === variables.codexia_source_sha &&
      certificate.image === image &&
      certificate.identity.profile === variables.codexia_profile &&
      (certificate.identity.apiEpoch === epoch ||
        (variables.codexia_api_epoch_upgrade_approved === true && epoch >= 8 && certificate.identity.apiEpoch > epoch)),
    'The authenticated release certificate does not bind the published Full image to this main revision, producer artifact and deployed UI.',
  );
}

export async function deployBackend(
  { target, variables, lockHolderPid },
  { execute = run, user = userInfo(), verifyDatabase = verifyDatabaseContainer, readIdentity = readCandidateIdentity } = {},
) {
  const fixture = variables.codexia_lifecycle_fixture === true;
  check(!fixture || process.env.CODEXIA_DISPOSABLE_HOST === 'push-app-lifecycle', 'The disposable fixture mode is not available here');
  check(user.username === 'codexia', 'Deployment requires the rootless codexia identity');
  assertDeploymentRequest(variables, { target, fixture });
  const v = variables;
  const home = user.homedir;
  const quadletDirectory = `${home}/.config/containers/systemd`;
  const stateDirectory = `${home}/.local/state/codexia-deploy`;
  const identity = targetEnvironment(target);
  const repository = identity.CODEXIA_IMAGE_REPOSITORY;
  const fixtureRepository = repository.replace('ghcr.io/', 'localhost:5000/');
  const pattern = imagePattern(repository);
  const image = v.codexia_image;
  const env = {
    ...baseEnvironment(),
    ...userEnvironment({ home, uid: user.uid }),
    ...identity,
    ...lockEnvironment(lockHolderPid, asset('deploy/ansible/host-lock-held.py').pathname),
  };
  const sh = (file, args, options) => execute(file, args, { env, ...options });
  const podman = (args, options) => sh('podman', args, options);
  const json = async (args, options) => JSON.parse((await podman(args, options)).stdout);
  const lifecycleScript = asset('deploy/ansible/lifecycle.mjs').pathname;
  const deploymentEnv = { ...env, CODEXIA_PUSH_STATE_DIR: stateDirectory, CODEXIA_PUSH_QUADLET_DIR: quadletDirectory };
  const directory = async (path, mode) => {
    await mkdir(path, { recursive: true, mode });
    await chmod(path, mode);
  };

  let recovery = '';
  if (!v.codexia_expected_first_activation && !v.codexia_expected_recovery_activation && !v.codexia_expected_adopt_activation) {
    step('Recover interrupted deployment before preparing target state');
    // Run from the reviewed checkout, not from the live host tree, before pending recovery completes.
    recovery = (await execute('node', [lifecycleScript, 'recover'], { env: deploymentEnv })).stdout;
  }
  if (!v.codexia_expected_recovery_activation && !v.codexia_expected_adopt_activation) {
    step('Resume an interrupted backup before observing the installed API');
    await sh('bash', ['-s', '--', 'recover'], { input: await text('deploy/backup/backup-runner.sh') });
  }
  step('Create push deployment state directories');
  await directory(stateDirectory, 0o700);
  await directory(`${home}/.local/bin`, 0o700);
  await directory(`${home}/.config/systemd/user`, 0o700);
  if (v.codexia_expected_first_activation || v.codexia_expected_recovery_activation || v.codexia_expected_adopt_activation) {
    step('Stage the read-only observer for locked activation checks');
    await installFile(`${home}/.local/bin/codexia-preflight-observe`, await text('deploy/ansible/preflight-observe.py'), 0o700);
  }
  step('Install the interrupted deployment recovery helper');
  await installFile(`${home}/.local/bin/codexia-lifecycle.mjs`, await text('deploy/ansible/lifecycle.mjs'), 0o700);

  if (!fixture) {
    step('Reuse the canonical rootless base admission before production activation');
    await verifyBase();
  }

  async function verifyBase() {
    for (const name of baseQuadletNames) {
      const file = `${quadletDirectory}/${name}`;
      const stat = await statOf(file);
      check(
        stat?.isFile() && sha256(await readFile(file)) === sha256(await readFile(asset(`deploy/quadlet/${name}`))),
        'The deployed base Quadlet is missing or differs from its reviewed repository source.',
      );
    }
    const source = await sh('systemctl', ['--user', 'show', '--property=SourcePath', '--value', 'codexia-db.service']);
    check(source.stdout === `${quadletDirectory}/codexia-db.container`, 'PostgreSQL is not generated from its canonical rootless Quadlet.');
    try {
      verifyDatabase({ home, image: databaseImage(await text('deploy/quadlet/codexia-db.container')), env });
    } catch (error) {
      throw new HostFailure(error.message);
    }
    const networks = await podman(['network', 'inspect', '--format', '{{.Name}}|{{.Driver}}|{{.Internal}}', 'codexia', 'codexia-data']);
    check(
      networks.stdout.split('\n').sort().join() === 'codexia-data|bridge|true,codexia|bridge|false',
      'The private network isolation differs from the reviewed topology',
    );
    const connector = await sh('systemctl', ['is-active', 'codexia-cloudflared.service'], { allow: null });
    check(connector.code === 0 && connector.stdout === 'active', 'The independent host Cloudflare connector is not active');
    const gate = await sh('sudo', ['-n', '/usr/local/sbin/codexia-api-gate', 'status']);
    check(['open', 'closed'].includes(gate.stdout), 'The product gate is not explicitly open or closed');
    check(
      (await podman(['container', 'exists', 'codexia-tunnel'], { allow: [0, 1] })).code === 1,
      'The obsolete rootless application Tunnel remains; the Cloudflare host connector is the only deployment path.',
    );
  }

  step('Pull the exact certified OCI digest');
  await podman(['pull', '--policy', 'missing', image]);
  const digests = await json(['image', 'inspect', '--format', '{{json .RepoDigests}}', image]);
  check(
    digests.includes(image) || (fixture && digests.includes(`${fixtureRepository}@${image.split('@').at(-1)}`)),
    'Pulled OCI image does not contain the certified immutable digest.',
  );
  step('Read the candidate identity from an isolated stopped container');
  const candidate = await readIdentity(image, { execute, env });
  const certified = v.codexia_deployment_certificate?.identity;
  check(
    candidate.format === 'codexia-backend-identity/v1' &&
      sha256(canonical(candidate)) === sha256(canonical(certified)) &&
      candidate.sourceSha === v.codexia_source_sha &&
      candidate.profile === v.codexia_profile &&
      candidate.platform === 'linux/amd64' &&
      digest.test(candidate.migrationFingerprint ?? '') &&
      Number.isSafeInteger(candidate.apiEpoch) &&
      candidate.apiEpoch > 0 &&
      Number.isSafeInteger(candidate.persistenceFormat) &&
      candidate.persistenceFormat > 0,
    'Candidate image metadata does not match the certified Full source or runtime contract.',
  );

  step('Observe the current rootless API container');
  const exists = (await podman(['container', 'exists', 'codexia-api'], { allow: [0, 1] })).code === 0;
  // The interrupted transaction stopped the writer on purpose; lifecycle.mjs re-proves the journal under the lock.
  const heldInput = v.codexia_expected_held_schema_change;
  const held = heldInput !== undefined && !recovery.split('\n').includes('CLEANED_COMMITTED_TRANSACTION');
  const apiPresent = exists || held;
  const helpers = JSON.parse(await text('deploy/backup/entrypoints.json'));
  const running = apiPresent && !held;
  if (!apiPresent) {
    step('Install backup entrypoints on a clean API slot');
    for (const [name, source] of Object.entries(helpers.commands))
      await installFile(`${home}/.local/bin/${name}`, await text(`deploy/backup/${source}`), 0o700);
    const changed = [];
    for (const unit of [helpers.executorUnit, ...helpers.oneshotUnits])
      changed.push(await installFile(`${home}/.config/systemd/user/${unit}`, await text(`deploy/backup/${unit}`), 0o600));
    if (changed.includes(true)) await sh('systemctl', ['--user', 'daemon-reload']);
  } else {
    step('Stage the certified source backup and auth helpers for the locked update');
    // Inert until lifecycle.mjs verifies them against this source's digests and swaps them in under the host lock.
    for (const [name, source] of Object.entries(helperSources(helpers)))
      await installFile(`${stateDirectory}/candidate-${name}`, await text(source), 0o600);
  }

  step('Inspect the canonical API Quadlet without following links');
  const unitFile = `${quadletDirectory}/codexia-api.container`;
  const unit = await statOf(unitFile);
  let unitContent = '';
  let observation = '';
  if (apiPresent) {
    check(
      unit?.isFile() && unit.uid === user.uid && unit.gid === user.gid,
      'An existing API container must have a regular codexia-owned Quadlet so rollback can restore its exact definition.',
    );
    if (running) {
      const service = await sh('systemctl', ['--user', 'is-active', 'codexia-api.service'], { allow: null });
      check(service.code === 0 && service.stdout === 'active', 'The generated API unit is not active');
      // One read-only snapshot establishes running, health and identity; the locked transaction reobserves it.
      observation = (
        await podman([
          'inspect',
          '--format',
          '{{.Id}} {{.Image}} {{.ImageName}} {{.State.Running}} {{.State.Health.Status}}',
          'codexia-api',
        ])
      ).stdout;
      const fields = observation.split(/\s+/u);
      check(fields.length === 5 && fields[3] === 'true' && fields[4] === 'healthy', 'The current API is not running and healthy');
    }
    unitContent = await readFile(unitFile, 'utf8');
  } else check(!unit, 'The API unit exists without a running container; recover the recorded release before starting a first activation.');

  const [containerId, imageId, imageName] = observation.split(/\s+/u);
  const authModes = lines(unitContent, /^Environment=CODEXIA_AUTH_MODE=([^\r\n]*)$/gmu);
  const settingsDigests = lines(unitContent, /^Environment=CODEXIA_AUTH_SETTINGS_SHA256=([a-f0-9]{64})$/gmu);
  const unitImages = lines(unitContent, /^Image=([^\r\n]*)$/gmu);
  if (apiPresent)
    check(
      authModes.join() === 'better-auth',
      'The installed API does not have a canonical Better Auth Quadlet. Use the reviewed maintenance procedure for the installed release.',
    );
  const settingsDirectory = `${home}/.config/codexia-auth`;
  const legacy = await sh(
    'grep',
    [
      '-qs',
      '^CODEXIA_OIDC_ISSUER=',
      `${settingsDirectory}/runtime.env`,
      `${settingsDirectory}/runtime-${settingsDigests[0] ?? 'none'}.env`,
    ],
    { allow: [0, 1, 2] },
  );
  check(
    legacy.code !== 0,
    'The installed settings still use the removed operator-configured OIDC provider (CODEXIA_OIDC_ISSUER). Nothing was changed and publication was not closed. On the installed release, confirm the owner Passkey, register <public origin>/api/auth/sso/callback/codexia-owner-oidc at the identity provider, verify and enable it at /console/identity, confirm sign-in as the same owner, then apply the Passkey-only auth settings on that release and retry.',
  );

  let currentImage = running ? imageName : undefined;
  if (heldInput !== undefined && !held)
    check(
      apiPresent && currentImage === image && v.codexia_expected_schema_change?.steps === 0,
      'A consumed held approval does not identify the already committed candidate',
    );
  let currentIdentity;
  let repoDigests = [];
  if (held) {
    currentImage = unitImages[0];
    const recordFile = `${stateDirectory}/rollback-release.json`;
    const record = await statOf(recordFile);
    check(
      record?.isFile() && record.uid === user.uid && (record.mode & 0o777) === 0o600,
      'The retained release record is not private and owned by the service account',
    );
    const retained = JSON.parse(await readFile(recordFile, 'utf8'));
    check(
      retained.format === 'codexia-push-deployment/v1' &&
        retained.image === currentImage &&
        retained.authMode === 'better-auth' &&
        settingsDigests.join() === retained.authSettingsSha256 &&
        retained.identity?.profile === 'full',
      'The retained identity is not bound to the protected Quadlet and Auth settings',
    );
    currentIdentity = retained.identity;
  } else if (apiPresent) {
    currentIdentity = JSON.parse((await podman(['exec', containerId, 'cat', '/app/update-identity.json'])).stdout);
    repoDigests = await json(['image', 'inspect', '--format', '{{json .RepoDigests}}', imageId]);
    if (!fixture)
      check(
        repoDigests.filter(item => pattern.test(item)).length === 1,
        'The installed API image has no unique canonical GHCR digest; rollout admission fails closed.',
      );
    else
      check(
        (pattern.test(currentImage) || imagePattern(fixtureRepository).test(currentImage)) && repoDigests.includes(currentImage),
        'The disposable API image reference is not bound to its exact immutable local registry digest.',
      );
  }
  if (apiPresent)
    check(
      unitImages.length === 1 &&
        pattern.test(unitImages[0]) &&
        unitImages[0] === currentImage &&
        (held || fixture || repoDigests.includes(unitImages[0])),
      'A deployment must retain the exact admitted running API image in the regular prior Quadlet for rollback.',
    );

  const prior = v.codexia_expected_prior_image;
  if (prior !== undefined)
    check(
      (prior === '' && !apiPresent) ||
        (prior !== '' && apiPresent && prior === currentImage) ||
        (heldInput !== undefined && !held && prior === heldInput.prior),
      'The running API is not the release that the approved deployment plan observed.',
    );
  if (apiPresent && !fixture) {
    step('Admit the published candidate against installed API and deployed UI identities');
    try {
      assertPushDeploymentAdmission(
        v.codexia_deployment_certificate,
        { image: unitImages[0], identity: currentIdentity },
        {
          expectedMainSha: v.codexia_verified_main_sha,
          deployedUiEpoch: v.codexia_deployed_ui_epoch,
          context: target,
          apiEpochUpgradeApproved: v.codexia_api_epoch_upgrade_approved === true,
        },
      );
    } catch (error) {
      throw new HostFailure(error.message);
    }
  }
  if (apiPresent) {
    const change = v.codexia_expected_schema_change;
    check(
      change &&
        Number.isSafeInteger(change.steps) &&
        typeof change.destructive === 'boolean' &&
        // DDL is applied only under explicit approval. A zero-step plan still binds the observed catalog.
        change.steps > 0 === (v.codexia_database_schema_change_approved === true) &&
        [change.planDigest, change.stepsDigest, change.from].every(value => digest.test(value ?? '')) &&
        change.target === candidate.migrationFingerprint,
      'The approved schema plan does not match the live database and candidate schema, or the database schema changed without an approved plan.',
    );
    check(
      (candidate.apiEpoch === currentIdentity.apiEpoch ||
        (v.codexia_api_epoch_upgrade_approved === true &&
          currentIdentity.apiEpoch >= 8 &&
          candidate.apiEpoch > currentIdentity.apiEpoch)) &&
        candidate.persistenceFormat === currentIdentity.persistenceFormat,
      'API epoch or persistence format changed, or the database schema changed without an approved plan.',
    );
  }
  assertActivationMode(v, { apiPresent, fixture });

  step('Inspect staged Better Auth runtime settings without following links');
  const settingsFile = `${settingsDirectory}/runtime.env`;
  const settingsStat = await statOf(settingsFile);
  check(
    settingsStat?.isFile() && settingsStat.uid === user.uid && (settingsStat.mode & 0o777) === 0o600,
    'Better Auth activation requires the private auth-runtime settings file; run the approved auth-runtime operation first.',
  );
  const settings = await readFile(settingsFile, 'utf8');
  const settingsSha256 = sha256(settings);
  assertAuthSettings(settings);
  if (apiPresent) {
    const approved = v.codexia_expected_auth_settings;
    check(
      settingsDigests.length === 1 &&
        (approved === undefined
          ? settingsDigests[0] === settingsSha256
          : approved.priorUnitSha256 === sha256(unitContent) && approved.stagedSha256 === settingsSha256),
      'Staged Better Auth settings differ from the admitted running settings. Re-observe and approve the exact R8 Auth change.',
    );
  }
  const settingsCopy = `${settingsDirectory}/runtime-${settingsSha256}.env`;
  await installFile(settingsCopy, settings, 0o600);
  step('Verify every staged Better Auth Podman secret exists before activation');
  const secrets = await json(['secret', 'inspect', ...authSecrets]);
  check(
    secrets
      .map(secret => secret.Spec.Name)
      .sort()
      .join() === [...authSecrets].sort().join(),
    'A staged Better Auth Podman secret is missing',
  );

  step('Render a digest-specific candidate Quadlet outside the active unit path');
  const candidateUnit = `${stateDirectory}/candidate-${image.split('sha256:').at(-1)}-better-auth-${settingsSha256}.container`;
  await installFile(
    candidateUnit,
    renderApiQuadlet(await text('deploy/quadlet/codexia-api.container'), { image, profile: v.codexia_profile, home, settingsSha256 }),
    0o600,
  );

  step('Apply or recover the API Quadlet under the host lock');
  const helperDigests = {};
  for (const [name, source] of Object.entries(helperSources(helpers))) helperDigests[name] = sha256(await text(source));
  const plan = {
    candidateUnit,
    helperDigests,
    image,
    identity: candidate,
    sourceSha: v.codexia_source_sha,
    priorSourceSha: apiPresent ? currentIdentity.sourceSha : v.codexia_source_sha,
    production: !fixture,
    profile: fixture,
    fixtureImageRepository: fixtureRepository,
    authSettingsFile: settingsCopy,
    authSettingsDigest: settingsSha256,
    schemaChange: v.codexia_expected_schema_change ?? null,
    authCatalogSha256: v.codexia_expected_auth_catalog_sha256 ?? null,
    heldSchemaChange: held ? heldInput : null,
    apiEpochUpgradeApproved: v.codexia_api_epoch_upgrade_approved === true,
    deployedUiEpoch: v.codexia_deployed_ui_epoch,
    backupOmissionApproved: v.codexia_backup_omission_approved === true,
    firstActivation: v.codexia_expected_first_activation ?? null,
    recoveryActivation: v.codexia_expected_recovery_activation ?? null,
    adoptionActivation: v.codexia_expected_adopt_activation ?? null,
    admittedContainer: running ? observation : '',
    admittedUnitSha256: apiPresent ? sha256(unitContent) : '',
    admittedUnitImage: apiPresent ? unitImages[0] : '',
  };
  // The admitted plan is supplied on stdin, never argv. Only allowlisted stage and remedy values leave this step.
  const transaction = await execute('node', [`${home}/.local/bin/codexia-lifecycle.mjs`, 'deploy'], {
    env: deploymentEnv,
    input: JSON.stringify(plan),
    allow: null,
  });
  const outcome = transactionOutcome(transaction, image);
  const selected = await statOf(`${home}/.local/share/codexia-backup/current`);
  return { outcome, image, apiPresent, backupRuntimeSelected: Boolean(selected?.isSymbolicLink()) };
}

const helperSources = helpers => ({
  ...Object.fromEntries(Object.entries(helpers.commands).map(([name, source]) => [name, `deploy/backup/${source}`])),
  'codexia-auth-runtime-bootstrap': 'deploy/ansible/provision-auth-database.sh',
});

const canonical = value =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort()) : item,
  );

/** A first, restored or adopted Backend needs exactly its own mode of approval. */
export function assertActivationMode(v, { apiPresent, fixture }) {
  const first = v.codexia_expected_first_activation;
  const recovery = v.codexia_expected_recovery_activation;
  const adoption = v.codexia_expected_adopt_activation;
  const install = v.codexia_initial_install_approved === true;
  const initialization = v.codexia_database_initialization_approved === true;
  if (!apiPresent && recovery === undefined && adoption === undefined)
    check(
      install && initialization && (fixture || typeof first === 'object'),
      'A fresh production activation requires the approved R6 plan and a separately initialized and verified database plus explicit approval.',
    );
  if (recovery !== undefined)
    check(
      typeof recovery === 'object' && !apiPresent && first === undefined && !install && !initialization,
      'Restored Backend recovery requires the R3 evidence, an isolated clean API slot and no new database initialization approval.',
    );
  if (adoption !== undefined)
    check(
      typeof adoption === 'object' &&
        !apiPresent &&
        first === undefined &&
        recovery === undefined &&
        v.codexia_database_adoption_approved === true &&
        !install &&
        !initialization,
      'Existing-owner adoption requires a reviewed R6 plan and separately verified preservation without database initialization.',
    );
}

export function transactionOutcome({ code, stdout, stderr }, image) {
  const rows = stdout.split('\n');
  const tagged = prefix => rows.find(row => row.startsWith(prefix))?.slice(prefix.length);
  if (code !== 0) {
    const cause =
      stderr.includes('EACCES') || stderr.includes('permission denied')
        ? 'container secret or file permissions'
        : (tagged('FAILURE_REMEDY=') ?? 'container runtime or unclassified initializer error');
    throw new HostFailure(
      `Deployment transaction failed during ${tagged('FAILURE_STAGE=') ?? 'an unclassified transaction command'} (cause: ${cause}, exit code ${code ?? 'unknown'}).`,
    );
  }
  return ['HELD_FOR_FRONTEND', 'UPDATED', 'REPAIRED'].find(word => rows.includes(`${word} ${image}`)) ?? 'VERIFIED';
}
