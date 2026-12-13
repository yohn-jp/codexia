// @ts-check
/**
 * tmpfs-only temporary store for the official cf CLI's plaintext OAuth credential
 * (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc, operator decision on PR 1145).
 *
 * Only a tmpfs location is approved. There is no persistent-disk fallback: when the runtime
 * directory is missing, is not a tmpfs mount, can be swapped, or is not exclusively owned,
 * every inspection fails closed and cf is never started.
 *
 * Layout: `$XDG_RUNTIME_DIR/codexia-cf/` (0700) holds one `s-<pid>-<random>/` (0700) per session.
 * The session directory carries `owner` (pid + process start time) so a later run can tell a
 * dead session's residue from a concurrent live session without touching the latter.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CREDENTIAL_PARENT = 'codexia-cf';
const SESSION_PATTERN = /^s-(\d+)-[0-9a-f]{16}$/;
const OWNER_FILE = 'owner';

/** Error with a stable machine-readable `code`; messages are Japanese and never contain credential data. */
export class CredentialStoreError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'CredentialStoreError';
    this.code = code;
  }
}

/** Real host access; tests substitute a fake. All reads are synchronous and read-only except where named. */
export const hostFs = Object.freeze({
  readFile: (/** @type {string} */ file) => fs.readFileSync(file, 'utf8'),
  realpath: (/** @type {string} */ file) => fs.realpathSync(file),
  lstat: (/** @type {string} */ file) => fs.lstatSync(file, { throwIfNoEntry: false }),
  readdir: (/** @type {string} */ directory) => fs.readdirSync(directory),
  mkdir: (/** @type {string} */ directory, /** @type {fs.MakeDirectoryOptions} */ options) => fs.mkdirSync(directory, options),
  writeFile: (/** @type {string} */ file, /** @type {string} */ data, /** @type {fs.WriteFileOptions} */ options) =>
    fs.writeFileSync(file, data, options),
  rename: (/** @type {string} */ from, /** @type {string} */ to) => fs.renameSync(from, to),
  rm: (/** @type {string} */ target) => fs.rmSync(target, { recursive: true, force: true }),
  uid: () => process.getuid?.(),
  pid: () => process.pid,
});

/** @param {string} text */
function decodeMountPath(text) {
  return text.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
}

/**
 * Finds the mount that holds `target` from /proc/self/mountinfo text (longest mount-point prefix wins).
 * @param {string} mountinfo @param {string} target
 * @returns {{ mountPoint: string, fsType: string, options: string[] } | null}
 */
export function mountFor(mountinfo, target) {
  /** @type {{ mountPoint: string, fsType: string, options: string[] } | null} */
  let best = null;
  for (const line of mountinfo.split('\n')) {
    const separator = line.indexOf(' - ');
    if (separator < 0) continue;
    const head = line.slice(0, separator).split(' ');
    const tail = line.slice(separator + 3).split(' ');
    if (head.length < 6 || tail.length < 3) continue;
    const mountPoint = decodeMountPath(head[4]);
    const inside = mountPoint === '/' || target === mountPoint || target.startsWith(`${mountPoint}/`);
    if (!inside || (best && mountPoint.length < best.mountPoint.length)) continue;
    best = { mountPoint, fsType: tail[0], options: [...head[5].split(','), ...tail[2].split(',')] };
  }
  return best;
}

/**
 * True when the host has no active swap (/proc/swaps lists only the header).
 * @param {string} swaps
 */
export const swapDisabled = swaps =>
  swaps
    .split('\n')
    .slice(1)
    .every(line => line.trim() === '');

/**
 * Verifies that `directory` is an existing, exclusively owned (0700) directory on a swap-proof tmpfs.
 * Never creates anything. Throws CredentialStoreError with a distinct code per refusal.
 * @param {string} directory absolute path (the runtime directory or a store directory below it)
 * @param {{ fs?: typeof hostFs }} [options]
 * @returns {{ realPath: string, mountPoint: string, swap: 'disabled' | 'noswap' }}
 */
