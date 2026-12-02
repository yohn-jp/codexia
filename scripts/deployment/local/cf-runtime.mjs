// @ts-check
/**
 * Pinned, isolated runtime for the official Cloudflare CLI (`cf`).
 *
 * The runtime is installed from the committed npm lock only after the
 * release-candidate and OAuth-storage approvals are recorded. Child processes
 * receive an explicit environment allowlist; ambient CLOUDFLARE_* variables are
 * never inherited. Raw CLI stderr is never returned to callers.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Pinned official cf release (cmd/codexiactl/cloudflare_runtime.go cfCLIVersion). */
export const CF_PINNED_VERSION = '1.0.0-rc.6';
/** SHA-256 of the committed package.json and package-lock.json (same values as the Go pins). */
export const CF_NPM_MANIFEST_SHA256 = 'd856977aca90a1171da81d82e1ade3b5c64408753aebdfe78bedfd4f04412419';
export const CF_NPM_LOCK_SHA256 = '2cf88a4e7124b76d324401d68db1bb88c595f31beae1359a4e8c854cf52933ca';
/** Integrity of the `cf` package tarball itself. */
export const CF_NPM_PACKAGE_SRI = 'sha512-w/L+DmEPrcOVJ9TrqtVJiZ2htnx+/fctGlDMrUZhuuEJSxayfc9QuEk2k3yaeXHPZIF5srovQLFxwB3YfVuwig==';
export const CF_APPROVAL_FORMAT = 'codexia-cf-approval/v1';

const NPM_REGISTRY = 'https://registry.npmjs.org/';
const SHA512_PATTERN = /^sha512-[A-Za-z0-9+/]{86}==$/;
const ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/;
const OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024;
const STDERR_LIMIT_BYTES = 256 * 1024;
const CALL_TIMEOUT_MS = 2 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 8 * 60 * 1000;

/** Error with a stable machine-readable `code`. Messages are Japanese and never include raw CLI output. */
export class CfRuntimeError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'CfRuntimeError';
    this.code = code;
  }
}

/** Raised whenever the approval record does not allow starting cf. */
export class CfNotApproved extends CfRuntimeError {
  /** @param {string} reason */
  constructor(reason) {
    super('CF_NOT_APPROVED', `Cloudflare cf の利用は承認されていません: ${reason}`);
    this.name = 'CfNotApproved';
  }
}

/**
 * @typedef {{
 *   format: string,
 *   releaseCandidate: { approved: boolean, version: string, approvedBy: string, reference: string },
 *   oauthPlaintextStorage: { approved: boolean, approvedBy: string, reference: string },
 * }} CfApproval
 */

/**
 * Returns a reason string when the value does not match the strict v1 schema, else null.
 * @param {unknown} value
 * @returns {string | null}
 */
function approvalShapeProblem(value) {
  if (!isPlainObject(value)) return 'approval record is not an object';
  if (!hasExactKeys(value, ['format', 'releaseCandidate', 'oauthPlaintextStorage'])) return 'approval record has unexpected keys';
  if (value.format !== CF_APPROVAL_FORMAT) return 'approval format is not supported';
  const rc = value.releaseCandidate;
  if (!isPlainObject(rc) || !hasExactKeys(rc, ['approved', 'version', 'approvedBy', 'reference'])) return 'releaseCandidate shape is invalid';
  if (typeof rc.approved !== 'boolean' || typeof rc.version !== 'string' || typeof rc.approvedBy !== 'string' || typeof rc.reference !== 'string') {
    return 'releaseCandidate field types are invalid';
  }
  const oauth = value.oauthPlaintextStorage;
  if (!isPlainObject(oauth) || !hasExactKeys(oauth, ['approved', 'approvedBy', 'reference'])) return 'oauthPlaintextStorage shape is invalid';
  if (typeof oauth.approved !== 'boolean' || typeof oauth.approvedBy !== 'string' || typeof oauth.reference !== 'string') {
    return 'oauthPlaintextStorage field types are invalid';
  }
  return null;
}

/**
 * Loads and strictly validates the committed approval record.
 * A missing file means "not approved"; a malformed file is an invalid record.
 * @param {{ file: string }} options
 * @returns {Promise<CfApproval>}
 */
