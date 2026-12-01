#!/usr/bin/env node
// Supply chain for the pinned OpenTofu binary and Cloudflare Provider (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc).
// The reviewed pins live in deploy/opentofu/supply/manifest.json; nothing here chooses a version.
//
//   node supply.mjs fetch  --out <new empty dir>
//   node supply.mjs verify --dir <dir> [--require-full] [--offline] [--cosign <binary>] [--report <file>]
//   node supply.mjs mirror --dir <dir> --out <new empty dir> [verify options]
//
// Every check ends VERIFIED, BLOCKED (its trust material or network is unavailable, so it is NOT a pass) or FAILED.
// `--require-full` turns any BLOCKED into a failure; Release builds use it. Without it a BLOCKED check is reported and
// the exit code stays 0 only when nothing FAILED, so a partial verification is never presented as complete.
import { spawnSync } from 'node:child_process';
import { createHash, createVerify, X509Certificate } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
export const supplyDirectory = path.resolve(here, '../../../deploy/opentofu/supply');
export const loadManifest = () => JSON.parse(readFileSync(path.join(supplyDirectory, 'manifest.json'), 'utf8'));

export const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const hexPattern = /^[0-9a-f]{64}$/;

// `h1:` directory hash of a zip package, exactly as OpenTofu computes it for a filesystem-mirror provider.
export function zipH1(zipBuffer) {
  const entries = readZip(zipBuffer);
  const summary = entries.sort((a, b) => (a.name < b.name ? -1 : 1)).map((e) => `${sha256(e.data)}  ${e.name}\n`).join('');
  return `h1:${createHash('sha256').update(summary).digest('base64')}`;
}

