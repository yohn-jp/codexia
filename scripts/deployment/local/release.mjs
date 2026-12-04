import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertBackendImageDigest } from '../../github/repository.mjs';
import { MAX_ASSET_ARCHIVE, readArtifactFiles } from '../../ci/evidence/artifact-zip.mjs';
import { assertFrontendIdentity } from '../../release/frontend/verify-compatibility.mjs';
import { deploymentTarget } from '../engine/target.mjs';

// Bootstrap Release acquisition and verification for the local Bootstrap. The engine owns admission; this module
// owns the byte-level acquisition, the digest and manifest binding, the signed-claim extraction and the checkout
// guard. Every failure throws a BootstrapReleaseError with a stable `code`; nothing is retried or defaulted.

export const BOOTSTRAP_RELEASE_FORMAT = 'codexia-bootstrap-release/v1';
export const BOOTSTRAP_RELEASE_MANIFEST = 'bootstrap-release.json';
export const BOOTSTRAP_RELEASE_BUNDLE = 'bootstrap-release.json.sigstore.jsonl';
/** Workflow path only; the verifier binds it to the target repository (`<owner>/<repo>/<path>`). */
export const BOOTSTRAP_RELEASE_SIGNER_WORKFLOW = '.github/workflows/bootstrap-release.yml';

const LIMITS = Object.freeze({ manifest: 64 * 1024, bundle: 1024 * 1024, certificate: 1024 * 1024, archive: MAX_ASSET_ARCHIVE });
const FRONTEND_IDENTITY_PATH = 'desktop/update-identity.json';
const MUTABLE_TAGS = new Set(['latest', 'main', 'master', 'head', 'develop']);
const SHA1 = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/u;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const IMAGE = /^[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9._-]+)+@sha256:[a-f0-9]{64}$/u;
const POSITIVE = /^[1-9][0-9]{0,15}$/u;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Stable-code error for every acquisition or verification refusal (messages are for the operator, in Japanese). */
export class BootstrapReleaseError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'BootstrapReleaseError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new BootstrapReleaseError(code, message); };

function exactKeys(value, keys, code, what) {
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) {
    fail(code, `${what} のキーが仕様と一致しない`);
  }
}

function assertRepository(repository, code = 'RELEASE_SOURCE_INVALID') {
  if (typeof repository !== 'string' || !REPOSITORY.test(repository)) fail(code, 'リポジトリ名は owner/name 形式である必要がある');
}

function assertPositive(value, code, what) {
  if (!Number.isSafeInteger(value) || value < 1) fail(code, `${what} は正の安全な整数である必要がある`);
}

/** Environment allowlist for every child process: ambient CLOUDFLARE_*, TF_*, PG*, GITHUB_* are never inherited. */
const TOOL_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR'];
export function toolEnvironment() {
  const env = {};
  for (const key of TOOL_ENV_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key];
  return { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };
}

/**
 * `(...args) => string` over `git -C repositoryRoot`, with the allowlisted environment. Read-only use only.
 * @param {string} repositoryRoot
 */
export function createGit(repositoryRoot) {
  assertAbsolute(repositoryRoot, 'repositoryRoot');
  return (...args) => execFileSync('git', ['-C', repositoryRoot, ...args], {
    encoding: 'utf8', env: toolEnvironment(), maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const TOOL_OUTPUT_LIMIT = 64 * 1024 * 1024;

/**
 * Default `run` port: spawns the executable directly (no shell) with the allowlisted environment and returns stdout.
 * ENOENT is reported as RELEASE_UNAVAILABLE; a non-zero exit as RELEASE_TOOL_FAILED (stderr is not echoed).
 * @param {string} file @param {string[]} args @param {{timeoutMs?: number}} [options]
 * @returns {Promise<string>}
 */
export function defaultRun(file, args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: toolEnvironment(), stdio: ['ignore', 'pipe', 'ignore'], shell: false });
    const chunks = [];
    let size = 0;
    let overflow = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > TOOL_OUTPUT_LIMIT) { overflow = true; child.kill('SIGKILL'); return; }
      chunks.push(chunk);
    });
    child.on('error', error => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT'
        ? new BootstrapReleaseError('RELEASE_UNAVAILABLE', `${file} が見つからない`)
        : new BootstrapReleaseError('RELEASE_TOOL_FAILED', `${file} を起動できない`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (overflow) reject(new BootstrapReleaseError('RELEASE_TOOL_FAILED', `${file} の出力が上限を超えた`));
      else if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(new BootstrapReleaseError('RELEASE_TOOL_FAILED', `${file} が失敗した（終了 ${code ?? signal}）`));
    });
  });
}

