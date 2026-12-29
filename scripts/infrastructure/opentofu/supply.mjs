#!/usr/bin/env node
// Supply chain for the pinned OpenTofu binary and Cloudflare Provider (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc).
// The reviewed pins live in deploy/opentofu/supply/manifest.json; nothing here chooses a version.
//
//   node supply.mjs fetch  --out <new empty dir>
//   node supply.mjs verify --dir <dir> [--require-full] [--offline] [--cosign <binary>] [--report <file>]
//   node supply.mjs mirror --dir <dir> --out <new empty dir> [verify options]
//
// Verification delegates to standard tools (sha256, gpg, cosign, `tofu providers lock`); no signature, certificate or
// archive format is parsed here. Every check ends VERIFIED, BLOCKED (its trust material or network is unavailable, so it is NOT a pass) or FAILED.
// `--require-full` turns any BLOCKED into a failure; Release builds use it. Without it a BLOCKED check is reported and
// the exit code stays 0 only when nothing FAILED, so a partial verification is never presented as complete.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const supplyDirectory = path.resolve(here, '../../../deploy/opentofu/supply');
export const loadManifest = () => JSON.parse(readFileSync(path.join(supplyDirectory, 'manifest.json'), 'utf8'));

export const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const hexPattern = /^[0-9a-f]{64}$/;

class Report {
  constructor() {
    this.checks = [];
  }
  add(id, status, evidence) {
    this.checks.push({ id, status, evidence });
  }
  get failed() {
    return this.checks.some(c => c.status === 'FAILED');
  }
  get blocked() {
    return this.checks.some(c => c.status === 'BLOCKED');
  }
}

const read = (dir, name) => readFileSync(path.join(dir, name));
const present = (dir, name) => existsSync(path.join(dir, name));

function sumsLine(sums, name) {
  const lines = sums
    .toString('utf8')
    .split('\n')
    .filter(l => l.endsWith(`  ${name}`));
  return lines.length === 1 ? lines[0].split('  ')[0] : null;
}

function pinned(report, id, dir, file, expected) {
  if (!hexPattern.test(expected ?? '')) {
    report.add(id, 'BLOCKED', `no reviewed pin for ${file}`);
    return null;
  }
  if (!present(dir, file)) {
    report.add(id, 'FAILED', `${file} is missing`);
    return null;
  }
  const data = read(dir, file);
  const ok = sha256(data) === expected;
  report.add(id, ok ? 'VERIFIED' : 'FAILED', `${file} sha256 ${ok ? 'matches' : 'differs from'} the reviewed pin`);
  return ok ? data : null;
}

