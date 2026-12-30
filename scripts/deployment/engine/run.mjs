import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { observeUntil } from '../../release/frontend/initial-publication.mjs';
import { admitBootstrap, assertInitialFrontendReady, ownerSetupFrontendBindings } from '../bootstrap/admission.mjs';
import { digestEvidence } from '../preflight/evidence-digest.mjs';
import {
  frontendMatches,
  heldChange,
  initialPublicationBoundaryReady,
  initialPublicationBoundaryUnmet,
  planFromObservations,
  r4PublicationReady,
} from '../preflight/observe.mjs';
import { assertDeploymentPlanApproval, assertDeploymentPlanBinding, deferredBackend } from '../preflight/plan.mjs';
import { admitCertifiedDeployment } from './admission.mjs';
import { bootstrapAnsibleVariables, deployAnsibleVariables } from './ansible-vars.mjs';
import { admitBackendActivation, admitBackendAdoption, admitBackendRecovery } from './backend-admission.mjs';
import { withHostLock } from './lock.mjs';
import { PHASES, reconcileLifecycle, runPhases, StateUnknown, selectPhases } from './phases.mjs';
import { withPrivateDirectory } from './tofu.mjs';

const activationModes = Object.freeze({
  activation: admitBackendActivation,
  adoption: admitBackendAdoption,
  recovery: admitBackendRecovery,
});
const axisUnknown = (state, axes) => axes.some(axis => state[axis] === 'unknown');
const secretNames = ['codexia-postgres-admin-password', 'codexia-postgres-app-password'];

/**
 * What a phase may change in the normalized observation (`plan.observation`, see preflight/plan.mjs). Everything else
 * is retained evidence that must be identical before and after: a phase never gets to launder a change it did not
 * make into the next checkpoint.
 */
export const PHASE_CHANGES = Object.freeze({
  'host-config': { state: ['M', 'H', 'D', 'A'], binding: ['databaseSha256', 'authSha256', 'infrastructureSha256'] },
  // The Worker route declaration after the first upload moves the observed ingress digest; it belongs to this phase.
  frontend: { state: ['F'], binding: ['frontendSha256', 'ingressSha256'] },
  // The existing owner-setup operation issues the first-owner grant and opens the setup-only Backend; nothing else may move.
  'owner-setup': { state: ['A', 'B'], binding: ['authSha256', 'backendSha256', 'databaseSha256', 'transactionSha256'] },
  // Owner activation preparation closes the setup-only writer and fixes the owner subject: A unprepared → ready, B setup → absent.
  'prepare-activation': { state: ['A', 'B'], binding: ['authSha256', 'backendSha256', 'databaseSha256', 'transactionSha256'] },
  backend: { state: ['B', 'A', 'T'], binding: ['backendSha256', 'authSha256', 'transactionSha256', 'databaseSha256'] },
  // The same deployment transaction, stopped before publication.
  'backend-hold': { state: ['B', 'A', 'T'], binding: ['backendSha256', 'authSha256', 'transactionSha256', 'databaseSha256'] },
});

export class UnexpectedChange extends Error {
  /** `items` names the differing evidence only; no observed value leaves the engine. */
  constructor(phase, items) {
    super(`The observation after ${phase} contains a change that ${phase} does not own: ${items.join(', ')}`);
  }
}
class ExternalChange extends Error {
  constructor() {
    super('The observed state differs from the last verified checkpoint: another operation changed it');
  }
}