function assertAbsolute(value, what) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) fail('RELEASE_SOURCE_INVALID', `${what} は絶対パスで指定する必要がある`);
}

/**
 * Strict manifest parser. Only the declared schema is accepted; the bytes are untrusted until the signature passes.
 * @param {Buffer} bytes
 */
export function parseBootstrapManifest(bytes) {
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('RELEASE_MANIFEST_INVALID', `${BOOTSTRAP_RELEASE_MANIFEST} が JSON として解釈できない`);
  }
  exactKeys(manifest, ['format', 'repository', 'repositoryId', 'ownerId', 'sourceSha', 'mainSha', 'backend', 'frontend'],
    'RELEASE_MANIFEST_INVALID', 'manifest');
  if (manifest.format !== BOOTSTRAP_RELEASE_FORMAT) fail('RELEASE_MANIFEST_INVALID', 'manifest の format が未知');
  assertRepository(manifest.repository, 'RELEASE_MANIFEST_INVALID');
  assertPositive(manifest.repositoryId, 'RELEASE_MANIFEST_INVALID', 'repositoryId');
  assertPositive(manifest.ownerId, 'RELEASE_MANIFEST_INVALID', 'ownerId');
  if (!SHA1.test(manifest.sourceSha ?? '') || !SHA1.test(manifest.mainSha ?? '')) {
    fail('RELEASE_MANIFEST_INVALID', 'sourceSha と mainSha は 40 桁の SHA である必要がある');
  }

  exactKeys(manifest.backend, ['certificate', 'image', 'sourceSha'], 'RELEASE_MANIFEST_INVALID', 'manifest.backend');
  // The signing workflow runs on the protected main that is released; the Backend (like the Frontend) is certified at its own
  // component source, which may be an earlier first-parent commit of that main (admission proves its inputs are unchanged).
  if (manifest.sourceSha !== manifest.mainSha) fail('RELEASE_MANIFEST_INVALID', 'sourceSha（署名 workflow の source）は mainSha と一致する必要がある');
  if (!SHA1.test(manifest.backend.sourceSha ?? '')) fail('RELEASE_MANIFEST_INVALID', 'Backend sourceSha は 40 桁の SHA である必要がある');
  exactKeys(manifest.backend.certificate, ['name', 'sha256'], 'RELEASE_MANIFEST_INVALID', 'manifest.backend.certificate');
  exactKeys(manifest.frontend, ['archive', 'producer', 'sourceSha'], 'RELEASE_MANIFEST_INVALID', 'manifest.frontend');
  exactKeys(manifest.frontend.producer, ['artifactDigest', 'artifactId', 'attempt', 'runId'], 'RELEASE_MANIFEST_INVALID', 'manifest.frontend.producer');
  exactKeys(manifest.frontend.archive, ['name', 'sha256'], 'RELEASE_MANIFEST_INVALID', 'manifest.frontend.archive');

  const image = manifest.backend.image;
  if (typeof image !== 'string' || !image.includes('@sha256:')) fail('RELEASE_MUTABLE', 'Backend image が digest 参照ではない');
  if (!IMAGE.test(image)) fail('RELEASE_MANIFEST_INVALID', 'Backend image の形式が不正');
  try {
    assertBackendImageDigest(image, manifest.repository);
  } catch {
    fail('RELEASE_MANIFEST_INVALID', 'Backend image が対象リポジトリの所有者に属さない');
  }
  if (!SHA256.test(manifest.backend.certificate.sha256 ?? '') || !SHA256.test(manifest.frontend.archive.sha256 ?? '')) {
    fail('RELEASE_MANIFEST_INVALID', '成果物の sha256 は 64 桁の 16 進である必要がある');
  }
  // The Frontend producer receipt: the workflow run/attempt/artifact that built exactly this archive (never derived from the Backend).
  for (const key of ['runId', 'attempt', 'artifactId']) assertPositive(manifest.frontend.producer[key], 'RELEASE_MANIFEST_INVALID', `frontend.producer.${key}`);
  if (manifest.frontend.producer.artifactDigest !== manifest.frontend.archive.sha256) {
    fail('RELEASE_MANIFEST_INVALID', 'Frontend producer の artifactDigest が archive の sha256 と一致しない');
  }
  if (!SHA1.test(manifest.frontend.sourceSha ?? '')) fail('RELEASE_MANIFEST_INVALID', 'Frontend sourceSha は 40 桁の SHA である必要がある');
  const names = [manifest.backend.certificate.name, manifest.frontend.archive.name];
  for (const name of names) {
    if (typeof name !== 'string' || !FILE_NAME.test(name)) fail('RELEASE_MANIFEST_INVALID', '成果物名が不正');
  }
  if (names[0] === names[1] || names.includes(BOOTSTRAP_RELEASE_MANIFEST) || names.includes(BOOTSTRAP_RELEASE_BUNDLE)) {
    fail('RELEASE_MANIFEST_INVALID', '成果物名が重複または予約名と衝突');
  }
  return manifest;
}

