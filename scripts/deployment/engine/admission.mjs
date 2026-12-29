import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { assertBackendImageDigest } from '../../github/repository.mjs';
import { validateBackendIdentity } from '../../release/backend/update-identity.mjs';
import { selectReleaseSource } from '../../release/components/source-selection.mjs';
import { assertFrontendIdentity } from '../../release/frontend/verify-compatibility.mjs';
import { assertPushDeploymentAdmission, validatePushDeploymentCertificate } from '../admission/validate.mjs';
import { isApiEpochStep } from '../policy/decisions.mjs';
import { deploymentTarget } from './target.mjs';

const sha1 = /^[a-f0-9]{40}$/u;
const sha256 = /^[a-f0-9]{64}$/u;

/**
 * Frontend archive integrity and identity against the certified publication.
 * `archive` are the bytes about to be published; the digest is the certified one.
 */
export function assertCertifiedFrontend({
  archive,
  certifiedArchiveSha256,
  identity,
  certifiedSourceSha,
  backendIdentity,
  deployedUiEpoch,
  producer,
  apiEpochUpgradeApproved = false,
}) {
  assert.ok(archive instanceof Uint8Array && archive.length > 0, 'Frontend archive is missing');
  assert.ok(sha256.test(certifiedArchiveSha256 ?? ''), 'Certified frontend archive digest is missing');
  assert.equal(
    createHash('sha256').update(archive).digest('hex'),
    certifiedArchiveSha256,
    'Frontend archive differs from the certified digest',
  );
  assertFrontendIdentity(identity);
  assert.equal(identity.profile, 'full', 'Only the certified Full frontend may be published');
  assert.ok(
    sha1.test(certifiedSourceSha ?? '') && identity.sourceSha === certifiedSourceSha,
    'Frontend identity is not bound to the certified source',
  );
  assert.ok(
    identity.apiEpoch === backendIdentity.apiEpoch &&
      (deployedUiEpoch === undefined ||
        identity.apiEpoch === deployedUiEpoch ||
        (apiEpochUpgradeApproved === true && isApiEpochStep(deployedUiEpoch, identity.apiEpoch))),
    'Frontend and Backend API epochs differ',
  );
  // The producer receipt (run, attempt, artifact) travels with the signed Release; it must describe exactly this archive.
  if (producer !== undefined) {
    assert.ok(
      [producer.runId, producer.producerAttempt, producer.artifactId].every(value => Number.isSafeInteger(value) && value > 0),
      'The Frontend producer receipt is invalid',
    );
    assert.equal(producer.artifactDigest, certifiedArchiveSha256, 'The Frontend producer receipt does not describe the admitted archive');
  }
  // The verified bytes travel with the admission: publication uses this snapshot, never a later re-read.
  return Object.freeze({
    archiveSha256: certifiedArchiveSha256,
    identity,
    archive: Uint8Array.from(archive),
    ...(producer === undefined ? {} : { producer: Object.freeze({ ...producer }) }),
  });
}

/**
 * Exact-source binding derived from the release source gate: each certified component source must be in the
 * first-parent history of the protected main and its own component inputs must be unchanged up to that main.
 * Different Backend and Frontend sources are therefore admitted only when each is still the current source of its
 * own component (the existing individual-update compatibility), never for an unrelated pair.
 */
export function assertCertifiedSources({ backendSourceSha, frontendSourceSha, main, git }) {
  assert.equal(typeof git, 'function', 'Source history is unavailable');
  assert.ok(sha1.test(main ?? ''), 'Protected main is missing');
  assert.ok(
    selectReleaseSource('backend', backendSourceSha, main, git, null).affected,
    'The certified Backend source has been superseded by newer Backend inputs',
  );
  assert.ok(
    selectReleaseSource('frontend', frontendSourceSha, main, git, null).affected,
    'The certified Frontend source has been superseded by newer Frontend inputs',
  );
}

/**
 * The Bootstrap Release is verified by an injected verifier (the adapter owns the
 * signature mechanism); the engine only accepts claims that match the certified
 * source. Absent verifier or any mismatch stops fail-closed.
 */
