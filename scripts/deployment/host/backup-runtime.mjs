// Initial/explicit Backup provisioning. Release selection and API attachment remain owned by their existing lifecycle.
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withHostLock } from '../engine/lock.mjs';
import { backupAdmin, prepareBackupDatabase, verifyBackupSocket } from './backup-database.mjs';
import { followBackupRelease } from './backup-release.mjs';
import { installBackupTools } from './backup-tools.mjs';
import {
  baseEnvironment,
  check,
  inspectProtectedFile,
  installNewFile,
  installProtectedFile,
  privateDirectory,
  readProtectedFile,
  run,
  statOf,
  step,
  targetEnvironment,
  userEnvironment,
} from './common.mjs';

const lifecycle = fileURLToPath(new URL('../../../deploy/ansible/lifecycle.mjs', import.meta.url));
const triggers = ['codexia-backup-dispatch.path', 'codexia-backup-dispatch.timer'];
const dispatch = 'codexia-backup-dispatch.service';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const hex64 = /^[a-f0-9]{64}$/u;
const dormantPolicy = `${JSON.stringify({ ownerManagedDestinations: true, destinations: [], maintenanceWindows: [] })}\n`;

async function ensureFile(file, bytes, mode, uid) {
  if (await inspectProtectedFile(file, uid, mode)) {
    check(
      Buffer.from(bytes).equals(await readProtectedFile(file, uid, mode)),
      'Existing Backup settings differ from the reviewed configuration',
    );
    return;
  }
  await installNewFile(file, bytes, mode, uid, process.getgid());
}
async function assertIdle(state) {
  for (const name of ['deploy-transaction.json', 'cutover-transaction.json', 'backup-transaction']) {
    check(!(await statOf(join(state, name))), 'Pending deployment or retired journal requires explicit recovery');
  }
}

/** Only the original private key is allowed when a sealed credential or executor setup already exists. */
async function sealingKeys(directory, query, uid, apiSecretAbsent) {
  const privateFile = join(directory, 'sealing-private.pem');
  const existing = await statOf(privateFile);
  if (!existing) {
    for (const name of ['sealing-public.pem', 'executor.json', 'executor.env', 'database.env']) {
      check(!(await statOf(join(directory, name))), 'Recover the original Backup sealing key before provisioning');
    }
    const [databaseState] = (await query('database-state.sql')).split('\n');
    check(
      ['absent', 'journal'].includes(databaseState) && (await apiSecretAbsent()) && (await query('sealing-key-state.sql')) === 't',
      'Recover the original Backup sealing key before provisioning',
    );
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 3072,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    await installNewFile(privateFile, privateKey, 0o600, uid, process.getgid());
  }
  const metadata = await statOf(privateFile);
  const mode = metadata.mode & 0o777;
  check(mode === 0o400 || mode === 0o600, 'Backup sealing private key has unsafe permissions');
  const privateKey = await readProtectedFile(privateFile, uid, mode);
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
  await ensureFile(join(directory, 'sealing-public.pem'), publicKey, 0o644, uid);
  const executorFile = join(directory, 'executor.json');
  if (!(await statOf(executorFile))) {
    await ensureFile(executorFile, `${JSON.stringify({ privateKeyFiles: [privateFile] })}\n`, 0o600, uid);
  }
}

