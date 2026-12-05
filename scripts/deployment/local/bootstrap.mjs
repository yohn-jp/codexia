#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { assertStateCredentials, changeInfrastructure, importObservedResources, readSensitiveOutputs, withPrivateDirectory } from '../engine/tofu.mjs';
import { currentHostLock, withHostLock } from '../engine/lock.mjs';
import { runDeployment } from '../engine/run.mjs';
import { ansibleRunner, initialFrontendPublisher, lifecyclePort, normalFrontendPublisher } from '../engine/ports.mjs';
import { planFromObservations } from '../preflight/observe.mjs';
import { digestEvidence } from '../preflight/evidence-digest.mjs';
import { createDeploymentEdge } from '../../release/frontend/initial-publication.mjs';
import { createGrantApprover, createTerminalApprover, createTerminalSelector, parseGrants } from './approvals.mjs';
import { acquireBootstrapRelease, assertCheckoutMatchesRelease } from './release.mjs';
import { CF_READ_SCOPES, CF_WRITE_SCOPES, createCloudflareSession, describeAccessPolicyConditions } from './cloudflare-session.mjs';
import { loadCfApproval, prepareCfRuntime } from './cf-runtime.mjs';
import { checkCredentialStorage, createCredentialStore } from './credential-store.mjs';
import { createLifecycle } from './lifecycle.mjs';
import { createTerminalPresentation, reportChecks } from './presentation.mjs';
import { createDiagnostics, redactText, writeReport } from './diagnostics.mjs';
import { createCloudflareObserver, loadContract, plannedImports } from './cloudflare-observer.mjs';
import { bootstrapInventoryInputs, checkEnvironment, isEnvironmentReady, localHostObserver, localInventory, readAuthSchemaQuery, serviceIdentity } from './environment.mjs';
import { EXIT, NeedsAction, runLocalBootstrap } from './session.mjs';
import { prepareToolchain } from './toolchain.mjs';
import { withStagePrivilege } from './privilege.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const supplyDirectory = path.join(repositoryRoot, 'deploy/opentofu/supply');
const hclDirectory = path.join(repositoryRoot, 'deploy/opentofu/cloudflare');

const optionSpec = {
  'release-dir': { type: 'string' }, 'release-tag': { type: 'string' }, 'prior-release-dir': { type: 'string' }, 'prior-release-tag': { type: 'string' }, 'owner-age-recipient': { type: 'string' },
  repository: { type: 'string' }, 'repository-id': { type: 'string' }, 'owner-id': { type: 'string' },
  'public-origin': { type: 'string' }, 'management-hostname': { type: 'string' }, 'author-policy-id': { type: 'string' }, 'team-name': { type: 'string' },
  'account-id': { type: 'string' }, 'zone-id': { type: 'string' },
  approve: { type: 'string', multiple: true }, 'allow-update': { type: 'string', multiple: true },
  'allow-rotate': { type: 'string', multiple: true }, 'allow-delete': { type: 'string', multiple: true },
  'non-interactive': { type: 'boolean' }, 'enable-public-protocol': { type: 'boolean' }, 'diagnostics-file': { type: 'string' }, 'window-minutes': { type: 'string' },
  'service-home': { type: 'string' }, 'state-dir': { type: 'string' }, 'socket-dir': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

export const usage = `使い方: codexia-bootstrap <doctor|plan|run> [オプション]
  doctor  環境確認のみ（読取り）。不足条件と次の操作を表示
  plan    認定Release検証・実観測・Plan提示まで（変更なし）
  run     初回配備を段階ごとに確認して実行（非対話は単一段階）
必須(plan/run): --release-tag <tag> または --release-dir <dir>
対象: checkout の GitHub origin と署名済み Release で確認。--repository / --repository-id / --owner-id は照合用
設定: --public-origin <FQDN または https-origin> --management-hostname <host>（対話では未指定の値だけ入力）
対話実行: Device Flow後、Zero Trust team nameを観測し、観測済みの候補から選択
非対話: --author-policy-id <uuid> --team-name <name> を指定し、観測結果との一致を確認
R5のOwner登録開始: 対話でage公開鍵を入力、または --owner-age-recipient <age公開鍵> を指定
R8（稼働中Backendを更新）: --prior-release-dir <dir>（または --prior-release-tag <tag>）で、稼働中imageの署名済みReleaseを渡す
通常Backend稼働後（R6収束後）の外部MCP/OAuth公開: --enable-public-protocol（public-protocol-paths.jsonの限定pathだけ。別承認 public-protocol）
機械可読の診断: --diagnostics-file <新規path>（版管理JSON。秘密を含まない。既存fileは上書きしない）
非対話: --non-interactive --approve <gate>@<digest>（plan/対話実行で表示されるdigestに拘束。包括承認なし）`;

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
  if (!url || url.protocol !== 'https:' || url.origin !== value || url.port || !validHostname(url.hostname)) {
    return '公開 FQDN を入力してください（例 example.org。https://example.org も可。ポート・パス・末尾の / は不要）';
  }
};

