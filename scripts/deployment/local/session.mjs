import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeAccessAddress } from '../../release/frontend/initial-publication.mjs';
import { ownerSetupVerdict, registeredOwnerCheckpointReady } from '../engine/run.mjs';
import { describeChanges, stateResourceIds } from '../engine/tofu.mjs';
import { digestEvidence } from '../preflight/evidence-digest.mjs';
import { heldChange, installedBackend, r4PublicationUnmet } from '../preflight/observe.mjs';
import { deferredBackend, deferredBackendReasons } from '../preflight/plan.mjs';
import { approvalDigest } from './approvals.mjs';
import { closingPublicResources, retiredImportVariables, retiredProtocolResources } from './cloudflare-observer.mjs';
import { describeFailure, redactText } from './diagnostics.mjs';
import { environmentExit } from './environment.mjs';
import {
  describeApprovals,
  describeBlockers,
  describeImports,
  describePlanResources,
  describeState,
  describeWindow,
} from './operator-text.mjs';
import { reportChecks } from './presentation.mjs';
import { runTask, showLines, showNote } from './ui-helpers.mjs';

/** What an operator approves: the plan without its observation time. The approval window is part of it, so an approval never outlives or silently renews its window. */
export const stablePlanDigest = plan => digestEvidence({ ...plan, observation: { ...plan.observation, observedAt: null } });

/**
 * The guided Local Bootstrap session. It owns only the operator-facing control flow: environment check, verified
 * Release, target identity, fresh observation and an independently approved engine operation at each stage. Every change goes through
 * the common deployment engine (`runDeployment`) or, for Cloudflare convergence, the engine's own OpenTofu transaction
 * functions under the engine's host lock. Nothing here talks to Cloudflare, Ansible or the host directly: those are the
 * injected `deps`, wired to the real implementations in `bootstrap.mjs`.
 */

export const EXIT = Object.freeze({ OK: 0, FAILED: 1, NEEDS_ACTION: 2, UNKNOWN: 3, INTERRUPTED: 130 });

/**
 * Routes the playbook task names of the run in progress (the real process boundary, never an estimate) to the progress
 * line. The sink is detached afterwards so a late event never reaches a finished step.
 */
// The operator sees the Japanese name of the stage and how far it is, never the playbook's internal stage id or English task name.
const STAGE_TEXT = Object.freeze({
  observation: 'VM の状態を観測',
  'schema plan': 'データベース変更の事前確認',
  bootstrap: '基盤準備',
  host: 'ホスト設定',
  secrets: '秘密情報の準備',
  base: 'データベースの準備',
  'auth-runtime': '認証基盤の準備',
  connector: 'connector の配置',
  deploy: 'Backend の配備',
  'owner-setup.yml': 'Owner 登録の準備',
  'prepare-owner-activation.yml': 'Owner 有効化の準備',
  'follow-backup-release.yml': 'backup 実行主体の追従',
});
const stageText = label => STAGE_TEXT[label] ?? '配備処理';
async function withProgress(deps, update, fn) {
  if (!deps.progress) return fn();
  deps.progress.sink = event => update(`${stageText(event.label)}（${event.index} 番目の手順）`);
  try {
    return await fn();
  } finally {
    deps.progress.sink = null;
  }
}

/** Gate of the termination contract (lifecycle.mjs): after a stop request no new operation starts. */
const running = deps => deps.lifecycle?.assertRunning();

export class NeedsAction extends Error {
  constructor(code, message, next) {
    super(message);
    this.code = code;
    this.next = next;
  }
}

/** A stop whose real state could not be observed: exit 3 (UNKNOWN), never the safe-stop 2. */
export class UnknownState extends NeedsAction {}

export const probeRepairGuide = address =>
  `同じVM・State・公開先の設定で --allow-rotate '${address}' のみを指定して再実行し、資格限定のPlanを別承認してください。旧Tokenとそれに依存するActions資格は失効します`;

// The protected recovery roles have their own approvals and evidence. A normal bootstrap rerun cannot authorize them.
const RECOVERY_HANDOFF = Object.freeze({
  R1: '管理SSHから復旧担当へ引き渡す。既知の配備journalと承認済み元releaseの照合後、host lockを使う既存deploy/ansible/lifecycle.mjsのrecoverを実行し、再観測する（docs/deployment/PROTECTED-RECOVERY.sdoc）。journalは削除しない。',
  R2: '独立復旧担当へ引き渡す。docs/deployment/PROTECTED-RECOVERY.sdoc と BACKUP.sdoc のR2で、独立backup・復号鍵・元writerの遮断・復元先を承認して隔離復元する。通常BootstrapでDBを初期化しない。',
  R3: '配備・復旧担当へ引き渡す。docs/deployment/PROTECTED-RECOVERY.sdoc のR3で、復元/修復対象・現DBとowner・候補証明・元writer遮断・承認期限を照合し、保護された修復/公開を承認する。独立復元済みの保護記録がある場合は codexia-bootstrap plan --recover-restored、次に対話の run --recover-restored。通常Bootstrapでownerを再登録しない。',
});

// The existing route admission proves compatible host/data/auth and certified public identities. An open gate is
// also required; an observation with a blocked route or contradictory gate is not proof of ACTIVE.
function observedActivation(plan, host) {
  const { B, F } = plan.observation.state;
  const gate = host.topology?.systemUnits?.gateState;
  if (['absent', 'setup', 'held'].includes(B)) return 'NOT_ACTIVE';
  // Before an admitted API epoch step the certified candidate Frontend necessarily differs from the serving pair.
  const pendingStep = plan.observation.changeAxes.includes('api-epoch');
  if (routeOf(plan) === 'R8' && B === 'compatible' && (F === 'compatible' || pendingStep) && gate === 'open') return 'ACTIVE';
  return 'UNKNOWN';
}

const FALLBACK_RESUME = 'sudo /usr/bin/codexia-bootstrap run';
/** The operator's sudo entry is the default: only an observation that proves the host converged (`resumePrivileged === false`) resumes as the service account. A failure before any Plan (preflight, authentication) therefore never points at a path that stops with R4_PRIVILEGE_LEASE. */
const resumeOf = (deps, stopCode) =>
  deps.resumeCommand?.({
    privileged: deps.resumePrivileged !== false,
    ...(stopCode === 'PROBE_REPAIR_REQUIRED' && { probeRepair: true }),
    ...(stopCode === 'RECOVERY_STATE_RETAINED' && { stateRecovery: true }),
    ...(['PROBE_ADOPTION_CREDENTIAL', 'PROBE_REPAIR_STATE'].includes(stopCode) && { probeRepair: false }),
  }) ?? FALLBACK_RESUME;

/** Route → engine request shape. R4 never carries Frontend publication; R5 only the Frontend; R6 only the Backend. */
const ROUTES = Object.freeze({
  R4: {
    label: 'R4 基盤準備',
    mode: 'bootstrap',
    changes: { hostConfig: true },
    impact: [
      'VM のホスト設定（rootless Podman 実行の前提と systemd 常駐設定）',
      '秘密の生成と配置（所有者限定ファイル。画面には出さない）',
      'PostgreSQL の network・volume・container の作成と、承認時のデータベース初期化',
      '登録用サービスの準備',
    ],
    unchanged: ['Cloudflare の資源と connector（このあとの別承認）', '既存のデータ・State・登録済み Owner'],
  },
  R5: {
    label: 'R5 Frontend の初回公開',
    mode: 'bootstrap',
    bootstrapMode: 'publish-frontend',
    changes: { frontend: true },
    impact: ['認定済み Frontend を、登録用に保護された公開経路へ配備する'],
    unchanged: ['Backend・データベース・Owner 登録'],
  },
  'R5-owner': {
    label: 'R5 Owner 登録の引渡し',
    mode: 'bootstrap',
    bootstrapMode: 'owner-setup',
    changes: { ownerSetup: true },
    gate: 'r5-owner-setup',
    impact: [
      'Owner 登録用の一回限り grant を発行し、登録専用 API を公開する',
      '承認した本人の管理端末に登録キーを一度だけ表示する。再発行は別途承認が必要',
    ],
    unchanged: ['通常 Frontend と通常 Backend の稼働状態', '既存の登録済み Owner'],
  },
  'R5-prepare': {
    label: 'R5 Owner 有効化の準備',
    mode: 'bootstrap',
    bootstrapMode: 'prepare-activation',
    changes: { prepareActivation: true },
    gate: 'r5-prepare-activation',
    approval: 'Owner 有効化の準備（登録済み Owner の検証と、登録専用 Backend の停止）',
    impact: ['登録済み Owner と OAuth client を検証する', '登録専用 Backend を停止する'],
    unchanged: ['Owner の登録内容', 'Cloudflare 資源'],
  },
  R3: {
    label: 'R3 復元済み Backend の保護公開',
    mode: 'recovery',
    changes: { frontend: true, backend: true },
    impact: [
      '旧版の Frontend が残っていれば、公開ゲートを閉じたまま認定版に更新する',
      '承認済みの独立復元記録に拘束された Backend を起動し、公開経路を検証する',
    ],
    unchanged: ['復元済みDB・owner・Passkey・clientの登録', 'Cloudflare資源'],
  },
  R6: {
    label: 'R6 Backend の有効化',
    mode: 'activation',
    changes: { backend: true },
    impact: ['認定済み Backend を通常稼働で起動する', '公開経路の疎通を検証する'],
    unchanged: ['Owner の登録内容', 'Cloudflare 資源（公開プロトコルは別承認）'],
  },
  R8: {
    label: 'R8 通常更新',
    mode: 'update',
    unchanged: ['Owner の登録内容', 'Cloudflare 資源'],
  },
});

/** The stage a plan leads to, or null when the plan is blocked (R0) or outside this entry point (recovery routes). */
/** A plan whose only blocker is the pending approval is executable: its candidate route is the route. */
export const routeOf = plan => (plan.blockers.every(code => code === 'approval-required') ? plan.candidateRoute : 'R0');
/**
 * R5 has three operations, told apart only by the observed axes: publish the certified Frontend while it is absent or an
 * older release is served (API compatibility alone is not convergence); with it serving, start Owner setup while no owner is
 * registered (A=pending); and prepare activation once the owner has registered (A=unprepared). A registered owner never gets
 * a second grant.
 */
export const shapeKey = plan => {
  if (routeOf(plan) !== 'R5') return routeOf(plan);
  const { A, F } = plan.observation.state;
  // The engine opens neither Owner setup nor activation preparation behind anything but the certified candidate.
  if (F !== 'compatible' || plan.observation.changeAxes.includes('frontend')) return 'R5';
  return A === 'unprepared' ? 'R5-prepare' : 'R5-owner';
};
export const stageOf = plan => ROUTES[shapeKey(plan)] ?? null;

// Bound continuation to the initial setup path. The engine's fresh plan still decides the actual operation.
const continuation = {
  R4: ['R5', 'R5-owner'],
  R5: ['R5-owner', 'R5-prepare', 'R6'],
  'R5-owner': ['R5-owner', 'R5-prepare'],
  'R5-prepare': ['R6'],
  // Activated: one more observation must show the converged runtime before the external MCP publication is offered.
  R6: [],
};

export function describePlan(plan, planSha256, { timeZone, interactive = false, resumePublication = false } = {}) {
  const route = stageOf(plan);
  const blockers = plan.blockers.filter(code => code !== 'approval-required');
  const deferred = describeBlockers(deferredBackendReasons(plan));
  const changes = changesFor(plan, route);
  const approvals =
    interactive && resumePublication
      ? ['登録専用 API の公開再開']
      : interactive && route?.approval
        ? [route.approval]
        : describeApprovals(plan.requiredApprovals);
  return [
    `経路: ${route ? route.label : `${routeOf(plan)}（実行不可）`}`,
    ...describeState(plan.observation.state)
      .filter(line => !interactive || !/^(管理方式|中断された作業): (準備済み|なし)/u.test(line))
      .map(line => `観測  ${line}`),
    `変更軸: ${plan.observation.changeAxes.join('、') || 'なし'}`,
    ...(deferred.length ? [`DB・Backendは保留し、Frontendのみ変更します: ${deferred.join('、')}`] : []),
    ...(interactive && route
      ? [
          '変更する内容',
          ...(resumePublication
            ? ['既存の grant のまま登録専用 API の公開だけを再開する']
            : route.mode === 'update'
              ? [
                  ...(changes.frontend ? ['Frontend を認定済みの版へ更新する'] : []),
                  ...(changes.backend ? ['Backend を認定済みの版へ更新する'] : []),
                  ...(changes.backend && plan.observation.changeAxes.includes('database-schema')
                    ? ['承認対象のDBスキーマ差分を適用する']
                    : []),
                ]
              : route.impact
          ).map(operation => `・${operation}`),
          '変更しないもの',
          ...route.unchanged.map(item => `・${item}`),
          ...(resumePublication ? ['・発行済みの登録キーは再表示しません。キーを受け取っていない場合の再発行は別承認です'] : []),
          '実行中は対象 VM をロック（他の配備操作と同時に実行しない）',
        ]
      : []),
    `必要な承認: ${approvals.join('、') || 'なし'}`,
    ...(plan.window ? describeWindow(plan.window, { timeZone }) : []),
    ...describeBlockers(blockers).map(line => `阻害要因: ${line}`),
    ...(planSha256 && !interactive ? [`plan sha256: ${planSha256}`] : []),
  ];
}