function gpgVerify(report, id, dir, spec, base) {
  const keyPath = path.join(base, spec.gpg.key.path);
  if (!existsSync(keyPath) || !hexPattern.test(spec.gpg.key.sha256 ?? '')) {
    report.add(
      id,
      'BLOCKED',
      `the reviewed signing key ${spec.gpg.key.path} is not committed; fingerprint ${spec.gpg.fingerprint} has no independent trust root`,
    );
    return;
  }
  if (sha256(readFileSync(keyPath)) !== spec.gpg.key.sha256) {
    report.add(id, 'FAILED', 'signing key differs from the reviewed pin');
    return;
  }
  const home = mkdtempSync(path.join(tmpdir(), 'codexia-gpg-'));
  try {
    chmodSync(home, 0o700);
    const env = { PATH: process.env.PATH, GNUPGHOME: home, LC_ALL: 'C' };
    const imported = spawnSync('gpg', ['--batch', '--import', keyPath], { env, encoding: 'utf8' });
    const fingerprints = spawnSync('gpg', ['--batch', '--with-colons', '--fingerprint'], { env, encoding: 'utf8' })
      .stdout.split('\n')
      .filter(l => l.startsWith('fpr:'))
      .map(l => l.split(':')[9]);
    if (imported.status !== 0 || !fingerprints.includes(spec.gpg.fingerprint)) {
      report.add(id, 'FAILED', 'the committed key does not carry the reviewed fingerprint');
      return;
    }
    const verified = spawnSync(
      'gpg',
      ['--batch', '--status-fd', '1', '--verify', path.join(dir, spec.gpg.signature.name), path.join(dir, spec.sums.name)],
      { env, encoding: 'utf8' },
    );
    const valid = verified.stdout.split('\n').find(l => l.startsWith('[GNUPG:] VALIDSIG '));
    const signer = valid?.split(' ')[2];
    const primary = valid?.split(' ')[11];
    const ok = verified.status === 0 && (signer === spec.gpg.fingerprint || primary === spec.gpg.fingerprint);
    report.add(
      id,
      ok ? 'VERIFIED' : 'FAILED',
      ok ? `detached signature valid for fingerprint ${spec.gpg.fingerprint}` : 'detached signature invalid or signed by a different key',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function cosignOnline(report, dir, manifest, { cosign, offline }) {
  const id = 'opentofu.sums.sigstore-rekor-tuf';
  const spec = manifest.opentofu.cosign;
  if (offline) {
    report.add(id, 'BLOCKED', 'offline: cosign needs the Sigstore TUF mirror and Rekor');
    return;
  }
  if (!cosign) {
    report.add(id, 'BLOCKED', 'no cosign binary was provided');
    return;
  }
  const tool = readFileSync(cosign);
  if (sha256(tool) !== manifest.cosignTool.sha256) {
    report.add(id, 'FAILED', 'cosign differs from the reviewed pin');
    return;
  }
  const home = mkdtempSync(path.join(tmpdir(), 'codexia-cosign-'));
  try {
    const result = spawnSync(
      cosign,
      [
        'verify-blob',
        '--certificate-identity',
        spec.identity,
        '--certificate-oidc-issuer',
        spec.issuer,
        '--signature',
        path.join(dir, spec.signature.name),
        '--certificate',
        path.join(dir, spec.certificate.name),
        path.join(dir, manifest.opentofu.sums.name),
      ],
      { env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8', timeout: 120_000 },
    );
    report.add(
      id,
      result.status === 0 ? 'VERIFIED' : 'FAILED',
      result.status === 0
        ? 'cosign verified the Fulcio certificate, Rekor inclusion and signature against the TUF root'
        : 'cosign rejected the signature or could not reach its trust services',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export function verify(dir, options = {}) {
  const manifest = options.manifest ?? loadManifest();
  const base = options.supplyDirectory ?? supplyDirectory;
  const report = new Report();
  const tofu = manifest.opentofu;
  const provider = manifest.cloudflareProvider;
  const tofuSums = pinned(report, 'opentofu.sums.pin', dir, tofu.sums.name, tofu.sums.sha256);
  const archive = pinned(report, 'opentofu.archive.pin', dir, tofu.archive.name, tofu.archive.sha256);
  if (tofuSums && archive) {
    const listed = sumsLine(tofuSums, tofu.archive.name);
    report.add(
      'opentofu.archive.sums',
      listed === tofu.archive.sha256 ? 'VERIFIED' : 'FAILED',
      'archive digest equals the signed SHA256SUMS entry',
    );
  }
  pinned(report, 'opentofu.gpg-signature.pin', dir, tofu.gpg.signature.name, tofu.gpg.signature.sha256);
  pinned(report, 'opentofu.sigstore-signature.pin', dir, tofu.cosign.signature.name, tofu.cosign.signature.sha256);
  pinned(report, 'opentofu.sigstore-certificate.pin', dir, tofu.cosign.certificate.name, tofu.cosign.certificate.sha256);
  if (tofuSums) {
    gpgVerify(report, 'opentofu.sums.gpg', dir, tofu, base);
    cosignOnline(report, dir, manifest, options);
  }
  const providerSums = pinned(report, 'cloudflare-provider.sums.pin', dir, provider.sums.name, provider.sums.sha256);
  const zip = pinned(report, 'cloudflare-provider.zip.pin', dir, provider.zip.name, provider.zip.sha256);
  pinned(report, 'cloudflare-provider.gpg-signature.pin', dir, provider.gpg.signature.name, provider.gpg.signature.sha256);
  if (providerSums && zip) {
    report.add(
      'cloudflare-provider.zip.sums',
      sumsLine(providerSums, provider.zip.name) === provider.zip.sha256 ? 'VERIFIED' : 'FAILED',
      'zip digest equals the SHA256SUMS entry',
    );
  }
  if (providerSums) gpgVerify(report, 'cloudflare-provider.sums.gpg', dir, provider, base);
  return options.deferPolicy ? report : enforce(report, options);
}

function enforce(report, options) {
  if (options.requireFull && report.blocked)
    report.add('policy.require-full', 'FAILED', 'a check is BLOCKED; a full verification is required');
  return report;
}

// The committed lock must equal what OpenTofu itself computes for the mirrored package.
function lockCheck(report, manifest, tofuBinary, mirrorDirectory, base) {
  const provider = manifest.cloudflareProvider;
  const work = mkdtempSync(path.join(tmpdir(), 'codexia-lock-'));
  try {
    writeFileSync(
      path.join(work, 'main.tf'),
      `terraform {\n  required_providers {\n    p = {\n      source  = "${provider.address.split('/').slice(1).join('/')}"\n      version = "${provider.version}"\n    }\n  }\n}\n`,
    );
    const generated = spawnSync(tofuBinary, ['providers', 'lock', `-fs-mirror=${mirrorDirectory}`, `-platform=${manifest.platform}`], {
      cwd: work,
      env: { PATH: process.env.PATH, HOME: work, TF_IN_AUTOMATION: '1' },
      encoding: 'utf8',
    });
    const hashes = text =>
      [...text.matchAll(/"(h1:[A-Za-z0-9+/=]+)"/g)]
        .map(m => m[1])
        .sort()
        .join();
    const committed = readFileSync(path.resolve(base, provider.lockFile), 'utf8');
    const ok =
      generated.status === 0 &&
      hashes(readFileSync(path.join(work, '.terraform.lock.hcl'), 'utf8')) === hashes(committed) &&
      committed.includes(`version     = "${provider.version}"`);
    report.add(
      'cloudflare-provider.lock.h1',
      ok ? 'VERIFIED' : 'FAILED',
      'the committed .terraform.lock.hcl equals the hash OpenTofu computes for the mirrored package',
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function mirror(dir, out, options = {}) {
  const manifest = options.manifest ?? loadManifest();
  const report = verify(dir, { ...options, deferPolicy: true });
  if (report.failed) return report;
  if (existsSync(out) && readdirSync(out).length) throw new Error('mirror output directory must be new or empty');
  mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(path.join(path.dirname(out), `.${path.basename(out)}-`));
  let published = false;
  try {
    const tofu = manifest.opentofu;
    const provider = manifest.cloudflareProvider;
    mkdirSync(path.join(staging, 'bin'), { recursive: true });
    const extract = spawnSync(
      'tar',
      ['-xzf', path.join(dir, tofu.archive.name), '-C', path.join(staging, 'bin'), tofu.archive.binaryPath],
      {
        encoding: 'utf8',
      },
    );
    const binary = path.join(staging, 'bin', tofu.archive.binaryPath);
    if (extract.status !== 0 || sha256(readFileSync(binary)) !== tofu.archive.binarySha256) {
      report.add('opentofu.binary.pin', 'FAILED', 'extracted binary differs from the reviewed pin');
      return report;
    }
    chmodSync(binary, 0o755);
    report.add('opentofu.binary.pin', 'VERIFIED', 'extracted tofu binary equals the reviewed pin');
    const providerDirectory = path.join(staging, 'providers', ...provider.address.split('/'));
    mkdirSync(providerDirectory, { recursive: true });
    copyFileSync(path.join(dir, provider.zip.name), path.join(providerDirectory, provider.zip.name));
    writeFileSync(
      path.join(staging, 'cli.tfrc'),
      `provider_installation {\n  filesystem_mirror {\n    path    = "${path.join(out, 'providers')}"\n    include = ["${provider.address}"]\n  }\n  direct {\n    exclude = ["${provider.address}"]\n  }\n}\n`,
    );
    lockCheck(report, manifest, binary, path.join(staging, 'providers'), options.supplyDirectory ?? supplyDirectory);
    enforce(report, options);
    if (!report.failed) {
      renameSync(staging, out);
      published = true;
    }
    return report;
  } finally {
    if (!published) rmSync(staging, { recursive: true, force: true });
  }
}

async function fetchRelease(out) {
  const manifest = loadManifest();
  if (existsSync(out) && readdirSync(out).length) throw new Error('fetch output directory must be new or empty');
  mkdirSync(out, { recursive: true });
  const wanted = [
    [
      manifest.opentofu.baseUrl,
      [
        manifest.opentofu.archive.name,
        manifest.opentofu.sums.name,
        manifest.opentofu.gpg.signature.name,
        manifest.opentofu.cosign.signature.name,
        manifest.opentofu.cosign.certificate.name,
      ],
    ],
    [
      manifest.cloudflareProvider.baseUrl,
      [manifest.cloudflareProvider.zip.name, manifest.cloudflareProvider.sums.name, manifest.cloudflareProvider.gpg.signature.name],
    ],
  ];
  for (const [base, names] of wanted) {
    for (const name of names) {
      const response = await fetch(`${base}/${name}`, { redirect: 'follow' });
      if (!response.ok) throw new Error(`download failed for ${name}: HTTP ${response.status}`);
      writeFileSync(path.join(out, name), Buffer.from(await response.arrayBuffer()));
    }
  }
}

function parseArguments(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--require-full') options.requireFull = true;
    else if (key === '--offline') options.offline = true;
    else if (['--dir', '--out', '--cosign', '--report'].includes(key) && argv[i + 1]) {
      options[key.slice(2)] = argv[i + 1];
      i += 1;
    } else throw new Error(`unknown argument ${key}`);
  }
  return options;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const options = parseArguments(rest);
  let report;
  if (command === 'fetch' && options.out) {
    await fetchRelease(path.resolve(options.out));
    return 0;
  }
  if (command === 'verify' && options.dir) report = verify(path.resolve(options.dir), options);
  else if (command === 'mirror' && options.dir && options.out)
    report = mirror(path.resolve(options.dir), path.resolve(options.out), options);
  else {
    process.stderr.write(
      'usage: supply.mjs fetch --out DIR | verify --dir DIR | mirror --dir DIR --out DIR [--require-full] [--offline] [--cosign BIN] [--report FILE]\n',
    );
    return 2;
  }
  const text = `${JSON.stringify(report.checks, null, 2)}\n`;
  if (options.report) writeFileSync(options.report, text);
  process.stdout.write(text);
  return report.failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    code => {
      process.exitCode = code;
    },
    error => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    },
  );
}
