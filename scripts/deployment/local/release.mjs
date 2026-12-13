import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_ASSET_ARCHIVE, readArtifactFiles } from '../../ci/evidence/artifact-zip.mjs';
import { assertBackendImageDigest } from '../../github/repository.mjs';
import { assertFrontendIdentity } from '../../release/frontend/verify-compatibility.mjs';
import { deploymentTarget } from '../engine/target.mjs';

// Bootstrap Release acquisition and verification for the local Bootstrap. The engine owns admission; this module
// owns the byte-level acquisition, the digest and manifest binding, the signed-claim extraction and the checkout
// guard. Every failure throws a BootstrapReleaseError with a stable `code`; nothing is retried or defaulted.

export const BOOTSTRAP_RELEASE_FORMAT = 'codexia-bootstrap-release/v1';
export const BOOTSTRAP_RELEASE_MANIFEST = 'bootstrap-release.json';
export const BOOTSTRAP_RELEASE_BUNDLE = 'bootstrap-release.json.sigstore.jsonl';
export const BOOTSTRAP_DEFAULT_RELEASE_DESCRIPTOR = 'default-release.json';
export const BOOTSTRAP_DEFAULT_RELEASE_DIRECTORY = 'deploy/default-release';
/** Workflow path only; the verifier binds it to the target repository (`<owner>/<repo>/<path>`). */
export const BOOTSTRAP_RELEASE_SIGNER_WORKFLOW = '.github/workflows/bootstrap-release.yml';

const LIMITS = Object.freeze({ manifest: 64 * 1024, bundle: 1024 * 1024, certificate: 1024 * 1024, archive: MAX_ASSET_ARCHIVE });
const FRONTEND_IDENTITY_PATH = 'desktop/update-identity.json';
const MUTABLE_TAGS = new Set(['latest', 'main', 'master', 'head', 'develop']);
const SHA1 = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/u;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
// 製品配備Manifestは独立名前空間 deployment-vX.Y.Z（Bootstrap Release（deb）の bootstrap-vX.Y.Z とは別）。
const TAG = /^deployment-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;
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

const fail = (code, message) => {
  throw new BootstrapReleaseError(code, message);
};

function requestedTarget(value) {
  if (!isRecord(value)) fail('RELEASE_IDENTITY_MISMATCH', '配備対象が不正');
  const repository = value.repository;
  assertRepository(repository, 'RELEASE_IDENTITY_MISMATCH');
  const hasRepositoryId = value?.repositoryId !== undefined && value?.repositoryId !== null;
  const hasOwnerId = value?.ownerId !== undefined && value?.ownerId !== null;
  if (hasRepositoryId !== hasOwnerId) fail('RELEASE_IDENTITY_MISMATCH', 'repository ID と owner ID は同時に指定する必要がある');
  return hasRepositoryId ? deploymentTarget({ ...value, repository }) : Object.freeze({ repository, repositoryId: null, ownerId: null });
}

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

const TOOL_OUTPUT_LIMIT = 64 * 1024 * 1024;

/**
 * Default `run` port: spawns the executable directly (no shell) with the allowlisted environment and returns stdout.
 * ENOENT is reported as RELEASE_UNAVAILABLE; a non-zero exit as RELEASE_TOOL_FAILED (stderr is not echoed).
 * @param {string} file @param {string[]} args @param {{timeoutMs?: number, cwd?: string}} [options]
 * @returns {Promise<string>}
 */
