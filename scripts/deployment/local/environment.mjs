// Local execution environment of the dedicated VM (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc).
// Everything here is read-only except the explicit inventory file in a caller-owned private scratch directory.
// Checks report OK / MISSING / UNKNOWN with Japanese detail and remedy; they never repair the host.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import nodeOs from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authSchemaFingerprint, CODEXIA_AUTH_SCHEMA } from '../../../packages/api/src/auth-schema.ts';
import { observeLifecycleHost } from '../engine/host-observation.mjs';
import { hostLockHeldHere } from '../engine/lock.mjs';
import { SITE_STAGES } from '../engine/phases.mjs';
import { assertStateCredentials } from '../engine/tofu.mjs';
import { redactText } from './diagnostics.mjs';

export const SAFE_PATH = '/usr/lib/codexia-bootstrap/bin:/usr/local/bin:/usr/bin:/bin';
// Pre-start preconditions the Node entry cannot create itself (the codexia-bootstrap package and the installer provide them). Podman is not one of them:
// the R4 host stage installs and verifies it, so its absence on an empty VM is PENDING, never a blocker for R4.
export const REQUIRED_TOOLS = Object.freeze(['ansible-playbook', 'git', 'flock', 'gh']);
export const R4_PROVIDED_TOOLS = Object.freeze(['podman']);
const INITIAL_HOST_REMEDY = '新規VMでは独立した運用者が sudo codexia-bootstrap run を実行し、起動前提の準備を承認してください。';
export const PREPARE_HOST_REMEDY =
  '署名検証済みの .deb を排他付きで apt により再導入する（README の同一版の再導入手順: apt-get install --reinstall codexia-bootstrap=<導入済み版>）';
const ANSIBLE_STAGES = SITE_STAGES;
const REPOSITORY_CONTRACT_FILES = Object.freeze([
  'deploy/ansible/site.yml',
  'deploy/opentofu/cloudflare/versions.tf',
  'deploy/opentofu/cloudflare/import-contract.json',
  'deploy/opentofu/supply/manifest.json',
  'deploy/cloudflare/ui-routes.json',
]);
const POSTGRES_SOCKET_NAME = '.s.PGSQL.5432';
const OUTPUT_LIMIT = 64 * 1024;

/**
 * Runs one executable with an explicit, minimal environment (no ambient inheritance) and returns its result.
 * A missing executable rejects with `ENOENT`; a non-zero exit resolves with its code.
 */
export function runCommand(file, args, { env = { PATH: SAFE_PATH }, cwd, timeout = 60_000 } = {}) {
  assert.ok(typeof file === 'string' && file.length > 0 && Array.isArray(args), 'A command and its arguments are required');
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, cwd, timeout, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', part => {
      if (stdout.length < OUTPUT_LIMIT) stdout += part;
    });
    child.stderr.setEncoding('utf8').on('data', part => {
      if (stderr.length < OUTPUT_LIMIT) stderr += part;
    });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code: code ?? -1, signal, stdout, stderr }));
  });
}

/** The single Node minimum: the major of package.json `engines.node` (">=24.0.0"). */
export function nodeMinimumMajor(packageJsonText) {
  const range = JSON.parse(packageJsonText).engines?.node ?? '';
  const match = /^>=\s*(\d+)(?:\.\d+){0,2}$/u.exec(range);
  assert.ok(match, 'package.json engines.node must be a ">=<major>" range');
  return Number(match[1]);
}

const defaultOs = () => ({
  nodeExecutable: process.execPath,
  getuid: () => process.getuid?.(),
  arch: () => nodeOs.arch(),
  userInfo: () => nodeOs.userInfo(),
  nodeVersion: process.versions.node,
});

const defaultFs = () => ({
  lstat: file => fs.lstatSync(file, { throwIfNoEntry: false }),
  readdir: directory => fs.readdirSync(directory),
  readFile: file => fs.readFileSync(file, 'utf8'),
  realpath: file => fs.realpathSync(file),
});

const ownedBy = (stat, uid) => stat.uid === uid;
const modeOf = stat => stat.mode & 0o777;

function parseOsRelease(text) {
  const values = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Z_]+)=(.*)$/u.exec(line.trim());
    if (match) values[match[1]] = match[2].replace(/^"(.*)"$/u, '$1');
  }
  return values;
}