const retained = ({ observation, host }, phase, consumedResume, createdReleaseRecord) => {
  const { state, binding } = observation;
  const owned = PHASE_CHANGES[phase];
  const drop = (value, keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
  const retainedBinding = drop(binding, owned.binding);
  // API transitions own the observed container slot and gate state. The plan and inter-phase checkpoint still bind
  // the full topology; during this comparison, retain every other infrastructure fact, including the gate unit identity.
  let topology;
  if (owned.state.includes('B')) {
    const observed = host.topology ?? {};
    // Compared entry by entry, so that a difference can be named.
    delete retainedBinding.infrastructureSha256;
    topology = drop(
      {
        ...observed,
        containers: drop(observed.containers ?? {}, ['codexia-api']),
        containerHashes: drop(observed.containerHashes ?? {}, ['codexia-api']),
        systemUnits: drop(observed.systemUnits ?? {}, ['gateState']),
      },
      createdReleaseRecord ? ['releaseRecord'] : [],
    );
  }
  return {
    observation: drop(observation, [
      'state',
      'binding',
      'observedAt',
      'changeAxes',
      'frontendAdmission',
      ...(consumedResume ? ['bootstrapResume'] : []),
    ]),
    state: drop(state, owned.state),
    binding: retainedBinding,
    topology,
  };
};

const changedEvidence = (before, after) =>
  Object.keys(before).flatMap(group =>
    [...new Set([...Object.keys(before[group] ?? {}), ...Object.keys(after[group] ?? {})])]
      .filter(key => !isDeepStrictEqual(before[group]?.[key], after[group]?.[key]))
      .map(key => `${group}.${key}`),
  );

// Every R5 completion requires the same protected ingress, gate, and certified installation.
const protectedEnrollmentReady = (state, host, edge, { image, authSchemas }) => {
  const database = host.database;
  const gate = host.topology?.systemUnits?.gateState;
  return (
    initialPublicationBoundaryReady(edge) &&
    ['open', 'closed'].includes(gate) &&
    (state.B !== 'absent' || gate === 'closed') &&
    typeof database?.clusterId === 'string' &&
    /^[1-9][0-9]{0,19}$/u.test(database.clusterId) &&
    typeof database.databaseOid === 'string' &&
    /^[1-9][0-9]{0,9}$/u.test(database.databaseOid) &&
    database.setupImage === image &&
    authSchemas.includes(database.authSchemaSha256)
  );
};

/** Registration consumes one issued grant; the observer always retains the consumed binding and the registered subject. */
export const registeredOwnerCheckpointReady = host =>
  /^sha256:[a-f0-9]{64}$/u.test(host.database?.ownerBindingSha256 ?? '') &&
  host.database?.ownerSetupCheckpoint?.setupMarkerPresent === true &&
  /^[a-f0-9]{64}$/u.test(host.database.ownerSetupCheckpoint.grantBindingSha256 ?? '');

/** Whether the Owner setup handoff is already in effect. The one rule for the engine and for what the session asks to approve. */
export const ownerSetupVerdict = (state, host, edge, enrollment) => {
  if (axisUnknown(state, ['A', 'B']) || !protectedEnrollmentReady(state, host, edge, enrollment)) return 'unknown';
  const checkpoint = host.database?.ownerSetupCheckpoint;
  const binding = checkpoint?.grantBindingSha256;
  const issued = typeof binding === 'string' && /^[a-f0-9]{64}$/u.test(binding);
  const gate = host.topology?.systemUnits?.gateState;
  if (binding !== null && (!issued || checkpoint.setupMarkerPresent !== true)) return 'unknown';
  if (!(state.A === 'pending' && state.B === 'setup' && issued)) return 'pending';
  // A unit without its container (e.g. after a VM reboot) is not running even though the gate stayed open.
  if (gate === 'open') return host.backend?.containerSha256 ? 'converged' : 'pending';
  // A grant whose setup-only API is not published yet is the publication-only resume.
  return 'pending';
};

/**
 * The canonical deployment entry point, independent of the execution origin.
 *
 *   Admission (pure) → Preflight (fresh observation, exact-plan approval) → per phase ONE host-lock transaction:
 *   re-observe and re-admit, change, re-observe, verify the expected change, record the checkpoint → verdict.
 *
 * request: { admission (incl. mode), preflight, changes, stateDirectory }
 * ports:   { observe() → {host, edge, hostPinSha256, authSchemaQuery?}, ansible: { run(stage, {target, extraVarsFile}, lock?) },
 *            lifecycle: { journalPresent(), recover(), observeRelease() }, publishFrontend({admitted, lock}) }
 * The Frontend candidate, the Backend image, the certificate file, the Ansible stages and the activation evidence are
 * all derived from the admitted evidence. A checkpoint is recorded only inside the transaction that made the change,
 * only if the observation after it equals the observation before it except for what that phase owns and only if the
 * phase's own convergence condition holds. Between phases the next one must start from exactly that checkpoint.
 * `deploy` runs through lifecycle.mjs, which owns its own whole-transaction host lock; the engine hands it the
 * approved prior release (re-verified by lifecycle.mjs under its lock) and verifies the result immediately after, never
 * nesting the lock. `clock` supplies the current time at every observation, approval check and re-observation, and
 * `wait` the pause between the bounded re-observations of a just published Frontend.
 */
export async function runDeployment({ request, ports, clock = () => new Date(), wait = delay }) {
  const granted = request.preflight.approved?.plan?.requiredApprovals ?? [];
  // Granted only by the reviewed plan, which the preflight below binds to the operator's approval.
  const epochUpgrade = granted.includes('api-epoch-upgrade');
  const frontendOnly = deferredBackend(request.preflight.approved?.plan);
  const admitted = await admitCertifiedDeployment({ ...request.admission, apiEpochUpgradeApproved: epochUpgrade, frontendOnly });
  const { mode } = admitted;
  const phases = selectPhases({ changes: { ...request.changes, backendHold: epochUpgrade } });
  assert.ok(!phases.includes('host-config') || mode === 'bootstrap', 'Host configuration is only admitted for the bootstrap route');
  assert.ok(!phases.includes('backend') || mode !== 'bootstrap', 'The bootstrap route does not activate the ordinary Backend');
  const { preflight: input } = request;
  if (frontendOnly) assert.deepEqual(phases, ['frontend'], 'Only the independent Frontend may proceed');
  if (mode === 'bootstrap') {
    const route = input.bootstrapMode ?? 'bootstrap';
    const r5Phase = { 'publish-frontend': 'frontend', 'owner-setup': 'owner-setup', 'prepare-activation': 'prepare-activation' };
    assert.ok(
      route === 'bootstrap' || Object.hasOwn(r5Phase, route),
      'The engine runs only the R4 bootstrap and the R5 initial Frontend publication, owner setup and activation preparation',
    );
    if (route === 'bootstrap')
      assert.ok(
        !phases.includes('frontend') && !phases.includes('owner-setup') && !phases.includes('prepare-activation'),
        'The initial Frontend publication, owner setup and activation preparation need their own R5 plans and owner-enrollment approvals',
      );
    else assert.deepEqual(phases, [r5Phase[route]], 'Each R5 operation runs only its own phase');
  }
  const target = admitted.target;
  const owned = request.stateDirectory;
  const candidateFrontend = { identity: admitted.frontend.identity, artifactDigest: admitted.frontend.archiveSha256 };
  let checkpoint = null;
  let first = null;
  let approvedAuthSettings = null;
  const completed = new Set();
  // Phases whose change was started: an unverified one of these may already be applied.
  const applied = new Set();

  const observeState = async ({ skipSchemaPlan = false } = {}) => {
    const observation = await ports.observe({ skipSchemaPlan });
    const now = clock();
    const result = planFromObservations({
      ...observation,
      candidateBackend: admitted.certificate,
      candidateFrontend,
      authSchemas: input.authSchemas,
      intent: input.intent,
      window: input.window ?? null,
      preservationReceipt: input.preservationReceipt ?? null,
      now,
      context: target,
    });
    return { ...observation, plan: result.plan, observation: result.plan.observation, state: result.plan.observation.state, now };
  };

  // The first mutation needs the exact reviewed plan against a fresh observation (mode-specific). Later phases of the
  // same run must start from exactly the checkpoint this run verified and keep the plan's approval and window valid.
  const preflight = async () => {
    const fresh = await observeState();
    const { approved, flags = {} } = input;
    if (checkpoint !== null) {
      assertDeploymentPlanBinding({ plan: approved.plan, planSha256: approved.planSha256, approval: approved.approval, now: fresh.now });
      if (JSON.stringify({ ...fresh.observation, observedAt: null }) !== checkpoint) throw new ExternalChange();
      return { ...fresh, evidence: first.evidence, admission: first.admission };
    }
    if (mode === 'update') {
      assertDeploymentPlanApproval({ ...approved, current: fresh.plan, now: fresh.now });
      return { ...fresh, evidence: null };
    }
    if (mode === 'bootstrap') {
      const route = input.bootstrapMode ?? 'bootstrap';
      if (route !== 'bootstrap') {
        // R5 owner enrollment: the certified setup image and the certified product contract must match the live edge.
        assert.equal(fresh.host.database?.setupImage, admitted.certificate.image, 'Owner setup must use the certified installation image');
        ownerSetupFrontendBindings(candidateFrontend.identity, fresh.edge.origin);
        if (route !== 'prepare-activation' && fresh.state.B === 'absent') {
          assert.ok(
            r4PublicationReady(fresh.host, fresh.edge),
            'Initial publication requires the verified closed gate and protected ingress',
          );
        }
        // Owner setup opens enrollment only behind the certified canonical Frontend that the earlier R5 operation published.
        if (route !== 'publish-frontend')
          assertInitialFrontendReady(fresh.edge, candidateFrontend.identity, candidateFrontend.artifactDigest);
      }
      const admission = admitBootstrap({
        mode: route,
        plan: approved.plan,
        planSha256: approved.planSha256,
        current: fresh.plan,
        topology: fresh.host.topology,
        initializeDatabase: input.initializeDatabase === true,
        resumeAuthOnly: input.resumeAuthOnly === true,
        now: fresh.now,
      });
      return { ...fresh, admission };
    }
    if (mode === 'activation') {
      assert.equal(
        fresh.host.database?.setupImage,
        admitted.certificate.image,
        'First activation must use the certified owner setup image',
      );
      assert.equal(fresh.host.topology?.systemUnits?.gateState, 'closed', 'First activation requires the verified closed publication gate');
    }
    const evidence = activationModes[mode]({ deployment: approved, current: fresh.plan, host: fresh.host, flags, now: fresh.now });
    return { ...fresh, evidence: mode === 'activation' ? evidence : { ...evidence, authSchemaQuery: fresh.authSchemaQuery } };
  };

  try {
    first = await preflight();
  } catch (error) {
    if (!(error instanceof StateUnknown)) throw error;
    // Nothing was started: the first selected phase is the one whose state could not be observed.
    return {
      verdict: 'UNKNOWN',
      selected: phases,
      applied: [],
      phases: { ...Object.fromEntries(PHASES.map(phase => [phase, 'NOT_RUN'])), [phases[0]]: 'UNKNOWN' },
      errors: { [phases[0]]: error.message },
      failures: {},
    };
  }
  if (first.plan.requiredApprovals.includes('auth-settings')) {
    const stagedSha256 = first.host.database?.settingsSha256;
    const priorUnit = first.host.backend?.writer?.quadletSha256;
    assert.match(stagedSha256 ?? '', /^[a-f0-9]{64}$/u, 'The approved staged Auth settings digest is required');
    assert.match(priorUnit ?? '', /^sha256:[a-f0-9]{64}$/u, 'The approved prior Quadlet digest is required');
    assert.ok(phases.includes('backend'), 'Changing Auth settings requires an approved Backend phase');
    approvedAuthSettings = { stagedSha256, priorUnitSha256: priorUnit.slice(7) };
  }
  const expectedBootstrapAuth = first.admission?.installIntent ? 'pending' : first.state.A;
  const certifiedAuthCatalog = fresh => input.authSchemas.includes(fresh.host.database?.authSchemaSha256);
  // Owner repair is a separate admitted operation. Publishing any ordinary Backend keeps the owner observed before this deployment.
  const ownerBinding = first.host.database?.ownerBindingSha256;

  // Each admitted bootstrap stage has its own convergence condition; an unknown relevant axis is never a success.
  const stageVerdicts = fresh => {
    const { state } = fresh;
    const secrets = fresh.host.topology?.secrets;
    // R4 defers the management connector (it needs the credential of the approved IaC): every other host condition is
    // complete when the host observation says so. Later routes observe H strictly and still require the connector.
    const hostSettled = state.H === 'ready' || (state.H === 'partial' && fresh.host.topology?.hostReadyExceptConnector === true);
    return {
      host: state.M !== 'ready' || axisUnknown(state, ['H']) ? 'unknown' : hostSettled ? 'converged' : 'pending',
      secrets: secretNames.every(name => secrets?.[name] === true) ? 'converged' : 'pending',
      base:
        state.M !== 'ready' || axisUnknown(state, ['H', 'D'])
          ? 'unknown'
          : hostSettled && state.D === 'compatible'
            ? 'converged'
            : 'pending',
      'auth-runtime': axisUnknown(state, ['A'])
        ? 'unknown'
        : state.A === expectedBootstrapAuth &&
            certifiedAuthCatalog(fresh) &&
            (!['ready', 'unprepared'].includes(first.state.A) || fresh.host.database?.ownerBindingSha256 === ownerBinding)
          ? 'converged'
          : 'pending',
    };
  };
  const enrollment = { image: admitted.certificate.image, authSchemas: input.authSchemas };
  const enrollmentHeld = ({ state, host, edge }) =>
    protectedEnrollmentReady(state, host, edge, enrollment) &&
    (!['ready', 'unprepared'].includes(state.A) || registeredOwnerCheckpointReady(host));
  const frontendPublished = ({ state, edge }) =>
    state.F === 'compatible' &&
    Boolean(edge?.frontend) &&
    frontendMatches(edge, candidateFrontend.identity, candidateFrontend.artifactDigest);
  // Names what the last observation still lacks, using the predicates that decide the verdict.
  const frontendUnmet = fresh => {
    const edge = mode === 'bootstrap' && !enrollmentHeld(fresh) ? initialPublicationBoundaryUnmet(fresh.edge) : [];
    return [
      ...edge,
      ...(mode === 'bootstrap' && !enrollmentHeld(fresh) && !edge.length ? ['Owner登録を保護する条件が揃っていない'] : []),
      ...(frontendPublished(fresh) ? [] : ['配信中のFrontendの版または成果物digestが認定版と一致しない']),
    ];
  };
  const phaseState = (phase, fresh) => {
    const { state, edge } = fresh;
    const gate = fresh.host.topology?.systemUnits?.gateState;
    if (phase === 'host-config') {
      const verdicts = stageVerdicts(fresh);
      // Every host stage must still be converged after the selected changes, including stages not run this time.
      const wanted = Object.values(verdicts);
      if (wanted.includes('unknown')) return 'unknown';
      return wanted.every(verdict => verdict === 'converged') ? 'converged' : 'pending';
    }
    if (phase === 'frontend') {
      if (axisUnknown(state, ['F']) || (mode === 'bootstrap' && !enrollmentHeld(fresh))) return 'unknown';
      return frontendPublished(fresh) ? 'converged' : 'pending';
    }
    if (phase === 'owner-setup') return ownerSetupVerdict(state, fresh.host, edge, enrollment);
    if (phase === 'prepare-activation') {
      if (
        axisUnknown(state, ['A', 'B']) ||
        !protectedEnrollmentReady(state, fresh.host, edge, enrollment) ||
        !registeredOwnerCheckpointReady(fresh.host)
      )
        return 'unknown';
      // Converged once the host itself observes the activation-ready owner marker with the setup-only writer closed.
      if (state.A === 'ready' && state.B === 'absent')
        return /^[a-f0-9]{64}$/u.test(fresh.host.database?.settingsSha256 ?? '') ? 'converged' : 'unknown';
      return 'pending';
    }
    if (phase === 'backend-hold') {
      if (axisUnknown(state, ['B', 'T', 'F'])) return 'unknown';
      // Only the journal of this exact certified image proves its readiness, whatever epoch the Frontend already serves.
      const held = fresh.host.transaction?.apiEpochUpgrade;
      return fresh.host.backend?.state === 'held' && held?.frontendPending && held.image === admitted.certificate.image
        ? 'converged'
        : 'pending';
    }
    if (phase === 'backend') {
      if (mode === 'activation' && state.A !== 'ready') return 'unknown';
      if (axisUnknown(state, ['B', 'T'])) return 'unknown';
      const writer = fresh.host.backend?.writer;
      if (approvedAuthSettings && fresh.host.database?.settingsSha256 !== approvedAuthSettings.stagedSha256) return 'unknown';
      const authConverged =
        state.A === 'ready' &&
        certifiedAuthCatalog(fresh) &&
        /^sha256:[a-f0-9]{64}$/u.test(ownerBinding ?? '') &&
        fresh.host.database?.ownerBindingSha256 === ownerBinding &&
        (!approvedAuthSettings || writer?.settingsSha256 === `sha256:${approvedAuthSettings.stagedSha256}`);
      if (
        state.B === 'compatible' &&
        writer?.image === admitted.certificate.image &&
        state.T === 'none' &&
        authConverged &&
        !fresh.observation.changeAxes.includes('sql-ledger') &&
        fresh.host.database?.schemaPlan?.receiptRequired !== true
      ) {
        return gate === 'open' && fresh.edge?.ingressConverged !== false ? 'converged' : 'unknown';
      }
      return 'pending';
    }
    return 'pending';
  };

  // Read-only look before a transaction: skips converged work and stops on unknown or externally changed state.
  const look = async phase => {
    // The initial reviewed plan is already recorded. An unlocked read-only look must not re-plan it;
    // the locked preflight always regenerates the native plan and verifies the exact approval.
    // Once a phase commits, preserve the full checkpoint comparison for subsequent phases.
    const fresh = await observeState({ skipSchemaPlan: checkpoint === null });
    if (checkpoint !== null && JSON.stringify({ ...fresh.observation, observedAt: null }) !== checkpoint) return 'unknown';
    const verdict = phaseState(phase, fresh);
    // The preliminary look deliberately skips native planning. Do not skip an approved
    // same-image physical change: the locked preflight will regenerate its exact Plan.
    if (
      phase === 'backend' &&
      checkpoint === null &&
      verdict === 'converged' &&
      (first.observation.changeAxes.includes('sql-ledger') || first.host.database?.schemaPlan?.receiptRequired === true)
    )
      return 'pending';
    return verdict;
  };

  // After a change: the expected change is verified, and only then does the observation become the checkpoint.
  const settle = async (phase, before) => {
    const after = await observeUntil(observeState, observed => phase !== 'frontend' || phaseState(phase, observed) === 'converged', wait);
    const consumedResume = phase === 'host-config' && Boolean(before.observation.bootstrapResume);
    if (consumedResume) {
      const resume = before.observation.bootstrapResume;
      const database = after.host.database;
      if (
        after.observation.bootstrapResume ||
        database.clusterId !== resume.clusterId ||
        database.databaseOid !== resume.databaseOid ||
        database.schemaFingerprint !== resume.migrationFingerprint ||
        database.setupImage !== resume.image ||
        after.state.A !== 'pending' ||
        database.ownerSetupCheckpoint?.setupMarkerPresent !== true ||
        database.ownerSetupCheckpoint.grantBindingSha256 !== null
      )
        throw new StateUnknown('The approved bootstrap Auth checkpoint was not consumed by the same database and image');
    }
    // A successful first Backend publication creates deployed-release.json. Only this directional change is
    // owned: an existing record may never disappear. The complete next checkpoint still binds the real topology.
    const createdReleaseRecord =
      phase === 'backend' && before.host.topology?.releaseRecord === undefined && after.host.topology?.releaseRecord === true;
    const changed = changedEvidence(
      retained(before, phase, consumedResume, createdReleaseRecord),
      retained(after, phase, consumedResume, createdReleaseRecord),
    );
    if (changed.length) throw new UnexpectedChange(phase, changed);
    if (phase === 'owner-setup' || phase === 'prepare-activation') {
      // Grant issuance and subject preparation may update their own checkpoint fields, not the installation or the enrolled owner.
      const prior = before.host.database;
      const current = after.host.database;
      const unchanged = ['clusterId', 'databaseOid', 'schemaFingerprint', 'setupImage', 'authSchemaSha256', 'ownerBindingSha256'];
      const preserveGrant = phase === 'prepare-activation' || request.ownerSetup?.resume === true;
      // A resumed preparation may already have written the owner subject, which must not be replaced.
      const preserveSettings = phase === 'owner-setup' || prior.settingsSha256 != null;
      if (
        unchanged.some(key => prior[key] !== current?.[key]) ||
        (preserveGrant &&
          (!prior.ownerSetupCheckpoint?.setupMarkerPresent ||
            !/^[a-f0-9]{64}$/u.test(prior.ownerSetupCheckpoint.grantBindingSha256 ?? '') ||
            !isDeepStrictEqual(prior.ownerSetupCheckpoint, current?.ownerSetupCheckpoint))) ||
        (preserveSettings && prior.settingsSha256 !== current?.settingsSha256)
      )
        throw new StateUnknown(`${phase} did not preserve the approved installation and Owner checkpoint`);
    }
    if (phaseState(phase, after) !== 'converged') {
      const unmet = phase === 'frontend' ? frontendUnmet(after) : [];
      throw new StateUnknown(`${phase} did not reach its expected state${unmet.length ? ` (${unmet.join('、')})` : ''}`);
    }
    checkpoint = JSON.stringify({ ...after.observation, observedAt: null });
    completed.add(phase);
  };

  const runAnsible = (stage, vars, lock) =>
    withPrivateDirectory('codexia-ansible-', async directory => {
      const extraVarsFile = path.join(directory, 'vars.json');
      // The engine owns the host lock for this run: nested Ansible tasks verify this holder and never take a second lock.
      const held = lock ? { codexia_host_lock_holder_pid: process.pid } : {};
      fs.writeFileSync(extraVarsFile, JSON.stringify({ ...vars, ...held }), { mode: 0o600, flag: 'wx' });
      await ports.ansible.run(stage, { target, extraVarsFile }, lock);
    });

  // One host-lock transaction: re-observe and re-admit under the lock, change, observe again, verify, checkpoint.
  const transaction = (phase, mutate) => () =>
    withHostLock(owned, async lock => {
      const fresh = await preflight();
      const verdict = phaseState(phase, fresh);
      if (verdict === 'unknown') throw new StateUnknown(`${phase} state is unknown under the host lock`);
      if (verdict === 'converged') throw new ExternalChange();
      applied.add(phase);
      await mutate({ lock, fresh });
      await settle(phase, fresh);
    });

  // The deployment transaction of the `backend-hold` and `backend` phases.
  const deployBackend = phase => async () => {
    // lifecycle.mjs owns the deploy lock. Everything it can re-verify under that lock is handed over (the approved
    // prior release and the mode-specific activation evidence); the rest is re-checked just before and verified after.
    const settled = await reconcileLifecycle({
      journalPresent: await ports.lifecycle.journalPresent(),
      // Recovery changes the VM: from here the phase counts as started, whatever the observation after it says.
      recover: () => {
        applied.add(phase);
        return ports.lifecycle.recover();
      },
      observeRelease: ports.lifecycle.observeRelease,
      previousRelease: request.previousRelease ?? null,
      targetRelease: admitted.certificate.image,
    });
    const fresh = await preflight();
    const verdict = phaseState(phase, fresh);
    if (verdict === 'unknown') throw new StateUnknown(`${phase} state is unknown`);
    if (verdict === 'converged' && settled === 'converged') throw new ExternalChange();
    const held = fresh.host.backend?.state === 'held' ? heldChange(fresh.host.transaction) : null;
    // The gate opens only for the candidate the journal proved, beside the certified Frontend as observed now.
    if (epochUpgrade && phase === 'backend') {
      assert.ok(frontendPublished(fresh), 'The certified Frontend is not served; publication stays closed');
      if (held)
        assert.equal(
          fresh.host.transaction.apiEpochUpgrade.image,
          admitted.certificate.image,
          'The held API epoch step proved another candidate',
        );
    }
    const priorImage = fresh.host.backend?.state === 'running' ? fresh.host.backend.writer.image : (fresh.host.backend?.priorImage ?? '');
    const backupOmissionApproved = input.approved.plan.requiredApprovals.includes('backup-omission');
    assert.equal(
      fresh.plan.requiredApprovals.includes('backup-omission'),
      backupOmissionApproved,
      'Backup admission changed after approval',
    );
    await withPrivateDirectory('codexia-certificate-', async directory => {
      const certificateFile = path.join(directory, 'certificate.json');
      fs.writeFileSync(certificateFile, JSON.stringify(admitted.certificate), { mode: 0o600, flag: 'wx' });
      applied.add(phase);
      await runAnsible(
        'deploy',
        deployAnsibleVariables({
          admitted,
          certificateFile,
          flags: input.flags,
          evidence: fresh.evidence,
          // An epoch step switches the Frontend between its two transactions, so the served one is observed again.
          deployedUiEpoch: epochUpgrade ? fresh.edge.frontend?.apiEpoch : admitted.deployedUiEpoch,
          priorImage,
          schemaPlan: fresh.host.database?.schemaPlan ?? null,
          authCatalogSha256: fresh.host.database?.authSchemaSha256 ?? null,
          heldSchemaChange: held,
          schemaChangeApproved: fresh.plan.requiredApprovals.includes('database-schema-change'),
          backupOmissionApproved,
          approvedAuthSettings,
          apiEpochUpgradeApproved: epochUpgrade,
        }),
        null,
      );
    });
    await settle(phase, fresh);
  };

  const errors = {};
  const failures = {};
  // settle() has already re-observed and verified convergence under the host lock; the
  // phase runner's "after" query consumes that proof without executing another native plan.
  const observedPhase = (phase, kind, read) =>
    kind === 'after' ? Promise.resolve(completed.has(phase) ? 'converged' : 'unknown') : read();
  const results = await runPhases(
    phases,
    {
      'host-config': {
        observe: kind => observedPhase('host-config', kind, () => look('host-config')),
        apply: transaction('host-config', ({ lock, fresh }) =>
          runAnsible(
            'bootstrap',
            bootstrapAnsibleVariables({
              admission: fresh.admission,
              image: admitted.certificate.image,
              host: fresh.host,
              plan: fresh.plan,
              candidateFrontend,
              edge: fresh.edge,
            }),
            lock,
          ),
        ),
      },
      frontend: {
        // A failed attempt may leave the old UI unchanged. Under the same epoch the backend can then
        // still use the exact untouched approval. Never proceed on an unknown/changed publication.
        continueAfterFailure: async () => {
          if (mode !== 'update' || epochUpgrade || !phases.includes('backend') || !applied.has('frontend')) return false;
          try {
            const fresh = await preflight();
            return fresh.state.F === 'compatible' && fresh.state.B === 'compatible';
          } catch {
            return false;
          }
        },
        observe: kind => observedPhase('frontend', kind, () => look('frontend')),
        apply: transaction('frontend', ({ lock, fresh }) =>
          ports.publishFrontend({ admitted, lock, unpublished: fresh.host.backend?.state === 'held' }),
        ),
      },
      'owner-setup': {
        observe: kind => observedPhase('owner-setup', kind, () => look('owner-setup')),
        apply: transaction('owner-setup', ({ lock, fresh }) =>
          withPrivateDirectory('codexia-owner-setup-', async directory => {
            const extraVarsFile = path.join(directory, 'vars.json');
            const { accessTeam, accessAudience, digest, resume = false } = request.ownerSetup ?? {};
            const issued = /^[a-f0-9]{64}$/u.test(fresh.host.database.ownerSetupCheckpoint?.grantBindingSha256 ?? '');
            // An issued grant is only republished: no key, digest or Access binding is accepted, and a new grant is never issued.
            if (
              resume
                ? !issued || accessTeam || accessAudience || digest
                : fresh.host.database.ownerSetupCheckpoint?.grantBindingSha256 !== null ||
                  !/^[a-z0-9][a-z0-9-]{0,61}$/u.test(accessTeam ?? '') ||
                  !/^[a-f0-9]{64}$/u.test(accessAudience ?? '') ||
                  !/^[a-f0-9]{64}$/u.test(digest ?? '')
            )
              throw new Error('Invalid Owner enrollment binding');
            fs.writeFileSync(
              extraVarsFile,
              JSON.stringify({
                codexia_owner_setup_operation: resume ? 'owner-setup-resume' : 'owner-setup',
                codexia_owner_setup_approved: true,
                codexia_owner_setup_edge_approved: true,
                // The setup API proves each request passed this Access application (signed assertion, no IP trust).
                ...(resume
                  ? {}
                  : {
                      codexia_owner_setup_access_team: accessTeam,
                      codexia_owner_setup_access_aud: accessAudience,
                      codexia_owner_setup_digest: digest,
                    }),
                codexia_auth_bootstrap_image: admitted.certificate.image,
                codexia_expected_owner_secret_set_sha256: digestEvidence(fresh.host.topology.secretHashes),
                codexia_expected_owner_setup_checkpoint: {
                  ...fresh.host.database.ownerSetupCheckpoint,
                  settingsSha256: fresh.host.database.settingsSha256 ?? null,
                },
                ...ownerSetupFrontendBindings(candidateFrontend.identity, fresh.edge.origin),
                codexia_host_lock_holder_pid: process.pid,
              }),
              { mode: 0o600, flag: 'wx' },
            );
            await ports.ansible.playbook('prepare-owner-activation.yml', { target, extraVarsFile }, lock);
          }),
        ),
      },
      'prepare-activation': {
        observe: kind => observedPhase('prepare-activation', kind, () => look('prepare-activation')),
        // The existing canonical `--prepare-activation` operation (the same playbook the protected Actions mode runs). It never
        // issues a grant: the enrolled owner and the approved OAuth clients are verified, the setup-only writer is closed and the
        // owner subject is fixed. The exact-plan checkpoint and secret identities bind it to the state the operator reviewed.
        apply: transaction('prepare-activation', ({ lock, fresh }) =>
          withPrivateDirectory('codexia-prepare-activation-', async directory => {
            const extraVarsFile = path.join(directory, 'vars.json');
            fs.writeFileSync(
              extraVarsFile,
              JSON.stringify({
                codexia_owner_setup_operation: 'prepare-activation',
                codexia_owner_setup_approved: true,
                codexia_owner_setup_edge_approved: false,
                codexia_auth_bootstrap_image: admitted.certificate.image,
                codexia_expected_owner_secret_set_sha256: digestEvidence(fresh.host.topology.secretHashes),
                codexia_expected_owner_setup_checkpoint: {
                  ...fresh.host.database.ownerSetupCheckpoint,
                  settingsSha256: fresh.host.database.settingsSha256 ?? null,
                },
                ...ownerSetupFrontendBindings(candidateFrontend.identity, fresh.edge.origin),
                codexia_host_lock_holder_pid: process.pid,
              }),
              { mode: 0o600, flag: 'wx' },
            );
            await ports.ansible.playbook('prepare-owner-activation.yml', { target, extraVarsFile }, lock);
          }),
        ),
      },
      'backend-hold': {
        observe: kind => observedPhase('backend-hold', kind, () => look('backend-hold')),
        apply: deployBackend('backend-hold'),
      },
      backend: {
        observe: kind => observedPhase('backend', kind, () => look('backend')),
        apply: deployBackend('backend'),
      },
    },
    (phase, error) => {
      errors[phase] = error?.message ?? String(error);
      // Only stable, non-secret failure facts leave the engine: the reason code and the failing Ansible task.
      failures[phase] = {
        code: typeof error?.code === 'string' ? error.code : null,
        task: typeof error?.task === 'string' ? error.task : null,
        diagnostic: error?.diagnostic && typeof error.diagnostic === 'object' ? error.diagnostic : null,
      };
    },
  );
  const verified = phases.every(phase => results[phase] === 'VERIFIED');
  return {
    verdict: verified ? 'VERIFIED' : phases.some(phase => results[phase] === 'FAILED') ? 'FAILED' : 'UNKNOWN',
    ...(phases.includes('owner-setup') ? { ownerGrantIssued: completed.has('owner-setup') } : {}),
    selected: phases,
    applied: [...applied],
    phases: results,
    errors,
    failures,
  };
}