export function defaultRun(file, args, { timeoutMs = 120_000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env: toolEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    const chunks = [];
    let size = 0;
    let overflow = false;
    let stderrTail = '';
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderrTail = (stderrTail + chunk).slice(-4096);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > TOOL_OUTPUT_LIMIT) {
        overflow = true;
        child.kill('SIGKILL');
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', error => {
      clearTimeout(timer);
      reject(
        error.code === 'ENOENT'
          ? new BootstrapReleaseError('RELEASE_UNAVAILABLE', `${file} が見つからない`)
          : new BootstrapReleaseError('RELEASE_TOOL_FAILED', `${file} を起動できない`),
      );
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (overflow) reject(new BootstrapReleaseError('RELEASE_TOOL_FAILED', `${file} の出力が上限を超えた`));
      else if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
      else if (file === 'gh' && /public good verifier is not available/u.test(stderrTail)) {
        reject(
          new BootstrapReleaseError(
            'RELEASE_TRUST_UNAVAILABLE',
            'gh の Sigstore 検証器を初期化できない。VM から Sigstore の信頼情報を取得できることを確認して再実行',
          ),
        );
      } else reject(new BootstrapReleaseError('RELEASE_TOOL_FAILED', `${file} が失敗した（終了 ${code ?? signal}）`));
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
  exactKeys(
    manifest,
    ['format', 'repository', 'repositoryId', 'ownerId', 'sourceSha', 'mainSha', 'backend', 'frontend'],
    'RELEASE_MANIFEST_INVALID',
    'manifest',
  );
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
  if (manifest.sourceSha !== manifest.mainSha)
    fail('RELEASE_MANIFEST_INVALID', 'sourceSha（署名 workflow の source）は mainSha と一致する必要がある');
  if (!SHA1.test(manifest.backend.sourceSha ?? '')) fail('RELEASE_MANIFEST_INVALID', 'Backend sourceSha は 40 桁の SHA である必要がある');
  exactKeys(manifest.backend.certificate, ['name', 'sha256'], 'RELEASE_MANIFEST_INVALID', 'manifest.backend.certificate');
  exactKeys(manifest.frontend, ['archive', 'producer', 'sourceSha'], 'RELEASE_MANIFEST_INVALID', 'manifest.frontend');
  exactKeys(
    manifest.frontend.producer,
    ['artifactDigest', 'artifactId', 'attempt', 'runId'],
    'RELEASE_MANIFEST_INVALID',
    'manifest.frontend.producer',
  );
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
  for (const key of ['runId', 'attempt', 'artifactId'])
    assertPositive(manifest.frontend.producer[key], 'RELEASE_MANIFEST_INVALID', `frontend.producer.${key}`);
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

/** Package metadata selects an immutable Release; it never supplies a URL or a digest. */
export function parseDefaultBootstrapRelease(bytes) {
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('RELEASE_SOURCE_INVALID', 'インストール済み製品配備セットの記述子がないか不正');
  }
  exactKeys(value, ['repository', 'tag', 'releaseId'], 'RELEASE_SOURCE_INVALID', 'インストール済み製品配備セットの記述子');
  assertRepository(value.repository);
  if (typeof value.tag !== 'string' || !TAG.test(value.tag)) fail('RELEASE_SOURCE_INVALID', 'インストール済み製品配備セットの tag が不正');
  assertPositive(value.releaseId, 'RELEASE_SOURCE_INVALID', 'releaseId');
  return Object.freeze(value);
}

const sizeLimit = name => {
  if (name === BOOTSTRAP_DEFAULT_RELEASE_DESCRIPTOR) return 4096;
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
  if (!info?.isDirectory()) fail('RELEASE_SOURCE_INVALID', 'Release の取得元がディレクトリではない');
  const files = new Map();
  for (const name of fs.readdirSync(directory)) {
    if (!FILE_NAME.test(name)) fail('RELEASE_FILE_INVALID', 'Release に想定外の名前のファイルがある');
    const file = path.join(directory, name);
    // One descriptor for the type, size and content checks; a symlink fails to open instead of being followed.
    let descriptor;
    try {
      descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch {
      fail('RELEASE_FILE_INVALID', 'Release に通常ファイル以外（symlink・ディレクトリ）が含まれる');
    }
    let bytes;
    try {
      const entry = fs.fstatSync(descriptor);
      if (!entry.isFile()) fail('RELEASE_FILE_INVALID', 'Release に通常ファイル以外（symlink・ディレクトリ）が含まれる');
      const limit = sizeLimit(name);
      if (entry.size > limit) fail('RELEASE_FILE_INVALID', 'Release のファイルがサイズ上限を超える');
      bytes = fs.readFileSync(descriptor);
      if (bytes.length > limit) fail('RELEASE_FILE_INVALID', 'Release のファイルがサイズ上限を超える');
    } finally {
      fs.closeSync(descriptor);
    }
    files.set(name, bytes);
  }
  if (!files.has(BOOTSTRAP_RELEASE_MANIFEST)) fail('RELEASE_FILE_INVALID', `${BOOTSTRAP_RELEASE_MANIFEST} が Release にない`);
  return files;
}

const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

const allowedAssetHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
function safeHttpsUrl(input, hosts, { allowSignedRedirectQuery = false } = {}) {
  let url;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    fail('RELEASE_FILE_INVALID', 'HTTPS URL が不正');
  }
  const validRedirectQuery = allowSignedRedirectQuery && url.hostname.endsWith('.githubusercontent.com') && url.search.length <= 4096;
  if (
    url.protocol !== 'https:' ||
    !hosts.has(url.hostname) ||
    url.username ||
    url.password ||
    url.port ||
    (url.search && !validRedirectQuery) ||
    url.hash
  ) {
    fail('RELEASE_FILE_INVALID', 'HTTPS URL に許可されない host・port・資格・query がある');
  }
  return url;
}

async function fetchWithRedirects(fetchImpl, initialUrl, options, hosts, label) {
  let url = safeHttpsUrl(initialUrl, hosts);
  for (let hop = 0; hop <= 5; hop += 1) {
    let response;
    try {
      response = await fetchImpl(url, { ...options, redirect: 'manual' });
    } catch {
      fail('RELEASE_UNAVAILABLE', `${label} を公開 GitHub から取得できない`);
    }
    const finalUrl = safeHttpsUrl(response.url || url, hosts, { allowSignedRedirectQuery: hop > 0 });
    if (finalUrl.href !== url.href) fail('RELEASE_FILE_INVALID', `${label} の HTTP client が未検証 redirect を追跡した`);
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url };
    const location = response.headers.get('location');
    if (!location || hop === 5) fail('RELEASE_UNAVAILABLE', `${label} の HTTPS redirect が不正または上限を超えた`);
    try {
      await response.body?.cancel();
    } catch {
      /* discard redirect body */
    }
    url = safeHttpsUrl(new URL(location, url), hosts, { allowSignedRedirectQuery: true });
  }
  fail('RELEASE_UNAVAILABLE', `${label} の redirect 上限を超えた`);
}