export async function loadCfApproval({ file }) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') throw new CfNotApproved('承認記録が存在しません');
    throw new CfRuntimeError('CF_APPROVAL_INVALID', '承認記録を読み取れません');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CfRuntimeError('CF_APPROVAL_INVALID', '承認記録はJSONとして解釈できません');
  }
  const problem = approvalShapeProblem(parsed);
  if (problem) throw new CfRuntimeError('CF_APPROVAL_INVALID', `承認記録のスキーマが不正です: ${problem}`);
  return /** @type {CfApproval} */ (parsed);
}

/**
 * Fails unless both the release-candidate approval and the plaintext OAuth
 * storage approval are recorded for exactly the pinned version.
 * @param {unknown} approval
 * @param {string} [pinnedVersion]
 * @returns {true}
 */
export function assertCfApproved(approval, pinnedVersion = CF_PINNED_VERSION) {
  if (approval === undefined || approval === null) throw new CfNotApproved('承認記録が渡されていません');
  const problem = approvalShapeProblem(approval);
  if (problem) throw new CfNotApproved(problem);
  const record = /** @type {CfApproval} */ (approval);
  if (record.releaseCandidate.approved !== true) throw new CfNotApproved('release candidate の承認が未記録です');
  if (record.releaseCandidate.version !== pinnedVersion) throw new CfNotApproved('承認版と固定版が一致しません');
  if (record.releaseCandidate.approvedBy.trim() === '' || record.releaseCandidate.reference.trim() === '') {
    throw new CfNotApproved('release candidate の承認者または参照が空です');
  }
  if (record.oauthPlaintextStorage.approved !== true) throw new CfNotApproved('OAuth 平文保存の承認が未記録です');
  if (record.oauthPlaintextStorage.approvedBy.trim() === '' || record.oauthPlaintextStorage.reference.trim() === '') {
    throw new CfNotApproved('OAuth 平文保存の承認者または参照が空です');
  }
  return true;
}

/**
 * Parses cf JSON output. Some responses wrap the payload in `result`.
 * @template T
 * @param {string} stdout
 * @returns {T}
 */
export function parseCfJson(stdout) {
  const text = stdout.trim();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CfRuntimeError('CF_RESULT_INVALID', 'Cloudflare CLI の結果がJSONではありません');
  }
  if (value === null) throw new CfRuntimeError('CF_RESULT_INVALID', 'Cloudflare CLI の結果が空です');
  if (isPlainObject(value) && 'result' in value && isPlainObject(value.result)) return /** @type {T} */ (value.result);
  return /** @type {T} */ (value);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {Record<string, unknown>} value
 * @param {string[]} keys
 */
function hasExactKeys(value, keys) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

/**
 * @param {string} actual
 * @param {string} expectedHex
 */
function sha256Matches(actual, expectedHex) {
  const digest = createHash('sha256').update(actual).digest();
  const expected = Buffer.from(expectedHex, 'hex');
  return digest.length === expected.length && timingSafeEqual(digest, expected);
}

/**
 * Validates the committed package manifest and lock against the pinned digests and shape.
 * @param {string} supplyDirectory directory that contains `cf-runtime/`
 * @param {string} pinnedVersion
 * @returns {Promise<{ manifestBytes: string, lockBytes: string }>}
 */
