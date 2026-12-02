import { approvalDigest } from './approvals.mjs';
import { digestEvidence } from '../preflight/evidence-digest.mjs';

/** What an operator approves: the plan without its volatile timestamps, so a digest shown by `plan` still matches the later run. */
export const stablePlanDigest = plan => digestEvidence({ ...plan, window: plan.window ? { ...plan.window, id: null, notBefore: null, notAfter: null } : null,
  observation: { ...plan.observation, observedAt: null } });

/**
 * The guided Local Bootstrap session. It owns only the operator-facing control flow: environment check, verified
 * Release, target identity, observation → plan → one approval → one stage, and the report. Every change goes through
 * the common deployment engine (`runDeployment`) or, for Cloudflare convergence, the engine's own OpenTofu transaction
 * functions under the engine's host lock. Nothing here talks to Cloudflare, Ansible or the host directly: those are the
 * injected `deps`, wired to the real implementations in `bootstrap.mjs`.
 */

export const EXIT = Object.freeze({ OK: 0, FAILED: 1, NEEDS_ACTION: 2, UNKNOWN: 3 });

export class NeedsAction extends Error {
  constructor(code, message, next) { super(message); this.code = code; this.next = next; }
}

/** Route → engine request shape. R4 never carries Frontend publication; R5 only the Frontend; R6 only the Backend. */
const ROUTES = Object.freeze({
  R4: { label: 'R4 基盤準備', mode: 'bootstrap', changes: { hostConfig: true } },
  R5: { label: 'R5 初回Frontend公開・Owner登録', mode: 'bootstrap', bootstrapMode: 'publish-frontend', changes: { frontend: true } },
  R6: { label: 'R6 Backend有効化', mode: 'activation', changes: { backend: true } },
  R8: { label: 'R8 通常更新', mode: 'update', changes: { frontend: true, backend: true } },
});

const sorted = value => [...value].sort();

/** The stage a plan leads to, or null when the plan is blocked (R0) or outside this entry point (recovery routes). */
/** A plan whose only blocker is the pending approval is executable: its candidate route is the route. */
export const routeOf = plan => (plan.blockers.every(code => code === 'approval-required') ? plan.candidateRoute : 'R0');
export const stageOf = plan => ROUTES[routeOf(plan)] ?? null;

export function describePlan(plan, planSha256) {
  const { state } = plan.observation;
  const route = ROUTES[routeOf(plan)];
  return [
    `経路: ${route ? route.label : `${routeOf(plan)}（実行不可）`}`,
    `状態: ${Object.entries(state).map(([axis, value]) => `${axis}=${value}`).join(' ')}`,
    `変更軸: ${plan.observation.changeAxes.join(', ') || 'なし'}`,
    `必要な承認: ${plan.requiredApprovals.join(', ') || 'なし'}`,
    ...(plan.blockers.filter(code => code !== 'approval-required').length ? [`阻害要因: ${plan.blockers.filter(code => code !== 'approval-required').join(', ')}`] : []),
    `plan sha256: ${planSha256}`,
  ];
}

/** Candidate evidence, observation and plan exactly as the engine will recompute them for the first transaction. */
function currentPlan({ deps, release, observed, intent, window, createPlan }) {
  return createPlan({
    host: observed.host, edge: observed.edge, hostPinSha256: observed.hostPinSha256,
    candidateBackend: release.admission.certificate,
    candidateFrontend: { identity: release.admission.frontend.identity, artifactDigest: release.admission.frontend.certifiedArchiveSha256 },
    authSchemas: deps.authSchemas, priorBackend: deps.priorBackend ?? null, intent, window,
    now: deps.clock(), context: deps.target,
  });
}

/** `install` until a Backend runs; an update afterwards. Recovery, adoption and restore are not routes of this entry point. */
const intentOf = observed => (observed.host?.backend?.state === 'running' ? 'update' : 'install');

const windowFor = (route, clock, minutes) => (route === 'R6'
  ? { id: `local-${clock().toISOString().slice(0, 19).replace(/[:T-]/gu, '')}`, notBefore: new Date(clock().getTime() - 60_000).toISOString(),
    notAfter: new Date(clock().getTime() + minutes * 60_000).toISOString() }
  : null);