function validHostname(value) {
  return typeof value === 'string' && value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value);
}

const hostnameError = value => validHostname(value) ? undefined : 'DNS ホスト名を入力してください（例 ssh.example.org、https:// は不要）';

export function parseCli(argv, env = {}) {
  const { values, positionals } = parseArgs({ args: argv, options: optionSpec, allowPositionals: true, strict: true });
  const command = positionals[0];
  assert.ok(['doctor', 'plan', 'run'].includes(command) && positionals.length === 1, '先頭に doctor|plan|run のいずれかを指定する');
  return { command, values, env };
}

/** Fixed catalog identities of the certified source (the checkout equals the signed main, verified clean). */
const certifiedAuthSchemas = () => {
  const text = fs.readFileSync(path.join(repositoryRoot, 'packages/api/src/auth-schema.ts'), 'utf8');
  const values = [...text.matchAll(/^const EXPECTED_(?:SETUP_)?AUTH_SCHEMA = (['"])(sha256:[a-f0-9]{64})\1;$/gmu)].map(match => match[2]);
  assert.ok(values.length > 0 && new Set(values).size === values.length, 'Certified auth schema identity not found');
  return values;
};

const connectorPin = () => {
  const vars = fs.readFileSync(path.join(repositoryRoot, 'deploy/ansible/repository-vars.yml'), 'utf8');
  const url = /^codexia_connector_binary_url: (\S+)$/mu.exec(vars)?.[1];
  const binarySha = /^codexia_connector_binary_sha256: ([a-f0-9]{64})$/mu.exec(vars)?.[1];
  const version = /\/download\/([0-9.]+)\/cloudflared-linux-amd64$/u.exec(url ?? '')?.[1];
  assert.ok(url && binarySha && version, 'The pinned connector release is not declared');
  return { version, sha256: binarySha, unitSha256: sha(fs.readFileSync(path.join(repositoryRoot, 'deploy/systemd/codexia-cloudflared.service'))) };
};
const PROBE_PURPOSES = ['probe'];
const PROTOCOL_POLICY = 'cloudflare_zero_trust_access_policy.public_protocol';
const protocolPaths = () => Object.values(JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'deploy/cloudflare/public-protocol-paths.json'), 'utf8'))).map(item => item.path).sort();
/**
 * Whether the approved public-protocol transition has happened, from the real resources: the dedicated Bypass policy and
 * every protocol Application exist. A partial set is never read as either state; it is stopped unless the transition is requested.
 */
export function protocolObserved(observation) {
  const declared = 1 + Object.keys(JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'deploy/cloudflare/public-protocol-paths.json'), 'utf8'))).length;
  const found = Object.keys(observation.existing).filter(address => address === PROTOCOL_POLICY ||
    address.startsWith('cloudflare_zero_trust_access_application.public_protocol[')).length;
  return found === declared;
}
const sha = value => createHash('sha256').update(value).digest('hex');

/** Absent-edge evidence: nothing is deployed in Cloudflare yet, so only the observed inventory binds the plan. */
const absentEdge = (origin, observation, now) => ({ observedAt: now.toISOString(), origin, deployment: null, frontendState: 'absent', frontend: null,
  backend: null, ingressDigest: 'sha256:' + sha(JSON.stringify(digestEvidence({ existing: observation.existing, absent: observation.absent }))) });

/** Real wiring of every port to the canonical implementation. Nothing here reimplements Cloudflare, State or locking. */
/** The process-boundary collaborators (external tools and networks); tests substitute only these, never the wiring. */
export const defaultSeams = Object.freeze({ acquireBootstrapRelease, loadCfApproval, prepareCfRuntime, createCredentialStore, checkCredentialStorage, createTerminalApprover, createTerminalSelector, runDeployment, createCloudflareSession, createCloudflareObserver,
  localHostObserver, localInventory, readAuthSchemaQuery, serviceIdentity, bootstrapInventoryInputs, prepareToolchain, checkEnvironment, createDeploymentEdge });

/** One list of preconditions for doctor, plan and run (the credential storage is part of the environment, never a doctor-only check). */
export async function environmentChecks(seam, options) {
  return [...await seam.checkEnvironment(options), seam.checkCredentialStorage()];
}