/** Reads the environment and returns `[{id, status, detail, remedy}]`. Status is OK, MISSING or UNKNOWN. */
export async function checkEnvironment({
  repositoryRoot,
  serviceHome,
  stateDirectory,
  socketDirectory,
  run = runCommand,
  fs: files = defaultFs(),
  os: host = defaultOs(),
} = {}) {
  assert.ok(path.isAbsolute(repositoryRoot ?? ''), 'repositoryRoot must be absolute');
  const checks = [];
  const add = (id, status, detail, remedy = '') => checks.push({ id, status, detail, remedy });
  const unknownError = (id, error, remedy) => add(id, 'UNKNOWN', `確認できませんでした: ${redactText(error.message)}`, remedy);
  const probe = (file, args) => run(file, args, { env: { PATH: SAFE_PATH, HOME: serviceHome, LANG: 'C.UTF-8' }, cwd: repositoryRoot });
  const failedProbe = (tool, { code, signal, stderr }) => {
    const cause = redactText(stderr, 240);
    return `${tool} --version: ${signal ? `signal ${signal}` : `終了コード ${code}`}${cause ? `。観測: ${cause}` : '。原因は未確認'}`;
  };

  // 1. Not root: the Codexia runtime never runs as root permanently.
  try {
    const uid = host.getuid();
    if (uid === undefined)
      add('runtime.user', 'UNKNOWN', '実行ユーザーを特定できません。', 'Linux 上の専用の運用者アカウントで実行してください。');
    else if (uid === 0)
      add(
        'runtime.user',
        'MISSING',
        'root で実行されています。Codexia の常時実行は禁止です。',
        '専用の非root運用者アカウントで実行し直してください。',
      );
    else add('runtime.user', 'OK', `非root（uid ${uid}）で実行されています。`);
  } catch (error) {
    unknownError('runtime.user', error, '非root運用者アカウントで実行してください。');
  }

  // 2. Node.js at the repository's own minimum (package.json `engines.node`, the single contract) and the npm shipped with it
  //    (cf-runtime pins the cf CLI through that npm-cli.js).
  try {
    const minimum = nodeMinimumMajor(files.readFile(path.join(repositoryRoot, 'package.json')));
    const major = Number(String(host.nodeVersion).split('.')[0]);
    if (major >= minimum) add('runtime.node', 'OK', `Node.js ${host.nodeVersion}`);
    else add('runtime.node', 'MISSING', `Node.js ${host.nodeVersion} は ${minimum} 未満です。`, PREPARE_HOST_REMEDY);
  } catch (error) {
    unknownError('runtime.node', error, PREPARE_HOST_REMEDY);
  }
  try {
    const npmCli = path.join(path.dirname(path.dirname(host.nodeExecutable)), 'lib/node_modules/npm/bin/npm-cli.js');
    if (files.lstat(npmCli)) add('runtime.npm', 'OK', 'Node に同梱の npm があります。');
    else add('runtime.npm', 'MISSING', 'Node と同じ配布物の npm-cli.js がありません（cf の固定導入に必要）。', PREPARE_HOST_REMEDY);
  } catch (error) {
    unknownError('runtime.npm', error, PREPARE_HOST_REMEDY);
  }
  // The code and assets are one dpkg package. An unconfigured, mixed or modified installation never starts a deployment.
  try {
    const result = await probe('/bin/bash', [path.join(repositoryRoot, 'scripts/deployment/package/package-integrity.sh')]);
    if (result.code !== 0 && result.code !== 1) throw new Error('dpkg の整合性確認を実行できません。');
    const complete = result.code === 0;
    add(
      'package.integrity',
      complete ? 'OK' : 'MISSING',
      complete
        ? 'codexia-bootstrap パッケージは構成済みで、同梱ファイルに欠落・改変がありません。'
        : 'codexia-bootstrap パッケージが未構成・不完全、または同梱ファイルが改変されています。',
      complete ? '' : PREPARE_HOST_REMEDY,
    );
  } catch (error) {
    unknownError('package.integrity', error, PREPARE_HOST_REMEDY);
  }

  // 3. Ubuntu 26.04 on x86-64. A mismatch is reported explicitly as MISSING, never as a silent warning.
  try {
    const release = parseOsRelease(files.readFile('/etc/os-release'));
    const arch = host.arch();
    const ok = release.ID === 'ubuntu' && release.VERSION_ID === '26.04' && arch === 'x64';
    add(
      'platform.ubuntu-2604-x64',
      ok ? 'OK' : 'MISSING',
      ok ? 'Ubuntu 26.04 x86-64 です。' : `対象外の環境です（${release.ID ?? '不明'} ${release.VERSION_ID ?? '不明'} / ${arch}）。`,
      ok ? '' : 'Ubuntu 26.04 x86-64 の専用VMでのみ実行してください。',
    );
  } catch (error) {
    unknownError('platform.ubuntu-2604-x64', error, '/etc/os-release を確認してください。');
  }

  // 3b. The process runs as the rootless service account (owner of State, host lock and credentials).
  try {
    serviceIdentity({ userInfo: host.userInfo });
    add('runtime.service-identity', 'OK', 'サービスアカウント codexia（uid/gid は製品契約と一致）で実行しています。');
  } catch (error) {
    // Only a violated identity contract is MISSING; an unreadable /etc/group or contract file is not observed, hence UNKNOWN.
    if (!(error instanceof assert.AssertionError))
      unknownError('runtime.service-identity', error, '/etc/group と deploy/product-contract.json を読める状態か確認してください。');
    else
      add(
        'runtime.service-identity',
        'MISSING',
        error.message,
        `製品契約の uid/gid を持つサービスアカウント codexia で実行してください。${INITIAL_HOST_REMEDY}`,
      );
  }

  // 3c. The service home the checks and the host lock use is the real home of that account: the host observation
  //     (preflight-observe.py) resolves the same account's home, so any other directory would compare two different worlds.
  try {
    const accountHome = host.userInfo().homedir;
    if (typeof accountHome !== 'string' || !path.isAbsolute(accountHome)) {
      add(
        'runtime.service-home',
        'UNKNOWN',
        'サービスアカウントの home を絶対パスで特定できません。',
        'サービスアカウント codexia の home（passwd）を確認してください。',
      );
    } else {
      // Both homes must be observed as existing directories: an unresolvable path is never equal to another by its spelling.
      const real = files.realpath ?? defaultFs().realpath;
      const observe = target => {
        try {
          const resolved = real(target);
          return files.lstat(resolved)?.isDirectory() ? { path: resolved } : { missing: '通常のディレクトリではありません' };
        } catch (error) {
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { missing: '存在しません' };
          return { unknown: redactText(error?.message ?? String(error)) };
        }
      };
      const chosen = observe(serviceHome ?? '');
      const account = observe(accountHome);
      if (chosen.missing)
        add(
          'runtime.service-home',
          'MISSING',
          `サービス home ${serviceHome} が${chosen.missing}。`,
          '--service-home を外す（または実在する実 home を指定）して、サービスアカウント codexia で再実行してください。',
        );
      else if (chosen.unknown)
        add(
          'runtime.service-home',
          'UNKNOWN',
          `サービス home ${serviceHome} を確認できませんでした: ${chosen.unknown}`,
          'ディレクトリの権限を確認してください。',
        );
      else if (account.missing || account.unknown)
        add(
          'runtime.service-home',
          'UNKNOWN',
          `サービスアカウントの home ${accountHome} を確認できませんでした: ${account.missing ?? account.unknown}`,
          'サービスアカウント codexia の home（passwd）とディレクトリの状態を確認してください。',
        );
      else if (chosen.path === account.path)
        add('runtime.service-home', 'OK', 'サービス home はサービスアカウントの実 home と一致しています。');
      else
        add(
          'runtime.service-home',
          'MISSING',
          `--service-home ${serviceHome} がサービスアカウントの実 home ${accountHome} と異なります。観測・host lock は実 home だけを見ます。`,
          '--service-home を外す（または実 home を指定）して、サービスアカウント codexia で再実行してください。',
        );
    }
  } catch (error) {
    unknownError('runtime.service-home', error, 'サービスアカウント codexia の home（passwd）を確認してください。');
  }

  // 4. Required tools: present (exit 0 on --version), missing (ENOENT) or present but not answering (UNKNOWN).
  for (const tool of REQUIRED_TOOLS) {
    const id = `tool.${tool}`;
    try {
      const result = await probe(tool, ['--version']);
      if (result.code === 0) add(id, 'OK', redactText(result.stdout.split('\n')[0]) || `${tool} が利用できます。`);
      else add(id, 'UNKNOWN', failedProbe(tool, result), `${tool} の導入状態を確認してください。`);
    } catch (error) {
      if (error?.code === 'ENOENT')
        add(id, 'MISSING', `${tool} が見つかりません。`, tool === 'ansible-playbook' ? INITIAL_HOST_REMEDY : PREPARE_HOST_REMEDY);
      else unknownError(id, error, `${tool} の導入状態を確認してください。`);
    }
  }
  for (const tool of R4_PROVIDED_TOOLS) {
    const id = `tool.${tool}`;
    try {
      const result = await probe(tool, ['--version']);
      if (result.code === 0) add(id, 'OK', redactText(result.stdout.split('\n')[0]) || `${tool} が利用できます。`);
      else add(id, 'UNKNOWN', failedProbe(tool, result), `${tool} の導入状態を確認してください。`);
    } catch (error) {
      if (error?.code === 'ENOENT') add(id, 'PENDING', `${tool} は未導入です（R4 の host 段階が導入・検証します）。`);
      else unknownError(id, error, `${tool} の導入状態を確認してください。`);
    }
  }

  // The R4 privilege lease is granted only at the admitted Ansible port, never during diagnosis or planning.
  try {
    const result = await probe('sudo', ['-n', '-k', '-u', 'root', '--', '/usr/bin/true']);
    if (result.code === 0)
      add('privilege.become', 'MISSING', '包括 sudo 権限が残存しています。', '運用者が sudoers を独立確認し、不要な包括権限を撤去する');
    else if (result.code === 1) add('privilege.become', 'OK', '包括 sudo 権限なし。R4 の特権処理の直前だけ運用者が承認する。');
    else add('privilege.become', 'UNKNOWN', 'sudo の状態を確認できません。', PREPARE_HOST_REMEDY);
  } catch (error) {
    unknownError('privilege.become', error, PREPARE_HOST_REMEDY);
  }

  // 5. The certified repository contract files are present.
  try {
    const absent = [];
    for (const relative of REPOSITORY_CONTRACT_FILES) if (!files.lstat(path.join(repositoryRoot, relative))) absent.push(relative);
    add(
      'repository.contract',
      absent.length === 0 ? 'OK' : 'MISSING',
      absent.length === 0 ? '認定リポジトリの契約ファイルがあります。' : `契約ファイルがありません: ${absent.join(', ')}`,
      absent.length === 0 ? '' : PREPARE_HOST_REMEDY,
    );
  } catch (error) {
    unknownError('repository.contract', error, PREPARE_HOST_REMEDY);
  }

  // 6. State credentials (owner-only files written by Ansible secrets/base). Missing means host -> secrets -> base is not converged.
  try {
    assertStateCredentials(serviceHome);
    add('state.credentials', 'OK', 'State 資格ファイルは所有者限定で存在します。');
  } catch (error) {
    const unknown = error?.code === 'EACCES' || error?.code === 'EPERM';
    add(
      'state.credentials',
      unknown ? 'UNKNOWN' : 'MISSING',
      unknown
        ? `State 資格を確認できませんでした: ${error.message}`
        : `State 資格が未準備、または所有者・modeが不正です（host→secrets→base 未収束の可能性）。`,
      unknown ? 'サービスホームの権限を確認してください。' : 'Ansible の host → secrets → base を承認のもとで順に収束させてください。',
    );
    // Only positively absent files mark the initial run; an unreadable or unsafe one is not evidence of it. Ansible writes the
    // passphrase before the PGPASSFILE, so a PGPASSFILE alone is a lost passphrase and is never completed with a new one.
    try {
      const directory = path.join(serviceHome, '.config/codexia-opentofu');
      if (!unknown && (!files.lstat(directory) || assertStateCredentials(serviceHome, { allowMissingFiles: true }) === null)) {
        checks.at(-1).incomplete = true;
        if (!files.lstat(path.join(directory, 'state.pgpass'))) checks.at(-1).absent = true;
      }
    } catch {
      /* absence not proven: the check stays MISSING */
    }
  }

  // 7. PostgreSQL 18 Unix Socket of the state database.
  try {
    if (!path.isAbsolute(socketDirectory ?? ''))
      add(
        'postgres.socket',
        'MISSING',
        'Unix Socket ディレクトリが絶対パスではありません。',
        'socket ディレクトリを絶対パスで指定してください。',
      );
    else {
      const stat = files.lstat(path.join(socketDirectory, POSTGRES_SOCKET_NAME));
      if (!stat) {
        add(
          'postgres.socket',
          'MISSING',
          'PostgreSQL の Unix Socket がありません。',
          'PostgreSQL 18 のコンテナを base 段階で収束させ、起動を確認してください。',
        );
        checks.at(-1).absent = true;
      } else if (!stat.isSocket())
        add('postgres.socket', 'MISSING', 'Socket の位置に通常のファイルがあります。', 'ファイルを調査し、無断で削除しないでください。');
      else add('postgres.socket', 'OK', 'PostgreSQL の Unix Socket があります。');
    }
  } catch (error) {
    unknownError('postgres.socket', error, 'Socket ディレクトリの権限を確認してください。');
  }

  // 8. The deployment state directory is owner-only and host.lock (if present) is an owner-only regular file.
  try {
    const uid = host.getuid();
    const dir = files.lstat(stateDirectory);
    if (!dir) {
      add(
        'state.directory',
        'MISSING',
        '配備状態ディレクトリがありません。',
        'base 段階で所有者限定の状態ディレクトリを作成してください。',
      );
      checks.at(-1).absent = true;
    } else if (!dir.isDirectory())
      add('state.directory', 'MISSING', '配備状態の位置がディレクトリではありません。', '調査してください。無断で削除しないでください。');
    else if (!ownedBy(dir, uid) || modeOf(dir) !== 0o700)
      add(
        'state.directory',
        'MISSING',
        '配備状態ディレクトリが所有者限定（0700）ではありません。',
        '所有者と mode を修正してから再確認してください。',
      );
    else {
      const lock = files.lstat(path.join(stateDirectory, 'host.lock'));
      const privateLock = lock?.isFile() === true && ownedBy(lock, uid) && modeOf(lock) === 0o600;
      // Evidence of an interrupted initial run: only the engine's own preparation records have been written here.
      // The automatic diagnostics directory (owner-only, regular report files only) is not State evidence.
      const diagnosticsOnly = entry => {
        const directory = files.lstat(path.join(stateDirectory, entry));
        return (
          directory?.isDirectory() === true &&
          ownedBy(directory, uid) &&
          modeOf(directory) === 0o700 &&
          files.readdir(path.join(stateDirectory, entry)).every(name => /^bootstrap-[0-9TZ]+-[0-9]+\.json$/u.test(name))
        );
      };
      // The secrets stage records the Podman secret identities before the base stage starts PostgreSQL. That receipt is the engine's own
      // write of the same first run, so an owner-only regular receipt does not turn an interruption in between into lost State.
      const privateReceipt = entry => {
        const receipt = files.lstat(path.join(stateDirectory, entry));
        return receipt?.isFile() === true && ownedBy(receipt, uid) && modeOf(receipt) === 0o600;
      };
      // Adoption writes its preparing binding under host.lock before R4 begins. Recognize only an intact private binding
      // for this VM; it permits preflight to resume, never authorizes adoption. The existing observeWorld and locked
      // prepareStateForAdoption path must still re-observe and compare the full target before changing anything.
      const preparingAdoption = entry => {
        if (!privateLock || !privateReceipt(entry)) return false;
        const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
        const keys = (value, expected) =>
          object(value) && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
        const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
        try {
          const receipt = JSON.parse(files.readFile(path.join(stateDirectory, entry)));
          if (!keys(receipt, ['target', 'hostId', 'tunnel', 'existing', 'sourceSha', 'origin'])) return false;
          const { target, hostId, tunnel, existing, sourceSha, origin } = receipt;
          const url = typeof origin === 'string' ? URL.parse(origin) : null;
          return (
            hostId === localHostPin({ readFile: files.readFile }) &&
            keys(target, ['accountId', 'zoneId']) &&
            matches(target.accountId, /^[0-9a-f]{32}$/u) &&
            matches(target.zoneId, /^[0-9a-f]{32}$/u) &&
            matches(tunnel, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u) &&
            object(existing) &&
            existing['cloudflare_zero_trust_tunnel_cloudflared.codexia'] === tunnel &&
            Object.values(existing).every(value => typeof value === 'string' && value.length > 0) &&
            matches(sourceSha, /^[0-9a-f]{40}$/u) &&
            url?.protocol === 'https:' &&
            url.origin === origin &&
            url.port === ''
          );
        } catch {
          return false;
        }
      };
      const onlyLock = files
        .readdir(stateDirectory)
        .every(
          entry =>
            entry === 'host.lock' ||
            (entry === 'bootstrap-secret-ids.json' && privateReceipt(entry)) ||
            (entry === 'state-adoption-preparing.json' && preparingAdoption(entry)) ||
            (entry === 'diagnostics' && diagnosticsOnly(entry)),
        );
      if (!lock) {
        add('state.directory', 'OK', '配備状態ディレクトリは所有者限定です（host.lock は初回取引で作成されます）。');
        checks.at(-1).initial = onlyLock;
      } else if (privateLock) {
        add('state.directory', 'OK', '配備状態ディレクトリと host.lock は所有者限定です。');
        checks.at(-1).initial = onlyLock;
        checks.at(-1).hasLock = true;
      } else
        add(
          'state.directory',
          'MISSING',
          'host.lock が所有者限定の通常ファイルではありません。',
          'host.lock を調査し、無断で削除しないでください。',
        );
    }
  } catch (error) {
    unknownError('state.directory', error, '配備状態ディレクトリの権限を確認してください。');
  }

  // A brand-new VM, or one whose first R4 run was interrupted before the base stage, has no State credentials and no PostgreSQL
  // socket, and a State directory that is absent or holds only the engine's initial preparation records. That is PENDING (resumable; the
  // approved host/secrets/base stages create the rest). Any other State content (a transaction journal, release records) with
  // the credentials or socket gone is lost or anomalous State and stays MISSING/UNKNOWN: nothing is recreated silently.
  const byId = id => checks.find(check => check.id === id);
  const credentials = byId('state.credentials');
  const socket = byId('postgres.socket');
  const directory = byId('state.directory');
  // An absent State directory is initial only while PostgreSQL has not started either. A running socket without any State is a
  // lost State (never inferred to be a fresh install): it stays MISSING and stops.
  // A running socket is accepted as an interrupted first run only with a verified (owner-only) host.lock as evidence that this engine
  // started the run; an empty State directory next to a running socket is not that evidence.
  const initialDirectory =
    directory &&
    ((directory.status === 'MISSING' && directory.absent === true && socket?.absent === true) ||
      (directory.status === 'OK' &&
        directory.initial === true &&
        (socket?.absent === true || (socket?.status === 'OK' && directory.hasLock === true))));
  // The base stage starts PostgreSQL (socket) before it writes the State credentials, so an interruption in between leaves a
  // socket without credentials. Evidence of an initial run is the initial State directory and its preparation records: with the
  // credentials missing it is resumable whether or not the socket exists yet.
  if (credentials?.absent && initialDirectory && (socket?.absent || socket?.status === 'OK')) {
    for (const check of [
      credentials,
      ...(socket?.status === 'MISSING' ? [socket] : []),
      ...(directory.status === 'MISSING' ? [directory] : []),
    ]) {
      check.status = 'PENDING';
      check.detail = `${check.detail} (初回配備: 配備段階で作成・再開されます)`;
    }
  }
  // A running PostgreSQL with no State is a suspected loss of State, never a fresh install: say so and do not offer to create it anew.
  const lostPassphrase = credentials?.incomplete && !credentials.absent;
  if (credentials?.status === 'MISSING' && (lostPassphrase || (socket?.status === 'OK' && credentials.incomplete))) {
    const note = lostPassphrase
      ? 'PGPASSFILE だけがあり State passphrase がありません。作成途中とは判断せず停止します（State 喪失の疑い）。'
      : 'PostgreSQL は稼働していますが State（資格・host.lock の証拠）がありません。新規配備とは判断せず停止します（State 喪失の疑い）。';
    const remedy =
      '既存 State の消失・移動・権限変更を調査し、バックアップからの復旧手順で復旧してください。host → secrets → base を新規に収束させて State を作り直さないでください（既存 DB の資格を失います）。';
    for (const check of [credentials, ...(directory?.status === 'MISSING' ? [directory] : [])]) {
      check.detail = `${check.detail} ${note}`;
      check.remedy = remedy;
    }
  }
  for (const check of checks) {
    delete check.absent;
    delete check.incomplete;
    delete check.initial;
    delete check.hasLock;
  }
  return checks;
}

