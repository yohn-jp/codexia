#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { compareComponentVersions } from '../../release/components/version.mjs';
import { createDeploymentEdge } from '../../release/frontend/initial-publication.mjs';
import { validatePushDeploymentCertificate } from '../admission/validate.mjs';
import { ownerSetupFrontendBindings } from '../bootstrap/admission.mjs';
import { deploymentConfigIdentity } from '../bootstrap/public-env.mjs';
import { planLifecycleSchema } from '../engine/host-observation.mjs';
import { currentHostLock, withHostLock } from '../engine/lock.mjs';
import { ansibleRunner, initialFrontendPublisher, lifecyclePort, normalFrontendPublisher } from '../engine/ports.mjs';
import { registeredOwnerCheckpointReady, runDeployment } from '../engine/run.mjs';
import {
  assertStateCredentials,
  changeInfrastructure,
  importObservedResources,
  readSensitiveOutputs,
  readStateAttributes,
  recoverErroredState,
  withPrivateDirectory,
} from '../engine/tofu.mjs';
import { digestEvidence } from '../preflight/evidence-digest.mjs';
import {
  authResumeCheckpoint,
  backendExpectedByHost,
  freshInstallation,
  initialPublicationBoundaryReady,
  observeRecoveryFrontend,
  planFromObservations,
  r4PublicationUnmet,
} from '../preflight/observe.mjs';
import { createAutoApprover, createGrantApprover, createTerminalApprover, createTerminalSelector, parseGrants } from './approvals.mjs';
import { stageOidcOrigins } from './auth-settings.mjs';
import { enableBackup } from './backup-enablement.mjs';
import { loadCfApproval, prepareCfRuntime } from './cf-runtime.mjs';
import { createCloudflareObserver, loadContract, plannedImports, retiredProtocolResources } from './cloudflare-observer.mjs';
import {
  CF_READ_SCOPES,
  CF_TOKEN_PROVISION_SCOPE,
  CF_WRITE_SCOPES,
  createCloudflareSession,
  describeAccessPolicyConditions,
} from './cloudflare-session.mjs';
import { checkCredentialStorage, createCredentialStore } from './credential-store.mjs';
import { createDiagnostics, describeFailure, redactText, writeReport } from './diagnostics.mjs';
import {
  bootstrapInventoryInputs,
  checkEnvironment,
  environmentExit,
  isEnvironmentReady,
  localHostObserver,
  localInventory,
  readAuthSchemaQuery,
  serviceIdentity,
} from './environment.mjs';
import { createLifecycle } from './lifecycle.mjs';
import { createTerminalPresentation, reportChecks } from './presentation.mjs';
import { withStagePrivilege } from './privilege.mjs';
import { acquireBootstrapRelease, BOOTSTRAP_DEFAULT_RELEASE_DIRECTORY } from './release.mjs';
import {
  convergeCloudflareWith,
  EXIT,
  NeedsAction,
  ownerGrantReissue,
  probeRepairGuide,
  replacedBy,
  runLocalBootstrap,
  UnknownState,
} from './session.mjs';
import { prepareToolchain } from './toolchain.mjs';
import { showNote } from './ui-helpers.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const supplyDirectory = path.join(repositoryRoot, 'deploy/opentofu/supply');
const hclDirectory = path.join(repositoryRoot, 'deploy/opentofu/cloudflare');

const optionSpec = {
  'release-dir': { type: 'string' },
  'release-tag': { type: 'string' },
  'prior-release-dir': { type: 'string' },
  'prior-release-tag': { type: 'string' },
  'complete-prior-setup': { type: 'boolean' },
  'intermediate-release-dir': { type: 'string' },
  'intermediate-release-tag': { type: 'string' },
  repository: { type: 'string' },
  'repository-id': { type: 'string' },
  'owner-id': { type: 'string' },
  'public-origin': { type: 'string' },
  'management-hostname': { type: 'string' },
  'author-policy-id': { type: 'string' },
  'team-name': { type: 'string' },
  'account-id': { type: 'string' },
  'zone-id': { type: 'string' },
  approve: { type: 'string', multiple: true },
  'allow-update': { type: 'string', multiple: true },
  'allow-rotate': { type: 'string', multiple: true },
  'allow-delete': { type: 'string', multiple: true },
  'non-interactive': { type: 'boolean' },
  'auto-approve': { type: 'boolean' },
  'enable-public-protocol': { type: 'boolean' },
  'recover-restored': { type: 'boolean' },
  'oidc-allowed-origins': { type: 'string' },
  'diagnostics-file': { type: 'string' },
  'window-minutes': { type: 'string' },
  'service-home': { type: 'string' },
  'state-dir': { type: 'string' },
  'socket-dir': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

export const usage = `使い方: codexia-bootstrap <doctor|plan|run|enable-backup> [オプション]
  doctor  環境確認のみ（読取り）。不足条件と次の操作を表示
  plan    認定Release検証・実観測・Plan提示まで（配備資源は変更しない。観測用の一時Account API Tokenを
          承認の上でCloudflare上に作成し、終了時に失効する）
  run     初回配備を段階ごとに確認して実行（非対話は単一段階）
  enable-backup  稼働後（R6完了後）の backup 実行主体を承認して配備（sudo -u codexia -H で実行。定期実行は有効化しない）
新規VMでの初回入口: sudo codexia-bootstrap run（doctor/plan は起動前提の準備後に実行可）
インストール済みパッケージ: plan/run は同梱の署名済み製品配備セットを検証して使用
開発用checkout: --repository <owner>/codexia と --release-tag <tag> または --release-dir <dir> が必要
対象: 署名済み Release で確認。--repository / --repository-id / --owner-id の明示は照合用
設定: --public-origin <FQDN または https-origin> --management-hostname <host>（対話では未指定の値だけ入力）
対話実行: Device Flow後、Zero Trust team nameを観測し、観測済みの候補から選択
非対話: --author-policy-id <uuid> --team-name <name> を指定し、観測結果との一致を確認
R5のOwner登録開始: 登録キーを、実行の最後にコンソールへ1回だけ表示（ログには残さない）
R3（独立復元後の保護公開）: plan/run --recover-restored（既存保護記録・期限・認定候補を照合。runは対話承認）
旧認定セットの未完R4/R5/R6: --complete-prior-setup と --prior-release-dir <dir>（または --prior-release-tag <tag>）で旧導入記録を完遂。新候補の更新は別run
準備済みの候補を切り替える場合・R8（稼働中Backendを更新）: --prior-release-dir <dir>（または --prior-release-tag <tag>）で、稼働中imageの署名済みReleaseを渡す
準備済みDBの別schemaへの更新が中断し中間認定のreceiptを持つ場合: --intermediate-release-dir <dir> または --intermediate-release-tag <tag>
通常Backend稼働後（R6収束後）の外部MCP/OAuth公開: --enable-public-protocol（public-protocol-paths.jsonの限定pathだけ。別承認 public-protocol）
管理SSOの許可origin（R6完了後）: --oidc-allowed-origins <https-origin,...>（指定値に置換。空文字で解除。plan は差分表示のみ）
機械可読の診断: --diagnostics-file <新規path>（版管理JSON。秘密を含まない。既存fileは上書きしない）
自動承認: --auto-approve（確認入力を省略し、承認内容をログに残す。--allow-* と所有権ガードは有効。prepared-candidate、probe-repair、public-protocol と R5（Owner登録・初回有効化）は手動のまま）
非対話: --non-interactive --approve <gate>@<digest>（plan/対話実行で表示されるdigestに拘束。包括承認なし）
対象の明示（任意。観測済みの候補との一致を確認）: --account-id <id> --zone-id <id>
個別承認（既定は変更しない）: --allow-update/--allow-rotate/--allow-delete <address>（対象を限定して許可）
承認の有効時間: --window-minutes <分>（既定 60。R6 の承認 window）
配置の指定: --service-home <dir>（既定は実行ユーザーの home）。plan/run は State・socket を <service-home> 配下の既定位置に固定し、--state-dir/--socket-dir は doctor の確認専用
--help / -h: この説明を表示`;

const positive = (value, name) => {
  const number = Number(value);
  assert.ok(/^[1-9][0-9]{0,15}$/u.test(String(value ?? '')) && Number.isSafeInteger(number), `${name} が不正`);
  return number;
};

/** A bare FQDN is accepted as shorthand for its HTTPS origin; anything else is validated as given. */
const normalizeOrigin = value => {
  const text = typeof value === 'string' ? value.trim() : value;
  return typeof text === 'string' && validHostname(text.toLowerCase()) ? `https://${text.toLowerCase()}` : text;
};

const originInputError = value => originError(normalizeOrigin(value));

const originError = value => {
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.origin !== value || url.port || !validHostname(url.hostname)) {
    return '公開 FQDN を入力してください（例 example.org。https://example.org も可。ポート・パス・末尾の / は不要）';
  }
};

function validHostname(value) {
  return (
    typeof value === 'string' &&
    value.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value)
  );
}

const hostnameError = value => (validHostname(value) ? undefined : 'DNS ホスト名を入力してください（例 ssh.example.org、https:// は不要）');

export function parseCli(argv, env = {}) {
  const { values, positionals } = parseArgs({ args: argv, options: optionSpec, allowPositionals: true, strict: true });
  const command = positionals[0];
  if (values.help) return { command, values, env };
  assert.ok(
    ['doctor', 'plan', 'run', 'enable-backup'].includes(command) && positionals.length === 1,
    '先頭に doctor|plan|run|enable-backup のいずれかを指定する',
  );
  if (values['complete-prior-setup']) {
    assert.ok(
      ['plan', 'run'].includes(command) && Boolean(values['prior-release-dir']) !== Boolean(values['prior-release-tag']),
      '旧認定完遂は plan/run と署名済み prior-release の明示を要求します',
    );
    assert.ok(
      !values['enable-public-protocol'] &&
        values['oidc-allowed-origins'] === undefined &&
        !values['intermediate-release-dir'] &&
        !values['intermediate-release-tag'] &&
        !['allow-update', 'allow-rotate', 'allow-delete'].some(key => values[key]?.length),
      '旧認定完遂と別の公開・資格・認証設定変更を同時に要求できません',
    );
  }
  if (values['recover-restored']) {
    assert.ok(
      ['plan', 'run'].includes(command) &&
        !values['auto-approve'] &&
        !values['non-interactive'] &&
        !values.approve &&
        !values['enable-public-protocol'] &&
        !values['complete-prior-setup'] &&
        !values['intermediate-release-dir'] &&
        !values['intermediate-release-tag'] &&
        !['allow-update', 'allow-rotate', 'allow-delete'].some(key => values[key]?.length) &&
        values['oidc-allowed-origins'] === undefined,
      'R3 --recover-restored は plan/run の対話・個別承認専用です。他の変更や自動承認とは組み合わせられません',
    );
  }
  return { command, values, env };
}

