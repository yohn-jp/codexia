// @ts-check
/**
 * Pinned, isolated runtime for the official Cloudflare CLI (`cf`).
 *
 * Package builds install and verify the committed npm closure. The installed
 * Bootstrap still checks release-candidate and OAuth-storage approvals before execution. Child processes
 * receive an explicit environment allowlist; ambient CLOUDFLARE_* variables are
 * never inherited. Raw CLI stderr is never returned to callers.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Pinned official cf release (approval record: deploy/opentofu/supply/cf-approval.json). */
export const CF_PINNED_VERSION = '1.0.0-rc.7';
/** SHA-256 of the committed deploy/opentofu/supply/cf-runtime package.json and package-lock.json. */
export const CF_NPM_MANIFEST_SHA256 = '5e51dfb84e5243cf7d78890a6df76d6d75222e5982499aa6b21f007b24ab9183';
export const CF_NPM_LOCK_SHA256 = '416e5ca76180e84d529125d11d75269457defe4eba162bf19d2f5f44343ca348';
/** Integrity of the `cf` package tarball itself. */
export const CF_NPM_PACKAGE_SRI = 'sha512-UE+XKdKo6ka2G/Du+B/ei6RyCBB3Tiy8170My9f8+0/ql52p4G1TOKHDLRYYTDmb4i1fNbYFkPkC6rUikLfxZg==';
export const CF_APPROVAL_FORMAT = 'codexia-cf-approval/v2';
/** The only approved OAuth credential storage: temporary plaintext on tmpfs (see credential-store.mjs). */
export const CF_OAUTH_STORAGE_SCOPE = 'tmpfs-only';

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
   * @param {number} [httpStatus] status from the pinned CLI HTTP error footer; no raw output
   * @param {number} [apiErrorCode] numeric code from the pinned CLI APIError block
   */
  constructor(code, message, httpStatus, apiErrorCode) {
    super(message);
    this.name = 'CfRuntimeError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.apiErrorCode = apiErrorCode;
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
 *   oauthPlaintextStorage: { approved: boolean, scope: string, approvedBy: string, reference: string },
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
  if (!isPlainObject(rc) || !hasExactKeys(rc, ['approved', 'version', 'approvedBy', 'reference']))
    return 'releaseCandidate shape is invalid';
  if (
    typeof rc.approved !== 'boolean' ||
    typeof rc.version !== 'string' ||
    typeof rc.approvedBy !== 'string' ||
    typeof rc.reference !== 'string'
  ) {
    return 'releaseCandidate field types are invalid';
  }
  const oauth = value.oauthPlaintextStorage;
  if (!isPlainObject(oauth) || !hasExactKeys(oauth, ['approved', 'scope', 'approvedBy', 'reference']))
    return 'oauthPlaintextStorage shape is invalid';
  if (
    typeof oauth.approved !== 'boolean' ||
    typeof oauth.scope !== 'string' ||
    typeof oauth.approvedBy !== 'string' ||
    typeof oauth.reference !== 'string'
  ) {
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
  if (record.oauthPlaintextStorage.approved !== true) throw new CfNotApproved('OAuth 一時平文保存（tmpfs限定）の承認が未記録です');
  if (record.oauthPlaintextStorage.scope !== CF_OAUTH_STORAGE_SCOPE)
    throw new CfNotApproved('OAuth 平文保存の承認範囲が tmpfs 限定ではありません');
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
  const invalid = (/** @type {string} */ detail) =>
    new CfRuntimeError('CF_ASSET_INVALID', `Cloudflare CLI の固定パッケージが不正です: ${detail}`);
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
  if (
    !isPlainObject(manifest) ||
    manifest.private !== true ||
    typeof manifest.name !== 'string' ||
    typeof manifest.version !== 'string' ||
    !isPlainObject(manifest.dependencies) ||
    manifest.dependencies.cf !== pinnedVersion
  ) {
    throw invalid('manifest の cf 依存が固定版と一致しません');
  }
  if (!isPlainObject(lock) || lock.lockfileVersion !== 3 || lock.name !== manifest.name || !isPlainObject(lock.packages)) {
    throw invalid('lock の形式が不正です');
  }
  const entries = Object.entries(lock.packages);
  if (entries.length < 2 || entries.length > 128) throw invalid('lock の package 数が許容範囲外です');
  const root = lock.packages[''];
  if (
    !isPlainObject(root) ||
    root.version !== manifest.version ||
    !isPlainObject(root.dependencies) ||
    root.dependencies.cf !== pinnedVersion
  ) {
    throw invalid('lock の root が manifest と一致しません');
  }
  const cfPackage = lock.packages['node_modules/cf'];
  if (!isPlainObject(cfPackage) || cfPackage.version !== pinnedVersion || cfPackage.integrity !== CF_NPM_PACKAGE_SRI) {
    throw invalid('cf パッケージの版または integrity が固定値と一致しません');
  }
  for (const [name, entry] of entries) {
    if (name === '') continue;
    if (
      !isPlainObject(entry) ||
      typeof entry.resolved !== 'string' ||
      typeof entry.integrity !== 'string' ||
      typeof entry.version !== 'string'
    ) {
      throw invalid(`${name} の記述が不完全です`);
    }
    let url;
    try {
      url = new URL(entry.resolved);
    } catch {
      throw invalid(`${name} の取得元が不正です`);
    }
    if (
      url.protocol !== 'https:' ||
      url.host !== 'registry.npmjs.org' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.pathname.startsWith('/')
    ) {
      throw invalid(`${name} の取得元が許可されていません`);
    }
    if (!SHA512_PATTERN.test(entry.integrity) || Buffer.from(entry.integrity.slice('sha512-'.length), 'base64').length !== 64) {
      throw invalid(`${name} の integrity 形式が不正です`);
    }
  }
  return { manifestBytes, lockBytes };
}

// cf prints the server's user_code verbatim (even control characters), so the only restriction is terminal safety:
// printable ASCII, no leading/trailing space, bounded length. The alphabet of the code is the authorization server's.
const DEVICE_CODE = /^[\x21-\x7e](?:[\x20-\x7e]{0,62}[\x21-\x7e])?$/u;
const DEVICE_EXPIRY = /^(?:\d{1,3} seconds?|\d{1,3} minutes?(?: and \d{1,2} seconds?)?)$/u;

/** Splits the cf Device Flow text into its three fields; absent fields are undefined. Nothing is validated here. */
function splitDeviceFlow(text) {
  return {
    url: /please visit:\s+(https:\/\/\S+)/u.exec(text)?.[1],
    code: /enter the code:\s*([^\r\n]*[^\s])/u.exec(text)?.[1],
    expires: /You have ([^\r\n]+?) to approve this request\./u.exec(text)?.[1],
  };
}

const officialDeviceUrl = (/** @type {string} */ url) => {
  const parsed = URL.parse(url);
  return (
    parsed !== null &&
    parsed.origin === 'https://dash.cloudflare.com' &&
    !parsed.username &&
    !parsed.password &&
    !parsed.search &&
    !parsed.hash &&
    !/[^!-~]/u.test(url)
  );
};

/**
 * Public output format of the pinned cf Device Flow. Only three validated values cross the pipe boundary.
 * @param {string} text
 */
export function parseDeviceFlowNotice(text) {
  const { url, code, expires } = splitDeviceFlow(text);
  if (url === undefined || code === undefined || expires === undefined) return null;
  if (!officialDeviceUrl(url) || !DEVICE_CODE.test(code) || !DEVICE_EXPIRY.test(expires)) return null;
  return { url, code, expires };
}

/**
 * Why a Device Flow notice has not been recognized. Only non-secret facts are returned (the field that failed, a host
 * name, the code's length and character classes, the expiry wording); the code, the URL path and raw cf output never are.
 * @param {string} text output observed so far
 * @returns {{ kind: 'NO_OUTPUT' | 'NO_NOTICE' | 'URL_REJECTED' | 'CODE_REJECTED' | 'EXPIRY_REJECTED' | 'TEXT_MISMATCH' | 'FORMAT_UNRECOGNIZED', bytes: number, host?: string, detail?: string }}
 */
export function diagnoseDeviceFlowOutput(text) {
  const bytes = Buffer.byteLength(text);
  if (text.trim() === '') return { kind: 'NO_OUTPUT', bytes };
  const { url, code, expires } = splitDeviceFlow(text);
  if (!/please visit:/u.test(text)) return { kind: 'NO_NOTICE', bytes };
  if (url === undefined) return { kind: 'TEXT_MISMATCH', bytes, detail: 'URL の行が https で始まらない' };
  if (!officialDeviceUrl(url)) {
    const parsed = URL.parse(url);
    const safeHost = parsed?.hostname && /^[a-z0-9.-]{1,80}$/u.test(parsed.hostname) ? parsed.hostname : 'unknown';
    const extra = parsed?.search || parsed?.hash ? ' (query/fragment付き)' : '';
    return { kind: 'URL_REJECTED', bytes, host: `${safeHost}${extra}` };
  }
  if (code === undefined) return { kind: 'TEXT_MISMATCH', bytes, detail: '"enter the code:" の後にコードが見つからない' };
  if (!DEVICE_CODE.test(code)) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: A device code containing an ASCII control character must be refused.
    const reason = /[\x00-\x1f\x7f]/u.test(code)
      ? '制御文字を含む'
      : /[^\x20-\x7e]/u.test(code)
        ? 'ASCII 以外を含む'
        : '長さが 64 文字を超える';
    return { kind: 'CODE_REJECTED', bytes, detail: `コード長 ${code.length}、${reason}` };
  }
  if (expires === undefined) return { kind: 'TEXT_MISMATCH', bytes, detail: '"You have … to approve this request." が見つからない' };
  if (!DEVICE_EXPIRY.test(expires))
    return { kind: 'EXPIRY_REJECTED', bytes, detail: `期限の表記: ${expires.replace(/[^A-Za-z0-9 ,.:-]/gu, '?').slice(0, 40)}` };
  return { kind: 'FORMAT_UNRECOGNIZED', bytes };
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
 * @param {(result: {url: string, code: string, expires: string}) => void} [options.onDeviceCode]
 * @param {(diagnosis: ReturnType<typeof diagnoseDeviceFlowOutput>) => void} [options.onDeviceStall] called once when no Device Flow notice was recognized after `deviceWaitMs`
 * @param {number} [options.deviceWaitMs]
 * @param {AbortSignal} [options.signal] aborting kills the child; the result resolves only after the child has exited
 * @returns {Promise<{ code: number | null, stdout: string, timedOut: boolean, overflow: boolean, rejected: boolean, apiStatus: number | null, apiErrorCode: number | undefined, spawnFailed: boolean, aborted: boolean }>}
 */
export function runChild({
  spawn,
  command,
  args,
  cwd,
  env,
  timeoutMs,
  stdio = 'pipe',
  signal,
  onDeviceCode,
  onDeviceStall,
  deviceWaitMs = 15_000,
}) {
  return new Promise(resolve => {
    /** @type {Buffer[]} */
    const out = [];
    let outBytes = 0;
    let deviceShown = false;
    let stdoutTail = '';
    const showDeviceCode = (/** @type {string} */ tail) => {
      if (!onDeviceCode || deviceShown) return;
      const notice = parseDeviceFlowNotice(tail);
      if (notice) {
        deviceShown = true;
        clearTimeout(stallTimer);
        onDeviceCode(notice);
      }
    };
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let stallTimer;
    let errBytes = 0;
    let errTail = '';
    let timedOut = false;
    let overflow = false;
    let settled = false;
    let aborted = false;
    /** @type {any} */
    let child;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const finish = (/** @type {number | null} */ code, /** @type {boolean} */ spawnFailed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(stallTimer);
      const stdout = Buffer.concat(out).toString('utf8');
      out.length = 0;
      const rejected = /http 40[13]|unauthorized|forbidden/i.test(errTail);
      // Pinned cf uses a NO_COLOR APIError block with a status footer. Keep
      // only its status and bounded numeric API code, never server notes or URLs.
      const apiError = /^┌ APIError\r?\n(?:│[^\r\n]*\r?\n)*│ ([45][0-9]{2})(?: [^\r\n]*)?\r?\n└\r?$/mu.exec(errTail);
      const status = apiError?.[1];
      const errorCode = apiError?.[0].match(/^│ \[([1-9][0-9]{0,7})\](?: |\r?$)/mu)?.[1];
      const apiErrorCode = errorCode === undefined ? undefined : Number(errorCode);
      const apiStatus = status === undefined ? null : Number(status);
      errTail = '';
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, timedOut, overflow, rejected, apiStatus, apiErrorCode, spawnFailed, aborted });
    };
    const kill = () => {
      try {
        child?.kill('SIGKILL');
      } catch {
        // The process may already have exited.
      }
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    if (signal?.aborted) {
      aborted = true;
      finish(null, false);
      return;
    }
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
    signal?.addEventListener('abort', onAbort, { once: true });
    if (onDeviceCode && onDeviceStall) {
      stallTimer = setTimeout(() => {
        if (!deviceShown && !settled) onDeviceStall(diagnoseDeviceFlowOutput(stdoutTail + errTail));
      }, deviceWaitMs);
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
        if (onDeviceCode) {
          stdoutTail = (stdoutTail + chunk.toString('utf8')).slice(-4096);
          showDeviceCode(stdoutTail);
        } else out.push(chunk);
      });
      child.stderr?.on('data', (/** @type {Buffer} */ chunk) => {
        errBytes += chunk.length;
        if (errBytes > STDERR_LIMIT_BYTES) {
          overflow = true;
          kill();
          return;
        }
        errTail = (errTail + chunk.toString('utf8')).slice(-4096);
        showDeviceCode(errTail);
      });
    }
    child.on('error', () => finish(null, true));
    child.on('close', (/** @type {number | null} */ code) => finish(code, false));
  });
}