function engineRequest({ route, plan, planSha256, release, observed, intent, window, deps, flags }) {
  const shape = ROUTES[route];
  const host = observed.host;
  const admission = { ...release.admission, mode: shape.mode, target: deps.target,
    ...(shape.mode === 'update' ? { installed: { image: host.backend.writer.image, identity: host.backend.writer.identity } } : {}),
    ...(shape.mode === 'bootstrap' ? {} : { deployedUiEpoch: observed.edge.frontend?.apiEpoch }) };
  return {
    admission,
    preflight: { intent, authSchemas: deps.authSchemas, priorBackend: deps.priorBackend ?? null, flags, window,
      ...(shape.bootstrapMode ? { bootstrapMode: shape.bootstrapMode } : {}),
      initializeDatabase: route === 'R4' && plan.requiredApprovals.includes('database-initialization'),
      approved: { plan, planSha256, approval: { planSha256, grants: [...plan.requiredApprovals] } } },
    changes: shape.changes, approvals: [],
    previousRelease: shape.mode === 'update' ? host.backend.writer.image : null,
    stateDirectory: deps.stateDirectory,
  };
}

const activationFlags = route => (route === 'R6' ? { initialInstall: true, databaseUse: true } : {});

/** Report the engine's verdict in the vocabulary of the contract: VERIFIED, FAILED, UNKNOWN, NOT_RUN. */
function reportVerdict(ui, result) {
  for (const [phase, state] of Object.entries(result.phases)) ui.notice(`  ${phase}: ${state}${result.errors[phase] ? ` — ${result.errors[phase]}` : ''}`);
  ui.notice(`結果: ${result.verdict}`);
  return result.verdict === 'VERIFIED' ? EXIT.OK : result.verdict === 'FAILED' ? EXIT.FAILED : EXIT.UNKNOWN;
}

/**
 * Cloudflare convergence for the approved Account/Zone: observe real resources, adopt (import) what exists, create only
 * what was observed absent and apply only the per-address changes the operator named. One engine transaction under the
 * host lock (host lock → State lock). A plan that needs anything else stops with the violations and no side effect.
 */
export async function convergeCloudflare({ deps, target }) {
  const { engine, infrastructure, ui } = deps;
  const token = await deps.cloudflare.token('infrastructure');
  const observer = infrastructure.observer(token);
  const observation = await observer.observe(target);
  const config = infrastructure.config(token);
  const allow = { create: observation.absent, update: deps.allow.update, rotate: deps.allow.rotate, delete: deps.allow.delete };
  const base = { variables: infrastructure.variables, approvedTarget: target, observe: () => observer.observe(target), contract: infrastructure.contract, allow };
  const preview = await engine.withHostLock(deps.stateDirectory, async lock => {
    try { return await engine.changeInfrastructure(lock, config, { ...base, allow: {} }); } catch (error) {
      if (error?.result?.violations) return { status: 'REVIEW', violations: error.result.violations };
      throw error;
    }
  });
  if (preview.status === 'NOOP') { ui.notice('Cloudflare: 宣言どおり収束済み（変更なし）'); return 'NOOP'; }
  const adopt = Object.keys(observation.existing);
  const proposal = { target, adopt: sorted(adopt), create: sorted(observation.absent), update: sorted(allow.update), rotate: sorted(allow.rotate), delete: sorted(allow.delete) };
  const approved = await ui.approve({ id: 'cloudflare-change', title: 'Cloudflare資源の宣言的収束（OpenTofu）', binding: proposal,
    details: [`Account ${target.accountId} / Zone ${target.zoneId}`, `既存資源をStateへ取り込み: ${proposal.adopt.length}`,
      `不在を観測して新規作成: ${proposal.create.length}`, `個別承認した更新: ${proposal.update.join(', ') || 'なし'}`,
      `承認digest: ${approvalDigest('cloudflare-change', proposal)}`] });
  if (!approved) throw new NeedsAction('NOT_APPROVED', 'Cloudflare変更が承認されなかった。変更なし', '承認して再実行');
  return engine.withHostLock(deps.stateDirectory, async lock => {
    const imported = await engine.importObservedResources(lock, config, { variables: infrastructure.variables, approvedTarget: target,
      observation: await observer.observe(target), imports: (seen, state) => observer.plannedImports({ observation: seen, state }) });
    const applied = await engine.changeInfrastructure(lock, config, base);
    ui.notice(`Cloudflare: import=${imported.status} apply=${applied.status}`);
    return applied.status;
  });
}