/** True when every check is OK or PENDING (PENDING = created by a later, approved deployment stage). */
export const isEnvironmentReady = checks => checks.length > 0 && checks.every(check => check.status === 'OK' || check.status === 'PENDING');

/**
 * The one exit mapping of the environment checks for doctor, plan and run (LOCAL-BOOTSTRAP-OPENTOFU 診断の意味契約):
 * 2 when a condition is missing (safe stop), 3 when nothing is missing but a check could not observe (UNKNOWN), 0 otherwise.
 */
export const environmentExit = checks =>
  !checks.length || checks.some(check => check.status === 'MISSING')
    ? 2
    : checks.some(check => check.status !== 'OK' && check.status !== 'PENDING')
      ? 3
      : 0;

const assertPrivateDirectory = (directory, uid) => {
  assert.ok(path.isAbsolute(directory ?? '') && !directory.includes('\n'), 'A private scratch directory must be absolute');
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  assert.ok(
    stat?.isDirectory() && ownedBy(stat, uid) && modeOf(stat) === 0o700,
    'The scratch directory must be an owner-only (0700) directory',
  );
};

const quote = value => JSON.stringify(value);

/**
 * Writes the one-host Ansible inventory (`ansible_connection=local`) into the caller's private scratch directory.
 * Only identity, stage, service account and boolean approval flags are written; no secret or secret path is.
 * Returns the inventory file path (mode 0600). The caller removes the scratch directory.
 */