export async function buildDeps({ command, values }, { ui, stdin = process.stdin, stdout = process.stderr, clock = () => new Date(), seams = {} }) {
  const seam = { ...defaultSeams, ...seams };
  const target = { repository: values.repository };
  if (values['repository-id'] !== undefined) target.repositoryId = positive(values['repository-id'], '--repository-id');
  if (values['owner-id'] !== undefined) target.ownerId = positive(values['owner-id'], '--owner-id');
  const windowMinutes = Number(values['window-minutes'] ?? 60);
  assert.ok(Number.isFinite(windowMinutes) && windowMinutes > 0, '--window-minutes は正の有限値が必要です');
  const serviceHome = values['service-home'] ?? os.homedir();
  const stateDirectory = values['state-dir'] ?? path.join(serviceHome, '.local/state/codexia-deploy');
  const socketDirectory = values['socket-dir'] ?? path.join(serviceHome, '.local/share/codexia-backup-postgres/socket');
  const nonInteractive = values['non-interactive'] === true;
  const lifecycle = createLifecycle();
  const terminal = { input: stdin, output: stdout, signal: lifecycle.signal, onInterrupt: () => lifecycle.requestStop() };
  const approve = nonInteractive ? createGrantApprover(parseGrants(values.approve), { notice: ui.notice }) : seam.createTerminalApprover(terminal);
  const selectCandidate = nonInteractive ? null : seam.createTerminalSelector(terminal);
  const presentation = createTerminalPresentation(terminal);
  const onDeviceCode = presentation.device;
  const inputSetting = async (flag, message, placeholder, validate) => {
    const supplied = values[flag];
    const value = supplied ?? (!nonInteractive ? await lifecycle.guard(() => presentation.text({ message, placeholder, validate })) : null);
    if (!value || validate(value)) throw new NeedsAction('INPUT_REQUIRED', validate(value ?? '') ?? message, `--${flag} を指定するか対話端末で再実行`);
    return value;
  };
  const diagnostics = createDiagnostics({ clock, command, target });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codexia-local-'));
  const cleanups = [() => fs.rmSync(scratch, { recursive: true, force: true })];
  let cloudflareSession = null; let runtime = null;
  const issued = new Map();
  const state = { prior: null, release: null, selection: null, teamName: null, authorPolicyId: null, authorPolicy: null,
    observer: null, edgeOptions: null, toolchain: null, probe: null, protocolEnabled: false, protocolRequested: false };
  const ui2 = { ...ui, approve: request => lifecycle.guard(() => approve(request)),
    select: request => lifecycle.guard(() => selectCandidate ? selectCandidate(request) : Promise.resolve(null)) };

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
      runtime = await seam.prepareCfRuntime({ approval, credentialStore, directory: cfDirectory, supplyDirectory, signal: lifecycle.signal });
      cleanups.push(() => runtime.cleanup());
      lifecycle.assertRunning();
      cloudflareSession = seam.createCloudflareSession({ runtime, repositoryId: target.repositoryId, approve, notice: ui.notice, clock, stopSignal: lifecycle.signal, canDisplayDeviceCode: Boolean(stdin.isTTY && stdout.isTTY), onDeviceCode });
    })();
    return preparing;
  };

  const cloudflare = {
    async select() {
      await lazy();
      lifecycle.assertRunning();
      if (!(await cloudflareSession.isAuthenticated())) await cloudflareSession.login({ scopes: [...new Set([...CF_READ_SCOPES, ...CF_WRITE_SCOPES])] });
      const choose = async (id, list, selected, label) => {
        if (selected) {
          if (list.some(candidate => candidate.id === selected)) return selected;
          throw new NeedsAction('TARGET_MISMATCH', `--${id}-id が観測済みの候補と一致しません`, `--${id}-id を確認して再実行`);
        }
        if (list.length === 1) return list[0].id;
        if (!nonInteractive && list.length > 1) {
          const candidate = await ui2.select({ id, title: label, candidates: list, label: item => `${item.name} (${item.id})`, binding: list });
          if (candidate) return candidate.id;
          throw new NeedsAction('TARGET_SELECTION_CANCELLED', `${label}を取り消しました`, 'codexia-bootstrap run で再開');
        }
        throw new NeedsAction('TARGET_SELECTION', `${label}を確定できません`, `権限と対象を確認し、必要なら --${id}-id を指定して再実行`);
      };
      const accounts = await cloudflareSession.listAccounts();
      const accountId = await choose('account', accounts, values['account-id'], 'Cloudflare Account の選択');
      const hostnames = [state.origin.hostname, managementHostname];
      const zones = (await cloudflareSession.listZones(accountId)).filter(zone => hostnames.every(host => host === zone.name || host.endsWith('.' + zone.name)));
      const zoneId = await choose('zone', zones, values['zone-id'], 'Cloudflare Zone の選択');
      await cloudflareSession.verifyTarget({ accountId, zoneId, hostnames });
      state.selection = { accountId, zoneId };
      const organization = await cloudflareSession.getZeroTrustOrganization(accountId);
      const teamName = values['team-name'] ?? organization.teamName;
      if (teamName !== organization.teamName) {
        throw new NeedsAction('TEAM_MISMATCH', `指定team nameが観測したauth_domainと一致しない: ${organization.authDomain}`, `--team-name ${organization.teamName} を確認して再実行`);
      }
      const dedicatedNames = new Set([`Codexia ${target.repositoryId} identity-probe`, `Codexia SSH (${target.repositoryId})`,
        `Codexia ${target.repositoryId} public-protocol`]);
      const candidates = (await cloudflareSession.listAccessPolicies(accountId))
        .filter(policy => policy.decision === 'allow' && !dedicatedNames.has(policy.name))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      if (candidates.length === 0) throw new NeedsAction('AUTHOR_POLICY_ABSENT', '共有Allow Access policyを観測できない。既存資源を作成・変更せず停止', '共有Allow policyの承認済み準備後にplanを再実行');
      const requestedPolicy = values['author-policy-id'];
      if (requestedPolicy && !candidates.some(policy => policy.id === requestedPolicy)) {
        throw new NeedsAction('AUTHOR_POLICY_MISMATCH', '指定author policyが観測済みの共有Allow policy候補に一致しない', `候補のいずれかを --author-policy-id に指定: ${candidates.map(policy => `${policy.name} (${policy.id})`).join(', ')}`);
      }
      if (nonInteractive && (!requestedPolicy || !values['team-name'])) {
        throw new NeedsAction('IDENTITY_INPUT_REQUIRED', '非対話では観測済みauthor policyとteam nameを明示する', '--author-policy-id <観測済みUUID> --team-name <観測済みteam name> を指定');
      }
      const selectable = requestedPolicy ? candidates.filter(policy => policy.id === requestedPolicy) : candidates;
      const candidate = nonInteractive ? selectable[0] : await ui2.select({ id: 'cloudflare-identity', title: '共有Allow policyの選択',
        details: [`Account ${accountId} / Zone ${zoneId}`, `Zero Trust organization ${organization.authDomain} (team ${teamName})`,
          `repository ${target.repository} (${target.repositoryId})`, `origin ${state.origin.origin}`, `management ${managementHostname}`],
        candidates: selectable, label: policy => `${policy.name} — ${policy.id}${policy.appCount === null ? '' : ` (apps: ${policy.appCount})`}`,
        describeCandidate: policy => describeAccessPolicyConditions(policy),
        binding: { accountId, zoneId, authDomain: organization.authDomain, teamName, repository: target.repository, repositoryId: target.repositoryId,
          origin: state.origin.origin, managementHostname, candidates: candidates.map(({ id, name, decision, appCount,
            include, require, exclude, conditionsSha256 }) => ({ id, name, decision, appCount, include, require, exclude, conditionsSha256 })) } });
      if (!candidate) throw new NeedsAction('IDENTITY_SELECTION', 'author policy選択は取消または未確定。変更なし', 'codexia-bootstrap run で再開');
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
      if (!state.selection || !state.authorPolicy) throw new NeedsAction('AUTHOR_POLICY_UNKNOWN', 'author policyの選択結果がありません', 'planを再実行してpolicyを選択');
      const observed = await cloudflareSession.getAccessPolicy(state.selection.accountId, state.authorPolicyId);
      if (observed.id !== state.authorPolicy.id || observed.name !== state.authorPolicy.name || observed.decision !== 'allow' ||
        observed.conditionsSha256 !== state.authorPolicy.conditionsSha256 ||
        (expected && (observed.id !== expected.id || observed.name !== expected.name || observed.conditionsSha256 !== expected.conditionsSha256))) {
        throw new NeedsAction('AUTHOR_POLICY_CHANGED', '選択後に共有Allow policyの条件が変わった。Cloudflare変更Planは承認せず停止', '条件を再確認してplanを再実行');
      }
      return { id: observed.id, name: observed.name, conditionsSha256: observed.conditionsSha256 };
    },
    async token(role) {
      const existing = issued.get(role);
      if (existing) { await cloudflareSession.assertUsable(existing); return existing.token; }
      const handle = await cloudflareSession.issue({ role, ...state.selection });
      issued.set(role, handle);
      return handle.token;
    },
    close: async () => (cloudflareSession ? cloudflareSession.close() : { revoked: [], unknown: [] }),
  };

  const variables = () => ({ repository_id: String(target.repositoryId), team_name: state.teamName, product_hostname: state.origin.hostname,
    management_hostname: managementHostname, author_policy_id: state.authorPolicyId,
    // The local first run issues the probe Service Token so the public path can be observed without any manual credential.
    service_token_purposes: JSON.stringify(PROBE_PURPOSES),
    // The desired value follows the approved transition: requested for it, otherwise what the real resources show (never silently reverted).
    public_protocol_enabled: String(state.protocolEnabled || state.protocolRequested) });
  const observerFor = token => seam.createCloudflareObserver({ token, contract: loadContract(), hcl: { directory: hclDirectory },
    variables: { repository_id: target.repositoryId, author_policy_id: state.authorPolicyId, product_hostname: state.origin.hostname,
      management_hostname: managementHostname, tunnel_name: 'codexia', worker_name: 'codexia-frontend', service_token_purposes: PROBE_PURPOSES } });

  let managementHostname;
  const sourceOf = dir => ({ directory: dir });
  const acquire = async source => seam.acquireBootstrapRelease({ source, target, repositoryRoot, scratchRoot: scratch });
  const acquireRelease = async () => {
    const source = values['release-dir'] ? sourceOf(values['release-dir']) : { tag: values['release-tag'], repository: target.repository };
    assert.ok(source.directory || source.tag, '--release-dir か --release-tag が必要');
    state.release = await acquire(source);
    cleanups.push(() => state.release.cleanup());
    target.repository ??= state.release.summary.repository;
    target.repositoryId ??= state.release.summary.repositoryId;
    target.ownerId ??= state.release.summary.ownerId;
    // R8: the running Backend's identity must be backed by its own signed Release (never trusted from the host's say-so).
    if (values['prior-release-dir'] || values['prior-release-tag']) {
      const prior = await seam.acquireBootstrapRelease({ source: values['prior-release-dir'] ? sourceOf(values['prior-release-dir']) : { tag: values['prior-release-tag'], repository: target.repository },
        target, repositoryRoot, scratchRoot: scratch, checkout: false });
      cleanups.push(() => prior.cleanup());
      state.prior = prior.admission.certificate;
    }
    const approvedOrigin = normalizeOrigin(await inputSetting('public-origin', '公開 FQDN（HTTPS で公開）', 'example.org', originInputError));
    managementHostname = await inputSetting('management-hostname', '管理用 DNS ホスト名', 'ssh.example.org', hostnameError);
    state.origin = new URL(approvedOrigin);
    return state.release;
  };

  let inventory = null;
  let stageRuns = 0;
  const hostObserver = async () => {
    inventory ??= seam.localInventory({ scratch, target, ...seam.serviceIdentity({ userInfo: () => os.userInfo() }) });
    return seam.localHostObserver({ context: target, inventory, scratchRoot: scratch, authSchemaQuery: await seam.readAuthSchemaQuery() }).observe();
  };

  // The probe credential exists only in the approved State (created once by the IaC); read under the host lock.
  const readProbe = async () => {
    const prepared = await toolchain();
    const token = await cloudflare.token('observation');
    const read = lock => readSensitiveOutputs(lock,
      { serviceHome, socketDirectory, cliConfigFile: prepared.cliConfigFile, tofuBinary: prepared.tofuBinary, workingDirectory: hclDirectory, token },
      { names: ['service_token_credentials'] });
    // Inside an engine transaction the host lock is already held by this process: use it (a second open would self-conflict).
    const held = currentHostLock();
    const outputs = held ? await read(held) : await withHostLock(stateDirectory, read);
    const probe = outputs.service_token_credentials?.probe;
    state.probe = probe?.client_id && probe?.client_secret ? { clientId: probe.client_id, clientSecret: probe.client_secret } : null;
    return state.probe;
  };

  const observeWorld = async () => {
    state.edgeOptions = null;
    const host = await hostObserver();
    // On a converged rerun the verified candidate itself is the publication receipt for this image.
    if (!state.prior && host.host.backend?.writer?.image === state.release.admission.certificate.image) {
      state.prior = state.release.admission.certificate;
    }
    const observer = observerFor(await cloudflare.token('observation'));
    const observation = await observer.observe(state.selection);
    state.protocolEnabled = protocolObserved(observation);
    const tunnel = observation.existing['cloudflare_zero_trust_tunnel_cloudflared.codexia'];
    if (!tunnel) return { ...host, edge: absentEdge(state.origin.origin, observation, clock()) };
    // The Tunnel exists but the probe credential cannot be read (State not yet established, or no stored probe). The Worker
    // deployment is observable with the read token alone: if the Frontend is positively absent the world is the ordinary
    // absent-Frontend one, so the approved R4 prepares the host and adopts/configures the existing Cloudflare resources first
    // (an existing Service Token is never re-issued without approval). A Frontend that exists cannot be identified without the
    // probe, so that stays a stop that names the missing credential; it is never guessed.
    const stateReachable = fs.lstatSync(path.join(socketDirectory, '.s.PGSQL.5432'), { throwIfNoEntry: false })?.isSocket() === true;
    // The probe exists only after the approved IaC created it in an established State: skip the read when the State
    // credentials or socket are not there yet (a first run, or one interrupted before the State backend existed).
    const stateEstablished = stateReachable && (() => { try { assertStateCredentials(serviceHome); return true; } catch { return false; } })();
    const probe = state.probe ?? (stateEstablished ? await readProbe() : null);
    if (!probe) {
      const unprobed = seam.createDeploymentEdge({ origin: state.origin.origin, ...state.selection, tunnelId: tunnel, repositoryId: target.repositoryId,
        authorPolicyId: state.authorPolicyId, ciPolicyId: observation.existing['cloudflare_zero_trust_access_policy.probe'],
        sshHostname: managementHostname, sshPolicyId: observation.existing['cloudflare_zero_trust_access_policy.ssh'],
        tunnelTeamName: state.teamName, publicProtocolEnabled: state.protocolEnabled, readToken: await cloudflare.token('observation'),
        accessEnv: { CODEXIA_PUBLIC_ORIGIN: state.origin.origin } });
      if ((await unprobed.observeDeployment({ allowAbsent: true })) === null) return { ...host, edge: absentEdge(state.origin.origin, observation, clock()) };
      throw new NeedsAction('PROBE_CREDENTIAL', '公開経路の実観測に必要なprobe Service Tokenの資格がStateにない。無断で再発行しない', 'State復旧後にCloudflare収束（承認）からやり直す');
    }
    const edgeOptions = { origin: state.origin.origin, ...state.selection, tunnelId: tunnel, repositoryId: target.repositoryId,
      authorPolicyId: state.authorPolicyId, ciPolicyId: observation.existing['cloudflare_zero_trust_access_policy.probe'],
      sshHostname: managementHostname, sshPolicyId: observation.existing['cloudflare_zero_trust_access_policy.ssh'],
      tunnelTeamName: state.teamName, publicProtocolEnabled: state.protocolEnabled, readToken: await cloudflare.token('observation'),
      accessEnv: { CODEXIA_PUBLIC_ORIGIN: state.origin.origin, CODEXIA_ACCESS_CLIENT_ID: probe.clientId, CODEXIA_ACCESS_CLIENT_SECRET: probe.clientSecret } };
    const edge = seam.createDeploymentEdge(edgeOptions);
    state.edgeOptions = edgeOptions;
    return { ...host, edge: await edge.observeLifecycle({ backendExpected: host.host.backend?.state === 'running', ownerSetup: host.host.backend?.state === 'setup' }) };
  };

  const toolchain = async () => {
    state.toolchain ??= await seam.prepareToolchain({ supplyDirectory, downloadDirectory: path.join(serviceHome, '.cache/codexia-opentofu-supply'),
      outputDirectory: path.join(serviceHome, '.local/share/codexia-opentofu') });
    return state.toolchain;
  };

  // The local first run needs no GitHub write access: the immutable Frontend release record is kept in the owner-only
  // State directory (idempotent, never overwritten with different content). Recording it as a GitHub Release is a later,
  // separately authorised step.
  const recordLocalRelease = async release => {
    const file = path.join(stateDirectory, 'frontend-release-record.json');
    const text = JSON.stringify(release, null, 2) + '\n';
    try {
      fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      // Re-open without following a symlink and compare the very file that was opened.
      const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        assert.ok(fs.fstatSync(descriptor).isFile() && fs.readFileSync(descriptor, 'utf8') === text, 'A different Frontend release record already exists');
      } finally { fs.closeSync(descriptor); }
    }
  };

  const baseEnvironment = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: serviceHome, LANG: 'C.UTF-8' };
  const publisherFor = async ({ admitted, lock }) => {
    const options = state.edgeOptions;
    if (!options) throw new NeedsAction('EDGE_UNAVAILABLE', 'Frontend公開に必要なCloudflare経路が未構成', 'R4のCloudflare収束後に再実行');
    // The engine calls this port only for the admitted publication phase, under its host lock.
    const edge = seam.createDeploymentEdge({ ...options, workerToken: await cloudflare.token('publication') });
    const observeEdge = () => edge.observeLifecycle({ backendExpected: false, ownerSetup: true });
    const assertCurrentSource = async () => assertCheckoutMatchesRelease({ repositoryRoot, manifest: { mainSha: state.release.admission.main }, git: state.release.admission.git });
    const initial = admitted.mode === 'bootstrap';
    return (initial
      ? initialFrontendPublisher({ edge, observeEdge, producer: admitted.frontend.producer, recordRelease: recordLocalRelease, assertCurrentSource })
      : normalFrontendPublisher({ edge, observeEdge: () => edge.observeLifecycle({ backendExpected: true }) }))({ admitted, lock });
  };

  const ports = {
    observe: observeWorld,
    // The approvals and public identity exist only in the inventory written for the stage run the operator approved.
    ansible: { run: (stage, ...rest) => {
      assert.ok(state.origin, 'The signed Frontend origin is required before an Ansible stage runs');
      const inputs = seam.bootstrapInventoryInputs({ origin: state.origin.origin });
      stageRuns += 1;
      const file = seam.localInventory({ scratch, target, ...seam.serviceIdentity({ userInfo: () => os.userInfo() }), stage,
        approvals: inputs.approvals, variables: inputs.variables, name: `inventory-${stage}-${stageRuns}.yml` });
      return withStagePrivilege(stage, () => ansibleRunner({ repositoryRoot, baseEnvironment, inventory: file }).run(stage, ...rest),
        { assertRunning: () => lifecycle.assertRunning() });
    },
    // Protected operator playbooks (owner-setup) run against an inventory carrying only the service account identity; their
    // approvals come from the approved exact plan through extra-vars.
    playbook: (playbook, ...rest) => {
      stageRuns += 1;
      const file = seam.localInventory({ scratch, target, ...seam.serviceIdentity({ userInfo: () => os.userInfo() }), stage: 'inspect', name: `inventory-playbook-${stageRuns}.yml` });
      return ansibleRunner({ repositoryRoot, baseEnvironment, inventory: file }).playbook(playbook, ...rest);
    } },
    lifecycle: lifecyclePort({ stateDirectory, quadletDirectory: path.join(serviceHome, '.config/containers/systemd'),
      lifecycleScript: path.join(repositoryRoot, 'deploy/ansible/lifecycle.mjs'), target, baseEnvironment }),
    publishFrontend: publisherFor,
  };

  return {
    clock, ui: ui2, target, stateDirectory, multiStage: !nonInteractive, windowMinutes,
    allow: { update: values['allow-update'] ?? [], rotate: values['allow-rotate'] ?? [], delete: values['allow-delete'] ?? [] },
    // doctor, plan and run judge the same preconditions: the environment and the tmpfs-only credential storage.
    checkEnvironment: () => environmentChecks(seam, { repositoryRoot, serviceHome, stateDirectory, socketDirectory }),
    diagnostics,
    acquireRelease,
    cloudflare, observeWorld, ports, lifecycle,
    get authSchemas() { return certifiedAuthSchemas(); },
    get priorBackend() { return state.prior; },
    ownerAgeRecipient: values['owner-age-recipient'],
    inputOwnerRecipient: nonInteractive ? undefined : () => inputSetting('owner-age-recipient', 'Owner が確認した age 公開鍵', 'age1…',
      value => /^age1[0-9a-z]+$/u.test(value) ? undefined : 'age1 で始まる公開鍵を入力してください'),
    enablePublicProtocol: values['enable-public-protocol'] === true,
    protocol: { enabled: () => state.protocolEnabled, request: () => { state.protocolRequested = true; }, paths: protocolPaths },
    createPlan: input => planFromObservations(input),
    engine: { runDeployment: input => seam.runDeployment(input), withHostLock, changeInfrastructure, importObservedResources, readSensitiveOutputs, withPrivateDirectory },
    infrastructure: {
      get variables() { return variables(); }, contract: loadContract(),
      observer: token => { const observer = observerFor(token); return { observe: target2 => observer.observe(target2), plannedImports: ({ observation, state: s }) => plannedImports({ observation, state: s, contract: loadContract() }) }; },
      config: token => {
        assert.ok(state.toolchain?.tofuBinary && state.toolchain?.cliConfigFile, 'OpenTofuツールチェーンが未準備（prepare前にOpenTofuは実行しない）');
        return { serviceHome, socketDirectory, cliConfigFile: state.toolchain.cliConfigFile, tofuBinary: state.toolchain.tofuBinary, workingDirectory: hclDirectory, token };
      },
      prepare: toolchain,
      get connectorPin() { return connectorPin(); },
    },
    rememberProbe: probe => { state.probe = probe; },
    dispose: async () => {
      lifecycle.requestStop();
      try { await preparing; } catch { /* preparation failure is reported by the session */ }
      let complete = true;
      try {
        const result = await cloudflare.close();
        if (result.unknown.length) complete = false;
      } catch { complete = false; }
      for (const clean of cleanups.reverse()) {
        try { await clean(); } catch { complete = false; }
      }
      if (!complete) ui.notice('最終後始末: UNKNOWN — 資格・作業領域の残存を確認する');
      return complete;
    },
  };
}