export function assertTmpfsDirectory(directory, { fs: host = hostFs } = {}) {
  const fail = (/** @type {string} */ code, /** @type {string} */ message) => {
    throw new CredentialStoreError(code, message);
  };
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) fail('CRED_PATH', '資格情報の保存先が絶対パスではありません');
  const stat = host.lstat(directory);
  if (!stat) fail('CRED_MISSING', '資格情報の保存先ディレクトリがありません');
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('CRED_NOT_DIRECTORY', '資格情報の保存先が通常のディレクトリではありません');
  if (stat.uid !== host.uid() || (stat.mode & 0o777) !== 0o700)
    fail('CRED_PERMISSIONS', '資格情報の保存先が所有者限定（0700）ではありません');
  let realPath;
  let mounts;
  let swaps;
  try {
    realPath = host.realpath(directory);
    mounts = host.readFile('/proc/self/mountinfo');
    swaps = host.readFile('/proc/swaps');
  } catch {
    return fail('CRED_UNVERIFIABLE', 'ファイルシステム種別またはswap状態を確認できません（fail closed）');
  }
  const mount = mountFor(mounts, realPath);
  if (!mount) fail('CRED_UNVERIFIABLE', '保存先のマウントを特定できません（fail closed）');
  const found = /** @type {NonNullable<typeof mount>} */ (mount);
  if (found.fsType !== 'tmpfs')
    fail('CRED_NOT_TMPFS', `保存先が tmpfs ではありません（${found.fsType}）。永続ディスクへのフォールバックは禁止です`);
  // tmpfs pages can be swapped out. Accept only a host without swap or a mount that forbids it (noswap, Linux 6.4+).
  const swap = swapDisabled(swaps) ? 'disabled' : found.options.includes('noswap') ? 'noswap' : null;
  if (!swap)
    fail('CRED_SWAP', 'swap が有効で tmpfs が swap されうるため、資格情報を保存できません（swap を無効化するか noswap の tmpfs を使用）');
  return { realPath, mountPoint: found.mountPoint, swap: /** @type {'disabled' | 'noswap'} */ (swap) };
}

/**
 * Walks a session directory and refuses anything that is not owner-only, a regular file/dir, or on another device.
 * @param {string} directory
 * @param {typeof hostFs} host
 * @param {number} device
 */
function assertTreePrivate(directory, host, device) {
  for (const entry of host.readdir(directory)) {
    const file = path.join(directory, entry);
    const stat = host.lstat(file);
    if (!stat) continue;
    if (stat.isSymbolicLink()) throw new CredentialStoreError('CRED_TREE', '資格情報ディレクトリにシンボリックリンクがあります');
    if (stat.uid !== host.uid()) throw new CredentialStoreError('CRED_TREE', '資格情報ディレクトリに他ユーザー所有の項目があります');
    if (stat.dev !== device) throw new CredentialStoreError('CRED_TREE', '資格情報ディレクトリ内に別のファイルシステムがあります');
    if (stat.isDirectory()) {
      if ((stat.mode & 0o077) !== 0)
        throw new CredentialStoreError('CRED_PERMISSIONS', '資格情報ディレクトリ内のディレクトリが所有者限定ではありません');
      assertTreePrivate(file, host, device);
    } else if (stat.isFile()) {
      if ((stat.mode & 0o177) !== 0) throw new CredentialStoreError('CRED_PERMISSIONS', '資格情報ファイルのmodeが0600を超えています');
    } else throw new CredentialStoreError('CRED_TREE', '資格情報ディレクトリに通常ファイル以外があります');
  }
}

/**
 * Observes a process through `/proc/<pid>/stat`. Only ENOENT is a confirmed death; any other read or parse
 * failure is `unknown` and must never be treated as dead.
 * @param {number} pid @param {typeof hostFs} host
 * @returns {{ status: 'dead' } | { status: 'unknown' } | { status: 'alive', start: string }}
 */
export function processState(pid, host = hostFs) {
  let text;
  try {
    text = host.readFile(`/proc/${pid}/stat`);
  } catch (error) {
    return /** @type {any} */ (error)?.code === 'ENOENT' ? { status: 'dead' } : { status: 'unknown' };
  }
  const start = text.slice(text.lastIndexOf(')') + 2).split(' ')[19];
  return start && /^\d+$/.test(start) ? { status: 'alive', start } : { status: 'unknown' };
}

/**
 * Decides whether a session directory is residue that may be deleted. Conservative: only a confirmed-dead
 * owner process or a confirmed PID reuse (complete owner record with another start time) is residue.
 * A live process that has not written its owner record yet (mkdir → owner window) is an initializing session.
 * @param {string} entryPid pid encoded in the directory name
 * @param {string | null} ownerText owner file content, null when absent
 * @param {{ status: 'dead' } | { status: 'unknown' } | { status: 'alive', start: string }} state
 */
export function isResidue(entryPid, ownerText, state) {
  if (state.status === 'dead') return true;
  if (state.status === 'unknown') return false;
  const record = ownerText === null ? null : /^(\d+) (\d+)\n$/.exec(ownerText);
  if (!record) return false;
  return record[1] !== entryPid || record[2] !== state.start;
}

/**
 * Creates the per-session store below the runtime directory after the tmpfs inspection passes.
 * The runtime directory comes from `XDG_RUNTIME_DIR` only; there is no other location to fall back to.
 *
 * @param {{ env?: Record<string, string | undefined>, fs?: typeof hostFs, notice?: (line: string) => void }} [options]
 * @returns {{ directory: string, environment: (name: string) => string, assertSafe: () => void, remove: () => void, stale: string[] }}
 */