export function localInventory({
  scratch,
  target,
  serviceUser,
  serviceGroup,
  serviceUid,
  serviceGid,
  serviceHome,
  stage = 'inspect',
  approvals = {},
  variables = {},
  name = 'inventory.yml',
  uid = process.getuid?.(),
}) {
  assertPrivateDirectory(scratch, uid);
  assert.ok(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(target?.repository ?? ''), 'target.repository must be owner/name');
  assert.ok(
    Number.isSafeInteger(target.repositoryId) && target.repositoryId > 0 && Number.isSafeInteger(target.ownerId) && target.ownerId > 0,
    'target repository and owner IDs must be positive integers',
  );
  assert.ok(/^[a-z_][a-z0-9_-]{0,31}$/u.test(serviceUser ?? ''), 'serviceUser is invalid');
  assert.ok(path.isAbsolute(serviceHome ?? '') && !serviceHome.includes('\n'), 'serviceHome must be absolute');
  assert.ok(
    Number.isSafeInteger(serviceUid) && serviceUid > 0 && Number.isSafeInteger(serviceGid) && serviceGid > 0,
    'service uid/gid are invalid',
  );
  assert.ok(ANSIBLE_STAGES.includes(stage), `Unknown Ansible stage ${stage}`);
  for (const [name, value] of Object.entries(approvals)) {
    assert.ok(
      /^codexia_[a-z0-9_]+_approved$/u.test(name) && typeof value === 'boolean',
      `Only boolean approval flags are allowed: ${name}`,
    );
  }
  for (const [key, value] of Object.entries(variables)) {
    assert.ok(/^codexia_[a-z0-9_]+$/u.test(key) && !/_(file|path)$/u.test(key), `Invalid inventory variable: ${key}`);
    assert.ok(
      typeof value === 'boolean' || typeof value === 'string' || (Array.isArray(value) && value.every(item => typeof item === 'string')),
      `Inventory variable ${key} must be a boolean, string or string list`,
    );
  }
  // The identity, stage and service keys and every approval flag are fixed by this function's own arguments: `variables` can
  // neither override them nor smuggle an approval (approvals only come through `approvals`).
  const identity = {
    codexia_target_repository: target.repository,
    codexia_target_repository_id: target.repositoryId,
    codexia_target_owner_id: target.ownerId,
    codexia_stage: stage,
    codexia_service_user: serviceUser,
    codexia_service_group: serviceGroup ?? serviceUser,
    codexia_service_uid: serviceUid,
    codexia_service_gid: serviceGid,
    codexia_service_home: serviceHome,
  };
  for (const key of Object.keys(variables)) {
    assert.ok(!(key in identity) && !/_approved$/u.test(key), `Reserved inventory variable: ${key}`);
  }
  const vars = { ...identity, ...variables, ...approvals };
  const lines = [
    'all:',
    '  children:',
    '    codexia:',
    '      hosts:',
    '        node:',
    '          ansible_connection: local',
    '      vars:',
  ];
  for (const [name, value] of Object.entries(vars)) lines.push(`        ${name}: ${quote(value)}`);
  assert.ok(/^[a-z0-9-]+\.yml$/u.test(name), 'Invalid inventory file name');
  const file = path.join(scratch, name);
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
  return file;
}

