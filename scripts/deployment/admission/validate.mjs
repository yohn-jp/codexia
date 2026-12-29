import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertBackendImageDigest } from '../../github/repository.mjs';
import { validateBackendIdentity } from '../../release/backend/update-identity.mjs';
import { deploymentTarget, targetFromEnvironment } from '../engine/target.mjs';
import { assertDeploymentCompatibility } from '../policy/decisions.mjs';

const sha = /^[a-f0-9]{40}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const positive = value => Number.isSafeInteger(value) && value > 0;
const exactKeys = (value, expected) =>
  value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...expected].sort().join(',');

/** Validate a deploy certificate and its complete authenticated release receipt. */
export function validatePushDeploymentCertificate(certificate, expectedMainSha, target) {
  const context = deploymentTarget(target);
  if (
    !exactKeys(certificate, ['format', 'verifiedMainSha', 'verifiedMainTree', 'verifyRun', 'producer', 'image', 'identity']) ||
    certificate.format !== 'codexia-backend-deployment-certificate/v1'
  ) {
    throw new Error('Invalid push deployment certificate');
  }
  if (!sha.test(expectedMainSha ?? '') || certificate.verifiedMainSha !== expectedMainSha) {
    throw new Error('Certificate main revision differs from the expected main revision');
  }
  if (!sha.test(certificate.verifiedMainTree ?? '')) {
    throw new Error('Invalid certified source tree or immutable image');
  }

  assertBackendImageDigest(certificate.image, context.repository);
  const run = certificate.verifyRun;
  if (
    !exactKeys(run, ['event', 'branch', 'conclusion', 'repository', 'repositoryId', 'ownerId', 'headSha', 'id', 'attempt']) ||
    run.event !== 'push' ||
    run.branch !== 'main' ||
    run.conclusion !== 'success' ||
    run.repository !== context.repository ||
    run.repositoryId !== context.repositoryId ||
    run.ownerId !== context.ownerId ||
    run.headSha !== expectedMainSha ||
    !positive(run.id) ||
    !positive(run.attempt)
  ) {
    throw new Error('Certificate is not bound to successful exact-main verification');
  }

  const producer = certificate.producer;
  if (
    !exactKeys(producer, ['event', 'sourceSha', 'sourceTree', 'runId', 'attempt', 'artifactId', 'artifactDigest', 'receipt']) ||
    !['push', 'workflow_run', 'pull_request'].includes(producer.event) ||
    !sha.test(producer.sourceSha ?? '') ||
    producer.sourceTree !== certificate.verifiedMainTree ||
    !positive(producer.runId) ||
    !positive(producer.attempt) ||
    !positive(producer.artifactId) ||
    !digest.test(producer.artifactDigest ?? '')
  ) {
    throw new Error('Producer artifact is not bound to the certified main source tree');
  }
  const receipt = producer.receipt;
  const promotion = receipt?.format === 'codexia-backend-promotion/v1';
  const expectedFormat = promotion ? 'codexia-backend-promotion/v1' : 'codexia-backend-build/v1';
  if (
    receipt?.format !== expectedFormat ||
    receipt.event !== producer.event ||
    receipt.sourceSha !== producer.sourceSha ||
    receipt.sourceTree !== producer.sourceTree ||
    receipt.workflowRunId !== producer.runId ||
    receipt.repository !== context.repository ||
    receipt.repositoryId !== context.repositoryId ||
    receipt.ownerId !== context.ownerId ||
    receipt.version !== certificate.identity?.version
  ) {
    throw new Error('Producer receipt does not match the certificate identity');
  }
  if (promotion && (receipt.mainSha !== expectedMainSha || !positive(receipt.workflowId) || !positive(receipt.prNumber))) {
    throw new Error('Producer promotion receipt is not bound to certified main');
  }
  const artifact = receipt.artifacts?.[certificate.identity?.profile];
  if (
    !artifact ||
    artifact.id !== producer.artifactId ||
    artifact.digest !== producer.artifactDigest ||
    artifact.producerAttempt !== producer.attempt ||
    !/^[a-f0-9]{64}$/u.test(artifact.archiveSha256 ?? '')
  ) {
    throw new Error('Producer artifact does not match the complete release receipt');
  }
  const candidate = validateBackendIdentity(certificate.identity);
  if (candidate.sourceSha !== producer.sourceSha) throw new Error('Certified image identity source differs from producer source');
  if (promotion) {
    const receiptIdentity = validateBackendIdentity(artifact.identity);
    if (JSON.stringify(receiptIdentity) !== JSON.stringify(candidate)) {
      throw new Error('Producer promotion receipt identity differs from certified image');
    }
  }
  return Object.freeze({
    format: certificate.format,
    verifiedMainSha: certificate.verifiedMainSha,
    verifiedMainTree: certificate.verifiedMainTree,
    verifyRun: Object.freeze({ ...run }),
    producer: Object.freeze({ ...producer }),
    image: certificate.image,
    identity: Object.freeze({ ...candidate }),
  });
}

