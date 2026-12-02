import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { admitCertifiedDeployment } from './admission.mjs';
import { bootstrapAnsibleVariables, deployAnsibleVariables } from './ansible-vars.mjs';
import { admitBackendActivation, admitBackendAdoption, admitBackendRecovery } from './backend-admission.mjs';
import { withHostLock } from './lock.mjs';
import { StateUnknown, reconcileLifecycle, runPhases, selectPhases } from './phases.mjs';
import { changeInfrastructure, withPrivateDirectory } from './tofu.mjs';
import { admitBootstrap } from '../bootstrap/admission.mjs';
import { planFromObservations, publicFrontendEvidence } from '../preflight/observe.mjs';
import { assertDeploymentPlanApproval, assertDeploymentPlanBinding } from '../preflight/plan.mjs';

const activationModes = Object.freeze({ activation: admitBackendActivation, adoption: admitBackendAdoption, recovery: admitBackendRecovery });
const axisUnknown = (state, axes) => axes.some(axis => state[axis] === 'unknown');

/**
 * The canonical deployment entry point, independent of the execution origin.
 *
 *   Admission (pure) → Preflight (fresh observation, exact-plan approval) → per phase: host lock, then the approval
 *   and observation are checked again under the lock, then the change → re-observation → verdict.
 *
 * request: { admission (incl. mode), preflight, changes, approvals, stateDirectory, infrastructure, previousRelease }
 * ports:   { observe() → {host, edge, hostPinSha256, authSchemaQuery?}, ansible: { run(stage, {target, extraVarsFile}, lock?) },
 *            lifecycle: { journalPresent(), recover(), observeRelease() }, publishFrontend({admitted, lock}) }
 * The Frontend candidate, the Backend image, the certificate file, the Ansible stages and the activation evidence are
 * all derived from the admitted evidence; nothing else can name them. Lock ownership: the engine holds the host lock
 * for host-config, OpenTofu and Frontend publication; `deploy` runs through lifecycle.mjs, which owns its own
 * whole-transaction lock, so the engine re-checks approval immediately before it and never nests the lock.
 * `clock` supplies the current time at every observation, approval check and re-observation.
 */