// The existing change axes select work, rather than entering an already-converged component's phase.
function changesFor(plan, shape) {
  if (shape?.mode !== 'update') return shape?.changes;
  const axes = plan.observation.changeAxes;
  return {
    frontend: axes.includes('frontend'),
    backend: !deferredBackend(plan) && axes.some(axis => ['backend', 'database-schema', 'auth-settings', 'api-epoch'].includes(axis)),
  };
}

// A single R8 + Cloudflare approval may survive the ingress change it authorized, but no other change.
const afterIngressDigest = plan =>
  stablePlanDigest({
    ...plan,
    route: plan.candidateRoute,
    system: plan.candidateSystem,
    blockers: plan.blockers.filter(reason => reason !== 'unconverged-tunnel-ingress'),
    evidenceBlockers: plan.evidenceBlockers.filter(reason => reason !== 'unconverged-tunnel-ingress'),
    observation: { ...plan.observation, binding: { ...plan.observation.binding, ingressSha256: null } },
  });

function describeSchemaPlan(schemaPlan) {
  if (!schemaPlan) return [];
  return [
    `DB差分: ${schemaPlan.steps}件（破壊的変更: ${schemaPlan.destructive ? 'あり・明示承認が必要' : 'なし'}）`,
    ...(schemaPlan.changes ?? []).map(change => `DB変換/対象: ${change}`),
    ...(schemaPlan.operations ?? []).map(({ schema, type, operation, path }) => `DB SQL差分: ${schema} ${operation} ${type} ${path}`),
  ];
}

/** Candidate evidence, observation and plan exactly as the engine will recompute them for the first transaction. */
function currentPlan({ deps, release, observed, intent, window, createPlan }) {
  return createPlan({
    host: observed.host,
    edge: observed.edge,
    hostPinSha256: observed.hostPinSha256,
    candidateBackend: release.admission.certificate,
    candidateFrontend: { identity: release.admission.frontend.identity, artifactDigest: release.admission.frontend.certifiedArchiveSha256 },
    authSchemas: deps.authSchemas,
    intent,
    window,
    now: deps.clock(),
    context: deps.target,
  });
}

/** The independently approved reissue of an expired enrollment grant. It names public identities only; no key or digest. */
function ownerGrantReissue(target, image, uid) {
  const environment = [
    `XDG_RUNTIME_DIR=/run/user/${uid}`,
    `CODEXIA_IMAGE_REPOSITORY=${image.split('@')[0]}`,
    `CODEXIA_TARGET_REPOSITORY=${target.repository}`,
    `CODEXIA_TARGET_REPOSITORY_ID=${target.repositoryId}`,
    `CODEXIA_TARGET_OWNER_ID=${target.ownerId}`,
  ].join(' ');
  const setup = `sudo -u codexia -H env ${environment} sh -c '"$HOME/.local/bin/codexia-owner-setup" "$@"' codexia-owner-setup`;
  return [
    '自動では再発行しません。対象を確認してから、管理端末で次を実行してください。',
    `1. 対象と grant ID の確認: ${setup} --inspect ${image}`,
    `2. 再発行を別途承認する場合だけ: ${setup} --replace-explicitly-approved ${image} <grant ID>`,
    '3. 新しい登録キーは一度だけ表示されます。その後 codexia-bootstrap run を再実行し、/console/setup で Passkey を登録してください。',
  ].join('\n');
}

/** Use update for a running Backend or a matching pending schema resumption; other recovery and adoption are separate. */
const intentOf = ({ host }) =>
  host?.backend?.state === 'running' ||
  (host?.backend?.state === 'held' &&
    host.transaction?.phase === 'pending' &&
    heldChange(host.transaction)?.priorImage === host.backend.priorImage &&
    Boolean(host.backend.priorImage))
    ? 'update'
    : 'install';

/**
 * An unfinished installation that this release cannot continue, or null. Without a plan only the recorded image is judged,
 * so it can be asked before anything (State recovery, Cloudflare) is touched. Never offered: a serving, held or
 * interrupted-transaction installation, or one with authored data. Removal is recommended only when emptiness is proven
 * and the Backend state is known. A transient or Cloudflare-side unknown keeps its ordinary diagnosis.
 */
export function unresumableInstallation({ plan, host, image }) {
  const { backend, database, transaction, topology } = host ?? {};
  if (!database || transaction || topology?.releaseRecord || ['running', 'held'].includes(backend?.state)) return null;
  if (database.authoringEmpty === false) return null;
  if (['ready', 'legacy'].includes(database.authState) && database.authoringEmpty !== true) return null;
  const recorded = database.setupImage ?? database.bootstrapIntent?.image ?? database.intentImage;
  let reason = recorded && recorded !== image ? '導入記録の版が今回の版と異なります' : null;
  // An expired registration key of this same release has its own reissue.
  if (!reason && plan && routeOf(plan) === 'R0' && database.ownerGrant !== 'expired') {
    const { D, A, H } = plan.observation.state;
    if (D === 'incompatible') reason = 'データベースが導入記録とも今回の版とも一致しません';
    else if (A === 'recovery' || A === 'incompatible' || (A === 'unknown' && recorded))
      reason = '認証の初期化が途中か、今回の版と一致しません';
    else if (H === 'drift') reason = 'VM の構成が認定済みの内容と一致しません';
  }
  const removable = database.authoringEmpty === true && backend?.state !== undefined && backend.state !== 'unknown';
  return reason && { reason, removable };
}

export const uninstallGuide = ({ removable }) =>
  removable
    ? '原稿はまだありません。sudo codexia-bootstrap uninstall で撤去してから sudo codexia-bootstrap run を実行してください'
    : '未稼働で原稿がないことを確認できないため、撤去は案内しません。VM と DB の状態、必要なバックアップを確認してください';

function stopIfUnresumable(input) {
  const stuck = unresumableInstallation(input);
  if (stuck)
    throw new NeedsAction(
      'INITIAL_INSTALL_NOT_RESUMABLE',
      `この導入途中の状態は引き継げません（${stuck.reason}）。何も変更していません`,
      uninstallGuide(stuck),
    );
}

// The removed operator-configured provider stops the run before any sign-in or Cloudflare change closes its callback.
function stopIfLegacyOperatorOidc(host) {
  if (host.topology?.legacyOperatorOidc === true)
    throw new NeedsAction(
      'LEGACY_OPERATOR_OIDC',
      '稼働中の認証設定が、廃止した運用者設定OIDC（CODEXIA_OIDC_ISSUER）を使っています。何も変更していません',
      '導入済みのreleaseでOwnerのPasskeyを確認し、IdPに <公開origin>/api/auth/sso/callback/codexia-owner-oidc を登録して /console/identity で検証・有効化し、同じOwnerでのログインを確認してから、そのreleaseへPasskeyのみの認証設定を適用して再実行',
    );
}

// R5 and R6 approvals expire (the lifecycle contract's approval period); R4 and R8 are not given a window here.
const WINDOW_FILES = Object.freeze({ R5: 'r5-approval-window.json', R6: 'r6-approval-window.json' });
const isoTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

/**
 * The R5/R6 window is issued once and reused until it expires, so a digest the operator approved stays bound to that exact
 * window. An expired or unreadable record is never extended: a new window gives a new digest and the old approval no longer matches.
 * Only `run` persists it; `plan` and other read-only commands never write.
 */