export async function verifyCfPackageAssets(supplyDirectory, pinnedVersion = CF_PINNED_VERSION) {
  const base = join(supplyDirectory, 'cf-runtime');
  const invalid = (/** @type {string} */ detail) => new CfRuntimeError('CF_ASSET_INVALID', `Cloudflare CLI の固定パッケージが不正です: ${detail}`);
  let manifestBytes;
  let lockBytes;
  try {
    manifestBytes = await readFile(join(base, 'package.json'), 'utf8');
    lockBytes = await readFile(join(base, 'package-lock.json'), 'utf8');
  } catch {
    throw invalid('manifest または lock がありません');
  }
  if (!sha256Matches(manifestBytes, CF_NPM_MANIFEST_SHA256)) throw invalid('manifest の SHA-256 が一致しません');
  if (!sha256Matches(lockBytes, CF_NPM_LOCK_SHA256)) throw invalid('lock の SHA-256 が一致しません');

  /** @type {any} */
  let manifest;
  /** @type {any} */
  let lock;
  try {
    manifest = JSON.parse(manifestBytes);
    lock = JSON.parse(lockBytes);
  } catch {
    throw invalid('JSON として解釈できません');
  }
  if (!isPlainObject(manifest) || manifest.private !== true || typeof manifest.name !== 'string' || typeof manifest.version !== 'string' ||
    !isPlainObject(manifest.dependencies) || manifest.dependencies.cf !== pinnedVersion) {
    throw invalid('manifest の cf 依存が固定版と一致しません');
  }
  if (!isPlainObject(lock) || lock.lockfileVersion !== 3 || lock.name !== manifest.name || !isPlainObject(lock.packages)) {
    throw invalid('lock の形式が不正です');
  }
  const entries = Object.entries(lock.packages);
  if (entries.length < 2 || entries.length > 128) throw invalid('lock の package 数が許容範囲外です');
  const root = lock.packages[''];
  if (!isPlainObject(root) || root.version !== manifest.version || !isPlainObject(root.dependencies) || root.dependencies.cf !== pinnedVersion) {
    throw invalid('lock の root が manifest と一致しません');
  }
  const cfPackage = lock.packages['node_modules/cf'];
  if (!isPlainObject(cfPackage) || cfPackage.version !== pinnedVersion || cfPackage.integrity !== CF_NPM_PACKAGE_SRI) {
    throw invalid('cf パッケージの版または integrity が固定値と一致しません');
  }
  for (const [name, entry] of entries) {
    if (name === '') continue;
    if (!isPlainObject(entry) || typeof entry.resolved !== 'string' || typeof entry.integrity !== 'string' || typeof entry.version !== 'string') {
      throw invalid(`${name} の記述が不完全です`);
    }
    let url;
    try {
      url = new URL(entry.resolved);
    } catch {
      throw invalid(`${name} の取得元が不正です`);
    }
    if (url.protocol !== 'https:' || url.host !== 'registry.npmjs.org' || url.username || url.password || url.search || url.hash || !url.pathname.startsWith('/')) {
      throw invalid(`${name} の取得元が許可されていません`);
    }
    if (!SHA512_PATTERN.test(entry.integrity) || Buffer.from(entry.integrity.slice('sha512-'.length), 'base64').length !== 64) {
      throw invalid(`${name} の integrity 形式が不正です`);
    }
  }
  return { manifestBytes, lockBytes };
}

/**
 * Runs a child process with bounded output and a hard deadline. Never throws for
 * non-zero exits; callers decide. stderr is inspected only for classification.
 * @param {object} options
 * @param {Function} options.spawn
 * @param {string} options.command
 * @param {string[]} options.args
 * @param {string} options.cwd
 * @param {Record<string, string>} options.env
 * @param {number} options.timeoutMs
 * @param {'pipe' | 'inherit'} [options.stdio]
 * @returns {Promise<{ code: number | null, stdout: string, timedOut: boolean, overflow: boolean, rejected: boolean, spawnFailed: boolean }>}
 */
export function runChild({ spawn, command, args, cwd, env, timeoutMs, stdio = 'pipe' }) {
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const out = [];
    let outBytes = 0;
    let errBytes = 0;
    let errTail = '';
    let timedOut = false;
    let overflow = false;
    let settled = false;
    /** @type {any} */
    let child;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const finish = (/** @type {number | null} */ code, /** @type {boolean} */ spawnFailed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      out.length = 0;
      const rejected = /http 40[13]|unauthorized|forbidden/i.test(errTail);
      errTail = '';
      resolve({ code, stdout, timedOut, overflow, rejected, spawnFailed });
    };
    const kill = () => {
      try {
        child?.kill('SIGKILL');
      } catch {
        // The process may already have exited.
      }
    };
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      finish(null, true);
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    if (stdio === 'pipe') {
      child.stdout?.on('data', (/** @type {Buffer} */ chunk) => {
        outBytes += chunk.length;
        if (outBytes > OUTPUT_LIMIT_BYTES) {
          overflow = true;
          kill();
          return;
        }
        out.push(chunk);
      });
      child.stderr?.on('data', (/** @type {Buffer} */ chunk) => {
        errBytes += chunk.length;
        if (errBytes > STDERR_LIMIT_BYTES) {
          overflow = true;
          kill();
          return;
        }
        errTail = (errTail + chunk.toString('utf8')).slice(-4096);
      });
    }
    child.on('error', () => finish(null, true));
    child.on('close', (/** @type {number | null} */ code) => finish(code, false));
  });
}

/**
 * Builds the child environment allowlist. Only the per-call token and account
 * identifier are added, and never leak into other calls.
 * @param {{ root: string, nodeBin: string, inherit?: boolean, token?: string, accountId?: string }} options
 * @returns {Record<string, string>}
 */
