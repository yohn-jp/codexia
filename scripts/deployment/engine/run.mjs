import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { admitCertifiedDeployment } from './admission.mjs';
import { admitBackendActivation, admitBackendAdoption, admitBackendRecovery } from './backend-admission.mjs';
import { withHostLock } from './lock.mjs';
import { ansibleCommand, ansibleStages, reconcileLifecycle, runPhases, selectPhases } from './phases.mjs';
import { changeInfrastructure } from './tofu.mjs';
import { isDeepStrictEqual } from 'node:util';
import { planFromObservations, publicFrontendEvidence } from '../preflight/observe.mjs';
import { assertDeploymentPlanApproval } from '../preflight/plan.mjs';

/** Closed-environment Ansible runner (a port: tests and the local Bootstrap can substitute the binary). */
export function ansibleRunner({ binary = 'ansible-playbook', repositoryRoot, inventory, baseEnvironment, extraVarsFile }) {
  return {
    run(stage, target, lock) {
      const { program, args, env } = ansibleCommand({ inventory, stage, target, extraVarsFile });
      return new Promise((resolve, reject) => {
        const child = spawn(binary === 'ansible-playbook' ? program : binary, args, { cwd: repositoryRoot,
          env: { ...baseEnvironment, ...env }, stdio: lock ? lock.stdio : ['ignore', 'pipe', 'pipe'] });
        child.stdout.resume(); child.stderr.resume();
        child.on('error', reject);
        child.on('close', code => (code === 0 ? resolve() : reject(new Error(`Ansible stage ${stage} failed`))));
      });
    },
  };
}

const preflightModes = Object.freeze({ activation: admitBackendActivation, adoption: admitBackendAdoption, recovery: admitBackendRecovery });

/**
 * The canonical deployment entry point, independent of the execution origin.
 *
 *   Admission (pure, no side effect) → Preflight (fresh observation, exact-plan approval) → per-phase transaction
 *   under the host lock → re-observation → verdict.
 *
 * request: { admission, preflight, changes, approvals, ansibleStages, stateDirectory, infrastructure }
 * ports:   { observe(), ansible: { run(stage, target, lock?) }, lifecycle: { journalPresent(), recover(), observeRelease() },
 *            publishFrontend(context) }
 * Lock ownership: the engine holds the host lock for host-config, cloudflare and frontend; the `deploy` stage runs
 * through lifecycle.mjs, which owns its own whole-transaction host lock, so the engine never nests it.
 */
export async function runDeployment({ request, ports, now = new Date() }) {
  const admitted = await admitCertifiedDeployment(request.admission);
  const phases = selectPhases({ changes: request.changes, approvals: request.approvals });
  const stages = ansibleStages(request.ansibleStages ?? ['host', 'secrets', 'base']);
  assert.ok(!('codexia_backup_runtime_approved' in (request.ansibleExtraVars ?? {})),
    'The backup runtime owns its own host lock and is not an engine stage');

  const observe = async () => {
    const { host, edge, hostPinSha256 } = await ports.observe();
    const { candidate, intent, window = null, preservationReceipt = null } = request.preflight;
    const result = planFromObservations({ host, edge, hostPinSha256, candidateBackend: request.admission.certificate,
      candidateFrontend: candidate.frontend, authSchemas: candidate.authSchemas, priorBackend: candidate.priorBackend ?? null,
      intent, window, preservationReceipt, now, context: admitted.target });
    return { host, edge, plan: result.plan, state: result.plan.observation.state };
  };

  // Preflight: nothing below runs unless the reviewed plan still matches a fresh observation.
  const before = await observe();
  const { mode, approved, flags = {} } = request.preflight;
  if (mode === 'update') assertDeploymentPlanApproval({ ...approved, current: before.plan, now });
  else {
    assert.ok(preflightModes[mode], 'Unknown preflight mode');
    preflightModes[mode]({ deployment: approved, current: before.plan, host: before.host, flags, now });
  }

  const target = admitted.target;
  const owned = request.stateDirectory;
  const results = await runPhases(phases, {
    'host-config': {
      observe: async () => { const { state } = await observe(); return state.H === 'ready' && state.D === 'compatible' ? 'converged' : 'pending'; },
      apply: () => withHostLock(owned, async lock => { for (const stage of stages) await ports.ansible.run(stage, target, lock); }),
    },
    cloudflare: (() => {
      let done = false;
      return {
        observe: async () => (done ? 'converged' : 'pending'),
        apply: () => withHostLock(owned, async lock => {
          const result = await changeInfrastructure(lock, request.infrastructure.config, request.infrastructure.change);
          done = ['NOOP', 'APPLIED'].includes(result.status);
        }),
      };
    })(),
    frontend: {
      observe: async () => {
        const { edge, state } = await observe();
        return state.F === 'compatible' && edge?.frontend && isDeepStrictEqual(publicFrontendEvidence(edge.frontend),
          publicFrontendEvidence(request.preflight.candidate.frontend.identity)) ? 'converged' : 'pending';
      },
      apply: () => withHostLock(owned, lock => ports.publishFrontend({ admitted, lock })),
    },
    backend: {
      observe: async () => {
        const verdict = await reconcileLifecycle({ journalPresent: await ports.lifecycle.journalPresent(), recover: ports.lifecycle.recover,
          observeRelease: ports.lifecycle.observeRelease, previousRelease: request.previousRelease, targetRelease: admitted.backend.image });
        return verdict === 'converged' && (await observe()).state.B === 'compatible' ? 'converged' : 'pending';
      },
      apply: () => ports.ansible.run('deploy', target, null),
    },
  });
  const verified = phases.every(phase => results[phase] === 'VERIFIED');
  return { verdict: verified ? 'VERIFIED' : phases.some(phase => results[phase] === 'FAILED') ? 'FAILED' : 'UNKNOWN', phases: results };
}
