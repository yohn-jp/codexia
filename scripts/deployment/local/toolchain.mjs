// Pinned OpenTofu and Cloudflare Provider preparation (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc, supply chain).
// Downloads are taken from the reviewed manifest; verification and mirroring reuse scripts/infrastructure/opentofu/supply.mjs.
// Every BLOCKED check is a failure here (fail closed): a partial verification is never presented as prepared.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { mirror, verify } from '../../infrastructure/opentofu/supply.mjs';
import { runCommand, SAFE_PATH } from './environment.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 600_000;

/** Coded error. Codes: TOOLCHAIN_FAILED, TOOLCHAIN_OUTPUT_CONFLICT, TOOLCHAIN_DOWNLOAD_FAILED, TOOLCHAIN_VERSION_MISMATCH. */
export class ToolchainError extends Error {
  constructor(code, message, report) {
    super(message);
    this.name = 'ToolchainError';
    this.code = code;
    this.report = report;
  }
}

const ownerOnlyDirectory = (directory, uid) => {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  return stat?.isDirectory() === true && stat.uid === uid && (stat.mode & 0o777) === 0o700;
};

function ensureOwnerOnlyDirectory(directory, uid) {
  assert.ok(path.isAbsolute(directory) && !directory.includes('\n'), 'Toolchain directories must be absolute');
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  assert.ok(ownerOnlyDirectory(directory, uid), `${directory} must be an owner-only (0700) directory`);
}

/** The exact set of files that a complete download consists of, with their fixed names and sources. */
export function downloadPlan(manifest) {
  const { opentofu: tofu, cloudflareProvider: provider, cosignTool } = manifest;
  const cosignName = `cosign-${cosignTool.version}-linux-amd64`;
  return [
    ...[tofu.archive.name, tofu.sums.name, tofu.gpg.signature.name, tofu.cosign.signature.name, tofu.cosign.certificate.name].map(name => ({
      name,
      url: `${tofu.baseUrl}/${name}`,
    })),
    ...[provider.zip.name, provider.sums.name, provider.gpg.signature.name].map(name => ({ name, url: `${provider.baseUrl}/${name}` })),
    { name: cosignName, url: cosignTool.url, mode: 0o700 },
  ];
}

async function download(fetchImpl, directory, entries) {
  for (const entry of entries) {
    let response;
    try {
      response = await fetchImpl(entry.url, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    } catch {
      throw new ToolchainError('TOOLCHAIN_DOWNLOAD_FAILED', `download failed for ${entry.name}`);
    }
    if (!response.ok) throw new ToolchainError('TOOLCHAIN_DOWNLOAD_FAILED', `download failed for ${entry.name}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_ARTIFACT_BYTES) throw new ToolchainError('TOOLCHAIN_DOWNLOAD_FAILED', `${entry.name} exceeds the size bound`);
    const target = path.join(directory, entry.name);
    fs.rmSync(target, { force: true });
    fs.writeFileSync(target, bytes, { mode: entry.mode ?? 0o600, flag: 'wx' });
  }
}

const allPresent = (directory, entries) =>
  entries.every(entry => fs.lstatSync(path.join(directory, entry.name), { throwIfNoEntry: false })?.isFile());

/** The output is reusable only when its binary and provider archive equal the reviewed pins and the CLI config exists. */
function reusableOutput(outputDirectory, manifest) {
  if (!fs.existsSync(outputDirectory) || fs.readdirSync(outputDirectory).length === 0) return false;
  const tofuBinary = path.join(outputDirectory, 'bin', manifest.opentofu.archive.binaryPath);
  const providerZip = path.join(
    outputDirectory,
    'providers',
    ...manifest.cloudflareProvider.address.split('/'),
    manifest.cloudflareProvider.zip.name,
  );
  try {
    return (
      sha256(fs.readFileSync(tofuBinary)) === manifest.opentofu.archive.binarySha256 &&
      sha256(fs.readFileSync(providerZip)) === manifest.cloudflareProvider.zip.sha256 &&
      fs.existsSync(path.join(outputDirectory, 'cli.tfrc'))
    );
  } catch {
    return false;
  }
}

/**
 * Prepares the verified toolchain: `{tofuBinary, cliConfigFile, mirrorDirectory, report}`.
 * Downloads are reused only when the files on disk pass the full verification again; otherwise they are fetched
 * afresh. Any FAILED or BLOCKED check throws ToolchainError (with the report) and leaves no output behind.
 */
export async function prepareToolchain({
  supplyDirectory,
  downloadDirectory,
  outputDirectory,
  run = (file, args, options) => runCommand(file, args, options),
  fetch: fetchImpl = globalThis.fetch,
  uid = process.getuid?.(),
} = {}) {
  assert.ok(path.isAbsolute(supplyDirectory ?? ''), 'supplyDirectory must be absolute');
  const manifest = JSON.parse(fs.readFileSync(path.join(supplyDirectory, 'manifest.json'), 'utf8'));
  assert.equal(manifest.platform, 'linux_amd64', 'The toolchain targets linux_amd64');
  ensureOwnerOnlyDirectory(downloadDirectory, uid);
  const outputExists = fs.existsSync(outputDirectory);
  const outputReusable = outputExists && reusableOutput(outputDirectory, manifest);
  if (outputExists && fs.readdirSync(outputDirectory).length > 0 && !outputReusable) {
    throw new ToolchainError('TOOLCHAIN_OUTPUT_CONFLICT', 'The toolchain output directory is not empty and is not a verified output');
  }
  const entries = downloadPlan(manifest);
  const options = { manifest, supplyDirectory, cosign: path.join(downloadDirectory, entries.at(-1).name), requireFull: true };

  // Reuse downloaded files only when the complete, required verification passes again (no re-download).
  let report = allPresent(downloadDirectory, entries) ? verify(downloadDirectory, options) : null;
  if (!report || report.failed) {
    await download(fetchImpl, downloadDirectory, entries);
    report = verify(downloadDirectory, options);
  }
  if (report.failed) throw new ToolchainError('TOOLCHAIN_FAILED', 'Toolchain verification failed or is incomplete', report);

  const outputs = {
    tofuBinary: path.join(outputDirectory, 'bin', manifest.opentofu.archive.binaryPath),
    cliConfigFile: path.join(outputDirectory, 'cli.tfrc'),
    mirrorDirectory: path.join(outputDirectory, 'providers'),
  };
  if (!outputReusable) {
    fs.mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });
    const mirrored = mirror(downloadDirectory, outputDirectory, options);
    if (mirrored.failed) throw new ToolchainError('TOOLCHAIN_FAILED', 'Toolchain mirroring failed', mirrored);
    report = mirrored;
  }

  const versionCheck = await run(outputs.tofuBinary, ['version'], {
    env: { PATH: SAFE_PATH, HOME: outputDirectory, TF_IN_AUTOMATION: '1' },
    cwd: outputDirectory,
  });
  const expected = `OpenTofu v${manifest.opentofu.version}`;
  if (versionCheck.code !== 0 || !versionCheck.stdout.split('\n')[0].trim().startsWith(expected)) {
    throw new ToolchainError('TOOLCHAIN_VERSION_MISMATCH', `The prepared tofu does not report ${expected}`, report);
  }
  return { ...outputs, report };
}