const sizeLimit = name => {
  if (name === BOOTSTRAP_RELEASE_MANIFEST) return LIMITS.manifest;
  if (name === BOOTSTRAP_RELEASE_BUNDLE) return LIMITS.bundle;
  return LIMITS.archive;
};

/**
 * Reads every regular file of a Release directory into memory. Symlinks, sub-directories, unexpected names and
 * oversized files are refused; the bytes read here are the only bytes used afterwards.
 * @param {string} directory
 * @returns {Map<string, Buffer>}
 */
export function readReleaseDirectory(directory) {
  assertAbsolute(directory, 'Release directory');
  const info = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!info || !info.isDirectory()) fail('RELEASE_SOURCE_INVALID', 'Release の取得元がディレクトリではない');
  const files = new Map();
  for (const name of fs.readdirSync(directory)) {
    if (!FILE_NAME.test(name)) fail('RELEASE_FILE_INVALID', 'Release に想定外の名前のファイルがある');
    const file = path.join(directory, name);
    // One descriptor for the type, size and content checks; a symlink fails to open instead of being followed.
    let descriptor;
    try { descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch { fail('RELEASE_FILE_INVALID', 'Release に通常ファイル以外（symlink・ディレクトリ）が含まれる'); }
    let bytes;
    try {
      const entry = fs.fstatSync(descriptor);
      if (!entry.isFile()) fail('RELEASE_FILE_INVALID', 'Release に通常ファイル以外（symlink・ディレクトリ）が含まれる');
      const limit = sizeLimit(name);
      if (entry.size > limit) fail('RELEASE_FILE_INVALID', 'Release のファイルがサイズ上限を超える');
      bytes = fs.readFileSync(descriptor);
      if (bytes.length > limit) fail('RELEASE_FILE_INVALID', 'Release のファイルがサイズ上限を超える');
    } finally { fs.closeSync(descriptor); }
    files.set(name, bytes);
  }
  if (!files.has(BOOTSTRAP_RELEASE_MANIFEST)) fail('RELEASE_FILE_INVALID', `${BOOTSTRAP_RELEASE_MANIFEST} が Release にない`);
  return files;
}

const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

/** Parses the verifier's JSON and extracts the signed claims. Ambiguity or any missing claim throws. */
export function parseAttestationClaims(stdout, { repository, signerWorkflow }) {
  let results;
  try {
    results = JSON.parse(stdout);
  } catch {
    fail('RELEASE_SIGNATURE_INVALID', '署名検証の出力を解釈できない');
  }
  if (!Array.isArray(results) || results.length !== 1) fail('RELEASE_SIGNATURE_INVALID', '署名検証結果が一意ではない');
  const result = isRecord(results[0]) ? results[0].verificationResult : undefined;
  const subjects = isRecord(result) && isRecord(result.statement) ? result.statement.subject : undefined;
  if (!Array.isArray(subjects) || subjects.length !== 1) fail('RELEASE_SIGNATURE_INVALID', '署名の subject が一意ではない');
  const archiveSha256 = subjects[0]?.digest?.sha256;
  const certificate = isRecord(result) && isRecord(result.signature) ? result.signature.certificate : undefined;
  if (!isRecord(certificate)) fail('RELEASE_SIGNATURE_INVALID', '署名証明書のクレームがない');
  if (certificate.sourceRepositoryURI !== `https://github.com/${repository}`) {
    fail('RELEASE_SIGNATURE_INVALID', '署名のソースリポジトリが対象と一致しない');
  }
  if (typeof certificate.buildSignerURI !== 'string' || !certificate.buildSignerURI.startsWith(`https://github.com/${signerWorkflow}@`)) {
    fail('RELEASE_SIGNATURE_INVALID', '署名の signer workflow が認定 workflow と一致しない');
  }
  const sourceSha = certificate.sourceRepositoryDigest;
  const repositoryId = Number(String(certificate.sourceRepositoryIdentifier ?? ''));
  const ownerId = Number(String(certificate.sourceRepositoryOwnerIdentifier ?? ''));
  if (!SHA256.test(archiveSha256 ?? '') || !SHA1.test(sourceSha ?? '') ||
      !POSITIVE.test(String(certificate.sourceRepositoryIdentifier ?? '')) || !POSITIVE.test(String(certificate.sourceRepositoryOwnerIdentifier ?? ''))) {
    fail('RELEASE_SIGNATURE_INVALID', '署名クレームの形式が不正');
  }
  return Object.freeze({ archiveSha256, sourceSha, repositoryId, ownerId });
}