/**
 * The identity of the account this process runs as, which is the rootless service account of the deployment: it owns the
 * State directory, host lock and OpenTofu credentials, and Ansible's `deploy` stage requires the name `codexia`. The ids must
 * equal the product contract; anything else cannot be a valid service account and is reported, never guessed.
 */
export function serviceIdentity({
  userInfo = () => nodeOs.userInfo(),
  readGroups = () => fs.readFileSync('/etc/group', 'utf8'),
  contractFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../deploy/product-contract.json'),
} = {}) {
  const info = userInfo();
  const contract = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
  const group = readGroups()
    .split('\n')
    .map(line => line.split(':'))
    .find(parts => Number(parts[2]) === info.gid)?.[0];
  assert.ok(info.username === 'codexia', `実行ユーザーはサービスアカウント codexia である必要がある（現在 ${info.username}）`);
  assert.ok(
    info.uid === contract.serviceUid && info.gid === contract.serviceGid,
    'uid/gid が deploy/product-contract.json のサービスアカウントと一致しない',
  );
  assert.ok(typeof group === 'string' && /^[a-z_][a-z0-9_-]{0,31}$/u.test(group), 'サービスアカウントの主グループ名を特定できない');
  assert.ok(path.isAbsolute(info.homedir), 'サービスアカウントのホームを絶対パスで特定できない');
  return { serviceUser: info.username, serviceGroup: group, serviceUid: info.uid, serviceGid: info.gid, serviceHome: info.homedir };
}