function windowFor(route, deps, { persist }) {
  if (!WINDOW_FILES[route]) return null;
  const now = deps.clock();
  const file = deps.stateDirectory ? path.join(deps.stateDirectory, WINDOW_FILES[route]) : null;
  try {
    const kept = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    if (
      kept &&
      Object.keys(kept).sort().join() === 'id,notAfter,notBefore' &&
      /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(kept.id) &&
      isoTime(kept.notBefore) &&
      isoTime(kept.notAfter) &&
      Date.parse(kept.notBefore) <= now.getTime() &&
      now.getTime() <= Date.parse(kept.notAfter) &&
      Date.parse(kept.notBefore) < Date.parse(kept.notAfter)
    )
      return kept;
  } catch {
    /* absent or unreadable: issue a new window */
  }
  const issued = {
    id: `local-${now.toISOString().slice(0, 19).replace(/[:T-]/gu, '')}`,
    notBefore: now.toISOString(),
    notAfter: new Date(now.getTime() + (deps.windowMinutes ?? 60) * 60_000).toISOString(),
  };
  if (persist && file) {
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(issued)}\n`, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
  return issued;
}

function engineRequest({ route, plan, planSha256, release, observed, intent, window, deps, flags }) {
  const shape = stageOf(plan);
  const host = observed.host;
  const writer = shape.mode === 'update' ? installedBackend(host) : null;
  const installed = writer ? { image: writer.image, identity: writer.identity } : null;
  const admission = {
    ...release.admission,
    mode: shape.mode,
    target: deps.target,
    ...(installed ? { installed } : {}),
    ...(shape.mode === 'bootstrap' ? {} : { deployedUiEpoch: observed.edge.frontend?.apiEpoch }),
  };
  return {
    admission,
    preflight: {
      intent,
      authSchemas: deps.authSchemas,
      flags,
      window,
      ...(shape.bootstrapMode ? { bootstrapMode: shape.bootstrapMode } : {}),
      initializeDatabase: route === 'R4' && plan.requiredApprovals.includes('database-initialization'),
      approved: { plan, planSha256, approval: { planSha256, grants: [...plan.requiredApprovals] } },
    },
    changes: changesFor(plan, shape),
    previousRelease: installed?.image ?? null,
    stateDirectory: deps.stateDirectory,
  };
}

/** What an API epoch step means for the operator and every connected client. */
const API_EPOCH_NOTICE = Object.freeze([
  'API epoch を 1 進めます。候補 Backend を確認してから認定 Frontend に切り替え、両方が一致するまで公開を停止します。',
  '更新前の版は API が合わなくなります。ブラウザは再読込し、iOS アプリは対応版に更新し、MCP クライアントは再接続してツールを再取得してください。',
  'Frontend の切替以降は旧版に自動で戻しません。中断した場合は公開を停止したまま、同じコマンドで再開します。',
]);
const describeApprovalRisks = plan => [
  ...(plan.requiredApprovals.includes('api-epoch-upgrade') ? API_EPOCH_NOTICE : []),
  ...(plan.requiredApprovals.includes('backup-omission')
    ? ['更新前バックアップなし。破壊的DB変更でデータが失われる場合があり、障害時も旧データを復元できない可能性があります。']
    : []),
];

const activationFlags = route => (route === 'R6' ? { initialInstall: true, databaseUse: true } : {});

const reasonOf = (error, fallback) => (/^[A-Z][A-Z0-9_]{2,63}$/u.test(error?.code ?? '') ? error.code : fallback);
const idOf = value =>
  String(value)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '');
const checkStatus = { OK: 'VERIFIED', PENDING: 'NOT_RUN', MISSING: 'FAILED', UNKNOWN: 'UNKNOWN' };

const PHASE_NAME = {
  'host-config': 'ホスト設定',
  'backend-hold': '候補 Backend の確認（公開停止のまま）',
  cloudflare: 'Cloudflare 収束',
  frontend: 'Frontend 公開',
  'owner-setup': 'Owner 登録の引渡し',
  'prepare-activation': 'Owner 有効化の準備',
  backend: 'Backend 有効化',
};

const UNFINISHED_WORD = { UNKNOWN: '結果不明', FAILED: '失敗', NOT_RUN: '未実行' };

/** Report the engine's verdict in the vocabulary of the contract: VERIFIED, FAILED, UNKNOWN, NOT_RUN. */
function reportVerdict(ui, result, diagnostics) {
  for (const [phase, state] of Object.entries(result.phases)) {
    // The verdict line below says VERIFIED once; a verified phase is not announced a second time in the styled flow.
    if (ui.step && state === 'VERIFIED' && result.verdict === 'VERIFIED') {
      // reported by the verdict
    } else if (state !== 'NOT_RUN' || !ui.step)
      (state === 'FAILED' || state === 'UNKNOWN' ? (ui.error ?? ui.notice) : ui.notice)(
        `${PHASE_NAME[phase] ?? phase}  ${state}${state !== 'VERIFIED' && result.applied?.includes(phase) ? '（適用を開始、結果未検証）' : ''}${result.errors[phase] && !result.failures?.[phase]?.diagnostic ? ` — ${redactText(result.errors[phase])}` : ''}`,
      );
    const failure = result.failures?.[phase];
    const described = failure?.diagnostic ? describeFailure({ code: failure.code, diagnostic: failure.diagnostic }) : null;
    if (described) showLines(ui, [...described.lines, `次の操作: ${described.next}`]);
    diagnostics?.record({
      id: `phase.${phase}`,
      stage: phase,
      status: state,
      reason:
        state === 'VERIFIED'
          ? 'PHASE_VERIFIED'
          : state === 'NOT_RUN'
            ? 'PHASE_NOT_RUN'
            : reasonOf(failure, state === 'UNKNOWN' ? 'PHASE_STATE_UNKNOWN' : 'PHASE_FAILED'),
      detail: described ? described.lines.join(' / ') : (result.errors[phase] ?? ''),
      expected: 'フェーズ固有の収束条件',
      observed: state !== 'VERIFIED' && result.applied?.includes(phase) ? `${state}（適用を開始、結果未検証）` : state,
      impact: state === 'VERIFIED' ? null : (described?.impact ?? '以降の段階は開始しない。収束済みの段は保持される'),
      next:
        state === 'VERIFIED' || state === 'NOT_RUN'
          ? null
          : (described?.next ?? '失敗箇所の詳細を確認し、実観測から再実行する（無条件の再試行はしない）'),
      evidence: described?.evidence ?? (failure?.task ? { failedTask: failure.task } : {}),
    });
  }
  const phaseNames = Object.keys(result.phases)
    .filter(phase => result.phases[phase] === 'VERIFIED')
    .map(phase => PHASE_NAME[phase] ?? phase);
  (result.verdict === 'VERIFIED' ? (ui.success ?? ui.notice) : (ui.error ?? ui.notice))(
    `結果: ${result.verdict}${ui.step && result.verdict === 'VERIFIED' && phaseNames.length ? `（${phaseNames.join('・')}）` : ''}`,
  );
  return result.verdict === 'VERIFIED' ? EXIT.OK : result.verdict === 'FAILED' ? EXIT.FAILED : EXIT.UNKNOWN;
}

/**
 * Cloudflare convergence for the approved Account/Zone: observe real resources, adopt (import) what exists, create only
 * what was observed absent and apply only the per-address changes the operator named. One engine transaction under the
 * host lock (host lock → State lock). A plan that needs anything else stops with the violations and no side effect.
 */
export async function convergeCloudflare({
  deps,
  target,
  allowUpdate = [],
  allowDelete = [],
  limitUpdates,
  closing,
  approvedDeletes,
  assertHost,
  approval,
}) {
  return convergeCloudflareWith({ deps, target, allowUpdate, allowDelete, limitUpdates, closing, approvedDeletes, assertHost, approval });
}

const TUNNEL_CONFIG = 'cloudflare_zero_trust_tunnel_cloudflared_config.codexia';

/**
 * The same convergence for a caller that already holds the host lock (the Frontend publication runs under it and needs the
 * Worker routes declared between the candidate upload and the deployment). Without `lock` it takes the host lock itself.
 */
export async function convergeCloudflareWith({
  deps,
  target,
  allowUpdate = [],
  allowDelete = [],
  limitUpdates,
  // Closing public paths: only the named updates and deletions. No create, rotation or operator grant joins that plan.
  closing = false,
  lock: heldLock,
  adoption,
  resume = false,
  // What approved plans of this adoption set out to create (address → id once observed): the only unapproved resources a resume accepts.
  created = {},
  recordCreated,
  // The ids named by the approval of the deletions, for a migration that has a State.
  approvedDeletes,
  assertHost,
  // A transition with its own gate (the public protocol) replaces the generic Cloudflare change approval.
  approval,
}) {
  const { engine, infrastructure, ui } = deps;
  running(deps);
  if (allowUpdate.includes(PRODUCT_APPLICATION)) deps.protocol?.acceptPlan?.(null);
  if (infrastructure.prepared) await infrastructure.prepare();
  else await runTask(ui, 'OpenTofu ツールチェーンを準備・検証', () => infrastructure.prepare());
  const token = await deps.cloudflare.token('infrastructure');
  const v = infrastructure.variables;
  const names = { repositoryId: v.repository_id, productHostname: v.product_hostname, managementHostname: v.management_hostname };
  const observer = infrastructure.observer(token);
  const config = infrastructure.config(token);
  const refuse = what => new NeedsAction('NOT_APPROVED', `${what}が承認されなかった。変更なし`, '変更内容を確認し、承認して再実行');
  const underLock = heldLock ? body => body(heldLock) : body => engine.withHostLock(deps.stateDirectory, body);
  const converge = async (lock, directory) => {
    const dataDirectory = path.join(directory, 'data');
    await assertHost?.();
    // 1. Adopt observed resources into the State: the approval is bound to exactly the pending (address, import id) list.
    const seen = await observer.observe(target);
    const approvedIds = adoption?.existing ?? approvedDeletes;
    let creations = created;
    const assertApproved = existing => {
      // Only approved resources are ever deleted: a retired one that was recreated or appeared after the approval stops.
      if (approvedIds)
        for (const address of closingPublicResources({ existing }, Boolean(adoption)))
          assert.equal(existing[address], approvedIds[address], '承認していない削除対象がCloudflareにあります');
      if (!adoption) return;
      // A rebuild may resume after part of it was applied: what was approved must still be there, except what it deletes.
      const closing = new Set(closingPublicResources({ existing: adoption.existing }, true));
      for (const [address, id] of Object.entries(adoption.existing)) {
        if (existing[address] === undefined && closing.has(address)) continue;
        if (replacedBy(creations, address, existing[address])) continue;
        assert.equal(existing[address], id, '承認した資源とCloudflareの観測が一致しません');
      }
      for (const [address, id] of Object.entries(existing)) {
        if (Object.hasOwn(adoption.existing, address)) continue;
        assert.ok(
          Object.hasOwn(creations, address) && (creations[address] === null || creations[address] === id),
          '承認した適用計画が作成した記録のない資源がCloudflareにあります',
        );
      }
    };
    const retired = retiredProtocolResources(seen);
    assertApproved(seen.existing);
    if (adoption) await observer.assertTunnelConnectors(target.accountId, adoption.tunnel);
    const imported = await engine.importObservedResources(lock, config, {
      dataDirectory,
      variables: {
        ...infrastructure.variables,
        ...(retired.length ? retiredImportVariables(retired) : {}),
        ...(adoption && seen.existing[nativeAccessAddress] ? { public_protocol_enabled: 'true' } : {}),
      },
      approvedTarget: target,
      observation: seen,
      imports: (observation, state) => {
        if (adoption) {
          if (!resume && state) assert.ok(state.serial === 0 && state.resources?.length === 0, 'State が空ではないため取り込みません');
          const recorded = state ? stateResourceIds(state) : new Map();
          for (const [address, id] of recorded) {
            assert.ok(
              adoption.existing[address] === id || (resume && Object.hasOwn(creations, address)),
              '記録済みの State が取込み対象と一致しません',
            );
          }
          // What the approval did not list by this id is this rebuild's own only if its State recorded creating it.
          for (const [address, id] of Object.entries(observation.existing))
            if (adoption.existing[address] !== id) assert.equal(recorded.get(address), id, '承認していない資源は取り込みません');
        }
        return observer.plannedImports({ observation, state });
      },
      confirm: ({ pending }) =>
        ui.approve({
          id: 'cloudflare-adopt',
          title: 'Cloudflare既存資源のState取込み（OpenTofu import）',
          binding: { target, imports: pending.map(item => `${item.address}=${item.importId}`).sort() },
          question: '既存資源を State に取り込んでよいですか？',
          impact: ['Cloudflare 側の資源は変更しない', 'OpenTofu の State に「Codexia が管理する資源」として記録するだけ'],
          details: [`Account ${target.accountId} / Zone ${target.zoneId}`, ...describeImports(pending, names)],
        }),
    });
    if (imported.status === 'NOT_APPROVED') throw refuse('既存資源のState取込み');
    // 2. Converge: the approval is bound to the digest of the exact saved Plan (target, observation, concrete diff),
    // re-verified here under the lock. Absent-observed addresses may be created; update/rotate/delete need per-address grants.
    const observation = await observer.observe(target);
    assertApproved(observation.existing);
    if (adoption) {
      await observer.assertTunnelConnectors(target.accountId, adoption.tunnel);
    }
    const rotate = adoption ? [deps.probeTokenAddress] : deps.allow.rotate;
    const obsolete = closingPublicResources(observation, Boolean(adoption));
    const replace =
      (await infrastructure.reconcileProbeRotation?.({
        lock,
        config,
        observation,
        rotate: closing ? [] : rotate,
        rebuild: Boolean(adoption),
      })) ?? [];
    const allow = closing
      ? {
          create: [],
          update: allowUpdate,
          rotate: [],
          delete: allowDelete,
          attributes: limitUpdates,
          removePublicIngressOnly: [TUNNEL_CONFIG],
        }
      : {
          create: observation.absent,
          // A rebuild converges every dedicated resource to this release: the approval shows the whole saved plan.
          update: adoption
            ? Object.keys(observation.existing).filter(address => !obsolete.includes(address))
            : [...deps.allow.update, ...allowUpdate],
          rotate,
          delete: adoption ? obsolete : [...deps.allow.delete, ...allowDelete],
          ...(limitUpdates ? { attributes: limitUpdates } : {}),
        };
    const applied = await engine.changeInfrastructure(lock, config, {
      initializedDataDirectory: dataDirectory,
      variables: infrastructure.variables,
      approvedTarget: target,
      observe: () => observer.observe(target),
      contract: infrastructure.contract,
      allow,
      replace,
      confirm: async ({ digest, summary, plan }) => {
        const authorPolicy = await deps.cloudflare.verifyAuthorPolicy();
        const approved = await ui.approve({
          id: approval?.id ?? 'cloudflare-change',
          title: approval?.title ?? 'Cloudflare資源の宣言的収束（OpenTofu apply）',
          binding: {
            target,
            planDigest: digest,
            authorPolicy,
            ...(approval?.batch ? { deploymentPlanDigest: approval.batch.digest } : {}),
          },
          question: approval?.question ?? 'この変更を Cloudflare に適用してよいですか？',
          impact: [
            ...(approval?.impact ?? []),
            'Codexia 専用の資源（DNS・Tunnel・Access アプリと専用 policy・Service Token・Worker route）だけを作成・変更する',
            `共有 Allow policy「${authorPolicy.name}」は Access アプリから参照するだけで、policy 自体は変更しない`,
            ...(replace.length
              ? [
                  '秘密を取り出せない観測用 Service Token は削除して作り直す（旧 Token はその場で使えなくなる）',
                  'GitHub の codexia-production の CODEXIA_ACCESS_CLIENT_ID/SECRET に旧資格を登録している場合、production-preflight・Frontend release・R8 の観測は失敗する。Actions 復旧前に新しい資格を再登録して疎通を確認する（この VM の配備は続行できる）',
                ]
              : []),
            '上に表示した変更以外は行わない',
          ],
          details: [
            `Account ${target.accountId} / Zone ${target.zoneId}`,
            `Plan digest: ${digest}`,
            `共有 Allow policy ${authorPolicy.name} (${authorPolicy.id}) conditions sha256: ${authorPolicy.conditionsSha256}`,
            ...describeSummary(summary),
            ...describePlanResources(plan, describeChanges(plan), names),
            ...(approval?.batch?.details ?? []),
          ],
        });
        if (!approved) return false;
        await deps.cloudflare.verifyAuthorPolicy(authorPolicy);
        approval?.onApproved?.();
        if (allowUpdate.includes(PRODUCT_APPLICATION)) deps.protocol?.acceptPlan?.(plan);
        if (adoption) {
          // Recorded before apply, so an interrupted apply can be told apart from a resource made by someone else.
          const planned = (plan.resource_changes ?? []).filter(item => item.change.actions.includes('create'));
          creations = { ...creations, ...Object.fromEntries(planned.map(item => [item.address, null])) };
          await recordCreated?.(creations);
        }
        return true;
      },
    });
    if (applied.status === 'NOT_APPROVED') throw refuse('Cloudflare変更Plan');
    if (adoption && Object.keys(creations).length) {
      const { existing } = await observer.observe(target);
      creations = Object.fromEntries(Object.entries(creations).map(([address, id]) => [address, existing[address] ?? id]));
      await recordCreated?.(creations);
    }
    await assertHost?.();
    ui.notice(`Cloudflare: import=${imported.status} apply=${applied.status}`);
    return applied.status;
  };
  return underLock(lock => engine.withPrivateDirectory('codexia-tofu-', directory => converge(lock, directory)));
}

/**
 * Install the management connector after the approved IaC: the credential comes only from the approved State outputs
 * (never the environment, argv or a prompt), is handed to Ansible through a private 0600 file that is removed
 * afterwards, and the probe Service Token of the same IaC is kept in memory for the later edge observation.
 */
export async function installConnector({ deps, target, adoption, expected, assertHost }) {
  const { engine, infrastructure, ui } = deps;
  running(deps);
  if (infrastructure.prepared) await infrastructure.prepare();
  else await runTask(ui, 'OpenTofu ツールチェーンを準備・検証', () => infrastructure.prepare());
  const observation = await infrastructure.observer(await deps.cloudflare.token('observation')).observe(target);
  const tunnelId = observation.existing['cloudflare_zero_trust_tunnel_cloudflared.codexia'];
  if (!tunnelId) throw new NeedsAction('CONNECTOR_TUNNEL_ABSENT', 'Tunnelが未作成。Cloudflare収束が先', 'R4をやり直す');
  const approved = await ui.approve({
    id: 'connector-install',
    title: 'Tunnel connectorの配置と起動（pinned cloudflared）',
    binding: { target, tunnelId, connector: infrastructure.connectorPin },
    question: 'connector をこの VM に配置して起動してよいですか？',
    impact: [
      'この VM に cloudflared（固定版）を配置し、systemd の常駐サービスとして起動する',
      '公開経路（製品の公開 origin）と管理経路（SSH）の出入口になる',
      'connector の資格は承認済み State の出力から所有者限定ファイルで Ansible に渡し、画面・argv・環境変数に出さない',
      '資格は State に残り、この操作で再発行しない',
    ],
    details: [
      `Tunnel ${tunnelId}`,
      `cloudflared ${infrastructure.connectorPin.version} sha256 ${infrastructure.connectorPin.sha256}`,
      `unit sha256 ${infrastructure.connectorPin.unitSha256}`,
    ],
  });
  if (!approved) throw new NeedsAction('NOT_APPROVED', 'connector配置が承認されなかった。変更なし', '承認して再実行');
  running(deps);
  const config = infrastructure.config(await deps.cloudflare.token('observation'));
  return engine.withHostLock(deps.stateDirectory, async lock => {
    await assertHost?.();
    if (adoption) {
      assert.equal(tunnelId, adoption.tunnel);
      const observer = infrastructure.observer(await deps.cloudflare.token('observation'));
      await observer.assertTunnelConnectors(target.accountId, tunnelId);
    }
    const outputs = await engine.readSensitiveOutputs(lock, config, { names: ['tunnel_id', 'tunnel_token', 'service_token_credentials'] });
    if (outputs.tunnel_id !== tunnelId)
      throw new NeedsAction('CONNECTOR_TUNNEL_MISMATCH', 'Stateのtunnelが承認時に観測したTunnelと異なる。変更なし', '観測をやり直す');
    if (typeof outputs.tunnel_token !== 'string' || !outputs.tunnel_token) {
      throw new NeedsAction('CONNECTOR_CREDENTIAL', 'Stateにconnector資格がない。無断で再発行しない', 'Cloudflare収束（承認）からやり直す');
    }
    await engine.withPrivateDirectory('codexia-connector-', async directory => {
      const extraVarsFile = path.join(directory, 'vars.json');
      fs.writeFileSync(extraVarsFile, JSON.stringify({ codexia_connector_approved: true, codexia_connector_token: outputs.tunnel_token }), {
        mode: 0o600,
        flag: 'wx',
      });
      // The external supervisor owns the terminal while asking for temporary sudo.
      (ui.step ?? ui.notice)('connector の配置（別途、一時 sudo の確認が表示されます）');
      await deps.ports.ansible.run('connector', { target: deps.target, extraVarsFile }, lock);
    });
    const probe = outputs.service_token_credentials?.probe;
    if (probe?.client_id && probe?.client_secret) deps.rememberProbe({ clientId: probe.client_id, clientSecret: probe.client_secret });
    // The reason is never dropped: a failed observation reports its own (fixed-text) message, an unmet condition is named.
    const unverified = reason =>
      new UnknownState(
        'CONNECTOR_UNVERIFIED',
        `connector と保護された公開経路の収束を確認できませんでした（${reason}）`,
        'connector の稼働、公開ゲートの閉鎖、Cloudflare の経路と観測資格を確認し、実観測から再開する',
      );
    // A missing probe may prevent the observation itself; both paths name the same independently approved recovery.
    const probeMissing = !probe?.client_secret && Boolean(observation.existing[deps.probeTokenAddress]);
    const probeUnavailable = reason =>
      new NeedsAction(
        adoption ? 'PROBE_ADOPTION_CREDENTIAL' : 'PROBE_REPAIR_REQUIRED',
        `観測用 Service Token の secret を State から復元できないため、公開経路を確認できませんでした（${reason}）。対象: ${deps.probeTokenAddress}`,
        adoption
          ? '取込み記録を保持し、同じ取込みを再観測して表示された保護再開の手順に従ってください'
          : probeRepairGuide(deps.probeTokenAddress),
      );
    const verified = await deps.observeWorld({ inspectAdoption: !adoption && !deps.recoverRestored }).catch(error => {
      if (probeMissing && ['PROBE_CREDENTIAL', 'PROBE_REPAIR_REQUIRED'].includes(error?.code)) throw probeUnavailable('観測資格の欠損');
      throw unverified(`観測に失敗: ${error instanceof Error ? error.message : String(error)}`);
    });
    await assertHost?.(verified);
    const unmet = r4PublicationUnmet(verified.host, verified.edge, expected);
    if (unmet.length && probeMissing) throw probeUnavailable(unmet.join('、'));
    if (unmet.length) throw unverified(unmet.join('、'));
    deps.resumePrivileged = false;
    ui.notice('connector: 配置・起動・readiness と保護された公開経路を確認済み');
    return verified;
  });
}

const PRODUCT_APPLICATION = 'cloudflare_zero_trust_access_application.product';
/** The updates the public-protocol transition needs: the product Application gains the overrides, the Tunnel ingress the paths. */
export const PROTOCOL_UPDATES = Object.freeze([PRODUCT_APPLICATION, TUNNEL_CONFIG]);
/** The transition may change nothing else on the product Application (`self_hosted_domains` is computed from destinations). */
export const PROTOCOL_ATTRIBUTES = Object.freeze({ [PRODUCT_APPLICATION]: ['destinations', 'self_hosted_domains'] });
/**
 * What an approved ingress convergence on a published installation may change. Updating `config` makes Cloudflare assign a
 * new `version` and `created_at`, which every such plan reports as known only after apply.
 */
export const INGRESS_ATTRIBUTES = Object.freeze({
  ...PROTOCOL_ATTRIBUTES,
  [nativeAccessAddress]: ['domain', 'destinations', 'self_hosted_domains'],
  [TUNNEL_CONFIG]: ['config', 'created_at', 'version'],
});
// Explicit `false` left in the State by the earlier provider pin is observed as null: a one-time update with no effect, which
// is all the migration may change on any Application.
const MIGRATION_APPLICATIONS = Object.freeze([
  PRODUCT_APPLICATION,
  'cloudflare_zero_trust_access_application.management',
  'cloudflare_zero_trust_access_application.probe["backend"]',
  'cloudflare_zero_trust_access_application.probe["frontend"]',
]);
const MIGRATION_ATTRIBUTES = Object.freeze(Object.fromEntries(MIGRATION_APPLICATIONS.map(address => [address, []])));

/**
 * Delete the per-path Bypass Applications of an already enabled deployment. This only narrows the public paths: publishing
 * them again as the product Application's overrides goes through the ordinary admission and approval afterwards.
 * It runs before any world observation (the edge topology is only readable without these resources) and lists every
 * resource it deletes. What an interrupted deletion left behind is removed the same way.
 */
export async function migratePublicProtocol({ deps, target, command, retired, retiredIds = {} }) {
  if (command !== 'run')
    throw new NeedsAction(
      'PUBLIC_PATH_MIGRATION',
      'パス別の公開プロトコル用Access資源が残っている。製品Applicationの公開パス上書きへの移行が必要',
      'codexia-bootstrap run で削除対象を確認して承認',
    );
  // The approval names the real resources, not just their addresses.
  const resources = [...retired].sort().map(address => ({ address, id: retiredIds[address] ?? null }));
  const approved = await deps.ui.approve({
    id: 'public-protocol',
    title: 'パス別の公開プロトコル用Access資源を削除（OpenTofu）',
    binding: { target, transition: 'retire-path-applications', delete: resources },
    details: [
      `Account ${target.accountId} / Zone ${target.zoneId}`,
      ...resources.map(({ address, id }) => `削除: ${address}${id ? ` (${id})` : ''}`),
      '削除後、公開pathは利用できない。続けて通常の公開条件を確認し、別の承認で製品Applicationの公開パス上書きを追加する',
      '公開条件を満たさない場合（未適用のreleaseがある等）は、満たして再実行するまで無効のまま',
    ],
  });
  if (!approved) throw new NeedsAction('NOT_APPROVED', '公開パスの移行が承認されなかった。変更なし', '承認して再実行');
  running(deps);
  await convergeCloudflare({
    deps,
    target,
    allowUpdate: [...MIGRATION_APPLICATIONS, TUNNEL_CONFIG],
    allowDelete: retired,
    limitUpdates: MIGRATION_ATTRIBUTES,
    closing: true,
    approvedDeletes: retiredIds,
  });
}

const PROTOCOL_SETTLE_MS = Object.freeze([5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
const PROTOCOL_SETTLE_DEADLINE_MS = 5 * 60_000;

const publicProtocolImpact = protocol => [
  '次の限定経路は Cloudflare Access のログインを通らずに届く。業務APIの認証・認可は Codexia が行う',
  ...protocol.paths().map(item => `公開path: ${item}`),
  'ほかのパスは Access とアプリ認可のまま。製品全体のAccess解除は行わない',
];

/**
 * Open the canonical MCP/OAuth paths with the same OpenTofu transaction and lock as other Cloudflare changes. The single
 * approval names the public paths and the saved Plan; declining leaves them closed and is not a failure. Callers offer it
 * only for a converged, activated runtime. Other paths keep their Access/application authorisation.
 */
export async function enablePublicProtocol({ deps, target, onApproved }) {
  const { ui } = deps;
  running(deps);
  deps.protocol.request();
  try {
    await convergeCloudflare({
      deps,
      target,
      allowUpdate: PROTOCOL_UPDATES,
      limitUpdates: PROTOCOL_ATTRIBUTES,
      approval: {
        id: 'public-protocol',
        onApproved,
        title: '外部 MCP・Native API の公開（任意。公開しなくてもDesktopで執筆できます）',
        question: '次のパスをインターネットに公開しますか？',
        impact: publicProtocolImpact(deps.protocol),
      },
    });
  } catch (error) {
    if (error?.code !== 'NOT_APPROVED') throw error;
    ui.notice('外部 MCP・Native API は公開していません（変更なし）');
    return false;
  }
  return awaitPublicProtocolConvergence(deps);
}

async function awaitPublicProtocolConvergence(deps) {
  const { ui } = deps;
  // The edge is re-observed with the same desired value: ingress, Access applications and the Worker/Backend boundary must agree.
  // Cloudflare reflects an applied change with a delay, so the observation is repeated a bounded number of times.
  const wait = deps.wait ?? delay;
  const deadline = performance.now() + PROTOCOL_SETTLE_DEADLINE_MS;
  for (let attempt = 0; ; attempt += 1) {
    running(deps);
    const after = await deps.observeWorld({ settlingPublicProtocol: true });
    running(deps);
    const edge = after.edge;
    const enabled = deps.protocol.enabled();
    // Only a definite not-yet-converged edge is waitable. Unknown observations, lost runtime, and protected
    // probe failures are not propagation evidence. No additional apply or approval may be issued here.
    if (typeof edge?.publicProtocolEnabled !== 'boolean' || typeof edge.ingressConverged !== 'boolean' || typeof enabled !== 'boolean')
      throw new UnknownState('PROTOCOL_UNVERIFIED', '公開プロトコルの有効状態またはTunnel ingressの観測が不明です', '実観測から再実行');
    if (
      after.host.backend?.state !== 'running' ||
      edge.frontendState !== 'running' ||
      !edge.backend ||
      Object.keys(edge.probeFailures ?? {}).length
    )
      throw new UnknownState(
        'PUBLICATION_UNVERIFIED',
        '公開適用後に通常Backend・Frontendまたは保護経路を確認できません',
        '実観測から再実行',
      );
    const unmet = [
      ...(edge.publicProtocolEnabled && enabled ? [] : ['公開プロトコルの有効状態']),
      ...(edge.ingressConverged ? [] : ['Tunnel ingressの収束']),
    ];
    if (!unmet.length) return after;
    const remaining = deadline - performance.now();
    if (attempt < PROTOCOL_SETTLE_MS.length && remaining > 0) {
      ui.notice(`Cloudflareへの反映を待って再観測します（未確認: ${unmet.join('、')}）`);
      try {
        await wait(Math.min(PROTOCOL_SETTLE_MS[attempt], remaining), undefined, { signal: deps.lifecycle?.signal });
      } catch (error) {
        running(deps);
        throw error;
      }
      running(deps);
      if (performance.now() < deadline) continue;
    }
    throw new UnknownState(
      'PROTOCOL_UNVERIFIED',
      `適用後の再観測で${unmet.join('と')}を確認できない。UNKNOWNとして扱う（終了値 3）`,
      'Cloudflareの実状態を確認し、観測から再実行',
    );
  }
}

const describeSummary = summary =>
  summary && typeof summary === 'object'
    ? Object.entries(summary).map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') || 'なし' : JSON.stringify(value)}`)
    : [];