function readZip(buffer) {
  let end = buffer.length - 22;
  while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('not a zip archive');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('corrupt zip directory');
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(dataStart, dataStart + compressed);
    if (method !== 0 && method !== 8) throw new Error('unsupported zip method');
    if (name.includes('..') || name.startsWith('/')) throw new Error('unsafe zip entry');
    entries.push({ name, data: method === 0 ? raw : inflateRawSync(raw) });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

class Report {
  constructor() { this.checks = []; }
  add(id, status, evidence) { this.checks.push({ id, status, evidence }); }
  get failed() { return this.checks.some((c) => c.status === 'FAILED'); }
  get blocked() { return this.checks.some((c) => c.status === 'BLOCKED'); }
}

const read = (dir, name) => readFileSync(path.join(dir, name));
const present = (dir, name) => existsSync(path.join(dir, name));

function sumsLine(sums, name) {
  const lines = sums.toString('utf8').split('\n').filter((l) => l.endsWith(`  ${name}`));
  return lines.length === 1 ? lines[0].split('  ')[0] : null;
}

function pinned(report, id, dir, file, expected) {
  if (!hexPattern.test(expected ?? '')) { report.add(id, 'BLOCKED', `no reviewed pin for ${file}`); return null; }
  if (!present(dir, file)) { report.add(id, 'FAILED', `${file} is missing`); return null; }
  const data = read(dir, file);
  const ok = sha256(data) === expected;
  report.add(id, ok ? 'VERIFIED' : 'FAILED', `${file} sha256 ${ok ? 'matches' : 'differs from'} the reviewed pin`);
  return ok ? data : null;
}

function gpgVerify(report, id, dir, spec, base) {
  const keyPath = path.join(base, spec.gpg.key.path);
  if (!existsSync(keyPath) || !hexPattern.test(spec.gpg.key.sha256 ?? '')) {
    report.add(id, 'BLOCKED', `the reviewed signing key ${spec.gpg.key.path} is not committed; fingerprint ${spec.gpg.fingerprint} has no independent trust root`);
    return;
  }
  if (sha256(readFileSync(keyPath)) !== spec.gpg.key.sha256) { report.add(id, 'FAILED', 'signing key differs from the reviewed pin'); return; }
  const home = mkdtempSync(path.join(tmpdir(), 'codexia-gpg-'));
  try {
    chmodSync(home, 0o700);
    const env = { PATH: process.env.PATH, GNUPGHOME: home, LC_ALL: 'C' };
    const imported = spawnSync('gpg', ['--batch', '--import', keyPath], { env, encoding: 'utf8' });
    const fingerprints = spawnSync('gpg', ['--batch', '--with-colons', '--fingerprint'], { env, encoding: 'utf8' }).stdout
      .split('\n').filter((l) => l.startsWith('fpr:')).map((l) => l.split(':')[9]);
    if (imported.status !== 0 || !fingerprints.includes(spec.gpg.fingerprint)) { report.add(id, 'FAILED', 'the committed key does not carry the reviewed fingerprint'); return; }
    const verified = spawnSync('gpg', ['--batch', '--status-fd', '1', '--verify', path.join(dir, spec.gpg.signature.name), path.join(dir, spec.sums.name)], { env, encoding: 'utf8' });
    const valid = verified.stdout.split('\n').find((l) => l.startsWith('[GNUPG:] VALIDSIG '));
    const signer = valid?.split(' ')[2];
    const primary = valid?.split(' ')[11];
    const ok = verified.status === 0 && (signer === spec.gpg.fingerprint || primary === spec.gpg.fingerprint);
    report.add(id, ok ? 'VERIFIED' : 'FAILED', ok ? `detached signature valid for fingerprint ${spec.gpg.fingerprint}` : 'detached signature invalid or signed by a different key');
  } finally { rmSync(home, { recursive: true, force: true }); }
}

// Offline Sigstore check: Fulcio chain from the committed trusted root, certificate identity/issuer, and the signature over
// the SHA256SUMS bytes. It cannot prove Rekor inclusion or TUF-rooted freshness, hence it never reports a full pass.
const OIDC_ISSUER_OIDS = ['2b0601040183bf300108', '2b0601040183bf300101'];
function oidcIssuer(der) {
  for (const oid of OIDC_ISSUER_OIDS) {
    const at = der.indexOf(Buffer.from(`06${(oid.length / 2).toString(16).padStart(2, '0')}${oid}`, 'hex'));
    if (at < 0) continue;
    let p = at + 2 + oid.length / 2;
    if (der[p] === 0x01) p += 3; // optional critical BOOLEAN
    if (der[p] !== 0x04) continue;
    p += 2; // OCTET STRING header (short form)
    if (der[p] === 0x0c || der[p] === 0x16) return der.toString('utf8', p + 2, p + 2 + der[p + 1]);
    return der.toString('utf8', p, p + (der[p - 1]));
  }
  return null;
}

function cosignChain(report, dir, manifest, base) {
  const spec = manifest.opentofu.cosign;
  const rootPath = path.join(base, spec.trustedRoot.path);
  if (!existsSync(rootPath) || sha256(readFileSync(rootPath)) !== spec.trustedRoot.sha256) { report.add('opentofu.sums.sigstore-chain', 'FAILED', 'committed Sigstore trusted root differs from the reviewed pin'); return; }
  try {
    const leaf = new X509Certificate(Buffer.from(read(dir, spec.certificate.name).toString('utf8').trim(), 'base64'));
    const signingTime = new Date(leaf.validFrom);
    const roots = JSON.parse(readFileSync(rootPath, 'utf8')).certificateAuthorities;
    const authority = roots.find((ca) => new Date(ca.validFor.start) <= signingTime && (!ca.validFor.end || signingTime <= new Date(ca.validFor.end)));
    if (!authority) throw new Error('no Fulcio authority covers the signing time');
    const chain = authority.certChain.certificates.map((c) => new X509Certificate(Buffer.from(c.rawBytes, 'base64')));
    let child = leaf;
    for (const issuer of chain) {
      if (!child.checkIssued(issuer) || !child.verify(issuer.publicKey)) throw new Error('certificate chain does not verify');
      if (signingTime < new Date(issuer.validFrom) || signingTime > new Date(issuer.validTo)) throw new Error('issuer not valid at signing time');
      child = issuer;
    }
    if (!child.verify(child.publicKey)) throw new Error('trust anchor is not self-signed');
    const identity = leaf.subjectAltName?.split(', ').find((s) => s.startsWith('URI:'))?.slice(4);
    const issuer = oidcIssuer(leaf.raw);
    if (identity !== spec.identity || issuer !== spec.issuer) throw new Error('certificate identity or OIDC issuer differs from the reviewed values');
    const verifier = createVerify('sha256').update(read(dir, manifest.opentofu.sums.name));
    if (!verifier.verify(leaf.publicKey, Buffer.from(read(dir, spec.signature.name).toString('utf8').trim(), 'base64'))) throw new Error('signature does not verify');
    report.add('opentofu.sums.sigstore-chain', 'VERIFIED', 'Fulcio chain, release workflow identity, OIDC issuer and signature verified offline; Rekor inclusion and TUF freshness are NOT proven by this check');
  } catch (error) {
    report.add('opentofu.sums.sigstore-chain', 'FAILED', error.message);
  }
}

function cosignOnline(report, dir, manifest, { cosign, offline }) {
  const id = 'opentofu.sums.sigstore-rekor-tuf';
  const spec = manifest.opentofu.cosign;
  if (offline) { report.add(id, 'BLOCKED', 'offline: cosign needs the Sigstore TUF mirror and Rekor'); return; }
  if (!cosign) { report.add(id, 'BLOCKED', 'no cosign binary was provided'); return; }
  const tool = readFileSync(cosign);
  if (sha256(tool) !== manifest.cosignTool.sha256) { report.add(id, 'FAILED', 'cosign differs from the reviewed pin'); return; }
  const home = mkdtempSync(path.join(tmpdir(), 'codexia-cosign-'));
  try {
    const result = spawnSync(cosign, ['verify-blob', '--certificate-identity', spec.identity, '--certificate-oidc-issuer', spec.issuer,
      '--signature', path.join(dir, spec.signature.name), '--certificate', path.join(dir, spec.certificate.name), path.join(dir, manifest.opentofu.sums.name)],
    { env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8', timeout: 120_000 });
    report.add(id, result.status === 0 ? 'VERIFIED' : 'FAILED', result.status === 0 ? 'cosign verified the Fulcio certificate, Rekor inclusion and signature against the TUF root' : 'cosign rejected the signature or could not reach its trust services');
  } finally { rmSync(home, { recursive: true, force: true }); }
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
    report.add('opentofu.archive.sums', listed === tofu.archive.sha256 ? 'VERIFIED' : 'FAILED', 'archive digest equals the signed SHA256SUMS entry');
  }
  pinned(report, 'opentofu.gpg-signature.pin', dir, tofu.gpg.signature.name, tofu.gpg.signature.sha256);
  pinned(report, 'opentofu.sigstore-signature.pin', dir, tofu.cosign.signature.name, tofu.cosign.signature.sha256);
  pinned(report, 'opentofu.sigstore-certificate.pin', dir, tofu.cosign.certificate.name, tofu.cosign.certificate.sha256);
  if (tofuSums) {
    gpgVerify(report, 'opentofu.sums.gpg', dir, tofu, base);
    cosignChain(report, dir, manifest, base);
    cosignOnline(report, dir, manifest, options);
  }
  const providerSums = pinned(report, 'cloudflare-provider.sums.pin', dir, provider.sums.name, provider.sums.sha256);
  const zip = pinned(report, 'cloudflare-provider.zip.pin', dir, provider.zip.name, provider.zip.sha256);
  pinned(report, 'cloudflare-provider.gpg-signature.pin', dir, provider.gpg.signature.name, provider.gpg.signature.sha256);
  if (providerSums && zip) {
    report.add('cloudflare-provider.zip.sums', sumsLine(providerSums, provider.zip.name) === provider.zip.sha256 ? 'VERIFIED' : 'FAILED', 'zip digest equals the SHA256SUMS entry');
  }
  if (providerSums) gpgVerify(report, 'cloudflare-provider.sums.gpg', dir, provider, base);
  if (zip) {
    const lock = readFileSync(path.resolve(base, provider.lockFile), 'utf8');
    const h1 = zipH1(zip);
    const declared = [...lock.matchAll(/"(h1:[A-Za-z0-9+/=]+)"/g)].map((m) => m[1]);
    report.add('cloudflare-provider.lock.h1', declared.includes(h1) && lock.includes(`version     = "${provider.version}"`) ? 'VERIFIED' : 'FAILED', 'provider package h1 hash equals the committed .terraform.lock.hcl entry');
  }
  if (options.requireFull && report.blocked) report.add('policy.require-full', 'FAILED', 'a check is BLOCKED; a full verification is required');
  return report;
}

export function mirror(dir, out, options = {}) {
  const manifest = options.manifest ?? loadManifest();
  const report = verify(dir, options);
  if (report.failed) return report;
  if (existsSync(out) && readdirSync(out).length) throw new Error('mirror output directory must be new or empty');
  const tofu = manifest.opentofu;
  const provider = manifest.cloudflareProvider;
  mkdirSync(path.join(out, 'bin'), { recursive: true });
  const extract = spawnSync('tar', ['-xzf', path.join(dir, tofu.archive.name), '-C', path.join(out, 'bin'), tofu.archive.binaryPath], { encoding: 'utf8' });
  const binary = path.join(out, 'bin', tofu.archive.binaryPath);
  if (extract.status !== 0 || sha256(readFileSync(binary)) !== tofu.archive.binarySha256) { report.add('opentofu.binary.pin', 'FAILED', 'extracted binary differs from the reviewed pin'); return report; }
  chmodSync(binary, 0o755);
  report.add('opentofu.binary.pin', 'VERIFIED', 'extracted tofu binary equals the reviewed pin');
  const providerDirectory = path.join(out, 'providers', ...provider.address.split('/'));
  mkdirSync(providerDirectory, { recursive: true });
  copyFileSync(path.join(dir, provider.zip.name), path.join(providerDirectory, provider.zip.name));
  writeFileSync(path.join(out, 'cli.tfrc'), `provider_installation {\n  filesystem_mirror {\n    path    = "${path.join(out, 'providers')}"\n    include = ["${provider.address}"]\n  }\n  direct {\n    exclude = ["${provider.address}"]\n  }\n}\n`);
  return report;
}

async function fetchRelease(out) {
  const manifest = loadManifest();
  if (existsSync(out) && readdirSync(out).length) throw new Error('fetch output directory must be new or empty');
  mkdirSync(out, { recursive: true });
  const wanted = [
    [manifest.opentofu.baseUrl, [manifest.opentofu.archive.name, manifest.opentofu.sums.name, manifest.opentofu.gpg.signature.name, manifest.opentofu.cosign.signature.name, manifest.opentofu.cosign.certificate.name]],
    [manifest.cloudflareProvider.baseUrl, [manifest.cloudflareProvider.zip.name, manifest.cloudflareProvider.sums.name, manifest.cloudflareProvider.gpg.signature.name]],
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
    else if (['--dir', '--out', '--cosign', '--report'].includes(key) && argv[i + 1]) { options[key.slice(2)] = argv[i + 1]; i += 1; }
    else throw new Error(`unknown argument ${key}`);
  }
  return options;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const options = parseArguments(rest);
  let report;
  if (command === 'fetch' && options.out) { await fetchRelease(path.resolve(options.out)); return 0; }
  if (command === 'verify' && options.dir) report = verify(path.resolve(options.dir), options);
  else if (command === 'mirror' && options.dir && options.out) report = mirror(path.resolve(options.dir), path.resolve(options.out), options);
  else { process.stderr.write('usage: supply.mjs fetch --out DIR | verify --dir DIR | mirror --dir DIR --out DIR [--require-full] [--offline] [--cosign BIN] [--report FILE]\n'); return 2; }
  const text = `${JSON.stringify(report.checks, null, 2)}\n`;
  if (options.report) writeFileSync(options.report, text);
  process.stdout.write(text);
  return report.failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