/**
 * The approved R4 run's Ansible inputs: run-scoped approvals plus public identity taken from the signed Frontend origin and
 * the product contract. The approvals exist only in the inventory written for the run the operator already approved.
 */
export function bootstrapInventoryInputs({
  origin,
  contractFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../deploy/product-contract.json'),
}) {
  assert.ok(/^https:\/\/[a-z0-9.-]+$/u.test(origin ?? ''), 'The public origin must be an https origin');
  const contract = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
  return {
    approvals: {
      codexia_host_approved: true,
      codexia_secrets_approved: true,
      codexia_base_approved: true,
      codexia_auth_runtime_approved: true,
    },
    variables: {
      codexia_managed_bootstrap_secrets: true,
      codexia_public_origin: origin,
      codexia_api_audience: `${origin}/api`,
      codexia_oauth_introspection_client_id: contract.introspectionClientId,
      codexia_oauth_owner_client_ids: contract.iosClientId,
    },
  };
}

/** Stable, non-secret identity of this VM: SHA-256 of /etc/machine-id (the same digest lifecycle.mjs compares). */
export function localHostPin({ readFile = file => fs.readFileSync(file, 'utf8') } = {}) {
  const machineId = readFile('/etc/machine-id').trim();
  assert.ok(/^[0-9a-f]{32}$/u.test(machineId), 'The machine identity is not a valid machine-id');
  return createHash('sha256').update(machineId).digest('hex');
}