/**
 * Builds the child environment allowlist. Only the per-call token and account
 * identifier are added, and never leak into other calls.
 * Credential-bearing paths (HOME, XDG_*, TMPDIR) live in `home`; for cf runs that is the tmpfs credential store.
 * @param {{ root: string, home?: (name: string) => string, nodeBin: string, inherit?: boolean, token?: string, accountId?: string }} options
 * @returns {Record<string, string>}
 */
function childEnvironment({ root, home = name => join(root, name), nodeBin, inherit = false, token, accountId }) {
  /** @type {Record<string, string>} */
  const env = {
    PATH: `${nodeBin}:/usr/bin:/bin`,
    HOME: home('home'),
    XDG_CONFIG_HOME: home('config'),
    XDG_CACHE_HOME: home('cache'),
    XDG_DATA_HOME: home('data'),
    XDG_STATE_HOME: home('state'),
    TMPDIR: home('tmp'),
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
 * Installs and verifies the fixed dependency closure in an already private scratch directory.
 * @param {{root:string, supplyDirectory:string, nodeExecutable?:string, npmCli?:string, spawn?:Function,
 * pinnedVersion?:string, timeouts?:{installMs?:number}, signal?:AbortSignal}} options
 */
export async function installCfPackage({
  root,
  supplyDirectory,
  nodeExecutable = process.execPath,
  npmCli = undefined,
  spawn = nodeSpawn,
  pinnedVersion = CF_PINNED_VERSION,
  timeouts = {},
  signal = undefined,
}) {
  await verifyCfPackageAssets(supplyDirectory, pinnedVersion);
  const npmEntry = npmCli ?? join(dirname(dirname(nodeExecutable)), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  try {
    await stat(npmEntry);
  } catch {
    throw new CfRuntimeError('CF_NPM_UNAVAILABLE', 'cf を固定するための npm が見つかりません');
  }

  for (const name of ['home', 'config', 'cache', 'data', 'state', 'work', 'npm-cache', 'tmp']) {
    // npm only; cf credential paths are in the tmpfs store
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
    spawn,
    command: nodeExecutable,
    cwd: workDir,
    env: npmEnv,
    timeoutMs: installMs,
    signal,
    args: [
      npmEntry,
      'ci',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--no-progress',
      '--fetch-retries=1',
      '--fetch-timeout=120000',
      `--registry=${NPM_REGISTRY}`,
    ],
  });
  if (install.aborted) throw new CfRuntimeError('CF_ABORTED', 'cf の準備は中断されました');
  if (install.code !== 0 || install.timedOut || install.overflow || install.spawnFailed) {
    throw new CfRuntimeError(
      'CF_INSTALL_FAILED',
      '固定版 cf の依存導入が完了しませんでした（integrity・registry・期限を確認してください）',
    );
  }

  // Provenance is checked against the registry's signing trust root. Any
  // unreachable or blocked check is a failure, never a skipped verification.
  const signatures = await runChild({
    spawn,
    command: nodeExecutable,
    cwd: workDir,
    env: npmEnv,
    timeoutMs: installMs,
    signal,
    args: [npmEntry, 'audit', 'signatures', `--registry=${NPM_REGISTRY}`],
  });
  if (signatures.aborted) throw new CfRuntimeError('CF_ABORTED', 'cf の準備は中断されました');
  if (signatures.code !== 0 || signatures.timedOut || signatures.overflow || signatures.spawnFailed) {
    throw new CfRuntimeError('CF_PROVENANCE_UNVERIFIED', '固定版 cf の署名・provenance を検証できませんでした（fail closed）');
  }

  return checkInstalledCf(workDir, pinnedVersion);
}

async function checkInstalledCf(workDir, pinnedVersion) {
  const cli = join(workDir, 'node_modules', 'cf', 'bin', 'cf');
  const installedManifest = await readFile(join(workDir, 'node_modules', 'cf', 'package.json'), 'utf8').catch(() => '');
  const installedVersion = installedManifest ? parseVersion(installedManifest) : '';
  const cliInfo = await stat(cli).catch(() => null);
  if (!cliInfo?.isFile() || installedVersion !== pinnedVersion) {
    throw new CfRuntimeError('CF_VERSION_MISMATCH', '導入された cf のエントリーポイントまたは版が固定値と一致しません');
  }
  return { workDir, cli };
}

/**
 * Installs the pinned cf runtime into a fresh isolated directory and verifies it.
 * Any failure removes the isolated directory before rethrowing.
 *
 * @param {object} options
 * @param {unknown} options.approval approval record (see loadCfApproval)
 * @param {{ environment: (name: string) => string, assertSafe: () => void, remove: () => void }} options.credentialStore tmpfs-only store (credential-store.mjs); required, no fallback
 * @param {string} options.directory existing private parent directory for isolated state
 * @param {string} options.supplyDirectory directory containing `cf-runtime/package.json` and lock
 * @param {Function} [options.spawn] child spawner, defaults to node:child_process spawn
 * @param {string} [options.nodeExecutable] node binary used to run npm and cf
 * @param {string} [options.bundledDirectory] verified package dependency closure; never falls back to npm when supplied
 * @param {string} [options.npmCli] npm-cli.js entry; defaults to the npm shipped with nodeExecutable
 * @param {string} [options.pinnedVersion]
 * @param {{ callMs?: number, installMs?: number }} [options.timeouts]
 * @param {AbortSignal} [options.signal] aborts the preparation: the running npm child is killed and everything created is removed
 * @returns {Promise<{ cli: string, version: string, run: (args: string[], options?: CfRunOptions) => Promise<{ stdout: string }>, cleanup: () => Promise<void> }>}
 */
export async function prepareCfRuntime({
  approval,
  credentialStore,
  directory,
  supplyDirectory,
  spawn = nodeSpawn,
  nodeExecutable = process.execPath,
  npmCli,
  bundledDirectory,
  pinnedVersion = CF_PINNED_VERSION,
  timeouts = {},
  signal,
}) {
  assertCfApproved(approval, pinnedVersion);
  if (!credentialStore || typeof credentialStore.assertSafe !== 'function') {
    throw new CfNotApproved('tmpfs 限定の資格情報ストアが渡されていません');
  }
  credentialStore.assertSafe();
  if (
    typeof directory !== 'string' ||
    !directory.startsWith('/') ||
    typeof supplyDirectory !== 'string' ||
    !supplyDirectory.startsWith('/')
  ) {
    throw new CfRuntimeError('CF_ARGUMENT_INVALID', 'cf の作業ディレクトリと供給ディレクトリは絶対パスで指定してください');
  }
  const root = await mkdtemp(join(directory, 'cf-'));
  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    // Always attempt the credential removal, even if disk scratch cleanup fails.
    // Mark completion only after both operations succeed so a caller can retry.
    try {
      await rm(root, { recursive: true, force: true });
    } finally {
      credentialStore.remove();
    }
    closed = true;
  };
  try {
    const { workDir, cli } =
      bundledDirectory === undefined
        ? await installCfPackage({ root, supplyDirectory, nodeExecutable, npmCli, spawn, pinnedVersion, timeouts, signal })
        : await checkInstalledCf(bundledDirectory, pinnedVersion);
    const nodeBin = dirname(nodeExecutable);

    let closedRuntime = false;
    /**
     * @param {string[]} args
     * @param {CfRunOptions} [options]
     */
    const run = async (args, options = {}) => {
      if (closedRuntime || closed) throw new CfRuntimeError('CF_RUNTIME_CLOSED', 'cf の実行環境は既に破棄されています');
      if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
        throw new CfRuntimeError('CF_ARGUMENT_INVALID', 'cf の引数が不正です');
      }
      // Fail closed immediately before every cf start: tmpfs, swap, owner and permissions must still hold.
      credentialStore.assertSafe();
      // Secrets travel only through the token option (child environment), never argv.
      const inherit = options.stdio === 'inherit';
      // cf creates its config directories itself; a 077 umask (inherited at the synchronous spawn) keeps them owner-only.
      const previousUmask = process.umask(0o077);
      let pending;
      try {
        pending = runChild({
          spawn,
          command: nodeExecutable,
          cwd: bundledDirectory === undefined ? workDir : root,
          env: childEnvironment({
            root,
            home: name => credentialStore.environment(name),
            nodeBin,
            inherit,
            token: options.token,
            accountId: options.accountId,
          }),
          timeoutMs: options.timeoutMs ?? timeouts.callMs ?? CALL_TIMEOUT_MS,
          signal: options.signal,
          onDeviceCode: options.onDeviceCode,
          onDeviceStall: options.onDeviceStall,
          deviceWaitMs: options.deviceWaitMs,
          stdio: inherit ? 'inherit' : 'pipe',
          args: [cli, ...args],
        });
      } finally {
        process.umask(previousUmask);
      }
      const result = await pending;
      if (result.aborted) throw new CfRuntimeError('CF_ABORTED', 'cf の呼出しは中断されました（子プロセスは終了済み）');
      if (result.overflow) throw new CfRuntimeError('CF_OUTPUT_LIMIT', 'cf の出力が上限を超えました');
      if (result.timedOut) throw new CfRuntimeError('CF_TIMEOUT', 'cf の呼出しが期限内に完了しませんでした');
      if (result.spawnFailed) throw new CfRuntimeError('CF_COMMAND_FAILED', 'cf を起動できませんでした');
      if (result.code !== 0) {
        if (args[0] === 'accounts' && args[1] === 'tokens' && args[2] === 'create' && result.apiStatus !== null) {
          throw new CfRuntimeError(
            result.apiStatus >= 500 ? 'CF_API_FAILED' : 'CF_REJECTED',
            'cf が Account API Token 発行エラーを報告しました',
            result.apiStatus,
            result.apiErrorCode,
          );
        }
        if (result.rejected)
          throw new CfRuntimeError('CF_REJECTED', 'Cloudflare が要求を拒否しました（対象アカウントと権限を確認してください）');
        throw new CfRuntimeError('CF_COMMAND_FAILED', 'cf が要求を完了できませんでした');
      }
      return { stdout: inherit ? '' : result.stdout };
    };

    const versionOutput = await run(['--version'], { signal });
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
 * @typedef {{ token?: string, accountId?: string, stdio?: 'pipe' | 'inherit', timeoutMs?: number, signal?: AbortSignal, onDeviceStall?: Function, deviceWaitMs?: number, onDeviceCode?: (result: {url: string, code: string, expires: string}) => void }} CfRunOptions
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