export async function provisionBackupRuntime(
  { target, provision, dormant = false, expectedPolicySha256, profile = false, home = process.env.HOME } = {},
  { execute = run, follow = followBackupRelease } = {},
) {
  check(
    provision === true && typeof dormant === 'boolean' && (dormant || hex64.test(expectedPolicySha256 ?? '')),
    'Backup runtime requires explicit approval and the reviewed policy',
  );
  check(expectedPolicySha256 === undefined || hex64.test(expectedPolicySha256), 'Backup policy digest is invalid');
  check(
    typeof home === 'string' && home.startsWith('/') && process.getuid() === process.geteuid(),
    'Backup runtime requires the service identity',
  );
  const uid = process.getuid();
  const state = join(home, '.local/state/codexia-deploy');
  const configDirectory = join(home, '.config/codexia-backup');
  const runtimeDirectory = join(home, '.local/share/codexia-backup/current');
  const recordFile = join(state, 'deployed-release.json');
  const policyFile = join(configDirectory, 'policy.json');
  const env = { ...baseEnvironment(), ...userEnvironment({ home, uid }), ...targetEnvironment(target) };
  const sys = (args, runner = execute) => runner('systemctl', ['--user', ...args], { env });
  const pod = (args, runner = execute) => runner('podman', args, { env });
  const lifecycleCall = (operation, ...args) => execute(process.execPath, [lifecycle, operation, ...args], { env });
  const record = () => readProtectedFile(recordFile, uid, 0o600);
  const policy = async ({ publishExpected } = {}) => {
    const handle = await open(policyFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      const mode = info.mode & 0o777;
      check(info.isFile() && info.uid === uid && [0o600, 0o644].includes(mode), 'Backup policy has unsafe owner, type or permissions');
      const bytes = await handle.readFile();
      if (publishExpected !== undefined) {
        check(hash(bytes) === publishExpected, 'Backup policy changed after observation');
        if (mode !== 0o644) await handle.chmod(0o644);
      }
      return bytes;
    } finally {
      await handle.close();
    }
  };
  const verifyPolicy = async expected => check(hash(await policy()) === expected, 'Backup policy changed after approval');
  const verifyRecord = async expected => {
    await assertIdle(state);
    check(hash(await record()) === expected, 'The committed release changed during Backup provisioning');
  };
  check(!(await statOf(join(state, 'cutover-transaction.json'))), 'Retired deployment journal requires explicit recovery');
  if (dormant) {
    const admitted = await follow({ target, inspectDormant: true, profile, home }, { execute });
    if (!admitted.provisioningPending || admitted.fenced) return { selected: admitted.selected, fenced: admitted.fenced, changed: false };
  }
  if (!dormant) await verifyPolicy(expectedPolicySha256);
  await lifecycleCall('recover-backup');
  const recordBytes = await record();
  const recordSha = hash(recordBytes);
  const current = JSON.parse(recordBytes);
  const selected = await follow({ target, profile, resumeEnabled: false, provision: true, dormant, home }, { execute });
  if (!selected.selected || selected.fenced) return selected;

  step('Prepare the approved Backup policy, credentials and runtime');
  let query;
  let keyId;
  let policySha;
  await withHostLock(state, async lock => {
    const lockedExecute = (file, args, options) => execute(file, args, { ...options, lock });
    await verifyRecord(recordSha);
    if (dormant) {
      // Recheck dormant authority under the mutation lock; an executor activated in the meantime is not a first install.
      const admitted = await follow({ target, inspectDormant: true, profile, home }, { execute: lockedExecute });
      check(admitted.provisioningPending && !admitted.fenced, 'Backup provisioning is no longer pending');
    }
    await privateDirectory(configDirectory, uid);
    if (dormant && !(await statOf(policyFile))) await ensureFile(policyFile, dormantPolicy, 0o644, uid);
    policySha = hash(await policy());
    check(expectedPolicySha256 === undefined || policySha === expectedPolicySha256, 'Backup policy changed after approval');
    const runtimeNode = join(runtimeDirectory, 'bin/node');
    const api = join(runtimeDirectory, 'app/node_modules/@codexia/api/dist');
    await lockedExecute(
      runtimeNode,
      [
        '--input-type=module',
        '-e',
        `
      import {readFileSync} from 'node:fs';
      import {pathToFileURL} from 'node:url';
      const [api, policy] = process.argv.slice(1);
      const {backupPolicySchema} = await import(pathToFileURL(api+'/backup-console-routes.js'));
      backupPolicySchema.parse(JSON.parse(readFileSync(policy)));
    `,
        api,
        policyFile,
      ],
      { env },
    );
    await policy({ publishExpected: policySha });
    await installBackupTools({ home }, { execute: lockedExecute });
    const { stdout: adminPassword } = await pod(
      ['secret', 'inspect', '--showsecret', '--format', '{{.SecretData}}', 'codexia-postgres-admin-password'],
      lockedExecute,
    );
    check(/^[a-f0-9]{64}$/iu.test(adminPassword), 'The PostgreSQL administrator credential is invalid');
    query = backupAdmin({ home, adminPassword, execute: lockedExecute, env });
    await verifyBackupSocket({ home, admin: query });
    await sealingKeys(
      configDirectory,
      query,
      uid,
      async () =>
        (await lockedExecute('podman', ['secret', 'exists', 'codexia-backup-api-database-url'], { env, allow: [0, 1] })).code === 1,
    );
    const { stdout } = await lockedExecute(
      runtimeNode,
      [
        '--input-type=module',
        '-e',
        `
      import {createPublicKey} from 'node:crypto';
      import {readFileSync} from 'node:fs';
      import {pathToFileURL} from 'node:url';
      const [api,directory] = process.argv.slice(1);
      const {backupCredentialKeyId}=await import(pathToFileURL(api+'/backup-credential-envelope.js'));
      const {backupExecutorConfigSchema,readPrivateBackupFile}=await import(pathToFileURL(api+'/backup-console-executor.js'));
      const config=backupExecutorConfigSchema.parse(JSON.parse(await readPrivateBackupFile(directory+'/executor.json')));
      const expected=backupCredentialKeyId(readFileSync(directory+'/sealing-public.pem','utf8'));
      for(const file of config.privateKeyFiles) {
        const pem=await readPrivateBackupFile(file);
        if(backupCredentialKeyId(createPublicKey(pem).export({type:'spki',format:'pem'}))===expected){console.log(expected);process.exit(0);}
      }
      process.exit(1);
    `,
        api,
        configDirectory,
      ],
      { env },
    );
    keyId = stdout;
    check(/^sha256:[a-f0-9]{64}$/u.test(keyId), 'The Backup executor does not match the public sealing key');
    await prepareBackupDatabase({ home, configDirectory, runtimeDirectory, adminPassword }, { execute: lockedExecute });
    await ensureFile(
      join(configDirectory, 'executor.env'),
      [
        `CODEXIA_IMAGE_REPOSITORY=${env.CODEXIA_IMAGE_REPOSITORY}`,
        `CODEXIA_BACKUP_POLICY_FILE=${policyFile}`,
        `CODEXIA_BACKUP_EXECUTOR_CONFIG_FILE=${join(configDirectory, 'executor.json')}`,
        `CODEXIA_BACKUP_RUNNER=${join(home, '.local/bin/codexia-backup-runner')}`,
        '',
      ].join('\n'),
      0o600,
      uid,
    );
    // Inert staging follows the approved current policy; the lifecycle separately protects any installed drop-in.
    await installProtectedFile(
      join(configDirectory, 'api-quadlet.conf'),
      [
        `# Operator policy SHA-256 ${policySha}`,
        '[Container]',
        'Secret=codexia-backup-api-database-url,type=env,target=CODEXIA_BACKUP_API_DATABASE_URL',
        'Volume=%h/.config/codexia-backup/policy.json:/run/codexia-backup/policy.json:ro,z',
        'Volume=%h/.config/codexia-backup/sealing-public.pem:/run/codexia-backup/sealing-public.pem:ro,z',
        'Environment=CODEXIA_BACKUP_POLICY_FILE=/run/codexia-backup/policy.json',
        'Environment=CODEXIA_BACKUP_PUBLIC_KEY_FILE=/run/codexia-backup/sealing-public.pem',
        '',
      ].join('\n'),
      0o600,
      uid,
    );
    // The dispatch verification must not inherit the closed preparation lease.
    query = backupAdmin({ home, adminPassword, execute, env });
  });
  await lifecycleCall('attach-backup', current.image, policySha, recordSha);
  const fenced = await withHostLock(state, async lock => {
    const lockedExecute = (file, args, options) => execute(file, args, { ...options, lock });
    await verifyRecord(recordSha);
    await verifyPolicy(policySha);
    const { stdout: expected } = await pod(['image', 'inspect', '--format', '{{.Id}}', current.image], lockedExecute);
    const { stdout: live } = await pod(['inspect', '--format', '{{.Image}} {{.State.Health.Status}}', 'codexia-api'], lockedExecute);
    check(
      hex64.test(expected.replace(/^sha256:/u, '')) && live.replace(/^sha256:/u, '') === `${expected.replace(/^sha256:/u, '')} healthy`,
      'Backup activation requires the committed healthy API',
    );
    await pod(
      [
        'exec',
        'codexia-api',
        'sh',
        '-ec',
        'test -n "$CODEXIA_BACKUP_API_DATABASE_URL" && test -r "$CODEXIA_BACKUP_PUBLIC_KEY_FILE" && test -r "$CODEXIA_BACKUP_POLICY_FILE"',
      ],
      lockedExecute,
    );
    const show = async (name, property) => (await sys(['show', name, `--property=${property}`, '--value'], lockedExecute)).stdout;
    const active = await show(triggers[0], 'ActiveState');
    const enabled = await show(triggers[0], 'UnitFileState');
    const timer = await show(triggers[1], 'UnitFileState');
    const timerActive = await show(triggers[1], 'ActiveState');
    if ([enabled, timer].includes('masked')) return true;
    check(enabled === timer, 'Backup trigger enablement differs; reconcile the operator fence before proceeding');
    if (current.recoveryOperationId != null && active === 'inactive' && timerActive === 'inactive' && enabled === 'disabled') return true;
    if (current.recoveryOperationId != null)
      check(
        active === 'active' && timerActive === 'active' && enabled === 'enabled',
        'Restored dispatch state requires operator reconciliation',
      );
    check(
      ['enabled', 'disabled'].includes(enabled) && ['active', 'inactive', 'failed'].includes(active),
      'Unrecognized Backup dispatch state',
    );
    await sys(['enable', '--now', ...triggers], lockedExecute);
    return false;
  });
  if (!fenced) {
    // The oneshot's own exit proves one dispatch ran; it takes the host lock, so it runs after the lease is released.
    await sys(['start', dispatch]);
    const published = await query('verify-dispatch.sql', { prefix: `\\set key_id '${keyId}'\n` });
    check(published === 't', 'The Backup dispatch did not publish its capability');
  }
  return { selected: true, fenced };
}