/**
 * A recorded resource the approved plan itself replaced (it was noted as a creation before apply): gone, or the one it created.
 */
export const replacedBy = (created, address, id) =>
  Object.hasOwn(created, address) && (id === undefined || created[address] === null || created[address] === id);

/**
 * One guided session. `command`: doctor (read-only environment), plan (no deployment-resource change; only the approved observation token is issued), run (one approved stage).
 * Returns the exit status; the reason and next action are always reported through `deps.ui`.
 */
export async function runLocalBootstrap({ command, deps }) {
  const { ui, diagnostics } = deps;
  let release = null;
  let outcome = null;
  let stopCode = null;
  let operatorAction;
  const completedStages = [];
  // What the first plan observed, kept apart from what this run did: stopping an update does not stop the running service.
  let servingAtStart;
  // Set before anything that may change the VM or Cloudflare: only an unset flag proves this run changed nothing.
  let changeStarted = false;
  const unfinishedStages = [];
  const followBackupRelease = async () => {
    if (command !== 'run' || deps.recoverRestored) return false;
    running(deps);
    return runTask(ui, 'backup 実行主体のreleaseを確認', update =>
      withProgress(deps, update, () =>
        deps.followBackupRelease?.({
          onStart: () => {
            changeStarted = true;
          },
        }),
      ),
    );
  };
  const execute = async () => {
    try {
      ui.intro?.('Codexia Bootstrap');
      ui.step?.('前提条件を検査');
      const checks = await deps.checkEnvironment();
      reportChecks(ui, checks);
      for (const check of checks) {
        diagnostics?.record({
          id: `environment.${check.id}`,
          stage: 'environment',
          status: checkStatus[check.status] ?? 'UNKNOWN',
          reason: `ENV_${idOf(check.id)}`,
          detail: check.detail,
          expected: '前提条件を満たす',
          observed: check.status,
          next: check.status === 'OK' || check.status === 'PENDING' ? null : check.remedy,
        });
      }
      const missing = checks.filter(check => check.status !== 'OK' && check.status !== 'PENDING');
      if (command === 'doctor') {
        if (!missing.length)
          ui.next?.(
            '配備の差分を確認する: codexia-bootstrap plan（配備資源は変更せず、承認した場合だけ観測用の一時トークンを発行し、終了時に失効）',
          );
        return environmentExit(checks);
      }
      if (missing.length) {
        const unobserved = environmentExit(checks) === EXIT.UNKNOWN;
        ui.notice(
          unobserved
            ? '停止: 観測できない前提がある（不足とは断定しない）。原因を解消してから再実行する'
            : '停止: 不足条件を解消してから再実行する',
        );
        return environmentExit(checks);
      }

      // Staging comes before every observation: the ordinary `auth-settings` change axis then drives the separately approved R8.
      if (deps.stageAuthSettings) {
        running(deps);
        const staged = await deps.stageAuthSettings({ apply: command === 'run', approve: request => ui.approve(request) });
        changeStarted ||= staged === 'staged';
        if (staged === 'declined')
          throw new NeedsAction(
            'NOT_APPROVED',
            '認証設定は承認されませんでした。変更していません',
            '再開するには、最後に表示するコマンドを実行',
          );
      }

      running(deps);
      ui.step?.('認定 Release を照合');
      release = await deps.acquireRelease();
      ui.notice(`認定Release検証済み: ${deps.target.repository} / source ${release.summary.sourceSha.slice(0, 12)}`);
      running(deps);
      await deps.configureTarget?.();
      running(deps);
      const assertResumable = host => {
        stopIfLegacyOperatorOidc(host);
        if (!deps.recoverRestored) stopIfUnresumable({ plan: null, host, image: release.admission.certificate.image });
      };
      // Local, read-only and independent of Cloudflare: a host that cannot be observed stops here, before any external sign-in.
      if (deps.preflightHost) {
        ui.step?.('VM の事前確認（読み取り専用。Cloudflare 認証の前に実施）');
        await runTask(ui, 'VM の状態を観測', update => withProgress(deps, update, () => deps.preflightHost({ assertResumable })));
        diagnostics?.record({
          id: 'host.preflight',
          stage: 'environment',
          status: 'VERIFIED',
          reason: 'HOST_OBSERVABLE',
          detail: 'VM を読み取り専用で観測できた（Cloudflare 認証前）',
        });
        running(deps);
      }
      ui.step?.('Cloudflare の対象を確認');
      const target = await deps.cloudflare.select();
      if (ui.step) {
        ui.success?.('Cloudflare の変更対象を確認');
        ui.notice(`Account ${target.accountId}\nZone    ${target.zoneId}`);
      } else ui.notice(`対象: Account ${target.accountId} / Zone ${target.zoneId}（実観測で確認済み）`);

      if (await deps.recoverRetainedState?.({ command, target, assertResumable })) {
        changeStarted = true;
        ui.notice('退避Stateの復旧を実測しました。配備変更は再観測・別承認します');
      }
      // An interrupted API epoch step continues from the ordinary entry: recovery first, then a new plan and approval.
      if (
        command === 'run' &&
        !deps.recoverRestored &&
        (await deps.recoverInterruptedUpdate?.({ apiEpoch: release.admission.certificate.identity.apiEpoch }))
      ) {
        changeStarted = true;
        ui.notice('中断した API epoch 更新を復旧しました。再観測して承認を取り直します');
      }
      // A browser step by the Owner: an interactive run waits here and continues with a new observation.
      const ownerRegistered = async () => {
        if (!(command === 'run' && deps.multiStage)) return false;
        const origin = deps.summaryFacts?.().origin ?? '<公開 origin>';
        const registered = await ui.approve({
          id: 'owner-registered',
          title: 'Owner の Passkey 登録を待っています',
          binding: { target, origin },
          question: '登録を完了しましたか？（いいえで終了し、あとで再開できます）',
          details: [`登録 URL: ${origin}/console/setup`],
        });
        running(deps);
        return registered;
      };
      let nextStages = null;
      let nextObservation = null;
      do {
        running(deps);
        let observed =
          nextObservation ??
          (await runTask(ui, 'VM・Cloudflare・公開経路を観測', update =>
            withProgress(deps, update, () => deps.observeWorld({ inspectAdoption: !deps.recoverRestored, assertResumable })),
          ));
        nextObservation = null;
        if (deps.recoverRestored && (observed.retired || observed.adoption || Object.hasOwn(observed, 'probeRepair')))
          throw new NeedsAction('RECOVERY_NOT_READY', '復旧専用入口で基盤や State の変更は行いません', RECOVERY_HANDOFF.R3);
        if (Object.hasOwn(observed, 'probeRepair')) {
          if (observed.probeRepair === null) {
            ui.notice(
              observed.probeReachability
                ? '既存の観測資格の実疎通を確認しました。再発行せず終了します'
                : 'Stateの観測資格は取得済みです。Frontend・Backend不在のため実疎通は未証明。再発行せず終了します',
            );
            outcome = 'CONTINUES';
            return EXIT.OK;
          }
          ui.notice('観測用Service Tokenの資格が欠損しています。同一State・VMでの資格限定修復です');
          if (command !== 'run') {
            ui.notice('製品の配備は行いません。runで資格修復のPlanを独立承認してください');
            return EXIT.OK;
          }
          changeStarted = true;
          const repaired = await deps.repairProbe(observed.probeRepair);
          outcome = 'CONTINUES';
          ui.notice(
            repaired.probeReachability
              ? '新しい観測資格の実疎通を確認しました。製品配備は別のrunで新しい観測と承認から進めてください'
              : '新しい観測資格は取得済みです。Frontend・Backend不在のため実疎通は未証明。製品配備後に独立確認してください',
          );
          return EXIT.OK;
        }
        // The recorded image alone already decides: stop before any Cloudflare migration or adoption.
        if (!observed.probeRepair) assertResumable(observed.host);
        if (observed.retired) {
          changeStarted = true;
          await migratePublicProtocol({ deps, target, command, retired: observed.retired, retiredIds: observed.retiredIds });
          observed = await deps.observeWorld();
        }
        if (observed.adoption) {
          const binding = observed.adoption;
          if (command !== 'run')
            throw new NeedsAction(
              'STATE_ADOPTION',
              '新しい VM に State がなく、既存の Cloudflare 資源があります',
              'run で対象を確認し、取り込みを選択してください',
            );
          if (!deps.interactiveAdoption)
            throw new NeedsAction(
              'STATE_ADOPTION_MANUAL',
              'State の取込みは対話承認が必要です',
              '--auto-approve と --non-interactive を外して実行してください',
            );
          if (
            !(await ui.approve({
              id: 'state-adoption',
              binding,
              title: 'State のない新しい VM に既存資源を取り込む',
              details: [`対象: ${binding.origin} / Tunnel ${binding.tunnel}`, ...Object.keys(binding.existing).sort()],
              impact: [
                'この VM の PostgreSQL、空の State、Owner 登録用のスキーマを準備する。原稿・旧データは復元しない',
                '既存資源を import し、現在の版の構成へ揃える（専用資源の作成・更新、廃止資源の削除、観測用 Service Token 資格の更新）。変更は Plan を確認して承認する',
                '外部 MCP の公開は閉じる。必要なら後で別の承認で有効化する',
                '旧 VM の connector を停止し、自動起動しないようにしてください。接続がないという観測だけでは停止を保証できません',
              ],
              question: '旧 VM が再接続しないことを確認し、この VM に取り込みますか？',
            }))
          )
            throw new NeedsAction('NOT_APPROVED', 'State の取り込みを中止しました', '変更はありません');
          changeStarted = true;
          if (!observed.connectorRunning) {
            await deps.prepareStateForAdoption(binding);
            await installConnector({
              deps,
              target,
              adoption: binding,
              expected: {
                migrationFingerprint: release.admission.certificate.identity.migrationFingerprint,
                setupImage: release.admission.certificate.image,
                authSchemas: deps.authSchemas,
                authState: 'pending',
              },
            });
          }
          observed = await deps.completeStateAdoption(binding);
        }
        const intent = deps.recoverRestored ? 'restore' : intentOf(observed);
        const probeFailures = observed.edge?.probeFailures;
        if (probeFailures) {
          // A failed identity probe stays unknown (never absence); only its fixed class reaches the diagnostics.
          const classes = Object.entries(probeFailures)
            .map(([component, kind]) => `${component}=${kind}`)
            .join(' ');
          diagnostics?.record({
            id: 'edge.probe',
            stage: 'observation',
            status: 'UNKNOWN',
            reason: 'EDGE_PROBE_FAILED',
            detail: classes,
            expected: '公開経路の identity probe が成立する',
            observed: classes,
            impact: '該当する Backend / Frontend は不明として扱い、変更しない',
            next: '公開経路・Access 資格・配備済み identity を確認し、実観測から再実行する（状態は変更していない）',
          });
        }
        const recoveryWindow = deps.recoverRestored ? (observed.host.recovery?.window ?? null) : null;
        let ingressBatch = null;
        let first = currentPlan({ deps, release, observed, intent, window: recoveryWindow, createPlan: deps.createPlan });
        // A protected restore has its own admission; it is never redirected to removal.
        if (!observed.probeRepair && !deps.recoverRestored)
          stopIfUnresumable({ plan: first.plan, host: observed.host, image: release.admission.certificate.image });
        if (observed.host.database?.ownerGrant === 'expired')
          throw new NeedsAction(
            'OWNER_GRANT_EXPIRED',
            '本人登録キーの期限が切れています（Owner は未登録）。旧キーは使えず、何も変更していません',
            ownerGrantReissue(deps.target, observed.host.database.setupImage, process.getuid()),
          );
        // Present the independent deployment differences before any infrastructure mutation.
        const ingressDetails =
          command === 'run' && first.plan.blockers.includes('unconverged-tunnel-ingress')
            ? [
                ...describePlan(first.plan, first.planSha256, { timeZone: deps.timeZone }),
                ...describeSchemaPlan(observed.host.database?.schemaPlan),
              ]
            : [];
        for (const line of ingressDetails) ui.notice(line);
        // Tunnel drift converges by the same Plan, approval and apply as the installation. A refused or ineffective apply stops below.
        if (command === 'run' && !deps.recoverRestored && first.plan.blockers.includes('unconverged-tunnel-ingress')) {
          const { state, binding } = first.plan.observation;
          if (state.M !== 'ready' || state.T === 'unknown' || !binding.hostId || !binding.infrastructureSha256 || !binding.ingressSha256)
            throw new UnknownState('INFRASTRUCTURE_UNVERIFIED', '配備先と管理対象の同一性を確認できません', '実観測から再実行');
          const reviewed = first.plan;
          const batch =
            reviewed.candidateRoute === 'R8' &&
            !observed.edge?.publicProtocolEnabled &&
            reviewed.observation.changeAxes.length > 0 &&
            reviewed.blockers.every(code => ['approval-required', 'unconverged-tunnel-ingress'].includes(code))
              ? {
                  digest: stablePlanDigest(reviewed),
                  approvalId: reviewed.requiredApprovals.includes('backup-omission')
                    ? 'r8-without-backup'
                    : reviewed.requiredApprovals.includes('api-epoch-upgrade')
                      ? 'r8-api-epoch'
                      : 'cloudflare-r8',
                  details: [
                    ...ingressDetails,
                    `Backend 認定候補: ${release.summary.backendImage}`,
                    `Frontend 認定候補: ${release.summary.frontendSha256}`,
                    ...describeApprovalRisks(reviewed),
                  ],
                }
              : null;
          await convergeCloudflare({
            deps,
            target,
            // A changed public path converges only the owned protocol attributes of the parent, Native and Tunnel.
            allowUpdate: Object.keys(INGRESS_ATTRIBUTES),
            limitUpdates: INGRESS_ATTRIBUTES,
            approval: {
              // What bypasses Access on a published installation is never auto-approved.
              ...(observed.edge?.publicProtocolEnabled
                ? {
                    id: 'public-protocol',
                    title: '外部 MCP・Native API の公開経路の更新（OpenTofu apply）',
                    question: '公開経路を次のパスに揃えますか？',
                    impact: publicProtocolImpact(deps.protocol),
                  }
                : {}),
              ...(batch
                ? {
                    id: batch.approvalId,
                    title: 'Cloudflareと通常更新の差分を一括承認',
                    question: '表示したCloudflare、Frontend、Backend、DBの変更を一括で承認しますか？',
                    batch,
                  }
                : {}),
              onApproved: () => {
                changeStarted = true;
                if (batch) ingressBatch = afterIngressDigest(reviewed);
              },
            },
          });
          observed = observed.edge?.publicProtocolEnabled ? await awaitPublicProtocolConvergence(deps) : await deps.observeWorld();
          if (observed.edge?.ingressConverged === true) completedStages.push('cloudflare');
          first = currentPlan({ deps, release, observed, intent, window: recoveryWindow, createPlan: deps.createPlan });
        }
        // The host observer verifies an already published recovery against the live writer and the same protected operation.
        // The recovery entry point cannot authorize a second publication or a normal update, even after expiry.
        if (deps.recoverRestored && observed.host.backend?.state === 'running' && first.plan.observation.recoveryOperationId) {
          const { plan: normal } = currentPlan({ deps, release, observed, intent: 'update', window: null, createPlan: deps.createPlan });
          if (observedActivation(normal, observed.host) !== 'ACTIVE' || normal.observation.changeAxes.length > 0)
            throw new UnknownState('RECOVERY_PUBLICATION_UNVERIFIED', '復旧公開済みの通常稼働を確認できません', RECOVERY_HANDOFF.R3);
          diagnostics?.setActivation('ACTIVE');
          diagnostics?.record({
            id: 'plan',
            stage: 'plan',
            status: 'VERIFIED',
            reason: 'RECOVERY_PUBLICATION_VERIFIED',
            detail: '同じ保護復旧記録の公開済み writer と認定 Frontend を確認した',
            evidence: { planSha256: first.planSha256 },
          });
          ui.notice('変更なし: 同じ復旧操作の公開を観測済み。通常更新は別の入口で承認してください');
          outcome = 'ACTIVATED';
          return EXIT.OK;
        }
        if (deps.recoverRestored && routeOf(first.plan) !== 'R3') {
          operatorAction = RECOVERY_HANDOFF[first.plan.candidateRoute] ?? RECOVERY_HANDOFF.R3;
          throw new NeedsAction(
            'RECOVERY_NOT_ADMITTED',
            '復元記録・期限・認定候補・閉鎖済み公開ゲートを照合できません。復旧公開は未実行です',
            operatorAction,
          );
        }
        // The window is what unblocks R6, so it follows the candidate route: a plan blocked only by its missing window
        // would otherwise be R0 and no window would ever be created.
        const route = first.plan.blockers.every(code => ['approval-required', 'missing-or-expired-window'].includes(code))
          ? first.plan.candidateRoute
          : routeOf(first.plan);
        const window = deps.recoverRestored ? recoveryWindow : windowFor(route, deps, { persist: command === 'run' });
        const { plan, planSha256 } = window ? currentPlan({ deps, release, observed, intent, window, createPlan: deps.createPlan }) : first;
        const planRoute = routeOf(plan);
        const shapeId = shapeKey(plan);
        const shape = shapeId === 'R3' && !deps.recoverRestored ? null : ROUTES[shapeId];
        let enrollmentKey;
        const interactiveRun = command === 'run' && deps.multiStage;
        const axes = plan.observation.state;
        const grantBinding = observed.host.database?.ownerSetupCheckpoint?.grantBindingSha256;
        const hasIssuedGrant = /^[a-f0-9]{64}$/u.test(grantBinding ?? '');
        if (shape?.bootstrapMode === 'owner-setup' && !hasIssuedGrant && grantBinding !== null)
          throw new UnknownState(
            'OWNER_SETUP_CHECKPOINT_UNKNOWN',
            '登録キーの発行状態を確認できません。発行も公開再開も行いません',
            'VM の登録状態を確認して同じ設定で再実行',
          );
        if (planRoute === 'R5' && ['ready', 'unprepared'].includes(axes.A) && !registeredOwnerCheckpointReady(observed.host))
          throw new UnknownState(
            'OWNER_SETUP_CHECKPOINT_UNKNOWN',
            '登録済みOwnerの消費済みgrantまたは本人性を確認できません',
            'VM の登録状態を確認して同じ設定で再実行',
          );
        const resumePublication = shape?.bootstrapMode === 'owner-setup' && hasIssuedGrant;
        // Already converged by the engine's own rule: there is nothing to republish, so nothing to approve.
        const setupVerdict =
          shape?.bootstrapMode === 'owner-setup'
            ? ownerSetupVerdict(axes, observed.host, observed.edge, {
                image: release.admission.certificate.image,
                authSchemas: deps.authSchemas,
              })
            : null;
        if (setupVerdict === 'unknown')
          throw new UnknownState(
            'OWNER_SETUP_PUBLICATION_UNKNOWN',
            '登録専用APIの保護された公開経路と認定済み登録状態を確認できません',
            'VMとCloudflareの登録状態を確認し再観測する',
          );
        const published = resumePublication && setupVerdict === 'converged';
        const activation = observedActivation(plan, observed.host);
        // The first observation is only historical after a change. Never imply ordinary service from the writer alone.
        if (servingAtStart === undefined) servingAtStart = activation === 'ACTIVE' ? true : activation === 'NOT_ACTIVE' ? false : null;
        const changes = changesFor(plan, shape);
        const detail = [
          '公開 origin',
          observed.edge?.origin ?? '未確認',
          ...describePlan(plan, planSha256, { timeZone: deps.timeZone, interactive: interactiveRun && !!shape, resumePublication }),
          ...describeSchemaPlan(observed.host.database?.schemaPlan),
          ...(changes?.backend
            ? [
                `稼働中の Backend  ${observed.host?.backend?.writer?.image ?? observed.host?.backend?.state ?? '未確認'}`,
                `認定済み Backend  ${release.summary.backendImage}`,
              ]
            : []),
          ...(changes?.frontend
            ? [
                `Frontend  ${observed.edge?.frontend?.version ?? observed.edge?.frontendState ?? '未確認'} → ${release.admission.frontend.identity.version}`,
                `認定済み archive SHA-256  ${release.summary.frontendSha256}`,
              ]
            : []),
        ];
        if (!interactiveRun) for (const line of detail) ui.notice(line);
        const blockers = plan.blockers.filter(code => code !== 'approval-required');
        deps.resumePrivileged = planRoute === 'R4' || plan.observation.state.H !== 'ready';
        diagnostics?.setActivation(activation);
        const recoveryHandoff = RECOVERY_HANDOFF[plan.candidateRoute];
        diagnostics?.record({
          id: 'plan',
          stage: 'plan',
          status: shape ? 'VERIFIED' : 'NOT_RUN',
          reason: shape ? `PLAN_${idOf(shapeKey(plan))}` : 'PLAN_NOT_ADMITTED',
          expected: '実観測が承認可能な単一段階を示す',
          observed: Object.entries(plan.observation.state)
            .map(([axis, value]) => `${axis}=${value}`)
            .join(' '),
          impact: blockers.length ? `阻害要因: ${blockers.join(', ')}` : null,
          next: shape ? null : (recoveryHandoff ?? '観測と阻害要因を確認する（状態は変更していない）'),
          evidence: { planSha256 },
        });
        if (nextStages && !nextStages.includes(shapeId) && !plan.noOp) {
          for (const line of detail) ui.notice(line);
          throw new NeedsAction(
            'STAGE_CHANGED',
            '再観測で予定していた次の段階を確認できませんでした',
            '状態と阻害要因を確認して、最後に表示する再開コマンドを実行',
          );
        }
        if (!shape && recoveryHandoff) {
          operatorAction = recoveryHandoff;
          throw new NeedsAction(
            `HANDOFF_${plan.candidateRoute}`,
            '通常Bootstrapでは保護復旧を実行しません。この復旧操作は未実行です',
            recoveryHandoff,
          );
        }
        if (!shape) {
          if (interactiveRun) for (const line of detail) ui.notice(line);
          ui.notice('停止: この状態はローカルBootstrapの通常経路（R4/R5/R6/R8）ではない。観測と阻害要因を確認する');
          return EXIT.NEEDS_ACTION;
        }
        if (published) {
          const origin = observed.edge?.origin ?? deps.summaryFacts?.().origin ?? '<公開 origin>';
          showNote(ui, 'Owner 登録の手順', [
            `登録専用 API は公開済みです。次の URL で Passkey の本人登録を完了してください: ${origin}/console/setup`,
            '登録キーは再表示しません。受け取っていない場合は、登録前であることを確認し、再発行を別途承認してください（手順は scripts/deployment/local/README.md を参照）。',
            '登録が完了したら、続く確認で「はい」を選ぶと有効化まで進みます（中断した場合は、最後に表示するコマンドで再開します）',
          ]);
          ui.notice('変更なし: 登録専用 API は公開済み。Owner 本人の登録待ちです');
          outcome = 'AWAITING_OWNER';
          if (!(await ownerRegistered())) return EXIT.OK;
          nextStages = continuation['R5-owner'];
          continue;
        }
        if (plan.noOp) {
          if (activation !== 'ACTIVE')
            throw new UnknownState('PUBLICATION_UNVERIFIED', '公開ゲートを含む通常配備の収束を確認できません', '実観測から再実行');
          // A rollout interrupted after its commit leaves the backup executor on the prior release; no plan axis shows it.
          const followed = await followBackupRelease();
          outcome = 'ACTIVATED';
          if (command === 'run' && !deps.recoverRestored && deps.protocol?.enabled() === false) {
            const published = await enablePublicProtocol({
              deps,
              target,
              onApproved: () => {
                changeStarted = true;
                outcome = null;
                diagnostics?.setActivation('UNKNOWN');
              },
            });
            if (published) {
              const { plan: afterPlan } = currentPlan({
                deps,
                release,
                observed: published,
                intent: intentOf(published),
                window: null,
                createPlan: deps.createPlan,
              });
              if (observedActivation(afterPlan, published.host) !== 'ACTIVE' || !afterPlan.noOp)
                throw new UnknownState(
                  'PUBLICATION_UNVERIFIED',
                  '公開経路変更後の通常BackendとFrontendの収束を確認できません',
                  '実観測から再実行',
                );
              diagnostics?.setActivation('ACTIVE');
              outcome = 'ACTIVATED';
              completedStages.push('public-protocol');
              ui.notice('公開プロトコル: 有効化・再観測済み（実外部MCPクライアントの到達は実機受入 #168 C2で確認）');
            }
          } else ui.notice(followed ? '収束済み: backup 実行主体は確定済みreleaseを確認した' : '変更なし: 収束済み');
          return EXIT.OK;
        }
        if (command === 'plan') {
          ui.next?.(
            `承認して実行する: codexia-bootstrap run${deps.recoverRestored ? ' --recover-restored' : ''}（同じ設定。承認は実行時に改めて求める）`,
          );
          return EXIT.OK;
        }

        const baseReady =
          planRoute === 'R4' &&
          observed.host.topology?.hostReadyExceptConnector === true &&
          plan.observation.state.D === 'compatible' &&
          plan.observation.state.A !== 'absent' &&
          plan.observation.state.A !== 'unknown';
        let assertEdgeRepairHost;
        const edgeRepair = plan.observation.bootstrapEdgeRepair;
        if (edgeRepair !== undefined) {
          assert.ok(baseReady, 'Protected edge-only recovery cannot run host configuration');
          if (
            !(await ui.approve({
              id: 'r4',
              title: 'R4 保護公開経路の再収束（DB・Ownerの変更なし）',
              binding: stablePlanDigest(plan),
              details: [...detail, '既存DBとOwner・登録資格は変更せず、Cloudflare と connector の個別承認へ進みます'],
            }))
          )
            throw new NeedsAction('NOT_APPROVED', '公開経路の再収束は承認されませんでした', '承認して再実行');
          running(deps);
          assertEdgeRepairHost = async (observedAgain = null) => {
            const fresh = observedAgain ?? (await deps.observeWorld());
            const { host, edge } = fresh;
            if (
              host?.M !== 'ready' ||
              !['ready', 'partial'].includes(host.H) ||
              fresh.hostPinSha256 !== plan.observation.binding.hostPinSha256 ||
              host.topology?.hostReadyExceptConnector !== true ||
              host.topology?.systemUnits?.gateState !== 'closed' ||
              host.hostId !== plan.observation.binding.hostId ||
              digestEvidence(host.database) !== plan.observation.binding.databaseSha256 ||
              digestEvidence(host.backend) !== digestEvidence(observed.host.backend) ||
              host.transaction !== null ||
              edge?.frontendState !== 'absent' ||
              edge.deployment !== null ||
              edge.backend !== null ||
              edge.publicProtocolEnabled !== false
            )
              throw new NeedsAction(
                'EDGE_REPAIR_STATE_CHANGED',
                '再承認が必要なVM・DB・Owner・公開状態の変化を観測しました',
                '観測から再実行',
              );
          };
          changeStarted = true;
        }
        if (baseReady) {
          ui.notice('SKIPPED  基盤設定は観測済み。Cloudflare と connector の確認から再開します');
        } else {
          const authSettings = plan.requiredApprovals.includes('auth-settings');
          const omitBackup = plan.requiredApprovals.includes('backup-omission');
          const epochUpgrade = plan.requiredApprovals.includes('api-epoch-upgrade');
          const gate = omitBackup
            ? 'r8-without-backup'
            : epochUpgrade
              ? 'r8-api-epoch'
              : resumePublication
                ? 'r5-owner-publish'
                : authSettings
                  ? 'r8-auth-settings'
                  : (shape.gate ?? planRoute.toLowerCase());
          const label = resumePublication
            ? 'R5 登録専用APIの公開再開'
            : epochUpgrade
              ? 'R8 API epoch 更新'
              : authSettings
                ? 'R8 認証設定を含む通常更新'
                : shape.label;
          const binding = stablePlanDigest(plan);
          const approved =
            (observed.edge?.ingressConverged === true && ingressBatch !== null && ingressBatch === afterIngressDigest(plan)) ||
            (await ui.approve({
              id: gate,
              title: label,
              binding,
              question: omitBackup ? '復元点を作成せずBackendを更新してよいですか？' : `${label}を実行してよいですか？`,
              details: [
                ...detail,
                ...describeApprovalRisks(plan),
                ...(resumePublication && !interactiveRun
                  ? ['既存の grant のまま登録専用 API の公開だけを再開します。登録キーは再表示せず、再発行は別承認です']
                  : []),
                ...(!interactiveRun ? [`承認digest: ${approvalDigest(gate, binding)}`] : []),
              ],
            }));
          if (!approved)
            throw new NeedsAction(
              'NOT_APPROVED',
              'この段階は承認されませんでした。この段階の変更は行っていません',
              '再開するには、最後に表示するコマンドを実行',
            );
          // An approval that returned is not a licence to start: the stop request may have arrived while it was pending.
          running(deps);

          const request = engineRequest({
            route: planRoute,
            plan,
            planSha256,
            release,
            observed,
            intent,
            window,
            deps,
            flags: activationFlags(planRoute),
          });
          if (shape.bootstrapMode === 'owner-setup' && resumePublication) {
            request.ownerSetup = { resume: true };
          } else if (shape.bootstrapMode === 'owner-setup') {
            if (!deps.canRevealSecret()) throw new NeedsAction('NEEDS_TERMINAL', '本人の管理端末が必要です', '対話端末で再実行');
            const access = await deps.ownerAccess();
            running(deps);
            enrollmentKey = randomBytes(32).toString('base64url');
            request.ownerSetup = { ...access, digest: createHash('sha256').update(enrollmentKey).digest('hex') };
          }
          changeStarted = true;
          diagnostics?.setActivation('UNKNOWN');
          const deploy = () => deps.engine.runDeployment({ request, ports: deps.ports, clock: deps.clock });
          let result;
          if (planRoute === 'R4') {
            // The external supervisor must be able to draw its own approval prompt.
            // The engine can resolve with FAILED or UNKNOWN, so only its verdict reports completion here.
            (ui.step ?? ui.notice)('R4 基盤準備: 計画を再確認します。変更直前に、一時 sudo の確認が別途表示されます。');
            result = await deploy();
          } else {
            result = await runTask(ui, `${shape.label}（実行後に結果を観測して確認）`, update => withProgress(deps, update, deploy));
          }
          const status = reportVerdict(ui, result, diagnostics);
          if (deferredBackend(plan) && result.phases.frontend === 'VERIFIED' && result.phases.backend === 'NOT_RUN') {
            completedStages.push('frontend');
            unfinishedStages.push(`${PHASE_NAME.backend}（${UNFINISHED_WORD.NOT_RUN}）`);
            ui.notice(
              `部分完了: Frontendを更新しました。DB・Backendは未更新です: ${describeBlockers(deferredBackendReasons(plan)).join('、')}`,
            );
            return EXIT.NEEDS_ACTION;
          }
          if (status !== EXIT.OK) {
            // A partly finished stage keeps what it verified, and names what was started or never ran.
            for (const phase of result.selected ?? []) {
              if (result.phases[phase] === 'VERIFIED') completedStages.push(phase);
              else {
                const state = UNFINISHED_WORD[result.phases[phase]] ?? result.phases[phase];
                unfinishedStages.push(`${PHASE_NAME[phase] ?? phase}（${result.applied?.includes(phase) ? '適用を開始、' : ''}${state}）`);
              }
            }
            return status;
          }
          if (shape.bootstrapMode === 'owner-setup' && !resumePublication && result.ownerGrantIssued !== true)
            throw new NeedsAction('OWNER_GRANT', '今回の発行を確認できないため登録キーは表示しません', '登録状態を確認してください');
          diagnostics?.setActivation(['R3', 'R6', 'R8'].includes(planRoute) ? 'ACTIVE' : 'NOT_ACTIVE');
          // A completed stage consumes its approval window; the next stage is planned, approved and bounded on its own.
          if (WINDOW_FILES[planRoute] && deps.stateDirectory)
            fs.rmSync(path.join(deps.stateDirectory, WINDOW_FILES[planRoute]), { force: true });
          completedStages.push(planRoute === 'R4' ? 'host-config' : shapeId);
        }
        if (planRoute === 'R4') {
          // The deployment transaction above ran to its safe end; nothing further starts after a stop request.
          running(deps);
          ui.notice('R4のhost設定完了。続けて Cloudflare収束（変更内容を確認）→ connector配置');
          const cloudflareResult = await convergeCloudflare({ deps, target, assertHost: assertEdgeRepairHost });
          completedStages.push('cloudflare');
          diagnostics?.record({
            id: 'phase.cloudflare',
            stage: 'cloudflare',
            status: 'VERIFIED',
            reason: 'PHASE_VERIFIED',
            detail: `Cloudflare収束: ${cloudflareResult}`,
          });
          nextObservation = await installConnector({
            deps,
            target,
            expected: {
              migrationFingerprint: release.admission.certificate.identity.migrationFingerprint,
              setupImage: release.admission.certificate.image,
              authSchemas: deps.authSchemas,
              authState: plan.requiredApprovals.includes('database-initialization') ? 'pending' : plan.observation.state.A,
            },
            assertHost: assertEdgeRepairHost,
          });
          completedStages.push('connector');
          diagnostics?.record({
            id: 'phase.connector',
            stage: 'connector',
            status: 'VERIFIED',
            reason: 'PHASE_VERIFIED',
            detail: 'connector配置とreadinessを確認済み',
          });
        }
        if (shape.bootstrapMode === 'owner-setup') {
          const origin = observed.edge?.origin ?? deps.summaryFacts?.().origin ?? '<公開 origin>';
          running(deps);
          if (resumePublication) {
            showNote(ui, 'Owner 登録の手順', [
              '登録専用 API の公開を再開しました。登録キーは再表示しません。',
              'キーを受け取っていない場合は、登録前であることを確認し、再発行を別途承認してください（手順は scripts/deployment/local/README.md を参照）。',
            ]);
            outcome = 'AWAITING_OWNER';
            (ui.success ?? ui.notice)('登録専用 API を再公開しました。Owner 本人の登録待ちです');
          } else {
            showNote(ui, 'Owner 登録の手順', [
              `1. 下に表示される登録キーを、次の URL に貼り付けて、Passkey の本人登録を完了します: ${origin}/console/setup`,
              '   登録キーは、1 回限りで、発行から 24 時間有効です。ログと診断には残しません。',
              '2. 登録が完了したら、続く確認で「はい」を選ぶと有効化まで進みます（中断した場合は、最後に表示するコマンドで再開します）',
            ]);
            deps.revealSecret('登録キー（Owner Setup Grant）', enrollmentKey);
            outcome = 'AWAITING_OWNER';
            (ui.success ?? ui.notice)('登録キーを表示しました。Owner 本人の登録待ちです');
          }
        }
        if (shape.bootstrapMode === 'prepare-activation') {
          ui.notice('Owner有効化の準備完了。登録済みOwnerとOAuth clientを検証し、登録専用Backendを停止しました');
          ui.notice('次の段階（R6 通常 Backend の有効化）に続きます。中断した場合は、最後に表示するコマンドで再開できます');
        }
        if (shape.bootstrapMode === 'owner-setup' && !(await ownerRegistered())) return EXIT.OK;
        nextStages = deps.multiStage ? continuation[shapeId] : null;
        if (planRoute === 'R6') {
          outcome = 'ACTIVATED';
          ui.notice('初回配備の有効化を確認しました');
        }
        if (!nextStages) {
          if (planRoute === 'R3') {
            outcome = 'ACTIVATED';
            ui.notice('復元済み Backend の保護公開を確認しました');
          } else if (planRoute === 'R8') {
            await followBackupRelease();
            outcome = 'ACTIVATED';
            ui.notice('通常更新を確認しました');
          } else if (!deps.multiStage && continuation[shapeId]?.length) {
            outcome = 'CONTINUES';
            ui.notice('次の段階は新しい実観測と別承認で開始する（再実行のコマンドは最後に表示）');
          }
          return EXIT.OK;
        }
        ui.notice('現在の状態を再観測し、次の段階の変更を提示します');
      } while (nextStages);
    } catch (error) {
      if (error?.code === 'INTERRUPTED') {
        diagnostics?.record({
          id: 'session',
          stage: 'session',
          status: 'NOT_RUN',
          reason: 'INTERRUPTED',
          detail: '中断要求',
          next: '新しい実観測と別承認から再開する',
        });
        ui.notice(
          '中断: 新しい操作は開始していない。進行中の操作は安全な終了点まで完了し、後始末（失効・logout・資格削除）を行う。再開は新しい実観測と別承認から',
        );
        return EXIT.INTERRUPTED;
      }
      if (error instanceof UnknownState) {
        diagnostics?.setActivation('UNKNOWN');
        ui.notice(`停止[${error.code}]: ${error.message} → ${error.next}`);
        diagnostics?.record({
          id: 'session',
          stage: 'session',
          status: 'UNKNOWN',
          reason: reasonOf(error, 'STATE_UNKNOWN'),
          detail: error.message,
          next: error.next,
          observed: completedStages.join(', ') || null,
          impact: '実状態を観測できていない。変更の有無は不明として扱う',
        });
        return EXIT.UNKNOWN;
      }
      if (error instanceof NeedsAction || ['NEEDS_TERMINAL', 'NOT_APPROVED', 'EXPIRED', 'REVOKED'].includes(error?.code)) {
        stopCode = error.code;
        if (stopCode === 'INITIAL_INSTALL_NOT_RESUMABLE') operatorAction = error.next;
        ui.notice(`停止[${error.code}]: ${error.message}${error.next ? ` → ${error.next}` : ''}`);
        const impact = completedStages.length
          ? `この実行で完了した工程: ${completedStages.map(stage => STAGE_NAME[stage] ?? stage).join(', ')}。停止した後続操作は未実行。収束済み状態を保持して再観測する`
          : 'この停止までの変更有無は未確認。実観測から再開する';
        if (completedStages.length) ui.notice(`部分完了: ${impact}`);
        diagnostics?.record({
          id: 'session',
          stage: 'session',
          status: 'NOT_RUN',
          reason: reasonOf(error, 'NEEDS_ACTION'),
          detail: error.message,
          next: error.next ?? null,
          observed: completedStages.join(', ') || null,
          impact,
        });
        return EXIT.NEEDS_ACTION;
      }
      const failure = describeFailure(error);
      if (failure.reason === 'RELEASE_SIGNATURE_INVALID') operatorAction = failure.next;
      if (ui.error) ui.error('失敗');
      else ui.notice('失敗');
      showLines(ui, [...failure.lines, `次の操作: ${failure.next}`]);
      diagnostics?.record({
        id: 'session',
        stage: 'session',
        status: 'FAILED',
        reason: failure.reason,
        detail: failure.lines.join(' / '),
        impact: failure.impact,
        next: failure.next,
        evidence: failure.evidence,
      });
      return EXIT.FAILED;
    }
  };
  const status = await execute();
  const closed = await Promise.allSettled([
    Promise.resolve().then(() => deps.cloudflare?.close?.()),
    Promise.resolve().then(() => release?.cleanup?.()),
  ]);
  const credentials = closed[0].status === 'fulfilled' ? closed[0].value : null;
  const credentialsUnknown = closed[0].status === 'rejected' || Boolean(credentials?.unknown?.length);
  const workspaceUnknown = closed[1].status === 'rejected';
  const unknown = credentialsUnknown || workspaceUnknown;
  const revoked = credentials?.revoked?.length ?? 0;
  const unrevoked = credentials?.unknown?.length ?? 0;
  // Each fact of the cleanup is reported on its own: what was erased, what was revoked, and what is not verified.
  showNote(ui, '後始末', [
    `${closed[0].status === 'rejected' ? '? 不明' : '✓ 済'}  ローカルの Cloudflare 資格（認証情報）の消去`,
    `${credentialsUnknown ? '? 不明' : '✓ 済'}  この実行で発行した一時 Token の失効（失効 ${revoked} 件${unrevoked ? ` / 失効を確認できない ${unrevoked} 件` : ''}）`,
    '… 未検証  Cloudflare OAuth サーバー側のセッション失効（公式 cf の仕様上、この実行では確認できない）',
    `${workspaceUnknown ? '? 不明' : '✓ 済'}  作業領域（一時 checkout・Release 展開物）の消去`,
    ...(unknown ? [`次の操作: Cloudflare の Account token 一覧で未失効の一時 Token と、作業領域の残存を確認してから再実行する`] : []),
  ]);
  diagnostics?.record({
    id: 'cleanup',
    stage: 'cleanup',
    status: unknown ? 'UNKNOWN' : 'VERIFIED',
    reason: unknown ? 'CLEANUP_UNKNOWN' : 'CLEANUP_VERIFIED',
    detail: unknown
      ? '資格の失効・削除または作業領域の消去を確認できない'
      : 'ローカル資格の消去・発行Tokenの失効を確認（OAuthサーバー側失効は未検証）',
    evidence: { revokedTokens: revoked, unrevokedTokens: unrevoked },
    next: unknown ? 'Cloudflare Account tokenと作業領域の残存を確認してから再実行する' : null,
  });
  const finalStatus = unknown && (status === EXIT.OK || status === EXIT.NEEDS_ACTION) ? EXIT.UNKNOWN : status;
  if (command === 'run')
    summarizeRun({
      ui,
      deps,
      status: finalStatus,
      outcome,
      completedStages,
      unfinishedStages,
      servingAtStart,
      changeStarted,
      cleanupUnknown: unknown,
      stopCode,
      operatorAction,
    });
  return finalStatus;
}