/**
 * One guided session. `command`: doctor (read-only environment), plan (read-only plan), run (one approved stage).
 * Returns the exit status; the reason and next action are always reported through `deps.ui`.
 */
export async function runLocalBootstrap({ command, deps }) {
  const { ui } = deps;
  let release = null;
  try {
    const checks = await deps.checkEnvironment();
    for (const check of checks) ui.notice(`[${check.status}] ${check.id}: ${check.detail}${check.status === 'OK' ? '' : ` → ${check.remedy}`}`);
    const missing = checks.filter(check => check.status !== 'OK');
    if (command === 'doctor') return missing.length ? EXIT.NEEDS_ACTION : EXIT.OK;
    if (missing.length) { ui.notice('停止: 不足条件を解消してから再実行する'); return EXIT.NEEDS_ACTION; }

    release = await deps.acquireRelease();
    ui.notice(`認定Release検証済み: source ${release.summary.sourceSha.slice(0, 12)} / Backend ${release.summary.backendImage} / Frontend sha256 ${release.summary.frontendSha256.slice(0, 12)}`);
    const target = await deps.cloudflare.select();
    ui.notice(`対象: Account ${target.accountId} / Zone ${target.zoneId}（実観測で確認済み）`);

    const observed = await deps.observeWorld();
    const intent = intentOf(observed);
    const first = currentPlan({ deps, release, observed, intent, window: null, createPlan: deps.createPlan });
    const route = routeOf(first.plan);
    const window = windowFor(route, deps.clock, deps.windowMinutes ?? 60);
    const { plan, planSha256 } = window ? currentPlan({ deps, release, observed, intent, window, createPlan: deps.createPlan }) : first;
    for (const line of describePlan(plan, planSha256)) ui.notice(line);
    const planRoute = routeOf(plan);
    if (!ROUTES[planRoute]) {
      ui.notice('停止: この状態はローカルBootstrapの通常経路（R4/R5/R6/R8）ではない。観測と阻害要因を確認する');
      return EXIT.NEEDS_ACTION;
    }
    if (plan.noOp) { ui.notice('変更なし: 収束済み'); return EXIT.OK; }
    if (command === 'plan') return EXIT.OK;

    const approved = await ui.approve({ id: planRoute.toLowerCase(), title: ROUTES[planRoute].label, binding: stablePlanDigest(plan),
      details: [...describePlan(plan, planSha256), `承認digest: ${approvalDigest(planRoute.toLowerCase(), stablePlanDigest(plan))}`] });
    if (!approved) { ui.notice('停止: 承認されなかった。変更は行っていない'); return EXIT.NEEDS_ACTION; }

    const request = engineRequest({ route: planRoute, plan, planSha256, release, observed, intent, window, deps, flags: activationFlags(planRoute) });
    const result = await deps.engine.runDeployment({ request, ports: deps.ports, clock: deps.clock });
    const status = reportVerdict(ui, result);
    if (status !== EXIT.OK) return status;
    if (planRoute === 'R4') {
      ui.notice('R4完了。Cloudflare資源の収束は別承認（cloudflare-change）。続けて実行する');
      await convergeCloudflare({ deps, target });
    }
    ui.notice(`次の段階は新しい実観測と別承認で開始する（再実行: bootstrap run）`);
    return EXIT.OK;
  } catch (error) {
    if (error instanceof NeedsAction) { ui.notice(`停止[${error.code}]: ${error.message}${error.next ? ` → ${error.next}` : ''}`); return EXIT.NEEDS_ACTION; }
    ui.notice(`失敗: ${error?.message ?? String(error)}`);
    return EXIT.FAILED;
  } finally {
    const closed = await Promise.allSettled([deps.cloudflare?.close?.(), release?.cleanup?.()]);
    const credentials = closed[0].status === 'fulfilled' ? closed[0].value : null;
    if (credentials?.unknown?.length) ui.notice(`警告: 失効を確認できない一時Tokenがある (${credentials.unknown.length})。Cloudflare Account tokenで確認する`);
  }
}
