#!/usr/bin/env node
// Producer side of the signed Bootstrap Release: assembles the manifest the local Bootstrap (`release.mjs`) verifies.
// The signature itself is made by the workflow (`actions/attest` over bootstrap-release.json); this script only builds
// bytes and refuses anything the consumer's strict parser would refuse, so producer and consumer cannot drift.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readArtifactFiles } from '../../ci/evidence/artifact-zip.mjs';
import { assertCertifiedFrontend, assertCertifiedSources } from '../../deployment/engine/admission.mjs';
import {
  BOOTSTRAP_RELEASE_FORMAT,
  BOOTSTRAP_RELEASE_MANIFEST,
  FRONTEND_IDENTITY_PATH,
  parseBootstrapManifest,
} from '../../deployment/local/release.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const CERTIFICATE_FILE = 'backend-certificate.json';
export const FRONTEND_FILE = 'frontend.zip';

/**
 * `mainSha` is the protected main the signing workflow runs on and the Release describes. The Backend and the Frontend are
 * certified at their own component sources, which may be earlier first-parent commits of that main (docs/CI-only commits do
 * not produce a new component certification). The consumer's own admission rule (`assertCertifiedSources`) is applied here,
 * so a pair the consumer would refuse is never signed.
 * @param {{certificateFile:string, archiveFile:string, outputDirectory:string, repository:string, repositoryId:number, ownerId:number,
 *   mainSha:string, expectedFrontendSource:string, git:(...args:string[])=>string, producer:{runId:number, attempt:number, artifactId:number}}} input
 */
export async function assembleBootstrapRelease({
  certificateFile,
  archiveFile,
  outputDirectory,
  repository,
  repositoryId,
  ownerId,
  mainSha,
  expectedFrontendSource,
  git,
  producer,
}) {
  const certificateBytes = fs.readFileSync(certificateFile);
  const archive = fs.readFileSync(archiveFile);
  const certificate = JSON.parse(certificateBytes.toString('utf8'));
  assert.equal(certificate.format, 'codexia-backend-deployment-certificate/v1', 'The Backend certificate format is unknown');
  assert.match(mainSha ?? '', /^[a-f0-9]{40}$/u, 'The release main is invalid');
  assert.match(certificate.verifiedMainSha ?? '', /^[a-f0-9]{40}$/u, 'The Backend certificate source is invalid');
  const files = await readArtifactFiles(archive, { onlyPath: FRONTEND_IDENTITY_PATH });
  const identityFile = files.get(FRONTEND_IDENTITY_PATH);
  assert.ok(identityFile, 'The Frontend archive carries no identity');
  const frontendIdentity = JSON.parse(identityFile.toString('utf8'));
  const archiveSha256 = sha256(archive);
  assertCertifiedFrontend({
    archive,
    certifiedArchiveSha256: archiveSha256,
    identity: frontendIdentity,
    certifiedSourceSha: expectedFrontendSource,
    backendIdentity: certificate.identity,
    producer: { runId: producer.runId, producerAttempt: producer.attempt, artifactId: producer.artifactId, artifactDigest: archiveSha256 },
  });
  assertCertifiedSources({
    backendSourceSha: certificate.verifiedMainSha,
    frontendSourceSha: frontendIdentity.sourceSha,
    main: mainSha,
    git,
  });
  const manifest = {
    format: BOOTSTRAP_RELEASE_FORMAT,
    repository,
    repositoryId,
    ownerId,
    sourceSha: mainSha,
    mainSha,
    backend: {
      certificate: { name: CERTIFICATE_FILE, sha256: sha256(certificateBytes) },
      image: certificate.image,
      sourceSha: certificate.verifiedMainSha,
    },
    frontend: {
      archive: { name: FRONTEND_FILE, sha256: archiveSha256 },
      sourceSha: frontendIdentity.sourceSha,
      // The workflow run/attempt/artifact that built exactly this archive; the digest is the archive's own.
      producer: { runId: producer.runId, attempt: producer.attempt, artifactId: producer.artifactId, artifactDigest: archiveSha256 },
    },
  };
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  parseBootstrapManifest(bytes); // the consumer's own strict parser must accept it
  fs.mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(outputDirectory, BOOTSTRAP_RELEASE_MANIFEST), bytes, { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(path.join(outputDirectory, CERTIFICATE_FILE), certificateBytes, { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(path.join(outputDirectory, FRONTEND_FILE), archive, { mode: 0o600, flag: 'wx' });
  return { manifestSha256: sha256(bytes), manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      certificate: { type: 'string' },
      archive: { type: 'string' },
      out: { type: 'string' },
      repository: { type: 'string' },
      'repository-id': { type: 'string' },
      'owner-id': { type: 'string' },
      'main-sha': { type: 'string' },
      'frontend-source': { type: 'string' },
      'producer-run-id': { type: 'string' },
      'producer-attempt': { type: 'string' },
      'producer-artifact-id': { type: 'string' },
    },
    strict: true,
  });
  const positive = (value, name) => {
    assert.match(String(value), /^[1-9][0-9]{0,15}$/u, `${name} is invalid`);
    return Number(value);
  };
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(git('rev-parse', 'HEAD').trim(), values['main-sha'], 'The release checkout is not the release main');
  const result = await assembleBootstrapRelease({
    certificateFile: values.certificate,
    archiveFile: values.archive,
    outputDirectory: values.out,
    repository: values.repository,
    repositoryId: positive(values['repository-id'], 'repository-id'),
    ownerId: positive(values['owner-id'], 'owner-id'),
    mainSha: values['main-sha'],
    expectedFrontendSource: values['frontend-source'],
    git,
    producer: {
      runId: positive(values['producer-run-id'], 'producer-run-id'),
      attempt: positive(values['producer-attempt'], 'producer-attempt'),
      artifactId: positive(values['producer-artifact-id'], 'producer-artifact-id'),
    },
  });
  process.stdout.write(`manifest-sha256=${result.manifestSha256}\n`);
}
