import assert from 'node:assert/strict';
import { targetEnvironment } from './ansible-process.mjs';

export { targetEnvironment };

/** Fixed execution order (sequence: host config → Frontend Version → Backend activation). OpenTofu is not an engine phase. */
// `backend-hold` exists only for an approved API epoch step: it proves the candidate and keeps publication closed, so
// that the Frontend switches before `backend` publishes the new pair.
export const PHASES = Object.freeze(['host-config', 'backend-hold', 'frontend', 'owner-setup', 'prepare-activation', 'backend']);
export const ANSIBLE_STAGES = Object.freeze(['host', 'secrets', 'base']);
/** Every `codexia_stage` the one `site.yml` accepts (its first assertion); the local inventory and the command builder share this list. */
export const SITE_STAGES = Object.freeze([
  'inspect',
  'bootstrap',
  'connector',
  'host',
  'secrets',
  'base',
  'auth-runtime',
  'deploy',
  'restore-drill',
]);

/** Select the phases one change needs. */
export function selectPhases({ changes }) {
  const wanted = {
    'host-config': changes.hostConfig === true,
    'backend-hold': changes.backendHold === true,
    frontend: changes.frontend === true,
    'owner-setup': changes.ownerSetup === true,
    'prepare-activation': changes.prepareActivation === true,
    backend: changes.backend === true,
  };
  const phases = PHASES.filter(phase => wanted[phase]);
  assert.ok(phases.length > 0, 'No deployment change requested');
  return phases;
}

/** Ansible stages keep the existing `host → secrets → base` order and are never reordered or interleaved. */
export function ansibleStages(requested) {
  const stages = ANSIBLE_STAGES.filter(stage => requested.includes(stage));
  assert.ok(
    requested.every(stage => ANSIBLE_STAGES.includes(stage)) &&
      stages.length === requested.length &&
      stages.every((stage, index) => stage === requested[index]),
    'Ansible stages must follow host → secrets → base',
  );
  return stages;
}

/** A protected operator playbook (the same one the Actions `owner-setup` mode runs), with the same target identity environment. */
export function playbookCommand({ inventory, playbook, target, extraVarsFile }) {
  assert.ok(['follow-backup-release.yml', 'prepare-owner-activation.yml'].includes(playbook), 'Unsupported operator playbook');
  return {
    program: 'ansible-playbook',
    args: ['-i', inventory, `deploy/ansible/${playbook}`, ...(extraVarsFile ? ['--extra-vars', `@${extraVarsFile}`] : [])],
    env: targetEnvironment(target),
  };
}

export function ansibleCommand({ inventory, stage, target, extraVarsFile }) {
  assert.ok(SITE_STAGES.includes(stage), 'Unsupported Ansible stage');
  const args = ['-i', inventory, 'deploy/ansible/site.yml', '-e', `codexia_stage=${stage}`];
  if (extraVarsFile) args.push('--extra-vars', `@${extraVarsFile}`);
  return { program: 'ansible-playbook', args, env: targetEnvironment(target) };
}

/**
 * Observation-driven execution. Each phase observes first, so a resumed run skips converged phases, re-observes
 * after acting and stops (never retries) on anything unknown, whether an observation reports it or throws it.
 * Handlers are the existing components.
 * Results are VERIFIED, FAILED, UNKNOWN or NOT_RUN; nothing is retried or recreated unconditionally.
 */
export class StateUnknown extends Error {
  constructor(message = 'The observed state is unknown') {
    super(message);
  }
}

export async function runPhases(phases, handlers, onError = () => {}) {
  const results = Object.fromEntries(PHASES.map(phase => [phase, 'NOT_RUN']));
  for (const phase of phases) {
    const handler = handlers[phase];
    assert.ok(handler?.observe && handler.apply, `Missing component for ${phase}`);
    // An observation that could not be made is this phase's UNKNOWN: the earlier results are not lost.
    const observe = async kind => {
      try {
        return await handler.observe(kind);
      } catch (error) {
        if (!(error instanceof StateUnknown)) throw error;
        onError(phase, error);
        return 'unknown';
      }
    };
    let observed = await observe();
    if (observed === 'converged') {
      results[phase] = 'VERIFIED';
      continue;
    }
    if (observed !== 'pending') {
      results[phase] = 'UNKNOWN';
      if (await handler.continueAfterFailure?.()) continue;
      break;
    }
    try {
      await handler.apply();
    } catch (error) {
      onError(phase, error);
      results[phase] = error instanceof StateUnknown ? 'UNKNOWN' : 'FAILED';
      if (await handler.continueAfterFailure?.()) continue;
      break;
    }
    observed = await observe('after');
    results[phase] = observed === 'converged' ? 'VERIFIED' : 'UNKNOWN';
    if (results[phase] !== 'VERIFIED' && !(await handler.continueAfterFailure?.())) break;
  }
  return results;
}

/**
 * Lifecycle journal vs. real state. A present journal means an interrupted transaction: native recovery runs under
 * the host lock first, then the live release must equal the previous or the target release, else stop.
 */
export async function reconcileLifecycle({ journalPresent, recover, observeRelease, previousRelease, targetRelease }) {
  if (journalPresent) await recover();
  const live = await observeRelease();
  assert.ok(live === previousRelease || live === targetRelease, 'Live release matches neither the previous nor the target release'); // previousRelease is null for a first activation (nothing live)
  return live === targetRelease ? 'converged' : 'pending';
}