export function createCredentialStore({ env = process.env, fs: host = hostFs, notice = () => {} } = {}) {
  const runtimeDirectory = env.XDG_RUNTIME_DIR;
  if (!runtimeDirectory || !path.isAbsolute(runtimeDirectory)) {
    throw new CredentialStoreError(
      'CRED_NO_RUNTIME_DIR',
      'XDG_RUNTIME_DIR がありません。tmpfs の実行時ディレクトリが無い環境では cf を実行しません（永続ディスクへのフォールバックなし）',
    );
  }
  assertTmpfsDirectory(runtimeDirectory, { fs: host });

  const parent = path.join(runtimeDirectory, CREDENTIAL_PARENT);
  // A concurrent first start can create the parent between a check and the mkdir: EEXIST is fine, and the existing
  // directory is then inspected exactly like one we made (tmpfs, owner, 0700).
  try {
    host.mkdir(parent, { mode: 0o700 });
  } catch (error) {
    if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error;
  }
  const parentInfo = assertTmpfsDirectory(parent, { fs: host });

  // Residue of dead sessions (SIGKILL, power loss) is removed; a live concurrent session is never touched.
  /** @type {string[]} */
  const stale = [];
  for (const entry of host.readdir(parent)) {
    const match = SESSION_PATTERN.exec(entry);
    if (!match) continue;
    const dir = path.join(parent, entry);
    const info = host.lstat(dir);
    if (!info?.isDirectory() || info.isSymbolicLink() || info.uid !== host.uid()) continue;
    /** @type {string | null} */
    let owner = null;
    try {
      owner = host.readFile(path.join(dir, OWNER_FILE));
    } catch {
      /* absent while the session initializes */
    }
    if (!isResidue(match[1], owner, processState(Number(match[1]), host))) continue;
    host.rm(dir);
    stale.push(entry);
  }
  if (stale.length) {
    notice(
      `異常終了した過去セッションの資格情報残骸を削除しました（${stale.length}件）。サーバー側のOAuth失効は未検証です。Cloudflareのダッシュボードで該当グラントを確認してください`,
    );
  }

  const pid = host.pid();
  const directory = path.join(parent, `s-${pid}-${randomBytes(8).toString('hex')}`);
  host.mkdir(directory, { mode: 0o700 });
  // The owner record appears atomically (write then rename), so a concurrent sweep sees either nothing or a complete record.
  const self = processState(pid, host);
  if (self.status !== 'alive') throw new CredentialStoreError('CRED_UNVERIFIABLE', '自プロセスの開始時刻を確認できません（fail closed）');
  host.writeFile(path.join(directory, `${OWNER_FILE}.tmp`), `${pid} ${self.start}\n`, { mode: 0o600 });
  host.rename(path.join(directory, `${OWNER_FILE}.tmp`), path.join(directory, OWNER_FILE));
  const device = Number(host.lstat(directory)?.dev);
  let removed = false;

  const assertSafe = () => {
    if (removed) throw new CredentialStoreError('CRED_REMOVED', '資格情報ディレクトリは既に破棄されています');
    assertTmpfsDirectory(parent, { fs: host });
    const info = assertTmpfsDirectory(directory, { fs: host });
    if (info.realPath !== path.join(parentInfo.realPath, path.basename(directory)))
      throw new CredentialStoreError('CRED_TREE', '資格情報ディレクトリの実体が移動されています');
    assertTreePrivate(directory, host, device);
  };

  return {
    directory,
    /** Path of one cf home-like subdirectory (created on demand with 0700). @param {string} name */
    environment(name) {
      const dir = path.join(directory, name);
      if (!host.lstat(dir)) host.mkdir(dir, { mode: 0o700 });
      return dir;
    },
    assertSafe,
    remove() {
      removed = true;
      host.rm(directory);
    },
    stale,
  };
}

/**
 * Doctor check: the runtime directory is a swap-proof tmpfs. Reads only.
 * @param {{ env?: Record<string, string | undefined>, fs?: typeof hostFs }} [options]
 * @returns {{ id: string, status: 'OK' | 'MISSING' | 'UNKNOWN', detail: string, remedy: string }}
 */
export function checkCredentialStorage({ env = process.env, fs: host = hostFs } = {}) {
  const id = 'credential.tmpfs';
  const remedy =
    'swap を無効化した tmpfs の XDG_RUNTIME_DIR（例: systemd-logind の /run/user/<uid>）でログインし直してください。永続ディスクへの保存は許可されません。';
  try {
    if (!env.XDG_RUNTIME_DIR) return { id, status: 'MISSING', detail: 'XDG_RUNTIME_DIR が未設定です。', remedy };
    const info = assertTmpfsDirectory(env.XDG_RUNTIME_DIR, { fs: host });
    return {
      id,
      status: 'OK',
      detail: `OAuth一時資格情報の保存先は tmpfs です（${info.mountPoint}、swap: ${info.swap === 'disabled' ? '無効' : 'noswap'}）。`,
      remedy: '',
    };
  } catch (error) {
    const code = /** @type {any} */ (error)?.code;
    return { id, status: code === 'CRED_UNVERIFIABLE' ? 'UNKNOWN' : 'MISSING', detail: `${/** @type {Error} */ (error).message}`, remedy };
  }
}