/**
 * Admit a push-deployment candidate against the independently observed current
 * API identity. The certificate must come from an authenticated, protected
 * release workflow; this function validates its bindings but does not verify
 * GitHub's artifact provenance, OCI signatures, SSH authorization, or runtime
 * health. Success is compatibility admission, not permission to activate.
 */
export function assertPushDeploymentAdmission(
  certificate,
  installedValue,
  { expectedMainSha, deployedUiEpoch, context, schemaChangeApproved = false, apiEpochUpgradeApproved = false },
) {
  const admitted = validatePushDeploymentCertificate(certificate, expectedMainSha, context);
  const { producer, identity: candidate, image: candidateImage, verifiedMainSha, verifyRun } = admitted;
  if (!exactKeys(installedValue, ['image', 'identity'])) {
    throw new Error('Invalid observed installed image identity');
  }
  assertBackendImageDigest(installedValue.image, context.repository);
  const installed = validateBackendIdentity(installedValue.identity);
  const unchanged = assertDeploymentCompatibility({
    candidate,
    installed,
    candidateImage,
    installedImage: installedValue.image,
    deployedUiEpoch,
    schemaChangeApproved,
    apiEpochUpgradeApproved,
  });
  return Object.freeze({
    image: candidateImage,
    identity: Object.freeze({ ...candidate }),
    unchanged,
    verifiedMainSha,
    verifyRunId: verifyRun.id,
    verifyAttempt: verifyRun.attempt,
    producerRunId: producer.runId,
    producerAttempt: producer.attempt,
    artifactId: producer.artifactId,
    artifactDigest: producer.artifactDigest,
  });
}

function runCli() {
  const [mode, certificatePath, installedBase64, expectedMainSha, uiEpochValue, ...approvals] = process.argv.slice(2);
  if (
    mode !== '--admit' ||
    !certificatePath ||
    !installedBase64 ||
    !expectedMainSha ||
    !uiEpochValue ||
    !path.isAbsolute(certificatePath) ||
    !/^[1-9][0-9]*$/u.test(uiEpochValue) ||
    approvals.some(value => !['database-schema-change', 'api-epoch-upgrade'].includes(value))
  ) {
    throw new Error('Usage: validate.mjs --admit /absolute/certificate.json <installed-json-base64> <main-sha> <ui-epoch> [approval...]');
  }
  const certificate = JSON.parse(readFileSync(certificatePath, 'utf8'));
  const installed = JSON.parse(Buffer.from(installedBase64, 'base64').toString('utf8'));
  const admitted = assertPushDeploymentAdmission(certificate, installed, {
    expectedMainSha,
    deployedUiEpoch: Number(uiEpochValue),
    context: targetFromEnvironment(process.env),
    // The playbook passes only what the approved Deployment plan granted.
    schemaChangeApproved: approvals.includes('database-schema-change'),
    apiEpochUpgradeApproved: approvals.includes('api-epoch-upgrade'),
  });
  console.log(`Admitted certified image ${admitted.image} for verified main ${admitted.verifiedMainSha}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Push deployment admission failed');
    process.exitCode = 1;
  }
}