function childEnvironment({ root, nodeBin, inherit = false, token, accountId }) {
  /** @type {Record<string, string>} */
  const env = {
    PATH: `${nodeBin}:/usr/bin:/bin`,
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, 'state'),
    TMPDIR: join(root, 'tmp'),
    CF_SEND_TELEMETRY: '0',
    NO_COLOR: '1',
  };
  if (inherit && process.env.TERM) env.TERM = process.env.TERM;
  if (token !== undefined) env.CLOUDFLARE_API_TOKEN = token;
  if (accountId !== undefined) {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new CfRuntimeError('CF_ARGUMENT_INVALID', 'Cloudflare account ID の形式が不正です');
    env.CLOUDFLARE_ACCOUNT_ID = accountId;
  }
  return env;
}

/**
 * Installs the pinned cf runtime into a fresh isolated directory and verifies it.
 * Any failure removes the isolated directory before rethrowing.
 *
 * @param {object} options
 * @param {unknown} options.approval approval record (see loadCfApproval)
 * @param {string} options.directory existing private parent directory for isolated state
 * @param {string} options.supplyDirectory directory containing `cf-runtime/package.json` and lock
 * @param {Function} [options.spawn] child spawner, defaults to node:child_process spawn
 * @param {string} [options.nodeExecutable] node binary used to run npm and cf
 * @param {string} [options.npmCli] npm-cli.js entry; defaults to the npm shipped with nodeExecutable
 * @param {string} [options.pinnedVersion]
 * @param {{ callMs?: number, installMs?: number }} [options.timeouts]
 * @returns {Promise<{ cli: string, version: string, run: (args: string[], options?: CfRunOptions) => Promise<{ stdout: string }>, cleanup: () => Promise<void> }>}
 */