/**
 * The reviewed read-only catalog query of the Codexia auth schema, taken from the owning definition exactly as
 * preflight/run.mjs does (the owner's fingerprint function is invoked with a query adapter that captures the SQL).
 */
export async function readAuthSchemaQuery() {
  assert.equal(CODEXIA_AUTH_SCHEMA, 'codexia_auth', 'The auth schema name changed; review the catalog query binding');
  let query;
  await authSchemaFingerprint({
    query: async (sql, parameters) => {
      assert.deepEqual(parameters, [CODEXIA_AUTH_SCHEMA]);
      assert.equal(sql.split('$1').length, 2, 'The auth catalog query must bind exactly one schema name');
      query = sql.replace('$1', "'codexia_auth'");
      return { rows: [] };
    },
  });
  assert.ok(typeof query === 'string' && query.length > 0, 'The auth catalog query was not produced');
  return query;
}

/**
 * Host observer for the local VM. `observe()` runs the existing read-only Ansible observation through
 * `observeLifecycleHost` and returns `{host, hostPinSha256, authSchemaQuery}`. The caller adds the edge observation.
 */
export function localHostObserver({
  context,
  inventory,
  scratchRoot,
  authSchemaQuery,
  observeLifecycleHost: observe = observeLifecycleHost,
  pin = localHostPin(),
  targetHost = 'localhost',
  recovery = false,
  adoption = false,
  onProgress = null,
}) {
  assert.ok(
    context?.repository && Number.isSafeInteger(context.repositoryId) && Number.isSafeInteger(context.ownerId),
    'A target context is required',
  );
  assert.ok(
    path.isAbsolute(inventory) && path.isAbsolute(scratchRoot) && typeof authSchemaQuery === 'string',
    'Inventory, scratch root and auth query are required',
  );
  return {
    // Under the engine's host lock the read-only observation verifies this process as the holder; it never re-locks.
    observe: () =>
      observe({
        context,
        inventory,
        targetHost,
        pin,
        scratchRoot,
        authSchemaQuery,
        environment: process.env,
        onProgress,
        recovery,
        adoption,
        deferRunningAuthVerification: true,
        lockHolderPid: hostLockHeldHere() ? process.pid : null,
      }),
  };
}
