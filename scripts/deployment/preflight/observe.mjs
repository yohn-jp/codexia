import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { validateBackendIdentity } from '../../release/backend/update-identity.mjs';
import { compareComponentVersions } from '../../release/components/version.mjs';
import { assertFrontendIdentity, assertFrontendReleaseAdmission } from '../../release/frontend/verify-compatibility.mjs';
import { isApiEpochStep } from '../policy/decisions.mjs';
import { digestEvidence } from './evidence-digest.mjs';
import { assertFreshObservationTime, createDeploymentPlan } from './plan.mjs';

const rawHash = /^[a-f0-9]{64}$/u;
const taggedHash = /^sha256:[a-f0-9]{64}$/u;

import { assertBackendImageDigest } from '../../github/repository.mjs';

const unknown = { M: 'unknown', H: 'unknown', D: 'unknown', A: 'unknown', B: 'unknown', F: 'unknown', T: 'unknown' };
const hash = value => (value == null ? null : digestEvidence(value));
const fields = ['format', 'sourceSha', 'version', 'profile', 'apiEpoch', 'deploymentConfigIdentity', 'deploymentConfigMode'];

/** The retained record of an interrupted change that keeps publication closed and the writer stopped, or null. */
export const heldChange = transaction => {
  if (transaction?.schemaChange) return transaction.schemaChange;
  if (!transaction?.apiEpochUpgrade?.frontendPending) return null;
  // `from`/`to` of an epoch step are epochs, not the schema bounds a held SQL change carries under those names.
  const { from: _from, to: _to, frontendPending: _pending, ...retained } = transaction.apiEpochUpgrade;
  return retained;
};

/**
 * An API epoch step to this candidate epoch that lifecycle recovery must finish before the ordinary run can plan:
 * stopped before it was held (restore the prior release or hold the step), or committed with its journal left behind
 * (verify the live release and clear it). Recovery reads the same journal under the host lock.
 */
export const interruptedEpochStep = (host, apiEpoch) => {
  const transaction = host?.transaction;
  if (transaction?.apiEpochUpgrade?.to !== apiEpoch) return false;
  return transaction.phase === 'committed' || (transaction.phase === 'pending' && host.backend?.state !== 'held');
};

// A public Backend identity is legitimate only where the host observation says an API writer exists: a running
// writer, or a residual API slot whose database is verified absent. Every entry that reads the edge uses this one rule.
export const backendExpectedByHost = host =>
  host?.backend?.state === 'running' || (host?.backend?.databaseAbsent === true && host.topology?.containers?.['codexia-api'] === true);