/**
 * Default signature verifier: `gh attestation verify` offline against the Release bundle. The returned claims are
 * taken from the verifier output, never from the manifest.
 * @param {{run: Function, repository: string, signerWorkflow?: string}} options
 */
export function ghAttestationVerifier({ run, repository, signerWorkflow = `${repository}/${BOOTSTRAP_RELEASE_SIGNER_WORKFLOW}` }) {
  if (typeof run !== 'function') fail('RELEASE_SIGNATURE_INVALID', '署名検証の実行手段がない');
  assertRepository(repository);
  return async function verifyBootstrapRelease({ manifestPath, bundlePath, sourceSha }) {
    let stdout;
    try {
      stdout = await run('gh', ['attestation', 'verify', manifestPath, '--bundle', bundlePath, '--repo', repository,
        '--signer-workflow', signerWorkflow, '--source-digest', sourceSha, '--deny-self-hosted-runners', '--format', 'json'],
      { timeoutMs: 120_000 });
    } catch {
      fail('RELEASE_SIGNATURE_INVALID', 'Bootstrap Release の署名を gh attestation verify で検証できない');
    }
    return parseAttestationClaims(stdout, { repository, signerWorkflow });
  };
}

async function callGh(run, args, timeoutMs) {
  try {
    return await run('gh', args, { timeoutMs });
  } catch {
    fail('RELEASE_UNAVAILABLE', 'gh で Release を取得できない（gh の未導入・未認証・存在しない tag のいずれか）。既取得の Release を source.directory で指定してください');
  }
}

async function loadRelease({ source, bound, run, work }) {
  if (!isRecord(source)) fail('RELEASE_SOURCE_INVALID', 'Release の取得元が指定されていない');
  if (source.directory !== undefined) {
    if (source.tag !== undefined || source.repository !== undefined) fail('RELEASE_SOURCE_INVALID', '取得元は directory か tag のどちらか一方');
    assertAbsolute(source.directory, 'source.directory');
    return readReleaseDirectory(source.directory);
  }
  const { tag } = source;
  if (typeof tag !== 'string') fail('RELEASE_SOURCE_INVALID', '取得元の tag が文字列ではない');
  if (MUTABLE_TAGS.has(tag.toLowerCase())) fail('RELEASE_MUTABLE', `${tag} は可変な参照のため拒否する`);
  if (!TAG.test(tag)) fail('RELEASE_SOURCE_INVALID', 'tag の形式が不正');
  if (source.repository !== undefined && source.repository !== bound.repository) fail('RELEASE_SOURCE_INVALID', '取得元リポジトリが対象と一致しない');

  const viewText = await callGh(run, ['release', 'view', tag, '--repo', bound.repository,
    '--json', 'isDraft,isImmutable,isPrerelease,tagName'], 60_000);
  let meta;
  try {
    meta = JSON.parse(viewText);
  } catch {
    fail('RELEASE_UNAVAILABLE', 'gh release view の出力を解釈できない');
  }
  if (!isRecord(meta) || meta.tagName !== tag || meta.isImmutable !== true) {
    fail('RELEASE_MUTABLE', 'Release が不変（immutable）であることを確認できない');
  }
  if (meta.isDraft !== false || meta.isPrerelease !== false) fail('RELEASE_NOT_FINAL', 'Draft または prerelease の Release は使わない');

  const downloadDir = path.join(work, 'download');
  fs.mkdirSync(downloadDir, { mode: 0o700 });
  await callGh(run, ['release', 'download', tag, '--repo', bound.repository, '--dir', downloadDir], 600_000);
  return readReleaseDirectory(downloadDir);
}