export async function main(argv, io = { stdout: process.stderr }, seams = {}) {
  const terminal = createTerminalPresentation({ input: io.stdin, output: io.stdout });
  const ui = io.stdout.isTTY && (io.stdin ?? process.stdin).isTTY
    ? terminal : { notice: line => io.stdout.write(line + '\n') };
  let cli;
  try { cli = parseCli(argv); } catch (error) { ui.notice(`${error.message}\n${usage}`); return 2; }
  if (cli.values.help) { ui.notice(usage); return 0; }
  let deps;
  // `doctor` without a target has no session: its own checks are recorded here, from the same typed results.
  const standalone = createDiagnostics({ command: cli.command });
  const signalHandlers = [];
  const terminalHandlers = [];
  let terminalEnded = false;
  const execute = async () => {
    try {
      if (cli.command === 'doctor' && !cli.values.repository) {
        const serviceHome = cli.values['service-home'] ?? os.homedir();
        const checks = await environmentChecks({ ...defaultSeams, ...seams }, { repositoryRoot, serviceHome, stateDirectory: cli.values['state-dir'] ?? path.join(serviceHome, '.local/state/codexia-deploy'),
          socketDirectory: cli.values['socket-dir'] ?? path.join(serviceHome, '.local/share/codexia-backup-postgres/socket') });
        reportChecks(ui, checks);
        for (const check of checks) {
          standalone.record({ id: `environment.${check.id}`, stage: 'environment', status: { OK: 'VERIFIED', PENDING: 'NOT_RUN', MISSING: 'FAILED' }[check.status] ?? 'UNKNOWN',
            reason: `ENV_${check.id.toUpperCase().replace(/[^A-Z0-9]+/gu, '_').replace(/^_+|_+$/gu, '')}`, detail: check.detail, expected: '前提条件を満たす', observed: check.status,
            next: check.status === 'OK' || check.status === 'PENDING' ? null : check.remedy });
        }
        if (isEnvironmentReady(checks)) ui.next?.('初回配備を始める: codexia-bootstrap run --release-tag <tag>（変更前に内容と承認を確認する）');
        return isEnvironmentReady(checks) ? 0 : 2;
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
      let signals = 0;
      let force = () => {};
      const forced = new Promise(resolve => { force = () => resolve('FORCED'); });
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
          if (signals === 1) { deps.lifecycle.requestStop(); ui.notice(`${name} を受信。新しい操作を止め、進行中の操作の安全な終了点まで待ってから後始末する（もう一度で待機を打ち切る）`); } else { ui.notice('再度の中断要求。待機を打ち切って後始末する（配備操作が継続している可能性。host lockが保護する）'); force(); }
        };
        process.on(name, handler);
        signalHandlers.push([name, handler]);
      }
      const run = runLocalBootstrap({ command: cli.command, deps });
      run.catch(() => {});
      const outcome = await Promise.race([run, forced]);
      if (outcome === 'FORCED') return EXIT.INTERRUPTED;
      if (terminalEnded && signals === 0 && outcome === EXIT.INTERRUPTED) return EXIT.NEEDS_ACTION;
      return deps.lifecycle.stopping ? EXIT.INTERRUPTED : outcome;
    } catch (error) {
      ui.notice(`失敗: ${redactText(error.message)}${error.next ? ` → ${redactText(error.next)}` : ''}`);
      return error instanceof NeedsAction ? EXIT.NEEDS_ACTION : EXIT.FAILED;
    }
  };
  const status = await execute();
  for (const [name, handler] of signalHandlers) process.removeListener(name, handler);
  const complete = await deps?.dispose?.();
  const exit = complete === false && (status === EXIT.OK || status === EXIT.NEEDS_ACTION) ? EXIT.UNKNOWN : status;
  const file = cli.values['diagnostics-file'];
  if (file) {
    try {
      writeReport(file, (deps?.diagnostics ?? standalone).report({ exit, cleanup: complete === false ? 'UNKNOWN' : deps ? 'VERIFIED' : 'NOT_RUN' }));
      ui.notice(`診断レポート: ${file}`);
    } catch (error) {
      ui.notice(`診断レポートを書けない（既存fileは上書きしない）: ${error.code ?? error.message}`);
      for (const [stream, event, handler] of terminalHandlers) stream.removeListener(event, handler);
      return exit === EXIT.OK ? EXIT.FAILED : exit;
    }
  }
  for (const [stream, event, handler] of terminalHandlers) stream.removeListener(event, handler);
  return exit;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