export async function runDeployment({ request, ports, clock = () => new Date() }) {
  const admitted = await admitCertifiedDeployment(request.admission);
  const { mode } = admitted;
  const phases = selectPhases({ changes: request.changes, approvals: request.approvals });
  assert.ok(!phases.includes('host-config') || mode === 'bootstrap', 'Host configuration is only admitted for the bootstrap route');
  assert.ok(!phases.includes('backend') || mode !== 'bootstrap', 'The bootstrap route does not activate the ordinary Backend');
  const { preflight: input } = request;
  const target = admitted.target;
  const owned = request.stateDirectory;
  const candidateFrontend = { identity: admitted.frontend.identity, artifactDigest: admitted.frontend.archiveSha256 };

  const observeState = async () => {
    const observation = await ports.observe();
    const now = clock();
    const result = planFromObservations({ ...observation, candidateBackend: admitted.certificate, candidateFrontend,
      authSchemas: input.authSchemas, priorBackend: input.priorBackend ?? null, intent: input.intent,
      window: input.window ?? null, preservationReceipt: input.preservationReceipt ?? null, now, context: target });
    return { ...observation, plan: result.plan, state: result.plan.observation.state, now };
  };

  const normalized = fresh => JSON.stringify({ ...fresh.plan.observation, observedAt: null });
  class ExternalChange extends Error {
    constructor() { super('The observed state differs from the last verified checkpoint: another operation changed it'); }
  }

  // The first mutation needs the exact reviewed plan against a fresh observation (mode-specific). Later phases of the
  // same run must start from exactly the state this run verified after the previous phase (an external change is
  // rejected, this run's own change is the new baseline) and keep the plan's approval and window valid.
  const preflight = async () => {
    const fresh = await observeState();
    const { approved, flags = {} } = input;
    if (checkpoint !== null) {
      assertDeploymentPlanBinding({ plan: approved.plan, planSha256: approved.planSha256, approval: approved.approval, now: fresh.now });
      if (normalized(fresh) !== checkpoint) throw new ExternalChange();
      return { ...fresh, evidence: firstEvidence?.evidence ?? null, admission: firstEvidence?.admission, ansibleVariables: firstEvidence?.ansibleVariables };
    }
    if (mode === 'update') {
      assertDeploymentPlanApproval({ ...approved, current: fresh.plan, now: fresh.now });
      return { ...fresh, evidence: null };
    }
    if (mode === 'bootstrap') {
      const admission = admitBootstrap({ mode: input.bootstrapMode ?? 'bootstrap', plan: approved.plan, planSha256: approved.planSha256,
        current: fresh.plan, topology: fresh.host.topology, initializeDatabase: input.initializeDatabase === true,
        resumeAuthOnly: input.resumeAuthOnly === true, now: fresh.now });
      return { ...fresh, admission, ansibleVariables: bootstrapAnsibleVariables({ admission, host: fresh.host, plan: fresh.plan, candidateFrontend, edge: fresh.edge }) };
    }
    if (mode === 'activation') {
      assert.equal(fresh.host.database?.setupImage, admitted.certificate.image, 'First activation must use the certified owner setup image');
    }
    const evidence = activationModes[mode]({ deployment: approved, current: fresh.plan, host: fresh.host, flags, now: fresh.now });
    return { ...fresh, evidence: mode === 'activation' ? evidence : { ...evidence, authSchemaQuery: fresh.authSchemaQuery } };
  };

  let admittedStages = [];
  // After a phase, the verified post-change observation is the checkpoint: the next phase may only start from exactly it.
  let checkpoint = null;
  let firstEvidence = null;
  const phaseState = (phase, fresh) => {
    const { state, edge } = fresh;
    if (phase === 'host-config') {
      if (axisUnknown(state, ['H', 'D'])) return 'unknown';
      if (admittedStages.length === 0) return 'converged';
      return state.H === 'ready' && state.D === 'compatible' && (!admittedStages.includes('auth-runtime') || state.A !== 'absent') ? 'converged' : 'pending';
    }
    if (phase === 'frontend') {
      if (axisUnknown(state, ['F'])) return 'unknown';
      return state.F === 'compatible' && edge?.frontend && isDeepStrictEqual(publicFrontendEvidence(edge.frontend), publicFrontendEvidence(candidateFrontend.identity))
        ? 'converged' : 'pending';
    }
    if (phase === 'backend') {
      if (axisUnknown(state, ['B', 'T'])) return 'unknown';
      return state.B === 'compatible' && fresh.host.backend?.writer?.image === admitted.certificate.image && state.T === 'none' ? 'converged' : 'pending';
    }
    return 'pending';
  };

  // Before the first mutation, nothing is changed unless the reviewed plan matches a fresh observation.
  firstEvidence = await preflight();
  admittedStages = firstEvidence.admission?.stages ?? [];

  const verdictOf = (phase, fresh, kind) => {
    if (kind === 'after') checkpoint = normalized(fresh);
    else if (checkpoint !== null && normalized(fresh) !== checkpoint) return 'unknown';
    return phaseState(phase, fresh);
  };

  // A mutation under the engine lock: re-observe and re-admit after the lock is held, so an operation that finished
  // (or an observation that turned unknown) between the first check and the lock is honoured without side effects.
  const underLock = (phase, mutate) => () => withHostLock(owned, async lock => {
    const fresh = await preflight();
    const verdict = phaseState(phase, fresh);
    if (verdict === 'unknown') throw new StateUnknown(`${phase} state is unknown under the host lock`);
    if (verdict === 'converged') return;
    await mutate({ lock, fresh });
  });

  const runAnsible = (stage, vars, lock) => withPrivateDirectory('codexia-ansible-', async directory => {
    const extraVarsFile = path.join(directory, 'vars.json');
    fs.writeFileSync(extraVarsFile, JSON.stringify(vars), { mode: 0o600, flag: 'wx' });
    await ports.ansible.run(stage, { target, extraVarsFile }, lock);
  });

  const errors = {};
  const results = await runPhases(phases, {
    'host-config': {
      observe: async kind => verdictOf('host-config', await observeState(), kind),
      apply: underLock('host-config', ({ lock, fresh }) => runAnsible('bootstrap', fresh.ansibleVariables, lock)),
    },
    cloudflare: (() => {
      let done = false;
      return {
        observe: async kind => verdictOf('cloudflare', await observeState(), kind) === 'unknown' ? 'unknown' : (done ? 'converged' : 'pending'),
        apply: () => withHostLock(owned, async lock => {
          await preflight();
          const result = await changeInfrastructure(lock, request.infrastructure.config, request.infrastructure.change);
          done = ['NOOP', 'APPLIED'].includes(result.status);
        }),
      };
    })(),
    frontend: {
      observe: async kind => verdictOf('frontend', await observeState(), kind),
      apply: underLock('frontend', ({ lock }) => ports.publishFrontend({ admitted, lock })),
    },
    backend: {
      observe: async kind => {
        const fresh = await observeState();
        const verdict = verdictOf('backend', fresh, kind);
        if (verdict === 'unknown') return 'unknown';
        return verdict === 'converged' && !(await ports.lifecycle.journalPresent()) ? 'converged' : 'pending';
      },
      apply: async () => {
        const verdict = await reconcileLifecycle({ journalPresent: await ports.lifecycle.journalPresent(), recover: ports.lifecycle.recover,
          observeRelease: ports.lifecycle.observeRelease, previousRelease: request.previousRelease, targetRelease: admitted.certificate.image });
        // lifecycle.mjs owns the deploy transaction lock; approval is re-checked immediately before handing over.
        const fresh = await preflight();
        if (verdict === 'converged' && phaseState('backend', fresh) === 'converged') return;
        if (phaseState('backend', fresh) === 'unknown') throw new StateUnknown('backend state is unknown');
        await withPrivateDirectory('codexia-certificate-', async directory => {
          const certificateFile = path.join(directory, 'certificate.json');
          fs.writeFileSync(certificateFile, JSON.stringify(admitted.certificate), { mode: 0o600, flag: 'wx' });
          const vars = deployAnsibleVariables({ admitted, certificateFile, flags: input.flags, evidence: fresh.evidence,
            deployedUiEpoch: admitted.deployedUiEpoch });
          await runAnsible('deploy', vars, null);
        });
      },
    },
  }, (phase, error) => { errors[phase] = error?.message ?? String(error); });
  const verified = phases.every(phase => results[phase] === 'VERIFIED');
  return { verdict: verified ? 'VERIFIED' : phases.some(phase => results[phase] === 'FAILED') ? 'FAILED' : 'UNKNOWN', phases: results, errors };
}