function removeScratch(dir) {
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    process.off('exit', remove);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  process.on('exit', remove);
  return remove;
}

/** Checks the checkout is exactly the signed main revision and has no tracked or untracked change. */
export function assertCheckoutMatchesRelease({ repositoryRoot, manifest, git }) {
  const read = git ?? createGit(repositoryRoot);
  let head;
  let status;
  try {
    head = read('rev-parse', '--verify', 'HEAD').trim();
    status = read('status', '--porcelain', '--untracked-files=all');
  } catch {
    fail('CHECKOUT_MISMATCH', 'リポジトリの HEAD または作業ツリーを確認できない');
  }
  if (head !== manifest.mainSha) fail('CHECKOUT_MISMATCH', 'リポジトリの HEAD が Bootstrap Release の mainSha と一致しない');
  if (status.trim() !== '') fail('CHECKOUT_MISMATCH', '作業ツリーに未コミットまたは未追跡の変更がある');
}

/**
 * Acquires, verifies and binds one Bootstrap Release. Returns the admission input for
 * `admitCertifiedDeployment({mode: 'bootstrap', target, ...admission})` and a `cleanup()` that removes the scratch area.
 * The scratch area is removed on any failure before this function rejects.
 * @param {{
 *   source: {directory: string} | {tag: string, repository?: string},
 *   target: {repository: string, repositoryId: number, ownerId: number},
 *   repositoryRoot: string, scratchRoot?: string, run?: Function, signer?: Function, git?: Function
 * }} options
 */