export async function prepareCfRuntime({
  approval,
  directory,
  supplyDirectory,
  spawn = nodeSpawn,
  nodeExecutable = process.execPath,
  npmCli,
  pinnedVersion = CF_PINNED_VERSION,
  timeouts = {},
}) {
  assertCfApproved(approval, pinnedVersion);
  if (typeof directory !== 'string' || !directory.startsWith('/') || typeof supplyDirectory !== 'string' || !supplyDirectory.startsWith('/')) {
    throw new CfRuntimeError('CF_ARGUMENT_INVALID', 'cf の作業ディレクトリと供給ディレクトリは絶対パスで指定してください');
  }
  await verifyCfPackageAssets(supplyDirectory, pinnedVersion);

  const npmEntry = npmCli ?? join(dirname(dirname(nodeExecutable)), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  try {
    await stat(npmEntry);
  } catch {
    throw new CfRuntimeError('CF_NPM_UNAVAILABLE', 'cf を固定するための npm が見つかりません');
  }

  const root = await mkdtemp(join(directory, 'cf-'));
  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    await rm(root, { recursive: true, force: true });
  };
  try {
    for (const name of ['home', 'config', 'cache', 'data', 'state', 'work', 'npm-cache', 'tmp']) {
      await mkdir(join(root, name), { recursive: true, mode: 0o700 });
    }
    for (const name of ['npmrc', 'global-npmrc']) {
      await writeFile(join(root, name), '', { mode: 0o600 });
    }
    const workDir = join(root, 'work');
    for (const asset of ['package.json', 'package-lock.json']) {
      await copyFile(join(supplyDirectory, 'cf-runtime', asset), join(workDir, asset), fsConstants.COPYFILE_EXCL);
      await chmod(join(workDir, asset), 0o600);
    }

    const nodeBin = dirname(nodeExecutable);
    const npmEnv = {
      ...childEnvironment({ root, nodeBin }),
      NPM_CONFIG_CACHE: join(root, 'npm-cache'),
      NPM_CONFIG_USERCONFIG: join(root, 'npmrc'),
      NPM_CONFIG_GLOBALCONFIG: join(root, 'global-npmrc'),
      NPM_CONFIG_REGISTRY: NPM_REGISTRY,
      NPM_CONFIG_AUDIT: 'false',
      NPM_CONFIG_FUND: 'false',
      NPM_CONFIG_IGNORE_SCRIPTS: 'true',
    };
    const installMs = timeouts.installMs ?? INSTALL_TIMEOUT_MS;
    const install = await runChild({
      spawn, command: nodeExecutable, cwd: workDir, env: npmEnv, timeoutMs: installMs,
      args: [npmEntry, 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--no-progress',
        '--fetch-retries=1', '--fetch-timeout=120000', `--registry=${NPM_REGISTRY}`],
    });
    if (install.code !== 0 || install.timedOut || install.overflow || install.spawnFailed) {
      throw new CfRuntimeError('CF_INSTALL_FAILED', '固定版 cf の依存導入が完了しませんでした（integrity・registry・期限を確認してください）');
    }

    // Provenance is checked against the registry's signing trust root. Any
    // unreachable or blocked check is a failure, never a skipped verification.
    const signatures = await runChild({
      spawn, command: nodeExecutable, cwd: workDir, env: npmEnv, timeoutMs: installMs,
      args: [npmEntry, 'audit', 'signatures', `--registry=${NPM_REGISTRY}`],
    });
    if (signatures.code !== 0 || signatures.timedOut || signatures.overflow || signatures.spawnFailed) {
      throw new CfRuntimeError('CF_PROVENANCE_UNVERIFIED', '固定版 cf の署名・provenance を検証できませんでした（fail closed）');
    }

    const cli = join(workDir, 'node_modules', 'cf', 'bin', 'cf');
    const installedManifest = await readFile(join(workDir, 'node_modules', 'cf', 'package.json'), 'utf8').catch(() => '');
    const installedVersion = installedManifest ? parseVersion(installedManifest) : '';
    const cliInfo = await stat(cli).catch(() => null);
    if (!cliInfo?.isFile() || installedVersion !== pinnedVersion) {
      throw new CfRuntimeError('CF_VERSION_MISMATCH', '導入された cf のエントリーポイントまたは版が固定値と一致しません');
    }

    let closedRuntime = false;
    /**
     * @param {string[]} args
     * @param {CfRunOptions} [options]
     */
    const run = async (args, options = {}) => {
      if (closedRuntime || closed) throw new CfRuntimeError('CF_RUNTIME_CLOSED', 'cf の実行環境は既に破棄されています');
      if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
        throw new CfRuntimeError('CF_ARGUMENT_INVALID', 'cf の引数が不正です');
      }
      // Secrets travel only through the token option (child environment), never argv.
      const inherit = options.stdio === 'inherit';
      const result = await runChild({
        spawn,
        command: nodeExecutable,
        cwd: workDir,
        env: childEnvironment({ root, nodeBin, inherit, token: options.token, accountId: options.accountId }),
        timeoutMs: options.timeoutMs ?? timeouts.callMs ?? CALL_TIMEOUT_MS,
        stdio: inherit ? 'inherit' : 'pipe',
        args: [cli, ...args],
      });
      if (result.overflow) throw new CfRuntimeError('CF_OUTPUT_LIMIT', 'cf の出力が上限を超えました');
      if (result.timedOut) throw new CfRuntimeError('CF_TIMEOUT', 'cf の呼出しが期限内に完了しませんでした');
      if (result.spawnFailed) throw new CfRuntimeError('CF_COMMAND_FAILED', 'cf を起動できませんでした');
      if (result.code !== 0) {
        if (result.rejected) throw new CfRuntimeError('CF_REJECTED', 'Cloudflare が要求を拒否しました（対象アカウントと権限を確認してください）');
        throw new CfRuntimeError('CF_COMMAND_FAILED', 'cf が要求を完了できませんでした');
      }
      return { stdout: inherit ? '' : result.stdout };
    };

    const versionOutput = await run(['--version']);
    if (versionOutput.stdout.trim() !== pinnedVersion) {
      throw new CfRuntimeError('CF_VERSION_MISMATCH', '導入された cf の版が固定値と一致しません');
    }
    return {
      cli,
      version: pinnedVersion,
      run,
      cleanup: async () => {
        closedRuntime = true;
        await cleanup();
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/**
 * @typedef {{ token?: string, accountId?: string, stdio?: 'pipe' | 'inherit', timeoutMs?: number }} CfRunOptions
 */

/**
 * @param {string} manifestJson
 * @returns {string}
 */
function parseVersion(manifestJson) {
  try {
    const parsed = JSON.parse(manifestJson);
    return isPlainObject(parsed) && typeof parsed.version === 'string' ? parsed.version : '';
  } catch {
    return '';
  }
}