function frontendIdentity(value) {
  assertFrontendIdentity(value);
  assert.equal(value.profile, 'full');
  return Object.fromEntries(fields.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
}

function candidateIdentity(backend, frontend, authSchemas, context) {
  const identity = validateBackendIdentity(backend.identity);
  const ui = frontendIdentity(frontend.identity);
  assert.equal(identity.profile, 'full');
  assertBackendImageDigest(backend.image, context.repository);
  assert.equal(identity.apiEpoch, ui.apiEpoch, 'Candidate artifacts do not form a compatible Full pair');
  if (
    context.configIdentity !== undefined &&
    (ui.deploymentConfigIdentity !== context.configIdentity || !['repository', 'candidate'].includes(ui.deploymentConfigMode))
  ) {
    throw new Error('Candidate frontend is not certified for the protected repository configuration');
  }
  assert.ok(
    Array.isArray(authSchemas) && authSchemas.length > 0 && authSchemas.every(value => taggedHash.test(value)),
    'Candidate auth schema contract is missing',
  );
  assert.ok(rawHash.test(frontend.artifactDigest ?? ''), 'Invalid candidate frontend archive digest');
  return { backend: identity, image: backend.image, frontend: ui, authSchemas: [...new Set(authSchemas)].sort() };
}

export function publicFrontendEvidence(value) {
  if (!value) return null;
  const { format, sourceSha, version, profile, apiEpoch, deploymentConfigIdentity, deploymentConfigMode } = assertFrontendIdentity(value);
  assert.equal(profile, 'full');
  // The exact archive digest or immutable Worker deployment binds these
  // public settings. Keep only release identity fields in the plan evidence.
  return {
    format,
    sourceSha,
    version,
    profile,
    apiEpoch,
    ...(deploymentConfigIdentity === undefined ? {} : { deploymentConfigIdentity, deploymentConfigMode }),
  };
}

// The served Frontend is the certified artifact only when both its public identity and the archive digest bound to the
// running Worker version match. The version number alone never decides.
export const frontendMatches = (edge, identity, artifactDigest) =>
  edge?.frontendArtifactDigest === artifactDigest &&
  isDeepStrictEqual(publicFrontendEvidence(edge.frontend), publicFrontendEvidence(identity));

// A retained screen a protected restore may replace: published by this product (tagged artifact) for the same
// configuration and API epoch, and not newer than the certified candidate.
function replaceableFrontend(edge, candidate) {
  const deployed = edge?.frontend;
  const desired = candidate.identity;
  if (
    edge?.routesReady !== true ||
    edge.ingressConverged === false ||
    edge.frontendState !== 'running' ||
    !edge.deployment?.versionId ||
    !deployed ||
    !rawHash.test(edge.frontendArtifactDigest ?? '') ||
    !rawHash.test(desired.deploymentConfigIdentity ?? '') ||
    !['candidate', 'repository'].includes(desired.deploymentConfigMode) ||
    deployed.deploymentConfigIdentity !== desired.deploymentConfigIdentity ||
    !['candidate', 'repository'].includes(deployed.deploymentConfigMode) ||
    deployed.apiEpoch !== desired.apiEpoch
  )
    return false;
  try {
    assertFrontendReleaseAdmission(frontendIdentity(deployed), frontendIdentity(desired));
    return true;
  } catch {
    return false;
  }
}

function stateDatabase(database, target, intent, installedFingerprints = []) {
  if (!database) return 'unknown';
  if (database.state === 'absent') return intent === 'restore' ? 'lost' : 'absent';
  if (database.state === 'missing') return intent === 'restore' ? 'lost' : intent === 'install' ? 'absent' : 'unknown';
  if (database.state === 'pristine') return 'pristine';
  // An interrupted first initialization is resumable only through the recorded installation intent of this
  // exact database and image; without it the database is an unexplained, unconverged state and nothing runs.
  if (database.state === 'unconverged') {
    const { bootstrapIntent: recorded } = database;
    return recorded &&
      recorded.clusterId === database.clusterId &&
      recorded.databaseOid === database.databaseOid &&
      recorded.image === target.image
      ? 'pristine'
      : 'incompatible';
  }
  if (database.state !== 'initialized') return 'unknown';
  assert(taggedHash.test(database.schemaFingerprint ?? ''), 'Invalid schema release binding');
  // The database is compatible with the target, or is exactly the certified release the installed writer runs (for a
  // held change also the interrupted release), so that the difference is a schema change to approve rather than an
  // unknown database.
  return database.schemaFingerprint === target.backend.migrationFingerprint || installedFingerprints.includes(database.schemaFingerprint)
    ? 'compatible'
    : 'incompatible';
}

/**
 * A different source fingerprint changes the database only when the candidate adds migration steps. A release whose
 * declarations differ in formatting or comments alone has none: it needs no approval, only the receipt update after
 * the physical and ACL verification. Without a plan observation the difference is assumed physical.
 */
const physicalSchemaChange = host => !(Number.isSafeInteger(host.database?.schemaPlan?.steps) && host.database.schemaPlan.steps === 0);

function deriveHost(host, intent, target, ctx) {
  const { state, blockers } = ctx;
  state.M = host.M;
  state.H = host.H;
  if (host.topology?.legacyOperatorOidc === true) blockers.push('legacy-operator-oidc');
  const held = host.backend?.state === 'held' && host.transaction?.phase === 'pending' && heldChange(host.transaction);
  state.D = stateDatabase(
    host.database,
    target,
    intent,
    host.backend?.state === 'running'
      ? [host.backend.writer?.identity?.migrationFingerprint]
      : held
        ? // A held epoch step without SQL never left the retained prior release's schema.
          [held.from ?? host.releaseCertificate?.identity?.migrationFingerprint, held.target].filter(Boolean)
        : [],
  );
  state.A = host.database?.authState ?? 'unknown';
  // Only a trusted host observation of a missing database can establish this
  // fresh install; old DB-bound owner state cannot be used as an identity.
  if (intent === 'install' && state.D === 'absent') state.A = 'absent';
  // Only the producer's own phases are admitted; an unknown record is not a resumable one.
  const phase = host.transaction?.phase;
  state.T = !host.transaction
    ? 'none'
    : held
      ? 'held'
      : ['recovering', 'pending'].includes(phase)
        ? 'recover'
        : phase === 'committed'
          ? 'resume'
          : 'unknown';
  // A held schema change is resumed on the ordinary update path, to the interrupted release or a corrected one; the
  // re-planned residual change proves that the candidate continues it.
  if (state.T !== 'none' && state.T !== 'held') blockers.push('recovery-plan-required');
  if (state.H !== 'ready' && state.H !== 'unknown') ctx.changeAxes.push('infrastructure');
}

/** Select the protected certificate for the observed writer (or the already admitted candidate). */
export function installedBackendCertificate(host, candidate, prior = null) {
  return host?.backend?.state === 'running' && host.backend.writer.image === candidate?.image
    ? candidate
    : (prior ?? host?.releaseCertificate ?? null);
}

export function installedBackendMatchesCertificate(host, certificate) {
  const installed = host?.backend;
  if (certificate?.identity?.profile !== 'full') return false;
  if (installed?.state === 'running')
    return installed.writer.image === certificate.image && isDeepStrictEqual(installed.writer.identity, certificate.identity);
  if (installed?.state !== 'held') return false;
  const from = host.transaction?.schemaChange?.from;
  return installed.priorImage === certificate.image && (from === undefined || certificate.identity?.migrationFingerprint === from);
}

function deriveBackend(host, edge, target, installedCertificate, context, ctx) {
  const { state, changeAxes, blockers } = ctx;
  const installed = host.backend;
  const heldRelease = installed?.state === 'held';
  if (installed?.state === 'running' || heldRelease) {
    // A held writer is stopped: its release is the certified prior release the interrupted transaction retained.
    const writer = heldRelease
      ? { image: installed.priorImage, identity: installedCertificate?.identity, authMode: 'better-auth' }
      : installed.writer;
    if (heldRelease && !installedCertificate) {
      blockers.push('unverified-installed-backend-publication');
      state.B = 'unknown';
      return;
    }
    const identity = validateBackendIdentity(writer.identity);
    assert.equal(identity.profile, 'full');
    assertBackendImageDigest(writer.image, context.repository);
    if (!installedBackendMatchesCertificate(host, installedCertificate)) {
      blockers.push('unverified-installed-backend-publication');
    }
    if (writer.image !== target.image) {
      changeAxes.push('backend');
      // A different image of the same source is not a release the ordinary admission accepts.
      if (target.backend.sourceSha === identity.sourceSha || compareComponentVersions(target.backend.version, identity.version) <= 0)
        blockers.push('stale-backend-candidate');
    }
    const epochStep = isApiEpochStep(identity.apiEpoch, target.backend.apiEpoch);
    const epochEligible = identity.apiEpoch === target.backend.apiEpoch || epochStep;
    if (identity.apiEpoch !== target.backend.apiEpoch) {
      changeAxes.push('api-epoch');
      if (!epochStep) blockers.push('unsupported-api-epoch-change');
    }
    // The served Frontend must belong to the installed epoch; only an interrupted step past its readiness proof may
    // already serve the candidate's. A held change without a step must serve the candidate's epoch.
    const served = edge?.frontend?.apiEpoch;
    if (served !== undefined) {
      const admitted =
        identity.apiEpoch === target.backend.apiEpoch
          ? heldRelease
            ? [target.backend.apiEpoch]
            : null
          : [identity.apiEpoch, ...(heldRelease && host.transaction?.apiEpochUpgrade?.frontendPending ? [target.backend.apiEpoch] : [])];
      if (admitted && !admitted.includes(served) && !blockers.includes('unsupported-api-epoch-change'))
        blockers.push('unsupported-api-epoch-change');
    }
    if (identity.persistenceFormat !== target.backend.persistenceFormat) {
      changeAxes.push('persistence-format');
      if (host.database?.state === 'initialized') state.D = 'incompatible';
    }
    if (identity.migrationFingerprint !== target.backend.migrationFingerprint && (heldRelease || physicalSchemaChange(host)))
      changeAxes.push('sql-ledger');
    if (writer.authMode !== 'better-auth') changeAxes.push('auth-mode');
    if (heldRelease) {
      changeAxes.push('backend');
      // Publication is closed, so the public identity cannot be read; the retained prior release stands in for it.
      state.B = epochEligible && identity.persistenceFormat === target.backend.persistenceFormat ? 'held' : 'incompatible';
      return;
    }
    const publicIdentity = edge?.backend;
    if (
      !publicIdentity ||
      publicIdentity.apiEpoch !== identity.apiEpoch ||
      publicIdentity.version !== identity.version ||
      publicIdentity.profile !== identity.profile
    ) {
      state.B = 'unknown';
    } else {
      if (!publicIdentity.standaloneOAuth) changeAxes.push('oauth-contract');
      state.B =
        epochEligible &&
        identity.persistenceFormat === target.backend.persistenceFormat &&
        writer.authMode === 'better-auth' &&
        publicIdentity.standaloneOAuth
          ? 'compatible'
          : 'incompatible';
    }
  } else if (['absent', 'setup', 'fault'].includes(installed?.state)) {
    state.B = installed.state;
    if (state.B === 'absent') changeAxes.push('backend');
  }
}

function deriveDatabaseAndAuth(host, target, ctx) {
  const { state, changeAxes } = ctx;
  const database = host.database;
  if (database?.schemaPlan === null) ctx.blockers.push('database-schema-plan-unverified');
  if (
    database?.state === 'initialized' &&
    (database.schemaFingerprint !== target.backend.migrationFingerprint || database.schemaPlan?.steps > 0) &&
    physicalSchemaChange(host)
  )
    changeAxes.push('sql-ledger');
  // Every observed owner state, including recovery, must still match a certified auth catalog.
  const activeSettings = host.backend?.writer?.settingsSha256;
  if (
    state.A === 'ready' &&
    rawHash.test(database?.settingsSha256 ?? '') &&
    taggedHash.test(activeSettings ?? '') &&
    activeSettings.slice(7) !== database.settingsSha256
  ) {
    changeAxes.push('auth-settings');
  }
  if (['ready', 'pending', 'unprepared', 'recovery'].includes(state.A)) {
    if (!taggedHash.test(database.authSchemaSha256 ?? '')) {
      if (state.A !== 'recovery') state.A = 'unknown';
    } else if (!target.authSchemas.includes(database.authSchemaSha256) && database.schemaPlan?.auth !== true) {
      // Pending auth SQL explains the difference: planning proved the installed catalog and apply certifies the new one.
      state.A = 'incompatible';
      changeAxes.push('auth-schema');
    }
  }
}

function deriveFrontend(edge, target, artifactDigest, ctx) {
  const { state, changeAxes, blockers } = ctx;
  if (!edge || !taggedHash.test(edge.ingressDigest ?? '')) return 'unknown';
  if (edge.frontendState === 'absent' && edge.deployment === null) {
    state.F = 'absent';
    changeAxes.push('frontend');
    return 'not-applicable';
  }
  if (edge.frontendState === 'running' && edge.frontend && edge.deployment && rawHash.test(edge.frontendArtifactDigest ?? '')) {
    const deployed = frontendIdentity(edge.frontend);
    const desired = target.frontend;
    if (!isDeepStrictEqual(deployed, desired) || edge.frontendArtifactDigest !== artifactDigest) changeAxes.push('frontend');
    state.F = deployed.apiEpoch === desired.apiEpoch ? 'compatible' : 'incompatible';
    try {
      assertFrontendReleaseAdmission(deployed, desired);
      return ['compatible', 'held'].includes(state.B) ? 'allowed' : 'denied';
    } catch {
      blockers.push('stale-or-conflicting-frontend-candidate');
      return 'denied';
    }
  }
  return 'unknown';
}

const unmetLabels = conditions => conditions.filter(([, ok]) => !ok).map(([label]) => label);

// R4 and R5 share this edge boundary, but only R4 requires a completely closed host.
const initialPublicationBoundary = edge => [
  ['公開経路（Worker route）が揃っていない', edge?.routesReady === true],
  ['Tunnel ingressが承認済みの構成に収束していない', edge?.ingressConverged !== false],
  ['公開プロトコルが無効ではない', edge?.publicProtocolEnabled === false],
  ['公開経路にBackendが応答している', edge?.backend === null],
];
export const initialPublicationBoundaryReady = edge => initialPublicationBoundary(edge).every(([, ready]) => ready);
export const initialPublicationBoundaryUnmet = edge => unmetLabels(initialPublicationBoundary(edge));

// The local R4 connector completion and the next preflight must use the same publication evidence.
// Each unmet condition is named by the same owner that decides readiness, so a diagnosis never drifts from the decision.
export const r4PublicationUnmet = (host, edge, expected = null) =>
  unmetLabels([
    ['VMの管理接続が確認できない', host?.M === 'ready'],
    ['初期化済みデータベースが確認できない', host?.database?.state === 'initialized'],
    ['登録状態が確認できない', ['pending', 'unprepared', 'ready'].includes(host?.database?.authState)],
    ['未完了操作の不存在を確認できない', host?.transaction === null],
    ...(expected
      ? [
          ['認定済みDBスキーマが一致しない', host?.database?.schemaFingerprint === expected.migrationFingerprint],
          ['認定済みAuthスキーマが一致しない', expected.authSchemas.includes(host?.database?.authSchemaSha256)],
          ['認定済みOwner登録イメージが一致しない', host?.database?.setupImage === expected.setupImage],
          ['Owner登録の期待状態が一致しない', host?.database?.authState === expected.authState],
        ]
      : []),
    ['VM基盤が収束していない', host?.H === 'ready'],
    ['公開ゲートが閉鎖されていない', host?.topology?.systemUnits?.gateState === 'closed'],
    ['Backendが未配備ではない', host?.backend?.state === 'absent'],
    ...initialPublicationBoundary(edge),
  ]);
export const r4PublicationReady = (host, edge) => r4PublicationUnmet(host, edge).length === 0;

// Continuations that must be proven against the live database and recovery record:
// a protected restoration and an interrupted fresh installation. Neither is inferred from state alone.
function deriveContinuations(host, edge, intent, window, target, candidateFrontend, ctx) {
  const { state, blockers } = ctx;
  const database = host?.database;
  const recovery = host?.recovery;
  const restored = Boolean(
    intent === 'restore' &&
      recovery &&
      replaceableFrontend(edge, candidateFrontend) &&
      state.D === 'compatible' &&
      state.A === 'ready' &&
      ((state.B === 'absent' && host.topology?.systemUnits?.gateState === 'closed' && edge?.backend === null) ||
        (state.B === 'compatible' &&
          host.backend?.writer?.image === target.image &&
          host.topology?.systemUnits?.gateState === 'open' &&
          frontendMatches(edge, candidateFrontend.identity, candidateFrontend.artifactDigest))) &&
      rawHash.test(recovery.evidenceSha256 ?? '') &&
      isDeepStrictEqual(recovery.release, {
        image: target.image,
        sourceSha: target.backend.sourceSha,
        frontendArtifactSha256: candidateFrontend.artifactDigest,
      }) &&
      window !== null &&
      isDeepStrictEqual(recovery.window, window),
  );
  const installation = freshInstallation(database, target.image);
  const matchesFreshInstallation = installation !== null;
  let bootstrapEdgeRepair = null;
  if (intent === 'install' && state.B === 'absent' && ['ready', 'unprepared'].includes(state.A)) {
    // A retained served Frontend is not the closed, absent-Frontend exception. An inconsistent
    // protected ingress must be recovered by the owning preservation path instead of generic R4.
    if (
      state.H === 'partial' &&
      state.F !== 'absent' &&
      (edge?.routesReady !== true ||
        edge.ingressConverged === false ||
        edge.publicProtocolEnabled !== false ||
        edge.backend !== null ||
        host.topology?.systemUnits?.gateState !== 'closed')
    )
      blockers.push('unverified-bootstrap-publication');
    if (state.A === 'ready' && !matchesFreshInstallation) blockers.push('unverified-fresh-installation');
    else if ((state.A === 'ready' || state.F === 'absent') && ctx.changeAxes.includes('frontend') && !r4PublicationReady(host, edge)) {
      if (
        matchesFreshInstallation &&
        taggedHash.test(database.ownerBindingSha256 ?? '') &&
        database.ownerSetupCheckpoint?.setupMarkerPresent === true &&
        rawHash.test(database.ownerSetupCheckpoint.grantBindingSha256 ?? '') &&
        state.M === 'ready' &&
        ['ready', 'partial'].includes(state.H) &&
        state.D === 'compatible' &&
        state.T === 'none' &&
        database.setupImage === target.image &&
        host.topology?.hostReadyExceptConnector === true &&
        host.topology.systemUnits?.gateState === 'closed' &&
        state.F === 'absent' &&
        edge?.backend === null &&
        edge.publicProtocolEnabled === false
      ) {
        // Edge-only continuation: the observed database and owner never enter host/configuration stages.
        // Presence selects only the protected-edge path; the boolean proves authoring emptiness.
        // DB, Owner, image and host identity already belong to the Plan binding.
        bootstrapEdgeRepair = database.authoringEmpty === true;
        ctx.changeAxes.push('infrastructure');
      } else if (!blockers.includes('unverified-bootstrap-publication')) blockers.push('unverified-bootstrap-publication');
    }
  }
  if (
    host?.database?.state === 'initialized' &&
    host.backend?.state === 'running' &&
    host.backend.writer.identity.migrationFingerprint !== host.database.schemaFingerprint
  ) {
    blockers.push('writer-ledger-identity-mismatch');
  }
  // A connector may be healthy locally while its protected route is still unconverged.
  // Only the certified, pre-grant installation may return to the remaining R4 work.
  if (
    intent === 'install' &&
    state.H === 'ready' &&
    state.D === 'compatible' &&
    state.A === 'pending' &&
    state.B === 'absent' &&
    state.T === 'none' &&
    database?.setupImage === target.image &&
    host.topology?.hostReadyExceptConnector === true &&
    !r4PublicationReady(host, edge)
  ) {
    const checkpoint = database.ownerSetupCheckpoint;
    if (
      state.F === 'absent' &&
      host.topology.systemUnits?.gateState === 'closed' &&
      edge?.backend === null &&
      edge.publicProtocolEnabled !== true &&
      checkpoint?.grantBindingSha256 === null
    ) {
      ctx.changeAxes.push('infrastructure');
    } else {
      blockers.push('unverified-bootstrap-publication');
    }
  }
  // The R4 base and Auth stages precede connector installation on a fresh VM.
  const hostReady = state.H === 'ready' || (state.H === 'partial' && host.topology?.hostReadyExceptConnector === true);
  const bootstrapResume =
    intent === 'install' && hostReady && state.D === 'compatible' && state.A === 'absent' && state.B === 'absent' && state.T === 'none'
      ? authResumeCheckpoint(database, target.image, target.backend.migrationFingerprint)
      : null;
  return {
    restored,
    ...(restored ? { recoveryOperationId: recovery.operationId } : {}),
    ...(bootstrapResume ? { bootstrapResume } : {}),
    ...(bootstrapEdgeRepair !== null ? { bootstrapEdgeRepair } : {}),
  };
}

/** The database the recorded installation intent of this exact image initialized, or null. */
function freshInstallation(database, image) {
  const intent = database?.bootstrapIntent;
  return intent &&
    typeof database.clusterId === 'string' &&
    /^[1-9][0-9]{0,19}$/u.test(database.clusterId) &&
    typeof database.databaseOid === 'string' &&
    /^[1-9][0-9]{0,9}$/u.test(database.databaseOid) &&
    intent.clusterId === database.clusterId &&
    intent.databaseOid === database.databaseOid &&
    intent.image === image
    ? { clusterId: database.clusterId, databaseOid: database.databaseOid }
    : null;
}

/** The exact evidence that lets an interrupted first installation continue at the Auth stage, or null. */
export function authResumeCheckpoint(database, image, migrationFingerprint) {
  const installation = freshInstallation(database, image);
  if (!installation || database.emptyAuthSchema === false) return null;
  return {
    ...(database.emptyAuthSchema === true ? { checkpoint: 'empty-auth-schema' } : {}),
    ...installation,
    image,
    migrationFingerprint,
  };
}

// Digests of redacted evidence only; no credential or raw response is bound.
function bindEvidence({ host, edge, hostPinSha256, installedCertificate, backupSha256 }) {
  return {
    environment: 'codexia-production',
    hostPinSha256,
    hostId: host?.hostId ?? null,
    databaseSha256: hash(host?.database),
    authSha256: hash(
      host?.database
        ? {
            state: host.database.authState,
            schema: host.database.authSchemaSha256 ?? null,
            owner: host.database.ownerBindingSha256 ?? null,
            settings: host.database.settingsSha256 ?? null,
          }
        : null,
    ),
    backendSha256: hash(host ? { observed: host.backend, publication: hash(installedCertificate) } : null),
    frontendSha256: hash(
      edge
        ? {
            state: edge.frontendState,
            deployment: edge.deployment,
            identity: publicFrontendEvidence(edge.frontend),
            ...(edge.frontendArtifactDigest === undefined ? {} : { frontendArtifactDigest: edge.frontendArtifactDigest }),
          }
        : null,
    ),
    ingressSha256: hash(edge ? { origin: edge.origin, ingressDigest: edge.ingressDigest } : null),
    transactionSha256: host ? digestEvidence(host.transaction) : null,
    infrastructureSha256: host ? digestEvidence({ state: host.H, topology: host.topology }) : null,
    backupSha256,
  };
}

function planEvidence({ host, edge, installedCertificate, target, candidateBackend, candidateFrontend }) {
  return {
    host,
    edge: edge
      ? {
          observedAt: edge.observedAt,
          origin: edge.origin,
          deployment: edge.deployment,
          ingressDigest: edge.ingressDigest,
          frontendState: edge.frontendState,
          routesReady: edge.routesReady,
          publicProtocolEnabled: edge.publicProtocolEnabled,
          frontend: publicFrontendEvidence(edge.frontend),
          ...(edge.frontendArtifactDigest === undefined ? {} : { frontendArtifactDigest: edge.frontendArtifactDigest }),
          backend: edge.backend,
        }
      : null,
    sourceBackendCertificateSha256: hash(installedCertificate),
    candidate: {
      backendImage: target.image,
      backendIdentity: target.backend,
      backendVerifiedMainSha: candidateBackend.verifiedMainSha,
      frontend: publicFrontendEvidence(target.frontend),
      frontendRunId: candidateFrontend.runId,
      frontendVerifyRunId: candidateFrontend.verifyRunId,
      frontendArtifactId: candidateFrontend.artifactId,
      authSchemas: target.authSchemas,
    },
  };
}

// Called only with observations from the protected Ansible/Cloudflare readers
// and authenticated publication/artifact verification. Never accept an operator-
// supplied state, certificate body, digest-only backup claim or transition.
export function planFromObservations({
  host,
  edge,
  hostPinSha256,
  candidateBackend,
  candidateFrontend,
  authSchemas,
  priorBackend = null,
  intent,
  window = null,
  preservationReceipt = null,
  now = new Date(),
  context,
}) {
  assert.ok(context?.repository && context.repositoryId && context.ownerId, 'The deployment target must be explicit');
  assert.ok(rawHash.test(hostPinSha256));
  const installedCertificate = installedBackendCertificate(host, candidateBackend, priorBackend);
  const targetIdentity = candidateIdentity(candidateBackend, candidateFrontend, authSchemas, context);
  const target = {
    backendCertificateSha256: digestEvidence(candidateBackend),
    frontendArtifactSha256: candidateFrontend.artifactDigest,
    identitySha256: digestEvidence({
      backend: targetIdentity.backend,
      image: targetIdentity.image,
      frontend: publicFrontendEvidence(targetIdentity.frontend),
      authSchemas: targetIdentity.authSchemas,
    }),
  };
  const ctx = { state: { ...unknown }, changeAxes: [], blockers: [] };
  const { state, changeAxes, blockers } = ctx;
  if (host?.format === 'codexia-lifecycle-host/v1' && rawHash.test(host.hostId ?? '')) {
    deriveHost(host, intent, targetIdentity, ctx);
    deriveBackend(host, edge, targetIdentity, installedCertificate, context, ctx);
    deriveDatabaseAndAuth(host, targetIdentity, ctx);
  }
  const frontendAdmission = deriveFrontend(edge, targetIdentity, candidateFrontend.artifactDigest, ctx);
  const times = [host, edge].filter(value => value != null).map(value => assertFreshObservationTime(value.observedAt, { now }));
  const observedAt = times.length ? new Date(Math.min(...times)).toISOString() : now.toISOString();
  const continuation = deriveContinuations(host, edge, intent, window, targetIdentity, candidateFrontend, ctx);
  // A read-only observation may report Tunnel ingress drift as unconverged. Only the R4 repair (an approved infrastructure change,
  // or its own blocker) may proceed on it; any other plan must not treat a serving Backend/Frontend as a converged edge.
  if (
    edge?.ingressConverged === false &&
    !changeAxes.includes('infrastructure') &&
    !blockers.includes('unverified-bootstrap-publication')
  ) {
    blockers.push('unconverged-tunnel-ingress');
  }
  // Explicit absence or a held update that deliberately omitted backup requires an exact-plan approval.
  if (
    (host?.backupDestination === false || host?.transaction?.schemaChange?.backupOmitted === true) &&
    changeAxes.some(axis => ['backend', 'sql-ledger', 'auth-settings'].includes(axis))
  ) {
    blockers.push(
      host?.database?.schemaPlan?.destructive === true ? 'destructive-schema-change-without-backup' : 'missing-backup-destination',
    );
  }
  const { restored, ...continuationFields } = continuation;
  const observation = {
    state,
    observedAt,
    frontendAdmission,
    changeAxes: [...new Set(changeAxes)],
    ...continuationFields,
    binding: bindEvidence({
      host,
      edge,
      hostPinSha256,
      installedCertificate,
      // Only an authenticated preservation receipt can be supplied by the owning
      // recovery adapter. A request hash is not a receipt.
      backupSha256: restored ? host.recovery.evidenceSha256 : hash(preservationReceipt),
    }),
  };
  const result = createDeploymentPlan({ observation, target, intent, window, now, evidenceBlockers: blockers });
  return {
    ...result,
    evidence: planEvidence({ host, edge, installedCertificate, target: targetIdentity, candidateBackend, candidateFrontend }),
  };
}