export async function acquireBootstrapRelease({ source, target, repositoryRoot, scratchRoot = os.tmpdir(), run = defaultRun, signer, git, checkout = true } = {}) {
  const bound = deploymentTarget(target);
  assertAbsolute(repositoryRoot, 'repositoryRoot');
  assertAbsolute(scratchRoot, 'scratchRoot');
  const work = fs.mkdtempSync(path.join(scratchRoot, 'codexia-bootstrap-release-'));
  fs.chmodSync(work, 0o700);
  const cleanup = removeScratch(work);
  try {
    const files = await loadRelease({ source, bound, run, work });
    const manifestBytes = files.get(BOOTSTRAP_RELEASE_MANIFEST);
    const manifest = parseBootstrapManifest(manifestBytes);
    if (manifest.repository !== bound.repository || manifest.repositoryId !== bound.repositoryId || manifest.ownerId !== bound.ownerId) {
      fail('RELEASE_IDENTITY_MISMATCH', 'Release のリポジトリまたは所有者が対象と一致しない');
    }

    const certificateName = manifest.backend.certificate.name;
    const archiveName = manifest.frontend.archive.name;
    const expected = [BOOTSTRAP_RELEASE_MANIFEST, BOOTSTRAP_RELEASE_BUNDLE, certificateName, archiveName].sort();
    if (files.size !== expected.length || [...files.keys()].sort().some((name, index) => name !== expected[index])) {
      fail('RELEASE_FILE_INVALID', 'Release のファイル集合が manifest と一致しない（欠落または追加）');
    }
    const certificateBytes = files.get(certificateName);
    const archive = files.get(archiveName);
    if (sha256Hex(certificateBytes) !== manifest.backend.certificate.sha256 || sha256Hex(archive) !== manifest.frontend.archive.sha256) {
      fail('RELEASE_DIGEST_MISMATCH', 'Release の成果物 sha256 が manifest と一致しない');
    }
    if (certificateBytes.length > LIMITS.certificate) fail('RELEASE_FILE_INVALID', '証明書 JSON がサイズ上限を超える');

    // Write the verified bytes once into the 0700 scratch area; the verifier reads these files.
    const verifiedDir = path.join(work, 'verified');
    fs.mkdirSync(verifiedDir, { mode: 0o700 });
    for (const [name, bytes] of files) fs.writeFileSync(path.join(verifiedDir, name), bytes, { mode: 0o600, flag: 'wx' });

    const verify = signer ?? ghAttestationVerifier({ run, repository: bound.repository });
    const manifestSha256 = sha256Hex(manifestBytes);
    const claims = await verify({
      manifestPath: path.join(verifiedDir, BOOTSTRAP_RELEASE_MANIFEST),
      bundlePath: path.join(verifiedDir, BOOTSTRAP_RELEASE_BUNDLE),
      manifestSha256, sourceSha: manifest.sourceSha, repository: bound.repository,
    });
    if (!isRecord(claims) || claims.archiveSha256 !== manifestSha256 || claims.sourceSha !== manifest.sourceSha ||
        claims.repositoryId !== bound.repositoryId || claims.ownerId !== bound.ownerId) {
      fail('RELEASE_SIGNATURE_INVALID', '署名クレームが manifest・対象と一致しない');
    }
    const verified = Object.freeze({ archiveSha256: manifestSha256, sourceSha: manifest.sourceSha,
      repositoryId: bound.repositoryId, ownerId: bound.ownerId });

    let certificate;
    try {
      certificate = JSON.parse(certificateBytes.toString('utf8'));
    } catch {
      fail('RELEASE_MANIFEST_INVALID', '証明書 JSON が解釈できない');
    }
    if (!isRecord(certificate) || certificate.image !== manifest.backend.image ||
        certificate.verifiedMainSha !== manifest.backend.sourceSha || !isRecord(certificate.identity) ||
        certificate.identity.sourceSha !== manifest.backend.sourceSha) {
      fail('RELEASE_IDENTITY_MISMATCH', '証明書の image・Backend source が manifest と一致しない');
    }

    let frontendIdentity;
    try {
      const frontendFiles = await readArtifactFiles(archive);
      const identityBytes = frontendFiles.get(FRONTEND_IDENTITY_PATH);
      if (!identityBytes) fail('RELEASE_IDENTITY_MISMATCH', 'Frontend archive に identity がない');
      frontendIdentity = JSON.parse(identityBytes.toString('utf8'));
      assertFrontendIdentity(frontendIdentity);
    } catch (error) {
      if (error instanceof BootstrapReleaseError) throw error;
      fail('RELEASE_IDENTITY_MISMATCH', 'Frontend archive の identity を検証できない');
    }
    if (frontendIdentity.profile !== 'full' || frontendIdentity.sourceSha !== manifest.frontend.sourceSha) {
      fail('RELEASE_IDENTITY_MISMATCH', 'Frontend identity が manifest の Full source と一致しない');
    }

    const gitRead = git ?? createGit(repositoryRoot);
    // The candidate Release must match this checkout; a prior Release (the currently installed one) never does, and is used
    // only as the signed identity evidence of the running Backend.
    if (checkout) assertCheckoutMatchesRelease({ repositoryRoot, manifest, git: gitRead });

    const verifyRelease = async ({ archiveSha256 } = {}) => {
      if (archiveSha256 !== verified.archiveSha256) fail('RELEASE_DIGEST_MISMATCH', '検証対象の Release digest が取得済み manifest と一致しない');
      return verified;
    };
    return Object.freeze({
      admission: Object.freeze({
        certificate,
        expectedMainSha: manifest.backend.sourceSha,
        main: manifest.mainSha,
        git: gitRead,
        frontend: Object.freeze({
          archive,
          certifiedArchiveSha256: manifest.frontend.archive.sha256,
          identity: frontendIdentity,
          certifiedSourceSha: manifest.frontend.sourceSha,
          producer: Object.freeze({ runId: manifest.frontend.producer.runId, producerAttempt: manifest.frontend.producer.attempt,
            artifactId: manifest.frontend.producer.artifactId, artifactDigest: manifest.frontend.producer.artifactDigest }),
        }),
        bootstrapRelease: Object.freeze({ archiveSha256: manifestSha256, sourceSha: manifest.sourceSha }),
        verifyRelease,
      }),
      summary: Object.freeze({
        repository: manifest.repository,
        sourceSha: manifest.sourceSha,
        mainSha: manifest.mainSha,
        backendImage: manifest.backend.image,
        backendSourceSha: manifest.backend.sourceSha,
        frontendSha256: manifest.frontend.archive.sha256,
        frontendVersion: frontendIdentity.version,
        certificateSha256: manifest.backend.certificate.sha256,
      }),
      cleanup,
    });
  } catch (error) {
    cleanup();
    throw error;
  }
}