/** Fixed catalog identities of the certified source (the checkout equals the signed main, verified clean). */
const certifiedAuthSchemas = () => {
  const text = fs.readFileSync(path.join(repositoryRoot, 'packages/api/src/auth-schema.ts'), 'utf8');
  const values = [...text.matchAll(/^const EXPECTED_(?:SETUP_)?AUTH_SCHEMA = (['"])(sha256:[a-f0-9]{64})\1;$/gmu)].map(match => match[2]);
  assert.ok(values.length > 0 && new Set(values).size === values.length, 'Certified auth schema identity not found');
  return values;
};

/** Only the proved first-installation intent may continue with its own older signed candidate. */
export function assertPriorSetupHost({ host, hostPinSha256 }, certificate, authSchemas) {
  const database = host?.database;
  const gate = host?.topology?.systemUnits?.gateState;
  const backend = host?.backend;
  const checkpoint = database?.ownerSetupCheckpoint;
  const setupSlot =
    backend?.state === 'setup' &&
    /^[a-f0-9]{64}$/u.test(backend.containerSha256 ?? backend.unitSha256 ?? '') &&
    ['open', 'closed'].includes(gate);
  const closedSlot = backend?.state === 'absent' && gate === 'closed';
  const identity =
    host?.M === 'ready' &&
    /^[a-f0-9]{64}$/u.test(host.hostId ?? '') &&
    /^[a-f0-9]{64}$/u.test(hostPinSha256 ?? '') &&
    host.transaction === null &&
    freshInstallation(database, certificate.image);
  const exactSchema = database?.state === 'initialized' && database.schemaFingerprint === certificate.identity.migrationFingerprint;
  const noOwner = database?.ownerBindingSha256 == null && database?.settingsSha256 == null;
  const noAuth = database?.authState === 'absent' && !checkpoint && (['pristine', 'unconverged'].includes(database.state) || exactSchema);
  const noGrant =
    exactSchema &&
    database?.authState === 'pending' &&
    database.setupImage === certificate.image &&
    typeof checkpoint?.setupMarkerPresent === 'boolean' &&
    checkpoint.grantBindingSha256 === null &&
    database.authoringEmpty === true &&
    authSchemas.includes(database.authSchemaSha256);
  if (identity && ['ready', 'partial'].includes(host.H) && closedSlot && noOwner && (noAuth || noGrant)) return true;
  // The explicitly observed expired unused grant is read-only: the existing session stops and displays the separate reissue procedure.
  const pending =
    (database?.authState === 'pending' || (database?.authState === 'recovery' && database.ownerGrant === 'expired')) &&
    database.ownerBindingSha256 == null &&
    database.settingsSha256 == null;
  const enrolled = ['unprepared', 'ready'].includes(database?.authState) && registeredOwnerCheckpointReady(host);
  if (
    !(
      identity &&
      host.H === 'ready' &&
      exactSchema &&
      database.setupImage === certificate.image &&
      authSchemas.includes(database.authSchemaSha256) &&
      checkpoint?.setupMarkerPresent === true &&
      /^[a-f0-9]{64}$/u.test(checkpoint.grantBindingSha256 ?? '') &&
      (pending || enrolled) &&
      (setupSlot || closedSlot) &&
      (database.authState !== 'ready' || (closedSlot && /^[a-f0-9]{64}$/u.test(database.settingsSha256 ?? '')))
    )
  )
    throw new NeedsAction(
      'PRIOR_SETUP_UNVERIFIED',
      '旧認定の未完導入・同一DB・正規準備checkpoint・保護API slotを確認できません',
      '署名済み旧セットと実観測を確認してください。通常Backendがすでに稼働している場合は --complete-prior-setup を外します',
    );
  return false;
}

const connectorPin = () => {
  const vars = fs.readFileSync(path.join(repositoryRoot, 'deploy/ansible/repository-vars.yml'), 'utf8');
  const url = /^codexia_connector_binary_url: (\S+)$/mu.exec(vars)?.[1];
  const binarySha = /^codexia_connector_binary_sha256: ([a-f0-9]{64})$/mu.exec(vars)?.[1];
  const version = /\/download\/([0-9.]+)\/cloudflared-linux-amd64$/u.exec(url ?? '')?.[1];
  assert.ok(url && binarySha && version, 'The pinned connector release is not declared');
  return {
    version,
    sha256: binarySha,
    unitSha256: sha(fs.readFileSync(path.join(repositoryRoot, 'deploy/systemd/codexia-cloudflared.service'))),
  };
};
const PROBE_PURPOSES = ['probe'];
const PROBE_TOKEN_ADDRESS = 'cloudflare_zero_trust_access_service_token.purpose["probe"]';
const protocolPaths = () =>
  Object.values(JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'deploy/cloudflare/public-protocol-paths.json'), 'utf8')))
    .map(item => item.path)
    .sort();

export { retiredProtocolResources };
/**
 * Whether the approved public-protocol transition has happened, from the real resources: the product Application carries
 * exactly the contracted overrides. A partial set is never read as enabled; it is stopped unless the transition is requested.
 */
export function protocolObserved(observation) {
  const declared = protocolPaths().map(item => `public ${item}`);
  return JSON.stringify(observation.publicPathOverrides) === JSON.stringify(declared);
}
const sha = value => createHash('sha256').update(value).digest('hex');

/** Absent-edge evidence: nothing is deployed in Cloudflare yet, so only the observed inventory binds the plan. */
const absentEdge = (origin, observation, now) => ({
  observedAt: now.toISOString(),
  origin,
  deployment: null,
  frontendState: 'absent',
  frontend: null,
  backend: null,
  ingressDigest: `sha256:${sha(JSON.stringify(digestEvidence({ existing: observation.existing, absent: observation.absent })))}`,
});

/** Real wiring of every port to the canonical implementation. Nothing here reimplements Cloudflare, State or locking. */
/** The process-boundary collaborators (external tools and networks); tests substitute only these, never the wiring. */
export const defaultSeams = Object.freeze({
  acquireBootstrapRelease,
  loadCfApproval,
  prepareCfRuntime: options =>
    prepareCfRuntime({
      ...options,
      bundledDirectory: isPackagedBootstrap(repositoryRoot) ? path.join(supplyDirectory, 'cf-runtime') : undefined,
    }),
  createCredentialStore,
  checkCredentialStorage,
  createTerminalApprover,
  createTerminalSelector,
  runDeployment,
  createCloudflareSession,
  createCloudflareObserver,
  localHostObserver,
  localInventory,
  readAuthSchemaQuery,
  serviceIdentity,
  planSchema: planLifecycleSchema,
  bootstrapInventoryInputs,
  prepareToolchain,
  checkEnvironment,
  createDeploymentEdge,
  readLocalConnector: async () => {
    const response = await fetch('http://127.0.0.1:2000/diag/tunnel', { redirect: 'error', signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200, 'connector の診断情報を取得できません');
    return response.json();
  },
});

/** One list of preconditions for doctor, plan and run (the credential storage is part of the environment, never a doctor-only check). */
export async function environmentChecks(seam, options) {
  return [...(await seam.checkEnvironment(options)), seam.checkCredentialStorage()];
}

function isPackagedBootstrap(root) {
  return (
    root === '/usr/lib/codexia-bootstrap' ||
    Boolean(fs.lstatSync(path.join(root, BOOTSTRAP_DEFAULT_RELEASE_DIRECTORY), { throwIfNoEntry: false })) ||
    fs.existsSync(path.join(root, 'node/bin/node'))
  );
}

/** Installed packages must use their own set. A source checkout may use an explicitly selected development release. */
export function currentReleaseSource(values, root = repositoryRoot) {
  const packagedDirectory = path.join(root, BOOTSTRAP_DEFAULT_RELEASE_DIRECTORY);
  const directory = values['release-dir'];
  const tag = values['release-tag'];
  if (isPackagedBootstrap(root)) {
    if (directory !== undefined || tag !== undefined) {
      throw new NeedsAction(
        'RELEASE_SOURCE_INVALID',
        'インストール済み製品配備セットは --release-dir / --release-tag で差し替えできません',
        '現在の対象にはパッケージ同梱セットを使う。--release-dir / --release-tag を外して再実行',
      );
    }
    return { directory: packagedDirectory };
  }
  assert.ok(values.repository, '--repository <owner>/codexia が必要');
  assert.ok(Boolean(directory) !== Boolean(tag), '--release-dir か --release-tag のいずれか一方が必要');
  return directory ? { directory } : { tag, repository: values.repository };
}

/** Bind the exact clean preparation checkpoint. */
function preparationEvidence(host, image, authSchemas, { migrating = false } = {}) {
  const database = host.database;
  const secretHashes = host.topology?.secretHashes;
  const issued = /^[a-f0-9]{64}$/u.test(database?.ownerSetupCheckpoint?.grantBindingSha256 ?? '');
  const ownerProof = /^[a-f0-9]{64}$/u.test(database?.preparedOwnerSha256 ?? '');
  const checkpoint =
    database.authState === 'pending' &&
    typeof database.ownerSetupCheckpoint?.setupMarkerPresent === 'boolean' &&
    (database.ownerSetupCheckpoint.grantBindingSha256 === null ||
      (!migrating && database.ownerSetupCheckpoint.setupMarkerPresent && issued && ownerProof)) &&
    database.ownerBindingSha256 == null &&
    (migrating ? /^sha256:[a-f0-9]{64}$/u.test(database.authSchemaSha256) : authSchemas.includes(database.authSchemaSha256))
      ? issued
        ? 'pending-issued'
        : 'pending'
      : !migrating &&
          ['unprepared', 'ready'].includes(database.authState) &&
          database.ownerSetupCheckpoint?.setupMarkerPresent === true &&
          issued &&
          ownerProof &&
          /^sha256:[a-f0-9]{64}$/u.test(database.ownerBindingSha256 ?? '') &&
          (database.authState !== 'ready' || /^[a-f0-9]{64}$/u.test(database.settingsSha256 ?? '')) &&
          authSchemas.includes(database.authSchemaSha256)
        ? database.authState
        : database.authState === 'absent' &&
            database.bootstrapIntent?.image === image &&
            database.bootstrapIntent.clusterId === database.clusterId &&
            database.bootstrapIntent.databaseOid === database.databaseOid &&
            !database.ownerSetupCheckpoint &&
            database.ownerBindingSha256 == null
          ? database.emptyAuthSchema === true
            ? 'empty-auth-schema'
            : 'auth-absent'
          : null;
  const prepared = database?.setupImage ?? database?.bootstrapIntent?.image;
  if (
    prepared !== image ||
    host.M !== 'ready' ||
    host.backend.state !== 'absent' ||
    host.transaction !== null ||
    host.topology?.systemUnits?.gateState !== 'closed' ||
    !(host.H === 'ready' || (host.H === 'partial' && host.topology?.hostReadyExceptConnector === true)) ||
    !/^[a-f0-9]{64}$/u.test(host.hostId ?? '') ||
    !/^[1-9][0-9]{0,19}$/u.test(database.clusterId ?? '') ||
    !/^[1-9][0-9]{0,9}$/u.test(database.databaseOid ?? '') ||
    database.state !== 'initialized' ||
    database.authoringEmpty !== true ||
    !checkpoint ||
    host.topology?.preparedSecrets?.base !== true ||
    (!['auth-absent', 'empty-auth-schema'].includes(checkpoint) && host.topology.preparedSecrets.auth !== true) ||
    !secretHashes ||
    !Object.values(secretHashes).length ||
    !Object.values(secretHashes).every(value => /^[a-f0-9]{64}$/u.test(value))
  )
    return null;
  return {
    checkpoint,
    ...(checkpoint === 'pending' && { setupMarkerPresent: database.ownerSetupCheckpoint.setupMarkerPresent }),
    hostId: host.hostId,
    hostState: host.H,
    database: `${database.clusterId}:${database.databaseOid}`,
    databaseEvidence: digestEvidence({
      ...database,
      setupImage: null,
      bootstrapIntent: database.bootstrapIntent ? { ...database.bootstrapIntent, image: null } : null,
    }),
    ...(migrating && {
      preservedDatabase: digestEvidence({
        ...database,
        setupImage: null,
        bootstrapIntent: database.bootstrapIntent ? { ...database.bootstrapIntent, image: null } : null,
        schemaFingerprint: null,
        authSchemaSha256: null,
        migrationStepsDigest: null,
      }),
    }),
    secretSet: digestEvidence(secretHashes),
    ...(ownerProof ? { ownerProof: database.preparedOwnerSha256 } : {}),
  };
}

/** A protected clean installation may move with the approved preservation and migration evidence. */
export function preparedCandidateBinding({
  host,
  target,
  prior,
  candidate,
  authSchemas = certifiedAuthSchemas(),
  permitMigration = false,
}) {
  const database = host.database;
  const prepared = database?.setupImage ?? database?.bootstrapIntent?.image;
  if (!prepared || prepared === candidate.image || !['absent', 'setup'].includes(host.backend?.state)) return null;
  const stop = (message, next) => {
    throw new NeedsAction('PREPARED_CANDIDATE', message, next);
  };
  if (!prior || prior.image !== prepared)
    stop(
      '準備済みBackendの署名済み旧Releaseが必要です',
      '旧パッケージから同梱配備セットを取り出し、--prior-release-dir で指定してください',
    );
  const previous = validatePushDeploymentCertificate(prior, prior.verifiedMainSha, target);
  const next = validatePushDeploymentCertificate(candidate, candidate.verifiedMainSha, target);
  if (
    previous.identity.profile !== 'full' ||
    next.identity.profile !== 'full' ||
    compareComponentVersions(next.identity.version, previous.identity.version) <= 0 ||
    previous.identity.persistenceFormat !== next.identity.persistenceFormat
  )
    stop(
      '準備済みDBと候補のschemaが同一ではありません',
      '旧認定と実適用済み移行ステップを照合する保護移行が必要です。再初期化しないでください',
    );
  if (database.ownerGrant === 'expired')
    throw new NeedsAction(
      'OWNER_GRANT_EXPIRED',
      '旧認定の本人登録キーの期限が切れています。変更はしていません',
      ownerGrantReissue(target, prepared, process.getuid()),
    );
  const migrating =
    database.schemaFingerprint !== previous.identity.migrationFingerprint ||
    next.identity.migrationFingerprint !== previous.identity.migrationFingerprint;
  if (migrating && !permitMigration)
    stop(
      '準備済みDBと候補のschemaが同一ではありません',
      '旧認定と実適用済み移行ステップを照合する保護移行が必要です。再初期化しないでください',
    );
  const evidence = preparationEvidence(host, prepared, authSchemas, { migrating });
  if (!evidence || (migrating && evidence.checkpoint !== 'pending'))
    stop(
      '安全な準備状態とOwner・grantの保全証拠を確認できません',
      '現在のOwner・grant・API公開状態を保全し、対応する保護再開を選択してください',
    );
  return {
    target,
    evidence,
    priorImage: prepared,
    priorSource: previous.verifiedMainSha,
    image: candidate.image,
    source: next.verifiedMainSha,
    fingerprint: next.identity.migrationFingerprint,
    ...(migrating && { previousFingerprint: previous.identity.migrationFingerprint }),
  };
}

/** Resolve the existing certified migration plan from the observed receipt or committed prefix. */
export async function resolvePreparedCandidate({ host, target, prior, candidate, intermediate, authSchemas, plan }) {
  const binding = preparedCandidateBinding({ host, target, prior, candidate, authSchemas, permitMigration: true });
  if (!binding?.previousFingerprint) return binding;
  const database = host.database;
  let fromImage = prior.image;
  let fromFingerprint = binding.previousFingerprint;
  let prefix = null;
  if (
    database.schemaFingerprint !== fromFingerprint &&
    database.schemaFingerprint !== binding.fingerprint &&
    !/^sha256:[a-f0-9]{64}$/u.test(database.migrationStepsDigest ?? '')
  ) {
    if (!intermediate)
      throw new NeedsAction(
        'PREPARED_CANDIDATE',
        '中間schemaの署名済み認定が必要です',
        '--intermediate-release-dir または --intermediate-release-tag を指定してください',
      );
    const certified = validatePushDeploymentCertificate(intermediate, intermediate.verifiedMainSha, target);
    assert.equal(certified.identity.profile, 'full');
    assert.equal(certified.identity.persistenceFormat, prior.identity.persistenceFormat);
    assert.equal(certified.identity.migrationFingerprint, database.schemaFingerprint);
    assert.ok(
      compareComponentVersions(certified.identity.version, prior.identity.version) > 0 &&
        compareComponentVersions(candidate.identity.version, certified.identity.version) > 0,
    );
    prefix = await plan({ priorImage: fromImage, candidateImage: certified.image });
    assert.equal(prefix.from, fromFingerprint);
    assert.equal(prefix.target, certified.identity.migrationFingerprint);
    assert.equal(prefix.steps, 0, 'The intermediate receipt must already be certified');
    fromImage = certified.image;
    fromFingerprint = certified.identity.migrationFingerprint;
  }
  const migration = await plan({ priorImage: fromImage, candidateImage: candidate.image });
  assert.equal(migration.from, fromFingerprint);
  assert.equal(migration.target, binding.fingerprint);
  return { ...binding, migration: { ...migration, priorImage: fromImage, ...(prefix && { prefix }) } };
}

/** Execute only the exact approved intent rebind under the canonical lock, then prove the same checkpoint. */
export async function rebindPreparation({
  binding,
  stateDirectory,
  observe,
  ansible,
  target,
  prior,
  candidate,
  authSchemas,
  intermediate,
  plan,
}) {
  return withHostLock(stateDirectory, async lock => {
    const current = await observe();
    assert.deepEqual(
      await resolvePreparedCandidate({ host: current.host, target, prior, candidate, intermediate, authSchemas, plan }),
      binding,
      '準備済み候補の承認後に観測が変わりました',
    );
    await withPrivateDirectory('codexia-preparation-', async directory => {
      const extraVarsFile = path.join(directory, 'vars.json');
      fs.writeFileSync(
        extraVarsFile,
        JSON.stringify({
          codexia_prepared_candidate: binding,
          codexia_host_lock_holder_pid: process.pid,
        }),
        { mode: 0o600, flag: 'wx' },
      );
      await ansible.playbook('rebind-prepared-candidate.yml', { target, extraVarsFile }, lock);
    });
    const verified = await observe();
    assert.equal(verified.host.database.schemaFingerprint, binding.fingerprint);
    const actual = preparationEvidence(verified.host, binding.image, authSchemas, { migrating: Boolean(binding.migration) });
    assert.ok(actual && (!binding.migration || authSchemas.includes(verified.host.database.authSchemaSha256)));
    const comparable = ({ databaseEvidence, ...remaining }) => remaining;
    assert.deepEqual(
      binding.migration ? comparable(actual) : actual,
      binding.migration ? comparable(binding.evidence) : binding.evidence,
      '準備候補の付け替えを観測できません。再観測してください',
    );
  });
}

export async function buildDeps(
  { command, values },
  { ui, stdin = process.stdin, stdout = process.stderr, clock = () => new Date(), seams = {} },
) {
  const seam = { ...defaultSeams, ...seams };
  const target = { repository: values.repository };
  if (values['repository-id'] !== undefined) target.repositoryId = positive(values['repository-id'], '--repository-id');
  if (values['owner-id'] !== undefined) target.ownerId = positive(values['owner-id'], '--owner-id');
  const windowMinutes = Number(values['window-minutes'] ?? 60);
  assert.ok(Number.isFinite(windowMinutes) && windowMinutes > 0, '--window-minutes は正の有限値が必要です');
  const serviceHome = values['service-home'] ?? os.homedir();
  const stateDirectory = values['state-dir'] ?? path.join(serviceHome, '.local/state/codexia-deploy');
  const stateWorkspace = path.join(stateDirectory, 'opentofu');
  const moduleConfig = { workingDirectory: stateWorkspace, moduleDirectory: hclDirectory };
  const socketDirectory = values['socket-dir'] ?? path.join(serviceHome, '.local/share/codexia-backup-postgres/socket');
  // The host observation (deploy/ansible/preflight-observe.py) and the host lock read the canonical locations under the service
  // home. A deployment (plan/run) never proceeds with another State or socket: it would compare two different worlds.
  if (command !== 'doctor') {
    for (const [flag, chosen, canonical] of [
      ['state-dir', stateDirectory, path.join(serviceHome, '.local/state/codexia-deploy')],
      ['socket-dir', socketDirectory, path.join(serviceHome, '.local/share/codexia-backup-postgres/socket')],
    ]) {
      if (path.resolve(chosen) !== canonical) {
        throw new NeedsAction(
          'NONCANONICAL_PLACEMENT',
          `--${flag} ${chosen} は配備（plan/run）では使えない。観測と host lock は ${canonical} だけを見る`,
          `--${flag} を外して再実行（例: codexia-bootstrap ${command}）。別の home を使う場合は --service-home を指定`,
        );
      }
    }
  }
  const nonInteractive = values['non-interactive'] === true;
  const lifecycle = createLifecycle();
  const terminal = { input: stdin, output: stdout, signal: lifecycle.signal, onInterrupt: () => lifecycle.requestStop() };
  const approve = nonInteractive
    ? createGrantApprover(parseGrants(values.approve), { notice: ui.notice })
    : values['auto-approve']
      ? createAutoApprover(seam.createTerminalApprover(terminal), { notice: ui.notice })
      : seam.createTerminalApprover(terminal);
  const selectCandidate = nonInteractive ? null : seam.createTerminalSelector(terminal);
  const presentation = createTerminalPresentation(terminal);
  const onDeviceCode = presentation.device;
  // Every free-text input carries one contract: purpose, accepted format/example, effect and how to cancel or resume.
  const inputSetting = async (flag, spec) => {
    const { validate } = spec;
    const supplied = values[flag];
    let value = supplied ?? null;
    if (value === null && !nonInteractive) {
      try {
        value = await lifecycle.guard(() =>
          presentation.text({ cancel: `Ctrl+C で中断（何も変更しない）。--${flag} を付けて再実行すれば入力を省略できる`, ...spec }),
        );
      } catch (error) {
        // Without a terminal the prompt cannot run: name the exact flag instead of a generic "terminal required".
        if (error?.code === 'NEEDS_TERMINAL')
          throw new NeedsAction(
            'INPUT_REQUIRED',
            `${spec.message}が未指定で、入力できる端末がない: ${spec.purpose}`,
            `--${flag} を指定するか対話端末で再実行`,
          );
        throw error;
      }
    }
    const problem = value ? validate(value) : undefined;
    if (!value || problem) {
      throw new NeedsAction(
        'INPUT_REQUIRED',
        problem ? `--${flag} の値が使えない: ${problem}` : `${spec.message}が未指定: ${spec.purpose}`,
        `--${flag} を指定するか対話端末で再実行`,
      );
    }
    return value;
  };
  const diagnostics = createDiagnostics({ clock, command, target });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codexia-local-'));
  const cleanups = [() => fs.rmSync(scratch, { recursive: true, force: true })];
  let cloudflareSession = null;
  let runtime = null;
  const issued = new Map();
  // Ansible task progress (task names only) is forwarded to whichever sink the session installs.
  const progress = { sink: null };
  const onProgress = event => progress.sink?.(event);
  const state = {
    prior: null,
    release: null,
    selection: null,
    teamName: null,
    authorPolicyId: null,
    authorPolicy: null,
    observer: null,
    edgeOptions: null,
    toolchain: null,
    probe: null,
    protocolEnabled: false,
    protocolRequested: false,
    // Cloudflare accepts a Worker route only after the Worker's first version exists. Until the first candidate is uploaded
    // OpenTofu declares no Worker route; the publication then requests the transition.
    workerNeverDeployed: true,
    workerRoutesRequested: false,
  };
  const ui2 = {
    ...ui,
    approve: request => lifecycle.guard(() => approve(request)),
    select: request => lifecycle.guard(() => (selectCandidate ? selectCandidate(request) : Promise.resolve(null))),
  };

  // cf preparation is side-effect free until login: a stop request kills its child and removes everything it created.
  let preparing = null;
  const lazy = () => {
    lifecycle.assertRunning();
    preparing ??= (async () => {
      const approval = await seam.loadCfApproval({ file: path.join(supplyDirectory, 'cf-approval.json') });
      // The tmpfs-only credential store is created before cf and removed on every exit path, including a refused or failed start.
      const credentialStore = seam.createCredentialStore({ notice: ui.notice });
      cleanups.push(() => credentialStore.remove());
      const cfDirectory = path.join(scratch, 'cf');
      fs.mkdirSync(cfDirectory, { mode: 0o700 });
      runtime = await seam.prepareCfRuntime({
        approval,
        credentialStore,
        directory: cfDirectory,
        supplyDirectory,
        signal: lifecycle.signal,
      });
      cleanups.push(() => runtime.cleanup());
      lifecycle.assertRunning();
      cloudflareSession = seam.createCloudflareSession({
        runtime,
        repositoryId: target.repositoryId,
        approve,
        notice: ui.notice,
        clock,
        stopSignal: lifecycle.signal,
        canDisplayDeviceCode: Boolean(stdin.isTTY && stdout.isTTY),
        onDeviceCode,
      });
    })();
    return preparing;
  };

  const cloudflare = {
    async select() {
      await configureTarget();
      await lazy();
      lifecycle.assertRunning();
      if (!(await cloudflareSession.isAuthenticated()))
        await cloudflareSession.login({
          scopes: [...CF_READ_SCOPES, CF_TOKEN_PROVISION_SCOPE, ...(command === 'run' ? CF_WRITE_SCOPES : [])],
        });
      // The operator sees names and the reason for the choice; the UUID is an aid (hint), never the primary label.
      const choose = async ({ id, list, selected, title, noun, basis, empty }) => {
        const known = item => `${item.name}（ID ${item.id}）`;
        if (selected) {
          const found = list.find(candidate => candidate.id === selected);
          if (found) {
            ui.notice(`${noun}を指定どおり選択: ${known(found)}`);
            return selected;
          }
          throw new NeedsAction('TARGET_MISMATCH', `--${id}-id が観測済みの候補と一致しません`, `--${id}-id を確認して再実行`);
        }
        if (list.length === 1) {
          ui.notice(`${noun}を自動選択: ${known(list[0])} — 根拠: ${basis}（候補は 1 件のみ）`);
          return list[0].id;
        }
        if (!nonInteractive && list.length > 1) {
          const candidate = await ui2.select({
            id,
            title,
            details: [`選択の根拠: ${basis}（候補 ${list.length} 件）`],
            candidates: list,
            label: item => item.name,
            describeCandidate: item => [`ID ${item.id}`],
            binding: list,
          });
          if (candidate) return candidate.id;
          throw new NeedsAction('TARGET_SELECTION_CANCELLED', `${title}を取り消しました`, 'codexia-bootstrap run で再開');
        }
        if (list.length === 0) throw new NeedsAction('TARGET_SELECTION', empty, `権限と対象を確認し、必要なら --${id}-id を指定して再実行`);
        throw new NeedsAction(
          'TARGET_SELECTION',
          `${title}を確定できません（候補 ${list.length} 件）`,
          `候補を確認し --${id}-id を指定して再実行: ${list.map(item => `${item.name}=${item.id}`).join(', ')}`,
        );
      };
      const accounts = await cloudflareSession.listAccounts();
      const accountId = await choose({
        id: 'account',
        list: accounts,
        selected: values['account-id'],
        title: 'Cloudflare Account の選択',
        noun: 'Account',
        basis: 'このログインで操作できる Account',
        empty: 'このログインで操作できる Cloudflare Account を観測できない',
      });
      const hostnames = [state.origin.hostname, managementHostname];
      const zones = (await cloudflareSession.listZones(accountId)).filter(zone =>
        hostnames.every(host => host === zone.name || host.endsWith(`.${zone.name}`)),
      );
      const zoneId = await choose({
        id: 'zone',
        list: zones,
        selected: values['zone-id'],
        title: 'Cloudflare Zone の選択',
        noun: 'Zone',
        basis: `公開 FQDN (${hostnames[0]}) と管理用ホスト名 (${hostnames[1]}) の両方を含む Zone`,
        empty: `公開 FQDN (${hostnames[0]}) と管理用ホスト名 (${hostnames[1]}) の両方を含む Zone がこの Account にない`,
      });
      await cloudflareSession.verifyTarget({ accountId, zoneId, hostnames });
      state.selection = { accountId, zoneId };
      const organization = await cloudflareSession.getZeroTrustOrganization(accountId);
      const teamName = values['team-name'] ?? organization.teamName;
      if (teamName !== organization.teamName) {
        throw new NeedsAction(
          'TEAM_MISMATCH',
          `指定team nameが観測したauth_domainと一致しない: ${organization.authDomain}`,
          `--team-name ${organization.teamName} を確認して再実行`,
        );
      }
      const dedicatedNames = new Set([
        `Codexia ${target.repositoryId} identity-probe`,
        `Codexia SSH (${target.repositoryId})`,
        `Codexia ${target.repositoryId} public-protocol`,
      ]);
      const candidates = (await cloudflareSession.listAccessPolicies(accountId))
        .filter(policy => policy.decision === 'allow' && !dedicatedNames.has(policy.name))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      if (candidates.length === 0)
        throw new NeedsAction(
          'AUTHOR_POLICY_ABSENT',
          '共有Allow Access policyを観測できない。既存資源を作成・変更せず停止',
          '共有Allow policyの承認済み準備後にplanを再実行',
        );
      const requestedPolicy = values['author-policy-id'];
      if (requestedPolicy && !candidates.some(policy => policy.id === requestedPolicy)) {
        throw new NeedsAction(
          'AUTHOR_POLICY_MISMATCH',
          '指定author policyが観測済みの共有Allow policy候補に一致しない',
          `候補のいずれかを --author-policy-id に指定: ${candidates.map(policy => `${policy.name} (${policy.id})`).join(', ')}`,
        );
      }
      if (nonInteractive && (!requestedPolicy || !values['team-name'])) {
        throw new NeedsAction(
          'IDENTITY_INPUT_REQUIRED',
          '非対話では観測済みauthor policyとteam nameを明示する',
          '--author-policy-id <観測済みUUID> --team-name <観測済みteam name> を指定',
        );
      }
      const selectable = requestedPolicy ? candidates.filter(policy => policy.id === requestedPolicy) : candidates;
      const short = sha256 => String(sha256 ?? '').slice(0, 12) || '不明';
      // An explicit --author-policy-id that names exactly one observed candidate is the operator's own selection: asking again on every
      // run adds no decision (the policy is still re-verified and shown in the approval that precedes any change).
      const candidate =
        nonInteractive || (requestedPolicy && selectable.length === 1)
          ? selectable[0]
          : await ui2.select({
              id: 'cloudflare-identity',
              title: '共有Allow policyの選択（誰が Codexia にアクセスできるか）',
              details: [
                `Account ${accounts.find(account => account.id === accountId)?.name ?? ''}（ID ${accountId}） / Zone ${zones.find(zone => zone.id === zoneId)?.name ?? ''}（ID ${zoneId}）`,
                `Zero Trust organization ${organization.authDomain} (team ${teamName})`,
                `repository ${target.repository} (${target.repositoryId})`,
                `公開 origin ${state.origin.origin} / 管理用 ${managementHostname}`,
                'この policy は「Codexia の画面と API にアクセスできる人」の条件（include / require / exclude）を定めます',
                '適用先: Codexia の Access Application（公開 FQDN 全体）と本人確認用の経路。管理用ホスト名（SSH）には適用しません',
                '既存の共有 policy の内容は変更しません。Codexia 専用の policy がこれを参照して使うだけで、この policy を使うアプリが 1 つ増えます',
                '選択しただけでは何も変更されません。変更は後の承認でのみ行います',
              ],
              candidates: selectable,
              label: policy => `${policy.name} (${policy.id.slice(0, 8)})`,
              describeCandidate: policy => [
                `適用中 ${policy.appCount === null ? '不明' : `${policy.appCount} アプリ`} · 条件 ${short(policy.conditionsSha256)}`,
              ],
              detail: policy => [
                `ID ${policy.id}`,
                `この policy を使う既存アプリ数: ${policy.appCount === null ? '不明' : policy.appCount}`,
                `条件の識別子 (sha256): ${short(policy.conditionsSha256)}`,
                ...describeAccessPolicyConditions(policy),
              ],
              binding: {
                accountId,
                zoneId,
                authDomain: organization.authDomain,
                teamName,
                repository: target.repository,
                repositoryId: target.repositoryId,
                origin: state.origin.origin,
                managementHostname,
                candidates: candidates.map(({ id, name, decision, appCount, include, require, exclude, conditionsSha256 }) => ({
                  id,
                  name,
                  decision,
                  appCount,
                  include,
                  require,
                  exclude,
                  conditionsSha256,
                })),
              },
            });
      if (!candidate)
        throw new NeedsAction('IDENTITY_SELECTION', 'author policy選択は取消または未確定。変更なし', 'codexia-bootstrap run で再開');
      state.teamName = teamName;
      state.authorPolicyId = candidate.id;
      state.authorPolicy = candidate;
      await cloudflare.verifyAuthorPolicy();
      ui.notice(`Cloudflare identityを観測・選択: team=${teamName} author-policy=${candidate.name} (${candidate.id})`);
      if (!nonInteractive) for (const line of describeAccessPolicyConditions(candidate)) ui.notice(line);
      return state.selection;
    },
    async verifyAuthorPolicy(expected = null) {
      lifecycle.assertRunning();
      if (!state.selection || !state.authorPolicy)
        throw new NeedsAction('AUTHOR_POLICY_UNKNOWN', 'author policyの選択結果がありません', 'planを再実行してpolicyを選択');
      const observed = await cloudflareSession.getAccessPolicy(state.selection.accountId, state.authorPolicyId);
      if (
        observed.id !== state.authorPolicy.id ||
        observed.name !== state.authorPolicy.name ||
        observed.decision !== 'allow' ||
        observed.conditionsSha256 !== state.authorPolicy.conditionsSha256 ||
        (expected &&
          (observed.id !== expected.id || observed.name !== expected.name || observed.conditionsSha256 !== expected.conditionsSha256))
      ) {
        throw new NeedsAction(
          'AUTHOR_POLICY_CHANGED',
          '選択後に共有Allow policyの条件が変わった。Cloudflare変更Planは承認せず停止',
          '条件を再確認してplanを再実行',
        );
      }
      return { id: observed.id, name: observed.name, conditionsSha256: observed.conditionsSha256 };
    },
    async token(role) {
      const existing = issued.get(role);
      if (existing) {
        await cloudflareSession.assertUsable(existing);
        return existing.token;
      }
      const handle = await cloudflareSession.issue({ role, ...state.selection });
      issued.set(role, handle);
      return handle.token;
    },
    close: async () => (cloudflareSession ? cloudflareSession.close() : { revoked: [], unknown: [] }),
  };

  const variables = () => ({
    repository_id: String(target.repositoryId),
    team_name: state.teamName,
    product_hostname: state.origin.hostname,
    management_hostname: managementHostname,
    author_policy_id: state.authorPolicyId,
    // The local first run issues the probe Service Token so the public path can be observed without any manual credential.
    service_token_purposes: JSON.stringify(PROBE_PURPOSES),
    // The desired value follows the approved transition: requested for it, otherwise what the real resources show (never silently reverted).
    // Rebuilding a VM closes the public paths: publication returns through its own admission and approval.
    public_protocol_enabled: String(!state.rebuilding && (state.protocolEnabled || state.protocolRequested)),
    worker_routes_enabled: String(!state.workerNeverDeployed || state.workerRoutesRequested),
    ...(state.probeRotation
      ? {
          service_token_secret_versions: JSON.stringify({ probe: state.probeRotation.version }),
          service_token_previous_secret_expires_at: state.probeRotation.previousExpiresAt,
        }
      : {}),
  });
  const observerFor = token =>
    seam.createCloudflareObserver({
      token,
      contract: loadContract(),
      hcl: { directory: hclDirectory },
      variables: {
        repository_id: target.repositoryId,
        author_policy_id: state.authorPolicyId,
        product_hostname: state.origin.hostname,
        management_hostname: managementHostname,
        tunnel_name: 'codexia',
        worker_name: 'codexia-frontend',
        service_token_purposes: PROBE_PURPOSES,
        // Unset: the Worker's own state decides. Requested: the publication declares the routes after the first candidate upload.
        worker_routes_enabled: state.workerRoutesRequested ? true : undefined,
      },
    });

  let managementHostname;
  const sourceOf = dir => ({ directory: dir });
  const acquire = async source => seam.acquireBootstrapRelease({ source, target, scratchRoot: scratch });
  const acquireRelease = async () => {
    const source = currentReleaseSource(values, seams.runtimeRoot ?? repositoryRoot);
    const current = await acquire(source);
    state.release = current;
    cleanups.push(() => current.cleanup());
    target.repository ??= state.release.summary.repository;
    target.repositoryId ??= state.release.summary.repositoryId;
    target.ownerId ??= state.release.summary.ownerId;
    // R8: the running Backend's identity must be backed by its own signed Release (never trusted from the host's say-so).
    if (values['prior-release-dir'] || values['prior-release-tag']) {
      const prior = await seam.acquireBootstrapRelease({
        source: values['prior-release-dir']
          ? sourceOf(values['prior-release-dir'])
          : { tag: values['prior-release-tag'], repository: target.repository },
        target,
        scratchRoot: scratch,
      });
      cleanups.push(() => prior.cleanup());
      state.prior = prior.admission.certificate;
      if (values['recover-restored'])
        state.priorFrontend = {
          identity: prior.admission.frontend.identity,
          artifactDigest: prior.admission.frontend.certifiedArchiveSha256,
        };
      if (values['complete-prior-setup']) {
        const candidate = current.admission.certificate;
        assert.ok(
          state.prior.image !== candidate.image &&
            state.prior.identity.sourceSha !== candidate.identity.sourceSha &&
            compareComponentVersions(state.prior.identity.version, candidate.identity.version) < 0,
          '完遂対象は現在のセットとは異なる、より古い署名済み認定セットである必要があります',
        );
        state.release = prior;
      }
    }
    if (values['intermediate-release-dir'] || values['intermediate-release-tag']) {
      const middle = await acquire(
        values['intermediate-release-dir']
          ? sourceOf(values['intermediate-release-dir'])
          : { tag: values['intermediate-release-tag'], repository: target.repository },
      );
      cleanups.push(() => middle.cleanup());
      state.intermediate = middle.admission.certificate;
    }
    return state.release;
  };

  // Target configuration is a separate step from Release verification: nothing here depends on the Release beyond its
  // having been verified first. Idempotent; `cloudflare.select()` calls it when the session has not.
  let configured = null;
  const configureTarget = () => {
    configured ??= (async () => {
      const asked = ['public-origin', 'management-hostname'].filter(flag => values[flag] === undefined);
      ui.step?.('公開先の設定（公開 FQDN と管理用ホスト名）');
      if (!nonInteractive && asked.length) {
        showNote(ui, '2 つの名前の違い', [
          '公開 FQDN: 利用者がブラウザーで開く Codexia の HTTPS アドレス（例 example.org）。https:// は自動で補います',
          '管理用ホスト名: 運用者の SSH 管理経路専用の DNS 名（例 ssh.example.org）。公開せず Cloudflare Access で保護します',
          '2 つとも、同じ Cloudflare Zone（ドメイン）の配下である必要があります。次の工程で両方を含む Zone を選びます',
          'ここで入力しても Cloudflare や VM は変更されません（変更は承認後のみ）',
        ]);
      }
      const approvedOrigin = normalizeOrigin(
        await inputSetting('public-origin', {
          message: '公開 FQDN',
          purpose: '利用者が Codexia にアクセスする HTTPS の公開アドレス',
          example: 'example.org',
          format: 'FQDN のみ（ポート・パス・末尾の / は不要。https:// は補います）',
          effect: 'この名前に Access Application / DNS / Worker route を宣言します（承認前は変更なし）',
          placeholder: 'example.org',
          validate: originInputError,
        }),
      );
      managementHostname = (
        await inputSetting('management-hostname', {
          message: '管理用 DNS ホスト名',
          purpose: 'SSH 管理経路用の DNS 名。公開せず Cloudflare Access（専用 policy）で保護',
          example: 'ssh.example.org',
          format: 'ホスト名のみ。公開 FQDN と同じ Zone 配下（https:// は不要）',
          effect: 'この名前に管理用 Access Application と Tunnel 経路を宣言します（承認前は変更なし）',
          placeholder: 'ssh.example.org',
          validate: value => hostnameError(value.trim().toLowerCase()),
        })
      )
        .trim()
        .toLowerCase();
      state.origin = new URL(approvedOrigin);
      ui.notice(`公開先: 公開 FQDN ${state.origin.hostname} / 管理用 ${managementHostname}`);
    })();
    return configured;
  };

  let inventory = null;
  let stageRuns = 0;
  let preflight = null;
  const PREFLIGHT_REUSE_MS = 3 * 60 * 1000;
  const takePreflight = ({ skipSchemaPlan }) => {
    const taken = preflight;
    preflight = null;
    return taken && !skipSchemaPlan && taken.stageRuns === stageRuns && clock().getTime() - taken.at <= PREFLIGHT_REUSE_MS
      ? taken.observed
      : null;
  };
  const hostObserver = async ({ skipSchemaPlan = false } = {}) => {
    inventory ??= seam.localInventory({ scratch, target, ...seam.serviceIdentity({ userInfo: () => os.userInfo() }) });
    const observed = await seam
      .localHostObserver({
        context: target,
        inventory,
        scratchRoot: scratch,
        authSchemaQuery: await seam.readAuthSchemaQuery(),
        recovery: values['recover-restored'] === true,
        onProgress,
      })
      .observe({ onProgress });
    // A compatible update whose installed release has another schema fingerprint may carry migration steps: they are
    // resolved and their digest joins the observed database evidence, hence the reviewed plan and its approval.
    // A held schema change (writer stopped by an interrupted approved apply) is resolved the same way from the retained
    // prior release and the journal's record to the candidate, which may be a corrected one; the operator reviews and
    // approves what remains.
    const backend = observed.host?.backend;
    const held = backend?.state === 'held' ? (observed.host.transaction?.schemaChange ?? null) : null;
    const writer = backend?.state === 'running' ? backend.writer : null;
    const priorImage = writer?.image ?? (held ? backend.priorImage : null);
    const priorFingerprint = writer ? writer.identity?.migrationFingerprint : held?.from;
    const candidate = state.release?.admission?.certificate;
    if (
      !skipSchemaPlan &&
      priorImage &&
      candidate &&
      observed.host.database?.state === 'initialized' &&
      priorFingerprint !== candidate.identity?.migrationFingerprint
    ) {
      const schemaPlan = await seam.planSchema({
        context: target,
        inventory,
        scratchRoot: scratch,
        environment: process.env,
        candidateImage: candidate.image,
        priorImage,
        held: held && { fingerprint: held.target, stepsDigest: held.stepsDigest, image: held.image },
        lockHolderPid: currentHostLock() ? process.pid : null,
        onProgress,
      });
      return { ...observed, host: { ...observed.host, database: { ...observed.host.database, schemaPlan } } };
    }
    return observed;
  };

  const prepareSchemaPlan = ({ priorImage, candidateImage }) =>
    seam.planSchema({
      context: target,
      inventory,
      scratchRoot: scratch,
      environment: process.env,
      priorImage,
      candidateImage,
      lockHolderPid: currentHostLock() ? process.pid : null,
      onProgress,
    });

  // The probe credential exists only in the approved State (created once by the IaC); read under the host lock.
  const withObservedState = async read => {
    await toolchain();
    const config = sessionDeps.infrastructure.config(await cloudflare.token('observation'));
    const readHeld = lock => read(lock, config);
    // Inside an engine transaction the host lock is already held by this process: use it (a second open would self-conflict).
    const held = currentHostLock();
    return held ? readHeld(held) : withHostLock(stateDirectory, readHeld);
  };
  const readStateOutputs = names => withObservedState((lock, config) => readSensitiveOutputs(lock, config, { names }));
  const readProbe = async () => {
    const outputs = await readStateOutputs(['service_token_credentials']);
    const probe = outputs.service_token_credentials?.probe;
    state.probe = probe?.client_id && probe?.client_secret ? { clientId: probe.client_id, clientSecret: probe.client_secret } : null;
    return state.probe;
  };

  const probeRepairRequested =
    values['allow-rotate']?.length === 1 &&
    values['allow-rotate'][0] === PROBE_TOKEN_ADDRESS &&
    !values['allow-update']?.length &&
    !values['allow-delete']?.length;
  let probeRepairSettled = false;
  const probeHostEvidence = ({ host, hostPinSha256 }) => ({
    hostId: host?.hostId,
    hostPinSha256,
    retainedSha256: digestEvidence({
      M: host?.M,
      H: host?.H,
      database: host?.database,
      backend: host?.backend,
      transaction: host?.transaction,
      topology: host?.topology,
    }),
  });
  const probeInventoryEvidence = ({ existing, absent, publicPathOverrides }) => {
    const { [PROBE_TOKEN_ADDRESS]: _probeId, ...retained } = existing;
    return digestEvidence({ existing: retained, absent: absent.filter(address => address !== PROBE_TOKEN_ADDRESS), publicPathOverrides });
  };
  const probeMatches = (record, id, probe) =>
    Boolean(id && probe && record?.id === id && record.client_id === probe.clientId && record.client_secret === probe.clientSecret);
  // The same observed writer class determines whether repair may begin and what its credential probe must prove.
  const probeBackendExpectation = host => {
    const { backend, database, topology } = host ?? {};
    const gate = topology?.systemUnits?.gateState;
    if (backend?.state === 'running' && gate === 'open' && backendExpectedByHost(host)) return true;
    if (backend?.state === 'absent' && gate === 'closed') return false;
    if (backend?.state !== 'setup' || !['closed', 'open'].includes(gate)) return null;
    const certificate = [state.release?.admission.certificate, state.prior].find(
      cert => cert && cert.image === database?.setupImage && cert.identity.migrationFingerprint === database.schemaFingerprint,
    );
    const checkpoint = database?.ownerSetupCheckpoint;
    if (
      !certificate ||
      database.state !== 'initialized' ||
      !certifiedAuthSchemas().includes(database.authSchemaSha256) ||
      checkpoint?.setupMarkerPresent !== true ||
      !/^[a-f0-9]{64}$/u.test(checkpoint.grantBindingSha256 ?? '') ||
      !/^[a-f0-9]{64}$/u.test(backend.containerSha256 ?? backend.unitSha256 ?? '') ||
      !['pending', 'unprepared'].includes(database.authState) ||
      (database.authState === 'pending'
        ? database.ownerBindingSha256 !== null
        : !/^sha256:[a-f0-9]{64}$/u.test(database.ownerBindingSha256 ?? ''))
    )
      return null;
    return false;
  };
  // A missing ordinary Backend can return an upstream error, but never a credential rejection.
  const probeReachability = (host, edge) => {
    const expectedBackend = probeBackendExpectation(host);
    if (expectedBackend === null || !['absent', 'running'].includes(edge?.frontendState) || edge.probeFailures?.frontend) return null;
    const backendFailure = edge.probeFailures?.backend;
    if (expectedBackend) return edge.backend && !backendFailure ? true : null;
    if (edge.backend !== null || (backendFailure && backendFailure !== 'edge-upstream-error')) return null;
    if (host.backend.state === 'setup' && (edge.frontendState !== 'running' || edge.publicProtocolEnabled !== false)) return null;
    return edge.frontendState === 'running';
  };
  const readProbeRecord = () => withObservedState((lock, config) => readStateAttributes(lock, config, PROBE_TOKEN_ADDRESS));
  const adoptionReceipt = path.join(stateDirectory, 'state-adoption.json');
  const preparingReceipt = path.join(stateDirectory, 'state-adoption-preparing.json');
  const creationsReceipt = path.join(stateDirectory, 'state-adoption-creates.json');
  // Replace a record whole: an interrupted write must not leave a record that cannot be read back.
  const writeAdoption = (file, value) => {
    const temporary = `${file}.${randomUUID()}`;
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  };
  const readAdoption = file => {
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd);
      assert.ok(
        stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600,
        'State 取込み記録の所有者または mode が不正です',
      );
      return JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally {
      fs.closeSync(fd);
    }
  };
  const verifyLocalConnector = async (binding, units, observer) => {
    assert.ok(units?.unitsMatch && units.connectorActive && units.connectorReady, '認定済み connector の稼働を確認できません');
    const identity = await seam.readLocalConnector();
    assert.ok(typeof identity.connectorID === 'string' && identity.connectorID.length > 0, 'ローカル connector ID を確認できません');
    assert.ok(
      identity.tunnelID === binding.tunnel && identity.connections?.some(item => item.isConnected === true),
      'ローカル connector が承認対象 Tunnel に接続していません',
    );
    await observer.assertTunnelConnectors(binding.target.accountId, binding.tunnel, identity.connectorID);
    return identity.connectorID;
  };
  /** The local State endpoint and credentials as they are now; `readable` when the State outputs can be read. */
  const stateAccess = () => {
    const socket = fs.lstatSync(path.join(socketDirectory, '.s.PGSQL.5432'), { throwIfNoEntry: false });
    const credentialDirectory = fs.lstatSync(path.join(serviceHome, '.config/codexia-opentofu'), { throwIfNoEntry: false });
    const credentials = credentialDirectory && assertStateCredentials(serviceHome, { allowMissingFiles: true });
    return { socket, credentialDirectory, credentials, readable: Boolean(socket?.isSocket() && credentials) };
  };
  /**
   * Every recorded resource is still the same one; only the retired ones may have been deleted by the rebuild, and only
   * what an approved plan set out to create may have appeared.
   */
  const assertSameResources = (recorded, observed, created) => {
    const retired = new Set(retiredProtocolResources({ existing: recorded }));
    for (const [address, id] of Object.entries(recorded))
      if (!(retired.has(address) && observed[address] === undefined) && !replacedBy(created, address, observed[address]))
        assert.equal(observed[address], id, '記録した対象と Cloudflare 資源の観測結果が変わりました');
    for (const [address, id] of Object.entries(observed))
      if (!Object.hasOwn(recorded, address))
        assert.ok(
          Object.hasOwn(created, address) && (created[address] === null || created[address] === id),
          '承認した適用計画が作成した記録のない資源があります',
        );
  };
  const observeWorld = async ({ skipSchemaPlan = false, inspectAdoption = false } = {}) => {
    state.edgeOptions = null;
    // The VM observation (Ansible) and the Cloudflare inventory are independent read-only observations: run them together.
    const observer = observerFor(await cloudflare.token('observation'));
    const reused = takePreflight({ skipSchemaPlan });
    const [host, observation] = await Promise.all([reused ?? hostObserver({ skipSchemaPlan }), observer.observe(state.selection)]);
    const priorUnregistered =
      inspectAdoption && values['complete-prior-setup']
        ? assertPriorSetupHost(host, state.release.admission.certificate, certifiedAuthSchemas())
        : false;
    if (
      inspectAdoption &&
      values['complete-prior-setup'] &&
      host.host.database?.authState === 'recovery' &&
      host.host.database.ownerGrant === 'expired'
    )
      throw new NeedsAction(
        'OWNER_GRANT_EXPIRED',
        '旧認定の本人登録キーの期限が切れています。変更はしていません',
        `${ownerGrantReissue(target, host.host.database.setupImage, process.getuid())}\n旧認定の完遂は元の --complete-prior-setup で再開してください。`,
      );
    // On a converged rerun the verified candidate itself is the publication receipt for this image.
    if (!state.prior && host.host.backend?.writer?.image === state.release.admission.certificate.image) {
      state.prior = state.release.admission.certificate;
    }
    state.protocolEnabled = protocolObserved(observation);
    state.workerNeverDeployed = observation.workerNeverDeployed !== false;
    const tunnel = observation.existing['cloudflare_zero_trust_tunnel_cloudflared.codexia'];
    const preparing = inspectAdoption ? readAdoption(preparingReceipt) : null;
    const prepared = inspectAdoption ? readAdoption(adoptionReceipt) : null;
    assert.ok(!preparing || !prepared, 'State 取込みの準備記録が競合しています');
    const receipt = preparing ?? prepared;
    const { socket, credentialDirectory, credentials, readable } = stateAccess();
    // Whether this VM rebuilds the State is decided by the VM alone, never by what the earlier deployment left in Cloudflare.
    const rebuilding =
      inspectAdoption &&
      Boolean(tunnel) &&
      host.host.backend?.state === 'absent' &&
      host.host.transaction === null &&
      (Boolean(receipt) ||
        (!socket && !credentialDirectory && host.host.topology?.storagePresent === false && host.host.database?.state === 'absent'));
    if (inspectAdoption && probeRepairRequested && rebuilding && receipt)
      throw new NeedsAction(
        'PROBE_ADOPTION_CREDENTIAL',
        'State取込みの記録を保持しています',
        '--allow-rotateを外し、同じ取込みを再観測してください',
      );
    if (inspectAdoption && probeRepairRequested && (!readable || !tunnel || rebuilding))
      throw new NeedsAction(
        'PROBE_REPAIR_STATE',
        'probe資格修復には同一VMの読取り可能なStateとTunnelが必要です',
        'Stateの保護復旧を先に行い、通常の新規導入では--allow-rotateを外してください',
      );
    // The edge topology of an earlier per-path deployment cannot be read: with a State the session migrates it first;
    // without one the rebuild imports and deletes those resources.
    const retired = retiredProtocolResources(observation);
    if (
      inspectAdoption &&
      values['complete-prior-setup'] &&
      (receipt ||
        retired.length ||
        state.protocolEnabled ||
        (!readable && Object.keys(observation.existing).length > 0) ||
        (!tunnel && observation.workerNeverDeployed !== true && !observation.absent.includes('cloudflare_worker.frontend')) ||
        (!priorUnregistered && (!readable || !tunnel)))
    )
      throw new NeedsAction(
        'PRIOR_SETUP_STATE',
        '旧認定完遂には同一VMの既存Stateと保護されたTunnelが必要です',
        'Stateや公開経路の復旧を別承認で完了してください',
      );
    if (inspectAdoption && retired.length && !rebuilding && credentialDirectory) {
      assert.ok(!probeRepairRequested, 'probe資格修復の承認では旧公開構成を変更しません');
      // Reading the State outputs also restores the Service Token secret version, without which the migration plan would change it.
      if (readable) await readProbe();
      // The approval names the real resources, not just their addresses.
      const retiredIds = Object.fromEntries(retired.map(address => [address, observation.existing[address]]));
      return { ...host, retired, retiredIds };
    }
    if (receipt) assertSameResources(receipt.existing, observation.existing, readAdoption(creationsReceipt) ?? {});
    // Candidate selection belongs to operator dispatch, not the postcondition observations of a protected operation.
    // An adoption receipt must still match its Cloudflare resources before a separate candidate approval is offered.
    if (inspectAdoption && !probeRepairRequested && !values['complete-prior-setup']) {
      const preparation = await resolvePreparedCandidate({
        host: host.host,
        target,
        prior: state.prior,
        candidate: state.release.admission.certificate,
        intermediate: state.intermediate,
        authSchemas: certifiedAuthSchemas(),
        plan: prepareSchemaPlan,
      });
      if (preparation) return { ...host, preparedCandidate: preparation };
    }
    if (rebuilding) {
      state.rebuilding = true;
      const binding = {
        target: state.selection,
        hostId: host.host.hostId,
        tunnel,
        existing: receipt?.existing ?? observation.existing,
        sourceSha: state.release.summary.sourceSha,
        origin: state.origin.origin,
      };
      // A corrected release finishes the adoption an earlier one started: the target must be unchanged, and the new source
      // is shown in the approval and recorded by it.
      if (receipt)
        assert.deepEqual(binding, { ...receipt, sourceSha: binding.sourceSha }, '保存済みの State 取込み対象と実観測が一致しません');
      const settled = host.host.H === 'ready' || host.host.topology?.hostReadyExceptConnector === true;
      if (receipt && settled && readable && host.host.topology?.systemUnits?.connectorActive) {
        await verifyLocalConnector(binding, host.host.topology.systemUnits, observer);
        if (state.probe ?? (await readProbe())) return { adoption: binding, connectorRunning: true, host: host.host };
        assert.equal(host.host.topology.systemUnits.gateState, 'closed', '取込みの再開には公開ゲートの閉鎖が必要です');
        throw new NeedsAction(
          'PROBE_ADOPTION_CREDENTIAL',
          '取込み記録と同一local connectorが存在しますが、観測資格が欠損しています',
          '記録を保持し、旧VM再接続なし・別の管理接続を確保した上で対象VMだけ sudo systemctl stop codexia-cloudflared.service を実行し、同じ取込みを再開してください',
        );
      }
      await observer.assertTunnelConnectors(state.selection.accountId, tunnel);
      return { adoption: binding, host: host.host };
    }
    if (!tunnel) return { ...host, edge: absentEdge(state.origin.origin, observation, clock()) };
    // The Tunnel exists but the probe credential cannot be read (State not yet established, or no stored probe). The Worker
    // deployment is observable with the read token alone: if the Frontend is positively absent the world is the ordinary
    // absent-Frontend one, so the approved R4 prepares the host and adopts/configures the existing Cloudflare resources first
    // (an existing Service Token is never re-issued without approval). A Frontend that exists cannot be identified without the
    // probe, so that stays a stop that names the missing credential; it is never guessed.
    // State credentials are written before the State database: an unfinished host has no State to read a probe from.
    const hostSettled = host.host.H === 'ready' || host.host.topology?.hostReadyExceptConnector === true;
    const probe = state.probe ?? (hostSettled && readable ? await readProbe() : null);
    if (!probe || (inspectAdoption && probeRepairRequested && observation.absent.includes(PROBE_TOKEN_ADDRESS))) {
      if (inspectAdoption && values['complete-prior-setup'] && !priorUnregistered)
        throw new NeedsAction('PROBE_REPAIR_REQUIRED', '旧認定完遂の保護公開を観測できません', probeRepairGuide(PROBE_TOKEN_ADDRESS));
      const observeUnprobedDeployment = async () => {
        // Never query deployments of a script whose absence was positively observed.
        if (observation.absent.includes('cloudflare_worker.frontend')) return null;
        const unprobed = seam.createDeploymentEdge({
          origin: state.origin.origin,
          ...state.selection,
          tunnelId: tunnel,
          repositoryId: target.repositoryId,
          authorPolicyId: state.authorPolicyId,
          ciPolicyId: observation.existing['cloudflare_zero_trust_access_policy.probe'],
          sshHostname: managementHostname,
          sshPolicyId: observation.existing['cloudflare_zero_trust_access_policy.ssh'],
          tunnelTeamName: state.teamName,
          publicProtocolEnabled: state.protocolEnabled,
          readToken: await cloudflare.token('observation'),
          accessEnv: { CODEXIA_PUBLIC_ORIGIN: state.origin.origin },
        });
        return unprobed.observeDeployment({ allowAbsent: true });
      };
      // This is an explicitly requested credential-only recovery, not R4 or a normal update.
      // A State that still owns a usable secret is never replaced merely because a probe failed.
      if (inspectAdoption && probeRepairRequested && readable) {
        const binding = { target: state.selection, tunnel, ...probeHostEvidence(host) };
        const { M, H, backend, transaction, topology } = host.host;
        assert.ok(
          M === 'ready' &&
            transaction === null &&
            /^[a-f0-9]{64}$/u.test(binding.hostId ?? '') &&
            /^[a-f0-9]{64}$/u.test(binding.hostPinSha256 ?? ''),
          'probe資格修復には同一VM・管理接続・未完了操作の不存在の証明が必要です',
        );
        assert.ok(
          probeBackendExpectation(host.host) !== null,
          'probe資格修復でBackend/setup-onlyの認定状態を証明できません。既存setup imageの認定候補と復旧経路を確認してください',
        );
        if (backend.state === 'setup') {
          assert.deepEqual(observation.publicPathOverrides, [], 'setup-onlyの資格修復には保護された公開経路が必要です');
          assert.ok(await observeUnprobedDeployment(), 'setup-onlyの資格修復には実配信Frontendが必要です');
        }
        if (H === 'ready') binding.connectorId = await verifyLocalConnector(binding, topology.systemUnits, observer);
        else {
          assert.ok(
            H === 'partial' &&
              topology?.hostReadyExceptConnector === true &&
              topology.systemUnits?.gateState === 'closed' &&
              topology.systemUnits?.connectorActive === false &&
              backend?.state === 'absent',
            'probe資格修復には認定connectorまたは閉鎖済みの空writer slotが必要です',
          );
          await observer.assertTunnelConnectors(state.selection.accountId, tunnel);
          binding.connectorId = null;
        }
        const tokenId = observation.existing[PROBE_TOKEN_ADDRESS] ?? null;
        const recorded = await readProbeRecord();
        assert.ok(
          tokenId !== null ? !recorded?.client_secret && recorded?.id === tokenId : observation.absent.includes(PROBE_TOKEN_ADDRESS),
          'probe資格が欠損したStateと実Tokenの同一性を再確認できません',
        );
        return {
          ...host,
          probeRepair: {
            ...binding,
            tokenId,
            inventorySha256: probeInventoryEvidence(observation),
          },
        };
      }
      if ((await observeUnprobedDeployment()) === null) {
        return { ...host, edge: absentEdge(state.origin.origin, observation, clock()) };
      }
      if (socket && !socket.isSocket()) throw new Error('State の接続先が Unix Socket ではありません。取り込みは行いません');
      if (Boolean(socket) !== Boolean(credentialDirectory) || (credentialDirectory && !credentials))
        throw new NeedsAction(
          'STATE_INCOMPLETE',
          'State の接続先と資格情報が揃っていません',
          '既存 State の接続先・資格情報を確認してください',
        );
      throw new NeedsAction(
        readable ? 'PROBE_REPAIR_REQUIRED' : 'PROBE_CREDENTIAL',
        '公開経路の実観測に必要なprobe Service Tokenの資格がStateにない。無断で再発行しない',
        readable
          ? `${probeRepairGuide(PROBE_TOKEN_ADDRESS)}${values['recover-restored'] ? ' 資格修復後は --recover-restored を再度指定し、保護復旧を別承認してください。' : ''}`
          : 'State復旧後にCloudflare収束（承認）からやり直す',
      );
    }
    const edgeOptions = {
      origin: state.origin.origin,
      ...state.selection,
      tunnelId: tunnel,
      repositoryId: target.repositoryId,
      authorPolicyId: state.authorPolicyId,
      ciPolicyId: observation.existing['cloudflare_zero_trust_access_policy.probe'],
      sshHostname: managementHostname,
      sshPolicyId: observation.existing['cloudflare_zero_trust_access_policy.ssh'],
      tunnelTeamName: state.teamName,
      publicProtocolEnabled: state.protocolEnabled,
      readToken: await cloudflare.token('observation'),
      accessEnv: {
        CODEXIA_PUBLIC_ORIGIN: state.origin.origin,
        CODEXIA_ACCESS_CLIENT_ID: probe.clientId,
        CODEXIA_ACCESS_CLIENT_SECRET: probe.clientSecret,
      },
    };
    const edge = seam.createDeploymentEdge(edgeOptions);
    state.edgeOptions = edgeOptions;
    const observedEdge = await edge.observeLifecycle({
      backendExpected: backendExpectedByHost(host.host),
      ownerSetup: host.host.backend?.state === 'setup',
      // Read-only observation: stale ingress is for the approved OpenTofu phase to converge, which runs before any publication.
      tolerateStaleIngress: true,
    });
    if (
      inspectAdoption &&
      values['complete-prior-setup'] &&
      !initialPublicationBoundaryReady(observedEdge) &&
      !(
        priorUnregistered &&
        observedEdge.backend === null &&
        observedEdge.publicProtocolEnabled === false &&
        observedEdge.frontendState === 'absent'
      )
    )
      throw new NeedsAction('PRIOR_SETUP_EDGE', '旧認定完遂の保護経路を確認できません', '公開経路を別承認で復旧してください');
    if (inspectAdoption && probeRepairRequested && readable) {
      const reachable = probeReachability(host.host, observedEdge);
      if (!probeMatches(await readProbeRecord(), observation.existing[PROBE_TOKEN_ADDRESS], probe) || reachable === null)
        throw new UnknownState(
          'PROBE_REPAIR_UNVERIFIED',
          '既存の観測資格と保護公開の一致を確認できません',
          'Stateと実観測を確認してください',
        );
      probeRepairSettled = true;
      return { ...host, edge: observedEdge, probeRepair: null, probeReachability: reachable };
    }
    const frontend = values['recover-restored'] ? state.release?.admission.frontend : null;
    return {
      ...host,
      edge:
        frontend && frontend.identity.deploymentConfigIdentity === deploymentConfigIdentity(target, state.origin.origin, managementHostname)
          ? await observeRecoveryFrontend(
              edge,
              observedEdge,
              {
                identity: frontend.identity,
                artifactDigest: frontend.certifiedArchiveSha256,
              },
              state.priorFrontend,
            )
          : observedEdge,
    };
  };

  const toolchain = async () => {
    state.toolchain ??= await seam.prepareToolchain({
      supplyDirectory,
      downloadDirectory: path.join(serviceHome, '.cache/codexia-opentofu-supply'),
      outputDirectory: path.join(serviceHome, '.local/share/codexia-opentofu'),
    });
    return state.toolchain;
  };

  // The local first run needs no GitHub write access: the immutable Frontend release record is kept in the owner-only
  // State directory, one file per release tag (idempotent, never overwritten with different content). Recording it as a
  // GitHub Release is a later, separately authorised step.
  const recordLocalRelease = async release => {
    const file = path.join(stateDirectory, `frontend-release-record-${release.tag}.json`);
    const text = `${JSON.stringify(release, null, 2)}\n`;
    const staged = `${file}.${randomUUID()}`;
    try {
      // Linking the complete staged file keeps an interrupted write from leaving a partial record, without overwriting.
      fs.writeFileSync(staged, text, { flag: 'wx', mode: 0o600 });
      fs.linkSync(staged, file);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      // Re-open without following a symlink and compare the very file that was opened.
      const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        assert.ok(
          fs.fstatSync(descriptor).isFile() && fs.readFileSync(descriptor, 'utf8') === text,
          'A different Frontend release record already exists',
        );
      } finally {
        fs.closeSync(descriptor);
      }
    } finally {
      fs.rmSync(staged, { force: true });
    }
  };

  const baseEnvironment = { PATH: '/usr/lib/codexia-bootstrap/bin:/usr/local/bin:/usr/bin:/bin', HOME: serviceHome, LANG: 'C.UTF-8' };
  const publisherFor = async ({ admitted, lock }) => {
    const options = state.edgeOptions;
    if (!options) throw new NeedsAction('EDGE_UNAVAILABLE', 'Frontend公開に必要なCloudflare経路が未構成', 'R4のCloudflare収束後に再実行');
    // The engine calls this port only for the admitted publication phase, under its host lock.
    const edge = seam.createDeploymentEdge({ ...options, workerToken: await cloudflare.token('publication') });
    const observeEdge = () => edge.observeLifecycle({ backendExpected: false, ownerSetup: true });
    const initial = admitted.mode === 'bootstrap';
    return (
      initial
        ? initialFrontendPublisher({
            edge,
            observeEdge,
            producer: admitted.frontend.producer,
            recordRelease: recordLocalRelease,
            ensureWorkerRoutes: () => state.convergeWorkerRoutes(lock),
          })
        : normalFrontendPublisher({ edge, observeEdge: () => edge.observeLifecycle({ backendExpected: true }) })
    )({ admitted, lock });
  };

  const ports = {
    observe: observeWorld,
    // The approvals and public identity exist only in the inventory written for the stage run the operator approved.
    ansible: {
      run: (stage, ...rest) => {
        assert.ok(state.origin, 'The signed Frontend origin is required before an Ansible stage runs');
        const inputs = seam.bootstrapInventoryInputs({ origin: state.origin.origin });
        stageRuns += 1;
        const file = seam.localInventory({
          scratch,
          target,
          ...seam.serviceIdentity({ userInfo: () => os.userInfo() }),
          stage,
          approvals: inputs.approvals,
          variables: inputs.variables,
          name: `inventory-${stage}-${stageRuns}.yml`,
        });
        return withStagePrivilege(
          stage,
          () => ansibleRunner({ repositoryRoot, baseEnvironment, inventory: file, onProgress }).run(stage, ...rest),
          { assertRunning: () => lifecycle.assertRunning() },
        );
      },
      // Protected operator playbooks (owner-setup) run against an inventory carrying only the service account identity; their
      // approvals come from the approved exact plan through extra-vars.
      playbook: (playbook, ...rest) => {
        stageRuns += 1;
        const file = seam.localInventory({
          scratch,
          target,
          ...seam.serviceIdentity({ userInfo: () => os.userInfo() }),
          stage: 'inspect',
          name: `inventory-playbook-${stageRuns}.yml`,
        });
        return ansibleRunner({ repositoryRoot, baseEnvironment, inventory: file, onProgress }).playbook(playbook, ...rest);
      },
    },
    lifecycle: lifecyclePort({
      stateDirectory,
      quadletDirectory: path.join(serviceHome, '.config/containers/systemd'),
      lifecycleScript: path.join(repositoryRoot, 'deploy/ansible/lifecycle.mjs'),
      target,
      baseEnvironment,
    }),
    publishFrontend: publisherFor,
  };

  const sessionDeps = {
    clock,
    ui: ui2,
    target,
    stateDirectory,
    multiStage: !nonInteractive,
    windowMinutes,
    allow: { update: values['allow-update'] ?? [], rotate: values['allow-rotate'] ?? [], delete: values['allow-delete'] ?? [] },
    // doctor, plan and run judge the same preconditions: the environment and the tmpfs-only credential storage.
    checkEnvironment: () => environmentChecks(seam, { repositoryRoot, serviceHome, stateDirectory, socketDirectory }),
    stageAuthSettings:
      values['oidc-allowed-origins'] !== undefined &&
      (request =>
        stageOidcOrigins({
          ...request,
          value: values['oidc-allowed-origins'],
          serviceHome,
          stateDirectory,
          notice: line => ui.notice(line),
        })),
    diagnostics,
    progress,
    acquireRelease,
    completePriorSetup: values['complete-prior-setup'] === true,
    configureTarget,
    enableBackup: () =>
      enableBackup({
        serviceHome,
        stateDirectory,
        acquireRelease,
        approve: ui2.approve,
        notice: ui.notice,
        runStage: (stage, approvals, variables) => {
          const inventory = seam.localInventory({
            scratch,
            target,
            ...seam.serviceIdentity({ userInfo: () => os.userInfo() }),
            stage,
            approvals,
            variables,
          });
          lifecycle.assertRunning();
          return ansibleRunner({ repositoryRoot, baseEnvironment, inventory, onProgress }).run(stage, { target });
        },
      }),
    // One runnable line to resume this run. Only non-secret, already validated values; never an approval, credential or key.
    resumeCommand: ({ privileged = true, publicProtocol = true, probeRepair, stateRecovery = false } = {}) => {
      const repairOnly = probeRepair ?? (probeRepairRequested && !probeRepairSettled);
      const quote = value => (/^[A-Za-z0-9._:/@=+-]+$/u.test(value) ? value : `'${String(value).replace(/'/gu, `'\\''`)}'`);
      // R4（host/connector の特権 Ansible）が未収束の再開は、特権 supervisor を通る運用者の sudo 入口でなければならない。
      const parts = [`${privileged ? 'sudo' : 'sudo -u codexia -H'} /usr/bin/codexia-bootstrap run`];
      // 導入時に確認した対象identityを失わない。インストール済みセットは再開時も指定不要。
      if (target.repository) parts.push('--repository', quote(target.repository));
      if (target.repositoryId) parts.push('--repository-id', String(target.repositoryId), '--owner-id', String(target.ownerId));
      if (!repairOnly && values['oidc-allowed-origins'] !== undefined)
        parts.push('--oidc-allowed-origins', quote(values['oidc-allowed-origins']));
      if (values['release-dir']) parts.push('--release-dir', quote(values['release-dir']));
      else if (values['release-tag']) parts.push('--release-tag', quote(values['release-tag']));
      if (values['prior-release-dir']) parts.push('--prior-release-dir', quote(values['prior-release-dir']));
      else if (values['prior-release-tag']) parts.push('--prior-release-tag', quote(values['prior-release-tag']));
      if (!repairOnly && values['complete-prior-setup']) parts.push('--complete-prior-setup');
      if (!repairOnly && values['intermediate-release-dir'])
        parts.push('--intermediate-release-dir', quote(values['intermediate-release-dir']));
      else if (!repairOnly && values['intermediate-release-tag'])
        parts.push('--intermediate-release-tag', quote(values['intermediate-release-tag']));
      // Placement flags are non-secret and decide which State/window/diagnostics the resumed run reads: resume with the same ones.
      for (const flag of ['service-home', 'state-dir', 'socket-dir'])
        if (values[flag] !== undefined) parts.push(`--${flag}`, quote(values[flag]));
      if (state.origin) parts.push('--public-origin', quote(state.origin.origin));
      if (managementHostname) parts.push('--management-hostname', quote(managementHostname));
      if (!repairOnly && publicProtocol && values['enable-public-protocol']) parts.push('--enable-public-protocol');
      if (repairOnly) parts.push('--allow-rotate', quote(PROBE_TOKEN_ADDRESS));
      if (!repairOnly && !stateRecovery && values['recover-restored']) parts.push('--recover-restored');
      return parts.join(' ');
    },
    // Confirmed, non-secret facts for the closing summary; unconfirmed values are null.
    summaryFacts: () => ({
      origin: state.origin?.origin ?? null,
      managementHostname: managementHostname ?? null,
      repository: target.repository ?? null,
      releaseTag: values['release-tag'] ?? null,
      sourceSha: state.release?.summary?.sourceSha ?? null,
    }),
    // Local-only host observation (no Cloudflare, no credential): lets the session show the host state before authentication.
    preflightHost: async () => {
      const observed = await hostObserver();
      if (values['complete-prior-setup']) assertPriorSetupHost(observed, state.release.admission.certificate, certifiedAuthSchemas());
      else if (
        !probeRepairRequested &&
        observed.host?.backend?.state === 'setup' &&
        observed.host.database?.setupImage !== state.release.admission.certificate.image &&
        freshInstallation(observed.host.database, observed.host.database.setupImage)
      )
        throw new NeedsAction(
          'PRIOR_SETUP_REQUIRED',
          '登録専用APIは別の認定済み初期導入imageに属します',
          '旧署名済み配備セットを確認し、run --complete-prior-setup --prior-release-dir <dir> で未完の登録・初回有効化を続けてください',
        );
      // The first world observation of this run reuses it (nothing can change the VM between the two: only the read-only
      // Cloudflare sign-in and selection run in between). It is used once and only while recent; every later observation is fresh.
      preflight = { observed, at: clock().getTime(), stageRuns };
      return observed;
    },
    cloudflare,
    observeWorld,
    interactiveAdoption: !nonInteractive && !values['auto-approve'],
    probeTokenAddress: PROBE_TOKEN_ADDRESS,
    async repairProbe(binding) {
      return withHostLock(stateDirectory, async lock => {
        const assertCurrent = async () => {
          const current = await observeWorld({ inspectAdoption: true });
          if (!isDeepStrictEqual(current.probeRepair, binding))
            throw new NeedsAction('PROBE_REPAIR_CHANGED', '承認対象のVM・State・probe資格が変化しました', '再観測からやり直してください');
        };
        await assertCurrent();
        const config = sessionDeps.infrastructure.config(await cloudflare.token('infrastructure'));
        const observer = observerFor(await cloudflare.token('observation'));
        const replacing = binding.tokenId !== null;
        const result = await sessionDeps.engine.changeInfrastructure(lock, config, {
          variables: variables(),
          approvedTarget: binding.target,
          observe: () => observer.observe(binding.target),
          contract: sessionDeps.infrastructure.contract,
          allow: { create: replacing ? [] : [PROBE_TOKEN_ADDRESS], update: [], rotate: replacing ? [PROBE_TOKEN_ADDRESS] : [], delete: [] },
          replace: replacing ? [PROBE_TOKEN_ADDRESS] : [],
          confirm: async ({ digest, plan }) => {
            const changes = plan.resource_changes.filter(
              change => change.mode !== 'data' && !change.change.actions.every(action => ['no-op', 'read'].includes(action)),
            );
            assert.equal(changes.length, 1, 'probe資格修復は1資源だけ変更できます');
            assert.equal(changes[0].address, PROBE_TOKEN_ADDRESS);
            assert.deepEqual([...changes[0].change.actions].sort(), replacing ? ['create', 'delete'] : ['create']);
            const approved = await ui2.approve({
              id: 'probe-repair',
              title: '観測専用Access Service Tokenの保護修復',
              binding: { observation: binding, planDigest: digest },
              details: [PROBE_TOKEN_ADDRESS, `旧Token: ${binding.tokenId ?? '不在を確認済み'}`, `Tunnel: ${binding.tunnel}`],
              impact: [
                'この観測用Tokenだけを作り直す。旧Tokenは直ちに失効する。製品DB・Owner・他資格・共有資源は変更しない',
                'GitHub codexia-production の CODEXIA_ACCESS_CLIENT_ID/SECRET をこのTokenに依存させていた場合は失効する。Actions復旧前に新資格を別承認で登録し疎通確認する',
                '他のVMのconnectorを停止し再接続しないことを確認してください',
              ],
              question: '上記の影響を確認し、この資格の修復を承認しますか？',
            });
            if (approved) {
              await assertCurrent();
              await cloudflare.verifyAuthorPolicy(state.authorPolicy);
            }
            return approved;
          },
        });
        if (result.status === 'NOT_APPROVED') throw new NeedsAction('NOT_APPROVED', 'probe資格修復は承認されませんでした', '変更なし');
        // Read the new credential from State; never accept an apply response or output alone as recovery.
        const inventory = await observer.observe(binding.target);
        const { existing } = inventory;
        const record = await readProbeRecord();
        const probe = await readProbe();
        const verified = await observeWorld();
        const reachable = probeReachability(verified.host, verified.edge);
        if (
          !probeMatches(record, existing[PROBE_TOKEN_ADDRESS], probe) ||
          probeInventoryEvidence(inventory) !== binding.inventorySha256 ||
          record.id === binding.tokenId ||
          !isDeepStrictEqual(probeHostEvidence(verified), {
            hostId: binding.hostId,
            hostPinSha256: binding.hostPinSha256,
            retainedSha256: binding.retainedSha256,
          }) ||
          reachable === null
        )
          throw new UnknownState(
            'PROBE_REPAIR_UNVERIFIED',
            '修復後の同一State・資格・保護公開を確認できません',
            '再観測してください。無断で再発行しません',
          );
        if (binding.connectorId === null) await observer.assertTunnelConnectors(binding.target.accountId, binding.tunnel);
        else
          assert.equal(
            await verifyLocalConnector(binding, verified.host.topology.systemUnits, observer),
            binding.connectorId,
            '修復後のconnectorが承認対象と一致しません',
          );
        probeRepairSettled = true;
        return { ...verified, probeReachability: reachable };
      });
    },
    rebindPreparedCandidate: binding =>
      rebindPreparation({
        binding,
        stateDirectory,
        observe: () => hostObserver({ skipSchemaPlan: true }),
        ansible: ports.ansible,
        target,
        prior: state.prior,
        candidate: state.release.admission.certificate,
        authSchemas: certifiedAuthSchemas(),
        intermediate: state.intermediate,
        plan: prepareSchemaPlan,
      }),
    async prepareStateForAdoption(binding) {
      return withHostLock(stateDirectory, async lock => {
        const fresh = await observeWorld({ inspectAdoption: true });
        assert.deepEqual(fresh.adoption, binding, 'State取込みの承認後に対象が変わりました。変更せず停止します');
        const prepared = readAdoption(adoptionReceipt);
        const hostReady = host =>
          (host.H === 'ready' || host.topology?.hostReadyExceptConnector === true) &&
          host.database?.state === 'initialized' &&
          host.database.authState === 'pending' &&
          host.database.schemaFingerprint === state.release.admission.certificate.identity.migrationFingerprint &&
          host.database.ownerSetupCheckpoint?.grantBindingSha256 === null;
        // Every refusal is decided before the record or the VM changes.
        const needsHost = !hostReady(fresh.host);
        assert.ok(!needsHost || !prepared, 'State を取り込んだ VM の基盤または登録状態が変わりました。書込みは行いません');
        // An interruption after the application was initialized resumes with the same evidence as the R4 path.
        const { database } = fresh.host;
        const { image, identity } = state.release.admission.certificate;
        const authPending = needsHost && database?.state === 'initialized' && database.authState === 'absent';
        const resume = authPending ? authResumeCheckpoint(database, image, identity.migrationFingerprint) : null;
        // Without that evidence an initialized application is never treated as one still to be initialized.
        assert.ok(!authPending || resume, '初期化済みデータベースの導入記録が一致しません。変更せず停止します');
        const recordFile = prepared ? adoptionReceipt : preparingReceipt;
        const recorded = prepared ?? readAdoption(preparingReceipt);
        // A new adoption starts with no creations of its own.
        if (!recorded) fs.rmSync(creationsReceipt, { force: true });
        if (!isDeepStrictEqual(recorded, binding)) writeAdoption(recordFile, binding);
        if (needsHost) {
          await withPrivateDirectory('codexia-state-adoption-', async directory => {
            const extraVarsFile = path.join(directory, 'vars.json');
            fs.writeFileSync(
              extraVarsFile,
              JSON.stringify({
                codexia_bootstrap_stages: ['host', 'secrets', 'base', 'auth-runtime'],
                codexia_host_lock_holder_pid: process.pid,
                codexia_auth_bootstrap_image: state.release.admission.certificate.image,
                codexia_bootstrap_host_id: binding.hostId,
                codexia_bootstrap_secret_hashes: fresh.host.topology?.secretHashes ?? {},
                codexia_connector_deferred: true,
                codexia_database_initialization_approved: !resume,
                ...(resume ? { codexia_auth_continuation_approved: true, codexia_expected_bootstrap_resume: resume } : {}),
                codexia_owner_setup_install_intent: true,
                ...ownerSetupFrontendBindings(state.release.admission.frontend.identity, binding.origin),
              }),
              { mode: 0o600, flag: 'wx' },
            );
            await ports.ansible.run('bootstrap', { target, extraVarsFile }, lock);
          });
          assert.ok(hostReady((await hostObserver()).host), 'ローカル基盤・認定スキーマ・未登録状態を再確認できません');
        }
        if (!prepared) fs.renameSync(preparingReceipt, adoptionReceipt);
        await convergeCloudflareWith({
          deps: sessionDeps,
          target: binding.target,
          lock,
          adoption: binding,
          resume: Boolean(prepared),
          created: readAdoption(creationsReceipt) ?? {},
          recordCreated: creations => writeAdoption(creationsReceipt, creations),
        });
      });
    },
    async completeStateAdoption(binding) {
      return withHostLock(stateDirectory, async () => {
        const resumed = await observeWorld({ inspectAdoption: true });
        assert.deepEqual(resumed.adoption, binding);
        assert.equal(resumed.connectorRunning, true);
        const verified = await observeWorld();
        // A Frontend never deployed is published by the ordinary stages; a deployed one must be identified, and an older
        // release is then replaced by those stages.
        assert.ok(['absent', 'running'].includes(verified.edge?.frontendState), 'Frontend identity を実測できません');
        const unmet = r4PublicationUnmet(verified.host, verified.edge, {
          migrationFingerprint: state.release.admission.certificate.identity.migrationFingerprint,
          setupImage: state.release.admission.certificate.image,
          authSchemas: certifiedAuthSchemas(),
          authState: 'pending',
        });
        assert.ok(
          verified.host?.hostId === binding.hostId &&
            isDeepStrictEqual(verified.host.database, resumed.host.database) &&
            verified.host.database.ownerSetupCheckpoint?.grantBindingSha256 === null &&
            unmet.length === 0,
          `公開経路または新 VM の準備が完了していません（${unmet.join('、') || 'VM・DB・Owner登録の証拠が一致しない'}）`,
        );
        // Commit completion durably before removing the evidence needed to resume an unfinished adoption.
        // A crash after this point may leave only the now irrelevant creation record; a new adoption clears it.
        fs.unlinkSync(adoptionReceipt);
        const directory = fs.openSync(stateDirectory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
        try {
          fs.fsyncSync(directory);
        } finally {
          fs.closeSync(directory);
        }
        state.rebuilding = false;
        fs.rmSync(creationsReceipt, { force: true });
        return verified;
      });
    },
    ports,
    lifecycle,
    get authSchemas() {
      return certifiedAuthSchemas();
    },
    get priorBackend() {
      return state.prior;
    },
    get priorFrontend() {
      return state.priorFrontend;
    },
    canRevealSecret: () => !nonInteractive && stdin.isTTY && stdout.isTTY && fs.fstatSync(stdin.fd).rdev === fs.fstatSync(stdout.fd).rdev,
    ownerAccess: async () => {
      const { access_aud } = await readStateOutputs(['access_aud']);
      return { accessTeam: state.teamName, accessAudience: access_aud?.product };
    },
    revealSecret: (label, value) => {
      if (nonInteractive || !stdin.isTTY || !stdout.isTTY || fs.fstatSync(stdin.fd).rdev !== fs.fstatSync(stdout.fd).rdev) {
        throw new NeedsAction('NEEDS_TERMINAL', `${label}は端末にだけ表示できます`, '対象の登録を確認して再発行を別途承認してください');
      }
      fs.writeFileSync(
        stdout.fd,
        `\n  ${label}\n  ${'─'.repeat(40)}\n  ${value}\n  ${'─'.repeat(40)}\n  （この表示は 1 回です。上の URL に、すぐに貼り付けてください）\n\n`,
      );
    },
    enablePublicProtocol: values['enable-public-protocol'] === true,
    recoverRestored: values['recover-restored'] === true,
    protocol: {
      enabled: () => state.protocolEnabled,
      request: () => {
        state.protocolRequested = true;
      },
      paths: protocolPaths,
    },
    createPlan: input => planFromObservations(input),
    engine: {
      runDeployment: input => seam.runDeployment(input),
      withHostLock,
      changeInfrastructure,
      importObservedResources,
      readSensitiveOutputs,
      withPrivateDirectory,
    },
    async recoverRetainedState({ command, target }) {
      const retained = path.join(stateWorkspace, 'errored.tfstate');
      if (!fs.lstatSync(retained, { throwIfNoEntry: false })) return false;
      if (values['recover-restored'])
        throw new NeedsAction(
          'RECOVERY_STATE_RETAINED',
          '退避Stateを先に復旧してください',
          '--recover-restored を外し、保護State復旧だけを別承認で完了してください。その後元の --recover-restored で再観測してください',
        );
      if (values['complete-prior-setup'])
        throw new NeedsAction(
          'PRIOR_SETUP_STATE',
          '退避Stateを先に復旧してください',
          '--complete-prior-setup を外し、保護State復旧を別承認で完了してください',
        );
      if (command !== 'run')
        throw new NeedsAction(
          'STATE_RETAINED',
          '退避Stateを保持しています。planでは変更しません',
          'codexia-bootstrap run で対象と復旧内容を照合し、別途承認してください',
        );
      return withHostLock(stateDirectory, async lock => {
        const token = await cloudflare.token('observation');
        const observation = await observerFor(token).observe(target);
        const prepared = await toolchain();
        const config = {
          ...moduleConfig,
          serviceHome,
          socketDirectory,
          token,
          tofuBinary: prepared.tofuBinary,
          cliConfigFile: prepared.cliConfigFile,
        };
        const result = await recoverErroredState(lock, config, {
          expectedIdentity: { stateDatabase: 'tofu_state', workingDirectory: stateWorkspace },
          approvedTarget: target,
          observation,
          confirm: async binding => {
            const approved = await ui2.approve({
              id: 'state-recovery',
              title: '退避した OpenTofu State の復旧',
              binding,
              details: [
                `Account ${target.accountId} / Zone ${target.zoneId}`,
                `State serial: remote ${binding.remoteSerial}、退避 ${binding.retainedSerial}`,
                binding.decision === 'push'
                  ? '確認済みStateのみ反映。Cloudflare資源は変更しません'
                  : '反映済みのため再送しません。再読取後に退避を解除します',
              ],
            });
            lifecycle.assertRunning();
            if (approved) {
              const fresh = await observerFor(token).observe(target);
              assert.deepEqual(fresh.existing, observation.existing, 'State recovery resource IDs changed');
              assert.deepEqual([...fresh.absent].sort(), [...observation.absent].sort(), 'State recovery observation changed');
            }
            return approved;
          },
        });
        if (result.status === 'NOT_APPROVED')
          throw new NeedsAction('NOT_APPROVED', '退避Stateは保持されました', 'codexia-bootstrap run で照合・承認してください');
        return true;
      }).catch(error => {
        if (error instanceof NeedsAction || ['INTERRUPTED', 'NEEDS_TERMINAL', 'NOT_APPROVED'].includes(error.code)) throw error;
        throw new UnknownState(
          'STATE_RECOVERY_UNVERIFIED',
          `退避Stateを確認できません（${redactText(error.message).split('\n')[0]}）`,
          '退避ファイルを残し、State DBの接続・暗号鍵・同じCloudflare対象を確認して run を再実行してください。一致しない状態を強制反映しないでください',
        );
      });
    },
    infrastructure: {
      get variables() {
        return variables();
      },
      contract: loadContract(),
      observer: token => {
        const observer = observerFor(token);
        return {
          observe: target2 => observer.observe(target2),
          assertTunnelConnectors: (...args) => observer.assertTunnelConnectors(...args),
          plannedImports: ({ observation, state: s }) => plannedImports({ observation, state: s, contract: loadContract() }),
        };
      },
      config: token => {
        assert.ok(
          state.toolchain?.tofuBinary && state.toolchain?.cliConfigFile,
          'OpenTofuツールチェーンが未準備（prepare前にOpenTofuは実行しない）',
        );
        return {
          serviceHome,
          socketDirectory,
          cliConfigFile: state.toolchain.cliConfigFile,
          tofuBinary: state.toolchain.tofuBinary,
          ...moduleConfig,
          token,
        };
      },
      /** The addresses the plan must replace: a Service Token whose Secret this State cannot hand out. */
      reconcileProbeRotation: async ({ lock, config, observation, rotate, rebuild }) => {
        if (!observation.existing[PROBE_TOKEN_ADDRESS]) return [];
        // The API returns neither the version nor the previous secret's expiry: the State's resource is their only record, and
        // the configuration must carry both or the Provider default (version 1) replaces a rotated token's version.
        const recorded = await readStateAttributes(lock, config, PROBE_TOKEN_ADDRESS);
        const version = recorded?.client_secret_version;
        const previousExpiresAt = recorded?.previous_client_secret_expires_at;
        // An imported token has no secret, and an update can only rotate it with a version number that import never records.
        // In this normal convergence path only State adoption may reissue it. Same-VM repair uses its separate, approved plan.
        // The Access policy admits the new token by tag, not by id.
        if (rotate.includes(PROBE_TOKEN_ADDRESS) && !recorded?.client_secret) {
          if (!rebuild)
            throw new NeedsAction(
              'PROBE_REPAIR_REQUIRED',
              `観測用 Service Token の秘密がありません。通常収束の承認では作り直しません。対象: ${PROBE_TOKEN_ADDRESS}`,
              probeRepairGuide(PROBE_TOKEN_ADDRESS),
            );
          state.probeRotation = undefined;
          return [PROBE_TOKEN_ADDRESS];
        }
        // A token that still has its secret is never destroyed to repair a record.
        if (Number.isInteger(version) && version > 1 && !previousExpiresAt)
          throw new NeedsAction(
            'PROBE_ROTATION_UNKNOWN',
            `State の観測用 Service Token に旧秘密の失効日時がなく、回転済みの版を維持できないため停止しました。対象: ${PROBE_TOKEN_ADDRESS}`,
            'State の client_secret_version と previous_client_secret_expires_at を確認してください',
          );
        state.probeRotation = version > 0 && previousExpiresAt ? { version, previousExpiresAt } : undefined;
        return [];
      },
      prepare: toolchain,
      get prepared() {
        return Boolean(state.toolchain);
      },
      get connectorPin() {
        return connectorPin();
      },
    },
    rememberProbe: probe => {
      state.probe = probe;
    },
    dispose: async () => {
      lifecycle.requestStop();
      try {
        await preparing;
      } catch {
        /* preparation failure is reported by the session */
      }
      let complete = true;
      try {
        const result = await cloudflare.close();
        if (result.unknown.length) complete = false;
      } catch {
        complete = false;
      }
      for (const clean of cleanups.reverse()) {
        try {
          await clean();
        } catch {
          complete = false;
        }
      }
      if (!complete) ui.notice('最終後始末: UNKNOWN — 資格・作業領域の残存を確認する');
      return complete;
    },
  };
  // The Frontend publication declares the Worker routes between the first candidate upload and the deployment, under the same host lock.
  state.convergeWorkerRoutes = async lock => {
    state.workerRoutesRequested = true;
    return convergeCloudflareWith({ deps: sessionDeps, target: state.selection, lock });
  };
  return sessionDeps;
}

/**
 * Writes the redacted report under `<stateDirectory>/diagnostics/` (directory 0700, file 0600, new file only, no symbolic
 * link followed) and returns its path. `createDirectory: false` never creates the State directory (read-only `doctor`).
 */
export function saveDiagnostics({ stateDirectory, report, now = new Date(), pid = process.pid, createDirectory = true }) {
  const directory = path.join(stateDirectory, 'diagnostics');
  if (!createDirectory && !fs.existsSync(stateDirectory)) throw Object.assign(new Error('State directory absent'), { code: 'ENOENT' });
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  assert.ok(fs.lstatSync(directory).isDirectory(), 'diagnostics is not a directory');
  const stamp = now
    .toISOString()
    .replace(/[-:]/gu, '')
    .replace(/\.\d+Z$/u, 'Z');
  const file = path.join(directory, `bootstrap-${stamp}-${pid}.json`);
  writeReport(file, report);
  return file;
}

/** A stop request makes the run 130, except an UNKNOWN verdict: a state that could not be observed is never reported as a clean interrupt. */
export const finalExit = (stopping, outcome) => (stopping && outcome !== EXIT.UNKNOWN ? EXIT.INTERRUPTED : outcome);

export async function main(argv, io = { stdout: process.stderr }, seams = {}) {
  const terminal = createTerminalPresentation({ input: io.stdin, output: io.stdout });
  const ui = io.stdout.isTTY && (io.stdin ?? process.stdin).isTTY ? terminal : { notice: line => io.stdout.write(`${line}\n`) };
  let cli;
  try {
    cli = parseCli(argv);
  } catch (error) {
    ui.notice(`${error.message}\n${usage}`);
    return 2;
  }
  if (cli.values.help) {
    ui.notice(usage);
    return 0;
  }
  let deps;
  // `doctor` without a target has no session: its own checks are recorded here, from the same typed results.
  const standalone = createDiagnostics({ command: cli.command });
  const signalHandlers = [];
  const terminalHandlers = [];
  let terminalEnded = false;
  let signals = 0;
  const execute = async () => {
    try {
      if (cli.command === 'doctor' && !cli.values.repository) {
        const serviceHome = cli.values['service-home'] ?? os.homedir();
        const checks = await environmentChecks(
          { ...defaultSeams, ...seams },
          {
            repositoryRoot,
            serviceHome,
            stateDirectory: cli.values['state-dir'] ?? path.join(serviceHome, '.local/state/codexia-deploy'),
            socketDirectory: cli.values['socket-dir'] ?? path.join(serviceHome, '.local/share/codexia-backup-postgres/socket'),
          },
        );
        reportChecks(ui, checks);
        for (const check of checks) {
          standalone.record({
            id: `environment.${check.id}`,
            stage: 'environment',
            status: { OK: 'VERIFIED', PENDING: 'NOT_RUN', MISSING: 'FAILED' }[check.status] ?? 'UNKNOWN',
            reason: `ENV_${check.id
              .toUpperCase()
              .replace(/[^A-Z0-9]+/gu, '_')
              .replace(/^_+|_+$/gu, '')}`,
            detail: check.detail,
            expected: '前提条件を満たす',
            observed: check.status,
            next: check.status === 'OK' || check.status === 'PENDING' ? null : check.remedy,
          });
        }
        if (isEnvironmentReady(checks)) ui.next?.('初回配備を始める: sudo codexia-bootstrap run（変更前に内容と承認を確認する）');
        return environmentExit(checks);
      }
      deps = await buildDeps(cli, { ui, stdin: io.stdin, stdout: io.stdout, seams });
      const input = io.stdin ?? process.stdin;
      for (const stream of new Set([input, io.stdout])) {
        if (!stream?.isTTY) continue;
        // Hangup may be reported as EIO on a terminal stream before the signal arrives.
        const stopOnTerminalLoss = () => deps.lifecycle.requestStop();
        stream.on('error', stopOnTerminalLoss);
        terminalHandlers.push([stream, 'error', stopOnTerminalLoss]);
        if (stream === input) {
          const stopOnEof = () => {
            terminalEnded = true;
            deps.lifecycle.requestStop();
          };
          stream.on('end', stopOnEof);
          terminalHandlers.push([stream, 'end', stopOnEof]);
        }
      }
      // A stop request does not abort the run: it closes the gates (lifecycle.mjs), the run reaches its safe end, and the
      // session's own `finally` revokes tokens, logs out and removes the credentials. A second signal stops waiting for a
      // deployment operation that does not finish (the host lock still protects it) and goes straight to cleanup.
      let force = () => {};
      const forced = new Promise(resolve => {
        force = () => resolve('FORCED');
      });
      if (process.env.CODEXIA_LEASE_REQUEST_FD !== undefined && process.env.CODEXIA_LEASE_RESPONSE_FD !== undefined) {
        // The root supervisor translates a signal to an idempotent stop request, never a second forced stop.
        // Ordinary terminal signals retain the existing first/second signal semantics below.
        const supervisorStop = () => deps.lifecycle.requestStop();
        process.on('SIGUSR2', supervisorStop);
        signalHandlers.push(['SIGUSR2', supervisorStop]);
      }
      for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        const handler = () => {
          signals += 1;
          if (signals === 1) {
            deps.lifecycle.requestStop();
            ui.notice(`${name} を受信。新しい操作を止め、進行中の操作の安全な終了点まで待ってから後始末する（もう一度で待機を打ち切る）`);
          } else {
            ui.notice('再度の中断要求。待機を打ち切って後始末する（配備操作が継続している可能性。host lockが保護する）');
            force();
          }
        };
        process.on(name, handler);
        signalHandlers.push([name, handler]);
      }
      const run = cli.command === 'enable-backup' ? deps.enableBackup() : runLocalBootstrap({ command: cli.command, deps });
      run.catch(() => {});
      const outcome = await Promise.race([run, forced]);
      if (outcome === 'FORCED') return EXIT.INTERRUPTED;
      if (terminalEnded && signals === 0 && outcome === EXIT.INTERRUPTED) return EXIT.NEEDS_ACTION;
      // A stop request makes the run 130, except an UNKNOWN verdict: a state that could not be observed is never reported as a clean interrupt.
      return finalExit(deps.lifecycle.stopping, outcome);
    } catch (error) {
      // One structured account of the failure (what, why, impact, next) on the screen and in the report; never raw output.
      const failure = describeFailure(error);
      const [first, ...rest] = failure.lines.map(line => redactText(line, 600));
      ui.notice(`失敗: ${first}`);
      for (const line of rest) ui.notice(`  ${line}`);
      if (failure.impact) ui.notice(`  影響: ${redactText(failure.impact)}`);
      if (failure.next) ui.notice(`  次の操作: ${redactText(failure.next)}`);
      try {
        (deps?.diagnostics ?? standalone).record({
          id: 'bootstrap.failure',
          stage: 'bootstrap',
          status: error instanceof NeedsAction ? 'NOT_RUN' : 'FAILED',
          reason: failure.reason,
          detail: failure.lines.join(' / '),
          impact: failure.impact,
          next: failure.next,
          evidence: failure.evidence ?? {},
        });
      } catch {
        /* recording must never mask the failure */
      }
      return error instanceof NeedsAction ? EXIT.NEEDS_ACTION : EXIT.FAILED;
    }
  };
  const status = await execute();
  const signalsAtStatus = signals;
  // Handlers stay until the cleanup is done: a signal during credential removal must not fall back to the default termination.
  const complete = await deps?.dispose?.();
  for (const [name, handler] of signalHandlers) process.removeListener(name, handler);
  // A stop requested while the cleanup ran is part of the result. An unconfirmed cleanup (3) keeps priority over the interruption (130).
  const interruptedInCleanup = signals > signalsAtStatus;
  const settled = complete === false && (status === EXIT.OK || status === EXIT.NEEDS_ACTION) ? EXIT.UNKNOWN : status;
  const exit = interruptedInCleanup ? finalExit(true, settled) : settled;
  if (interruptedInCleanup) {
    ui.notice('後始末中に中断要求を受けた。後始末は最後まで実行した');
    try {
      (deps?.diagnostics ?? standalone).record({
        id: 'cleanup.interrupted',
        stage: 'cleanup',
        status: complete === false ? 'UNKNOWN' : 'NOT_RUN',
        reason: 'CLEANUP_INTERRUPTED',
        detail: '後始末の最中に中断要求を受けた',
        impact: complete === false ? '資格・作業領域の消去を確認できない' : '後始末は完了した。段階の結果は保持される',
        next: '新しい実観測と別承認から再開する',
      });
    } catch {
      /* recording must never mask the result */
    }
  }
  const file = cli.values['diagnostics-file'];
  const report = () =>
    (deps?.diagnostics ?? standalone).report({ exit, cleanup: complete === false ? 'UNKNOWN' : deps ? 'VERIFIED' : 'NOT_RUN' });
  if (file) {
    try {
      writeReport(file, report());
      ui.notice(`診断レポート: ${file}`);
    } catch (error) {
      ui.notice(`診断レポートを書けない（既存fileは上書きしない）: ${error.code ?? error.message}`);
      for (const [stream, event, handler] of terminalHandlers) stream.removeListener(event, handler);
      return exit === EXIT.OK ? EXIT.FAILED : exit;
    }
  } else if ([EXIT.FAILED, EXIT.NEEDS_ACTION, EXIT.UNKNOWN].includes(exit)) {
    // No explicit file: a failed, stopped or unknown run still leaves one redacted report in the service account's State
    // directory. A write problem is reported and never changes the exit status.
    const serviceHome = cli.values['service-home'] ?? os.homedir();
    const stateDirectory = deps?.stateDirectory ?? cli.values['state-dir'] ?? path.join(serviceHome, '.local/state/codexia-deploy');
    try {
      const saved = saveDiagnostics({
        stateDirectory,
        report: report(),
        now: new Date(),
        createDirectory: !(cli.command === 'doctor' && !deps),
      });
      const account = os.userInfo().username;
      ui.notice(`診断を保存しました（秘密を含みません）: ${saved}`);
      ui.notice(
        `  所有者: ${account}（0600）。内容の確認: ${process.getuid?.() === 0 || account === 'codexia' ? '' : `sudo -u ${account} `}cat ${saved}`,
      );
    } catch (error) {
      ui.notice(
        `診断を自動保存できません（終了コードは変わりません）: ${error.code ?? redactText(error.message)}。--diagnostics-file <新規path> で保存先を指定できます`,
      );
    }
  }
  for (const [stream, event, handler] of terminalHandlers) stream.removeListener(event, handler);
  return exit;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