const STAGE_NAME = {
  'public-protocol': '公開プロトコル有効化',
  'host-config': 'ホスト設定',
  cloudflare: 'Cloudflare 収束',
  connector: 'connector 配置',
  R5: 'Frontend 初回公開',
  'R5-owner': 'Owner 登録の引渡し',
  'R5-prepare': 'Owner 有効化の準備',
  R6: 'Backend 有効化',
  R8: '通常更新',
};
const STATUS_WORD = { 0: '完了', 1: '失敗', 2: '停止（承認または前提の解消待ち）', 3: '不明（実状態を確認できない）', 130: '中断' };

/**
 * One closing block: where the run ended, what is verified and what is not, the addresses the operator uses, and the
 * single next operation. ACTIVE is a verified observation of the running release; ACCEPTED is never claimed here.
 */
function summarizeRun({
  ui,
  deps,
  status,
  outcome,
  completedStages,
  unfinishedStages,
  servingAtStart,
  changeStarted,
  cleanupUnknown,
  stopCode,
  operatorAction,
}) {
  const facts = deps.summaryFacts?.() ?? {};
  let resumeShown = false;
  const resume = () => {
    resumeShown = true;
    return '下のコマンドをそのままコピーして実行';
  };
  const awaiting = outcome === 'AWAITING_OWNER';
  const activated = outcome === 'ACTIVATED';
  const readyToWrite = activated && status === EXIT.OK;
  // Stopped after this run's own verified activation (e.g. at the external MCP publication): the start is history.
  const activatedHere = !activated && completedStages.includes('R6');
  let reach = '';
  if (activatedHere) reach = '（この実行で通常 Backend の有効化を確認済み。現在の状態は再観測で確認する）';
  else if (!activated && servingAtStart === true)
    reach = `（実行開始時の観測では通常 Backend が稼働中。${changeStarted ? '現在の状態は再観測で確認する' : 'この実行では変更していない'}）`;
  else if (!activated && servingAtStart === false) reach = '（Owner 登録・有効化が済むまで通常利用は未開始）';
  else if (!activated) reach = '（稼働状態は未確認。再観測して確認する）';
  const state =
    status === EXIT.OK
      ? activated
        ? '完了: 通常 Backend が稼働しています'
        : awaiting
          ? '登録待ち: Owner 本人の Passkey 登録が必要です'
          : '完了（変更なし、または実行した段階が収束）'
      : completedStages.length
        ? `部分完了: ${STATUS_WORD[status] ?? '停止'}`
        : (STATUS_WORD[status] ?? '停止');
  const lines = [
    `状態: ${state}`,
    '完了した工程（実観測で確認済み）',
    ...(completedStages.length ? completedStages.map(stage => `✓ ${STAGE_NAME[stage] ?? PHASE_NAME[stage] ?? stage}`) : ['なし']),
    ...(facts.origin
      ? [
          readyToWrite
            ? `執筆を始める: ${new URL('/desktop/', facts.origin).href}（Passkey でサインイン）`
            : `利用 URL: ${facts.origin}${reach}`,
        ]
      : []),
    ...(readyToWrite && deps.protocol?.enabled() === false
      ? [`任意: 外部 MCP を使う場合は、run をもう一度実行して公開を承認する → ${resume()}`]
      : []),
    ...(facts.managementHostname ? [`管理経路: ${facts.managementHostname}（Cloudflare Access で保護された SSH）`] : []),
    `この実行で未実施・未検証: ${[
      ...unfinishedStages,
      activated || activatedHere || unfinishedStages.length ? null : servingAtStart ? '通常 Backend の更新' : '通常 Backend の有効化',
      activatedHere ? '外部 MCP 公開後の稼働確認' : null,
      '実環境の本番受入（#168 の独立確認。ここでは ACCEPTED としない）',
      '外部 MCP クライアントの到達（公開プロトコルを有効化した場合の実機確認）',
      cleanupUnknown ? '後始末（不明）' : null,
    ]
      .filter(Boolean)
      .join('、')}`,
    `次の操作: ${operatorAction ?? (readyToWrite ? 'Passkey でサインインして執筆を始める（本番受入は別途 #168）' : status === EXIT.OK && awaiting ? `上の手順で Owner が登録を済ませ、次で再開する → ${resume()}` : status === EXIT.OK && outcome === 'CONTINUES' ? `次の段階は新しい実観測と別承認で開始する → ${resume()}` : status === EXIT.OK ? 'なし' : stopCode === 'NOT_APPROVED' ? `承認する場合は、次で再開する → ${resume()}` : `表示された原因を解消し、次で再開する → ${resume()}`)}`,
  ];
  showNote(ui, 'Bootstrap の結果', lines);
  // A box wraps long lines and adds its frame, which breaks a copied command: it is printed once, bare, on a single line.
  // The box above already carries the detail: the closing line is the status alone.
  ui.outro?.(status === EXIT.OK ? (activated ? '完了' : awaiting ? '一時停止: Owner の Passkey 登録待ち' : '完了') : state);
  if (resumeShown) (ui.command ?? ui.notice)(resumeOf(deps, stopCode));
}