export async function assertBootstrapRelease({ release, target, certifiedSourceSha, verifyRelease }) {
  assert.equal(typeof verifyRelease, 'function', 'Bootstrap Release verification is unavailable');
  assert.ok(release && sha256.test(release.archiveSha256 ?? ''), 'Bootstrap Release subject digest is missing');
  const claims = await verifyRelease({ archiveSha256: release.archiveSha256 });
  const bound = deploymentTarget(target);
  assert.ok(
    claims &&
      claims.archiveSha256 === release.archiveSha256 &&
      claims.sourceSha === certifiedSourceSha &&
      claims.repositoryId === bound.repositoryId &&
      claims.ownerId === bound.ownerId,
    'Bootstrap Release is not signed for the certified source and repository',
  );
  return Object.freeze({ archiveSha256: claims.archiveSha256, sourceSha: claims.sourceSha });
}

/**
 * Exact-source admission of one deployment. Pure of the execution origin: every
 * input is explicit and no network, GitHub or environment access happens here.
 */
export const ADMISSION_MODES = Object.freeze(['update', 'bootstrap', 'activation', 'adoption', 'recovery']);

/**
 * `update` replaces a running Backend and needs the observed installed identity and the deployed UI epoch.
 * `bootstrap` (host/base/setup preparation), `activation`, `adoption` and `recovery` have no running Backend by
 * definition: the absence is honest (`installed` must be absent) and the mode-specific Preflight admission proves it
 * from the live observation. Only the certificate, the Frontend and the sources are admitted here.
 */
export async function admitCertifiedDeployment({
  mode = 'update',
  target,
  certificate,
  installed,
  expectedMainSha,
  deployedUiEpoch,
  schemaChangeApproved = false,
  apiEpochUpgradeApproved = false,
  frontendOnly = false,
  frontend,
  main,
  git,
  bootstrapRelease,
  verifyRelease,
}) {
  assert.ok(ADMISSION_MODES.includes(mode), 'Unknown admission mode');
  const context = deploymentTarget(target);
  let backend;
  if (mode === 'update') {
    assert.ok(installed, 'An update needs the observed installed Backend identity');
    if (frontendOnly) {
      // The unselected candidate Backend must be certified, not admitted to change the live DB.
      backend = validatePushDeploymentCertificate(certificate, expectedMainSha, context);
      const current = validateBackendIdentity(installed.identity);
      assertBackendImageDigest(installed.image, context.repository);
      assert.ok(
        current.profile === 'full' && current.apiEpoch === backend.identity.apiEpoch && !apiEpochUpgradeApproved,
        'Independent Frontend publication requires the same API epoch as the running Backend',
      );
    } else
      backend = assertPushDeploymentAdmission(certificate, installed, {
        expectedMainSha,
        deployedUiEpoch,
        context,
        schemaChangeApproved,
        apiEpochUpgradeApproved,
      });
  } else {
    assert.ok(installed === undefined || installed === null, 'A first, adopted or restored Backend has no installed Backend to compare');
    assert.ok(
      mode === 'bootstrap' ? deployedUiEpoch === undefined : Number.isSafeInteger(deployedUiEpoch) && deployedUiEpoch > 0,
      'The deployed UI epoch is required only for activation, adoption and recovery',
    );
    backend = validatePushDeploymentCertificate(certificate, expectedMainSha, context);
  }
  const certifiedFrontend = assertCertifiedFrontend({
    ...frontend,
    backendIdentity: backend.identity,
    deployedUiEpoch,
    apiEpochUpgradeApproved: mode === 'update' && apiEpochUpgradeApproved,
  });
  // 署名済みReleaseは、信頼済みCIが同じ判定（assertCertifiedSources）を済ませた証拠に拘束される。VM上のGit履歴は使わない。
  if (bootstrapRelease === undefined)
    assertCertifiedSources({
      backendSourceSha: backend.verifiedMainSha,
      frontendSourceSha: certifiedFrontend.identity.sourceSha,
      main,
      git,
    });
  assert.ok(mode !== 'bootstrap' || bootstrapRelease !== undefined, 'The bootstrap route requires a signed Bootstrap Release');
  const release =
    bootstrapRelease === undefined
      ? null
      : await assertBootstrapRelease({
          release: bootstrapRelease,
          target: context,
          // The Release is signed at the main it releases; that may be later than the component sources it certifies.
          certifiedSourceSha: bootstrapRelease.sourceSha ?? backend.identity.sourceSha,
          verifyRelease,
        });
  return Object.freeze({
    mode,
    target: context,
    backend,
    certificate,
    frontend: certifiedFrontend,
    deployedUiEpoch,
    bootstrapRelease: release,
  });
}