async function readBoundedResponse(response, limit, label) {
  if (!response.ok) fail('RELEASE_UNAVAILABLE', `${label} の取得に失敗した（HTTP ${response.status}）`);
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > limit) fail('RELEASE_FILE_INVALID', `${label} がサイズ上限を超える`);
  const reader = response.body?.getReader();
  if (!reader) fail('RELEASE_UNAVAILABLE', `${label} の応答本文がない`);
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        fail('RELEASE_FILE_INVALID', `${label} がサイズ上限を超える`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

/** Fetches a public immutable GitHub Release without credentials. The signed manifest remains the authority for its bytes. */
export async function fetchPublicRelease({
  repository,
  tag,
  releaseId,
  packagedManifest,
  fetchImpl = globalThis.fetch,
  signal = AbortSignal.timeout(600_000),
}) {
  assertRepository(repository);
  if (typeof fetchImpl !== 'function') fail('RELEASE_UNAVAILABLE', 'HTTPS fetch が利用できない');
  const metadataUrl = `https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`;
  const { response } = await fetchWithRedirects(
    fetchImpl,
    metadataUrl,
    { headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }, signal },
    new Set(['api.github.com']),
    'Release 情報',
  );
  const metadataBytes = await readBoundedResponse(response, 1024 * 1024, 'Release 情報');
  let metadata;
  try {
    metadata = JSON.parse(metadataBytes.toString('utf8'));
  } catch {
    fail('RELEASE_UNAVAILABLE', 'Release 情報を JSON として解釈できない');
  }
  if (
    !isRecord(metadata) ||
    metadata.tag_name !== tag ||
    metadata.draft !== false ||
    metadata.prerelease !== false ||
    metadata.immutable !== true
  ) {
    fail(metadata?.immutable === false ? 'RELEASE_MUTABLE' : 'RELEASE_NOT_FINAL', '対象 tag の immutable な正式 Release を確認できない');
  }
  if (releaseId !== undefined && metadata.id !== releaseId) {
    fail('RELEASE_IDENTITY_MISMATCH', '正式 Release の ID がインストール済み製品配備セットと一致しない');
  }
  if (!Array.isArray(metadata.assets) || metadata.assets.length !== 4)
    fail('RELEASE_FILE_INVALID', 'Release には署名manifest・bundle・証明書・archiveの4 assetだけが必要');
  const assetsByName = new Map();
  for (const asset of metadata.assets) {
    const name = asset?.name;
    if (typeof name !== 'string' || !FILE_NAME.test(name) || assetsByName.has(name))
      fail('RELEASE_FILE_INVALID', 'Release asset 名が不正または重複');
    const limit = sizeLimit(name);
    if (!Number.isSafeInteger(asset.size) || asset.size < 0 || asset.size > limit)
      fail('RELEASE_FILE_INVALID', 'Release asset がサイズ上限を超える');
    const url = safeHttpsUrl(asset.browser_download_url, new Set(['github.com']));
    const expectedPath = `/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
    if (url.pathname !== expectedPath) {
      fail('RELEASE_FILE_INVALID', 'Release asset URL が対象リポジトリ・tag に属さない');
    }
    assetsByName.set(name, { ...asset, url });
  }
  const manifestAsset = assetsByName.get(BOOTSTRAP_RELEASE_MANIFEST);
  if (!manifestAsset) fail('RELEASE_FILE_INVALID', '署名manifest asset がない');
  const download = async name => {
    const asset = assetsByName.get(name);
    const { response: assetResponse } = await fetchWithRedirects(
      fetchImpl,
      asset.url,
      { headers: { Accept: 'application/octet-stream' }, signal },
      allowedAssetHosts,
      name,
    );
    const bytes = await readBoundedResponse(assetResponse, sizeLimit(name), name);
    if (bytes.length !== asset.size) fail('RELEASE_FILE_INVALID', `${name} の取得サイズがGitHub asset情報と一致しない`);
    return bytes;
  };
  if ((packagedManifest === undefined) !== (releaseId === undefined)) {
    fail('RELEASE_SOURCE_INVALID', 'インストール済みの取得元には署名manifestとRelease IDが必要');
  }
  const manifestBytes = packagedManifest ?? (await download(BOOTSTRAP_RELEASE_MANIFEST));
  if (manifestBytes.length !== manifestAsset.size)
    fail('RELEASE_FILE_INVALID', `${BOOTSTRAP_RELEASE_MANIFEST} の取得サイズがGitHub asset情報と一致しない`);
  const manifest = parseBootstrapManifest(manifestBytes);
  const expectedNames = [
    BOOTSTRAP_RELEASE_MANIFEST,
    BOOTSTRAP_RELEASE_BUNDLE,
    manifest.backend.certificate.name,
    manifest.frontend.archive.name,
  ].sort();
  if (expectedNames.length !== assetsByName.size || expectedNames.some((name, index) => name !== [...assetsByName.keys()].sort()[index])) {
    fail('RELEASE_FILE_INVALID', 'Release の asset 集合がmanifestと一致しない');
  }
  if (packagedManifest !== undefined) {
    const archiveName = manifest.frontend.archive.name;
    return new Map([[archiveName, await download(archiveName)]]);
  }
  const files = new Map([[BOOTSTRAP_RELEASE_MANIFEST, manifestBytes]]);
  for (const name of expectedNames) if (name !== BOOTSTRAP_RELEASE_MANIFEST) files.set(name, await download(name));
  return files;
}

/** Parses the verifier's JSON and extracts the signed claims. Ambiguity or any missing claim throws. */
export function parseAttestationClaims(stdout, { repository, signerWorkflow }) {
  let results;
  try {
    results = JSON.parse(stdout);
  } catch {
    fail('RELEASE_SIGNATURE_INVALID', '署名検証の出力を解釈できない');
  }
  if (!Array.isArray(results) || results.length === 0) fail('RELEASE_SIGNATURE_INVALID', '署名検証結果がありません');
  const claims = results.map(entry => parseVerifiedAttestation(entry, { repository, signerWorkflow }));
  const first = claims[0];
  if (claims.some(claim => Object.keys(first).some(key => claim[key] !== first[key]))) {
    fail('RELEASE_SIGNATURE_INVALID', '署名検証結果が一意ではない');
  }
  return first;
}

function parseVerifiedAttestation(entry, { repository, signerWorkflow }) {
  const result = isRecord(entry) ? entry.verificationResult : undefined;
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
  if (
    !SHA256.test(archiveSha256 ?? '') ||
    !SHA1.test(sourceSha ?? '') ||
    !POSITIVE.test(String(certificate.sourceRepositoryIdentifier ?? '')) ||
    !POSITIVE.test(String(certificate.sourceRepositoryOwnerIdentifier ?? ''))
  ) {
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
      stdout = await run(
        'gh',
        [
          'attestation',
          'verify',
          manifestPath,
          '--bundle',
          bundlePath,
          '--repo',
          repository,
          '--signer-workflow',
          signerWorkflow,
          '--source-ref',
          'refs/heads/main',
          '--source-digest',
          sourceSha,
          '--deny-self-hosted-runners',
          '--format',
          'json',
        ],
        { timeoutMs: 120_000, cwd: path.dirname(manifestPath) },
      );
    } catch (error) {
      if (error instanceof BootstrapReleaseError && error.code === 'RELEASE_TRUST_UNAVAILABLE') throw error;
      fail('RELEASE_SIGNATURE_INVALID', 'Bootstrap Release の署名を gh attestation verify で検証できない');
    }
    return parseAttestationClaims(stdout, { repository, signerWorkflow });
  };
}

function readPackagedDefault(source) {
  if (source?.packagedDirectory === undefined) return null;
  exactKeys(source, ['packagedDirectory'], 'RELEASE_SOURCE_INVALID', 'インストール済み取得元');
  const files = readReleaseDirectory(source.packagedDirectory);
  const descriptor = parseDefaultBootstrapRelease(files.get(BOOTSTRAP_DEFAULT_RELEASE_DESCRIPTOR));
  files.delete(BOOTSTRAP_DEFAULT_RELEASE_DESCRIPTOR);
  return { descriptor, files };
}

async function loadRelease({ source, bound, run, work, releaseClient }) {
  if (!isRecord(source)) fail('RELEASE_SOURCE_INVALID', 'Release の取得元が指定されていない');
  if (source.directory !== undefined) {
    if (source.tag !== undefined || source.repository !== undefined)
      fail('RELEASE_SOURCE_INVALID', '取得元は directory か tag のどちらか一方');
    assertAbsolute(source.directory, 'source.directory');
    return readReleaseDirectory(source.directory);
  }
  const { tag } = source;
  if (typeof tag !== 'string') fail('RELEASE_SOURCE_INVALID', '取得元の tag が文字列ではない');
  if (MUTABLE_TAGS.has(tag.toLowerCase())) fail('RELEASE_MUTABLE', `${tag} は可変な参照のため拒否する`);
  if (!TAG.test(tag)) fail('RELEASE_SOURCE_INVALID', 'tag の形式が不正');
  if (source.repository !== undefined && source.repository !== bound.repository)
    fail('RELEASE_SOURCE_INVALID', '取得元リポジトリが対象と一致しない');

  if (typeof releaseClient !== 'function') return fetchPublicRelease({ repository: bound.repository, tag });
  return releaseClient({ repository: bound.repository, tag, run, work });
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

/**
 * Acquires, verifies and binds one Bootstrap Release. Returns the admission input for
 * `admitCertifiedDeployment({mode: 'bootstrap', target, ...admission})` and a `cleanup()` that removes the scratch area.
 * The scratch area is removed on any failure before this function rejects.
 * @param {{
 *   source: {directory: string} | {tag: string, repository?: string} | {packagedDirectory: string},
 *   target: {repository?: string, repositoryId?: number, ownerId?: number},
 *   scratchRoot?: string, run?: Function, signer?: Function, releaseClient?: Function
 * }} options
 */
export async function acquireBootstrapRelease({ source, target, scratchRoot = os.tmpdir(), run = defaultRun, signer, releaseClient } = {}) {
  assertAbsolute(scratchRoot, 'scratchRoot');
  const packaged = readPackagedDefault(source);
  let bound = requestedTarget(packaged ? { ...target, repository: target?.repository ?? packaged.descriptor.repository } : target);
  if (packaged && bound.repository !== packaged.descriptor.repository) {
    fail('RELEASE_IDENTITY_MISMATCH', 'インストール済み製品配備セットのリポジトリが指定された対象と一致しない');
  }
  const work = fs.mkdtempSync(path.join(scratchRoot, 'codexia-bootstrap-release-'));
  fs.chmodSync(work, 0o700);
  const cleanup = removeScratch(work);
  try {
    const files = packaged?.files ?? (await loadRelease({ source, bound, run, work, releaseClient }));
    const manifestBytes = files.get(BOOTSTRAP_RELEASE_MANIFEST);
    const manifest = parseBootstrapManifest(manifestBytes);
    if (
      manifest.repository !== bound.repository ||
      (bound.repositoryId !== null && (manifest.repositoryId !== bound.repositoryId || manifest.ownerId !== bound.ownerId))
    ) {
      fail('RELEASE_IDENTITY_MISMATCH', 'Release のリポジトリまたは所有者が対象と一致しない');
    }
    // Fork identity is learned from the signed manifest only after the trusted checkout selected its canonical repository.
    // The signature verifier below independently binds those claims to this derived deployment target.
    bound = deploymentTarget({ repository: bound.repository, repositoryId: manifest.repositoryId, ownerId: manifest.ownerId });

    const certificateName = manifest.backend.certificate.name;
    const archiveName = manifest.frontend.archive.name;
    const expected = [BOOTSTRAP_RELEASE_MANIFEST, BOOTSTRAP_RELEASE_BUNDLE, certificateName, ...(packaged ? [] : [archiveName])].sort();
    if (files.size !== expected.length || [...files.keys()].sort().some((name, index) => name !== expected[index])) {
      fail('RELEASE_FILE_INVALID', 'Release のファイル集合が manifest と一致しない（欠落または追加）');
    }
    const certificateBytes = files.get(certificateName);
    let archive = files.get(archiveName);
    if (
      sha256Hex(certificateBytes) !== manifest.backend.certificate.sha256 ||
      (!packaged && sha256Hex(archive) !== manifest.frontend.archive.sha256)
    ) {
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
      manifestSha256,
      sourceSha: manifest.sourceSha,
      repository: bound.repository,
    });
    if (
      !isRecord(claims) ||
      claims.archiveSha256 !== manifestSha256 ||
      claims.sourceSha !== manifest.sourceSha ||
      claims.repositoryId !== bound.repositoryId ||
      claims.ownerId !== bound.ownerId
    ) {
      fail('RELEASE_SIGNATURE_INVALID', '署名クレームが manifest・対象と一致しない');
    }
    const verified = Object.freeze({
      archiveSha256: manifestSha256,
      sourceSha: manifest.sourceSha,
      repositoryId: bound.repositoryId,
      ownerId: bound.ownerId,
    });

    let certificate;
    try {
      certificate = JSON.parse(certificateBytes.toString('utf8'));
    } catch {
      fail('RELEASE_MANIFEST_INVALID', '証明書 JSON が解釈できない');
    }
    if (
      !isRecord(certificate) ||
      certificate.image !== manifest.backend.image ||
      certificate.verifiedMainSha !== manifest.backend.sourceSha ||
      !isRecord(certificate.identity) ||
      certificate.identity.sourceSha !== manifest.backend.sourceSha
    ) {
      fail('RELEASE_IDENTITY_MISMATCH', '証明書の image・Backend source が manifest と一致しない');
    }

    if (packaged) {
      const fetchPackageArchive = releaseClient ?? fetchPublicRelease;
      const downloaded = await fetchPackageArchive({ ...packaged.descriptor, packagedManifest: manifestBytes, run, work });
      archive = downloaded.get(archiveName);
      if (!archive || sha256Hex(archive) !== manifest.frontend.archive.sha256) {
        fail('RELEASE_DIGEST_MISMATCH', 'Frontend archive の sha256 がインストール済み署名manifest と一致しない');
      }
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

    const verifyRelease = async ({ archiveSha256 } = {}) => {
      if (archiveSha256 !== verified.archiveSha256)
        fail('RELEASE_DIGEST_MISMATCH', '検証対象の Release digest が取得済み manifest と一致しない');
      return verified;
    };
    return Object.freeze({
      admission: Object.freeze({
        certificate,
        expectedMainSha: manifest.backend.sourceSha,
        main: manifest.mainSha,
        frontend: Object.freeze({
          archive,
          certifiedArchiveSha256: manifest.frontend.archive.sha256,
          identity: frontendIdentity,
          certifiedSourceSha: manifest.frontend.sourceSha,
          producer: Object.freeze({
            runId: manifest.frontend.producer.runId,
            producerAttempt: manifest.frontend.producer.attempt,
            artifactId: manifest.frontend.producer.artifactId,
            artifactDigest: manifest.frontend.producer.artifactDigest,
          }),
        }),
        bootstrapRelease: Object.freeze({ archiveSha256: manifestSha256, sourceSha: manifest.sourceSha }),
        verifyRelease,
      }),
      summary: Object.freeze({
        repository: manifest.repository,
        ...(packaged ? { releaseTag: packaged.descriptor.tag } : {}),
        repositoryId: bound.repositoryId,
        ownerId: bound.ownerId,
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
