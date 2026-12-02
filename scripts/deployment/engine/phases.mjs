import assert from 'node:assert/strict';

/** Fixed execution order (sequence: host config → Cloudflare IaC → Frontend Version → Backend activation). */
export const PHASES = Object.freeze(['host-config', 'cloudflare', 'frontend', 'backend']);
export const ANSIBLE_STAGES = Object.freeze(['host', 'secrets', 'base']);

/**
 * Select the phases one change needs. An ordinary application update never includes `cloudflare`: OpenTofu runs only
 * for an HCL change, dedicated drift repair or a credential refresh, each approved explicitly.
 */
export function selectPhases({ changes, approvals = [] }) {
  const wanted = { 'host-config': changes.hostConfig === true, cloudflare: changes.cloudflare === true,
    frontend: changes.frontend === true, backend: changes.backend === true };
  if (wanted.cloudflare) assert.ok(approvals.includes('cloudflare-change'), 'Cloudflare IaC change needs its own approval');
  const phases = PHASES.filter(phase => wanted[phase]);
  assert.ok(phases.length > 0, 'No deployment change requested');
  return phases;
}

/** Ansible stages keep the existing `host → secrets → base` order and are never reordered or interleaved. */
export function ansibleStages(requested) {
  const stages = ANSIBLE_STAGES.filter(stage => requested.includes(stage));
  assert.ok(requested.every(stage => ANSIBLE_STAGES.includes(stage)) && stages.length === requested.length &&
    stages.every((stage, index) => stage === requested[index]), 'Ansible stages must follow host → secrets → base');
  return stages;
}

export function ansibleCommand({ inventory, stage, target, extraVarsFile }) {
  assert.ok(ANSIBLE_STAGES.includes(stage) || ['bootstrap', 'connector', 'deploy'].includes(stage), 'Unsupported Ansible stage');
  const args = ['-i', inventory, 'deploy/ansible/site.yml', '-e', `codexia_stage=${stage}`];
  if (extraVarsFile) args.push('--extra-vars', '@' + extraVarsFile);
  return { program: 'ansible-playbook', args, env: {
    CODEXIA_TARGET_REPOSITORY: target.repository,
    CODEXIA_TARGET_REPOSITORY_ID: String(target.repositoryId),
    CODEXIA_TARGET_OWNER_ID: String(target.ownerId),
  } };
}

/**
 * Observation-driven execution. Each phase observes first, so a resumed run skips converged phases, re-observes
 * after acting and stops (never retries) on anything unknown. Handlers are the existing components.
 * Results are VERIFIED, FAILED, UNKNOWN or NOT_RUN; nothing is retried or recreated unconditionally.
 */
export class StateUnknown extends Error {
  constructor(message = 'The observed state is unknown') { super(message); }
}

export async function runPhases(phases, handlers, onError = () => {}) {
  const results = Object.fromEntries(PHASES.map(phase => [phase, 'NOT_RUN']));
  for (const phase of phases) {
    const handler = handlers[phase];
    assert.ok(handler?.observe && handler.apply, `Missing component for ${phase}`);
    let observed = await handler.observe();
    if (observed === 'converged') { results[phase] = 'VERIFIED'; continue; }
    if (observed !== 'pending') { results[phase] = 'UNKNOWN'; break; }
    try { await handler.apply(); } catch (error) { onError(phase, error); results[phase] = error instanceof StateUnknown ? 'UNKNOWN' : 'FAILED'; break; }
    observed = await handler.observe('after');
    results[phase] = observed === 'converged' ? 'VERIFIED' : 'UNKNOWN';
    if (results[phase] !== 'VERIFIED') break;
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
  assert.ok(live === previousRelease || live === targetRelease, 'Live release matches neither the previous nor the target release');  // previousRelease is null for a first activation (nothing live)
  return live === targetRelease ? 'converged' : 'pending';
}
