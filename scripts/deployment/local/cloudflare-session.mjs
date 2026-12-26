// @ts-check
/**
 * Cloudflare operator session built on the pinned official `cf` runtime.
 *
 * Authentication uses the official Device Flow inside the isolated profile.
 * OAuth internals are never read, and no manual API-token fallback exists.
 * Account API tokens are issued with an exact permission set and a finite
 * lifetime, then verified; any mismatch revokes the new token before throwing.
 *
 * approve() receives { id, title, details, binding }. `binding` is deterministic
 * (no time, expiry or random values) so that non-interactive approvals can bind
 * to sha256(JSON(id, binding)). Expiry is shown in `details` only.
 */

import { createHash } from 'node:crypto';
import { CfRuntimeError, parseCfJson } from './cf-runtime.mjs';

/** Official cf scopes permitted for login. Delegation needs the exact scopes used by the observation role. */
export const CF_READ_SCOPES = Object.freeze([
  'access-app.read',
  'access-idp.read',
  'access-org.read',
  'access-policy.read',
  'access-service-token.read',
  'access-tag.read',
  'access.read',
  'account:read',
  'argotunnel.read',
  'dns.read',
  'teams-connector-cloudflared.read',
  'workers-routes.read',
  'workers-scripts.read',
  'zone:read',
]);
export const CF_TOKEN_PROVISION_SCOPE = 'account_api_tokens:create';
export const CF_WRITE_SCOPES = Object.freeze([
  'access-app.write',
  'access-policy.write',
  'access-service-token.write',
  'access-tag.write',
  'access.write',
  'argotunnel.write',
  'dns.write',
  'teams-connector-cloudflared.write',
  'workers-routes.write',
  'workers-scripts.write',
]);
const ALLOWED_SCOPES = new Set([...CF_READ_SCOPES, CF_TOKEN_PROVISION_SCOPE, ...CF_WRITE_SCOPES]);
/** Scopes reported by whoami that are not part of the requested product grant. */
const IGNORED_GRANT_SCOPES = new Set(['openid', 'offline_access']);

const ACCOUNT_SCOPE = 'com.cloudflare.api.account';
const ZONE_SCOPE = 'com.cloudflare.api.account.zone';
const HEX32 = /^[0-9a-f]{32}$/;
const ACCESS_POLICY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const LOGIN_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * Permission plans per role. Names are the exact groups of the real catalog measured by the operator
 * (evidence/deployment/LOCAL-BOOTSTRAP-CLOUDFLARE.md, "発行ポリシーで使用した権限グループ") and are resolved strictly
 * against the live catalog by name and scope; a missing or duplicated name, or a non-canonical ID, fails closed. `is_selectable` is not authoritative: the pinned cf command documents that token creation performs the authoritative check, and the measured evidence confirms issuance with false. A Read need is
 * never satisfied by a Write group, so a role that GETs a resource lists its Read group beside the Write group.
 * Whether the real API accepts each group for each endpoint is a real-service item (#168 A2), not proven here.
 *
 * infrastructure (OpenTofu apply/refresh and the observer's re-observation under the same token):
 *   Tunnel, Tunnel config, tunnel token data source ... Cloudflare One Connector: cloudflared Read/Write
 *   Access tag ......................................... Access: Tags Read/Write
 *   Access policies and applications ................... Access: Apps and Policies Read/Write
 *   Access service tokens .............................. Access: Service Tokens Read/Write
 *   Worker (cloudflare_worker) ......................... Workers Scripts Read/Write
 *   DNS records (Zone) ................................. DNS Read/Write
 *   Worker routes (Zone) ............................... Workers Routes Read/Write
 * publication (assets-upload-session and Worker version upload; its verification reads use the observation token):
 *   Workers Scripts Write. `Workers Editor` is not in the measured catalog and is not used.
 * @type {Readonly<Record<string, Readonly<{ account: readonly string[], zone: readonly string[] }>>>}
 */
export const ROLE_PLANS = Object.freeze({
  infrastructure: {
    account: [
      'Cloudflare One Connector: cloudflared Read',
      'Cloudflare One Connector: cloudflared Write',
      'Access: Apps and Policies Read',
      'Access: Apps and Policies Write',
      'Access: Tags Read',
      'Access: Tags Write',
      'Access: Service Tokens Read',
      'Access: Service Tokens Write',
      'Workers Scripts Read',
      'Workers Scripts Write',
    ],
    zone: ['DNS Read', 'DNS Write', 'Workers Routes Read', 'Workers Routes Write'],
  },
  // Every GET of `cloudflare-observer.mjs` and the Worker deployment read: cfd_tunnel list, access/tags, access/policies and access/apps,
  // access/service_tokens, workers/workers, then zone dns_records and workers/routes. Read groups only.
  observation: {
    account: [
      'Cloudflare One Connector: cloudflared Read',
      'Access: Apps and Policies Read',
      'Access: Tags Read',
      'Access: Service Tokens Read',
      'Workers Scripts Read',
    ],
    zone: ['DNS Read', 'Workers Routes Read'],
  },
  publication: { account: ['Workers Scripts Write'], zone: [] },
});

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Non-enumerable secret holder. The token is only reachable through the getter.
 */
export class CloudflareTokenHandle {
  #token;

  /**
   * @param {{ id: string, name: string, role: string, accountId: string, zoneId: string, expiresOn: Date }} meta
   * @param {string} token
   */
  constructor(meta, token) {
    this.id = meta.id;
    this.name = meta.name;
    this.role = meta.role;
    this.accountId = meta.accountId;
    this.zoneId = meta.zoneId;
    this.expiresOn = meta.expiresOn;
    this.#token = token;
  }

  /** The secret value. Pass only to a child environment. */
  get token() {
    return this.#token;
  }

  toJSON() {
    return { id: this.id, name: this.name, role: this.role, expiresOn: this.expiresOn.toISOString(), token: '[redacted]' };
  }

  toString() {
    return '[cloudflare-token redacted]';
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return '[cloudflare-token redacted]';
  }
}

/**
 * @param {string} code
 * @param {string} message
 */
function fail(code, message) {
  return new CfRuntimeError(code, message);
}

const ACCESS_RULE_SECTIONS = Object.freeze(['include', 'require', 'exclude']);

/**
 * Copies Cloudflare's JSON rule data into a bounded, deterministic structure. The same projection is displayed
 * locally and hashed into the existing selection/Cloudflare change approvals; unknown JSON shapes fail closed.
 * @param {unknown} value
 * @param {number} [depth]
 * @param {{ nodes: number }} [budget]
 * @returns {unknown}
 */
function canonicalAccessJson(value, depth = 0, budget = { nodes: 0 }) {
  budget.nodes += 1;
  if (budget.nodes > 4096 || depth > 10) throw fail('CF_RESULT_INVALID', 'Access policy条件が上限を超えています');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.length > 4096) throw fail('CF_RESULT_INVALID', 'Access policy条件の文字列が上限を超えています');
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw fail('CF_RESULT_INVALID', 'Access policy条件に不正な数値があります');
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 128) throw fail('CF_RESULT_INVALID', 'Access policy条件配列が上限を超えています');
    return value.map(item => canonicalAccessJson(item, depth + 1, budget));
  }
  if (!isObject(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw fail('CF_RESULT_INVALID', 'Access policy条件のJSON構造が不正です');
  }
  const keys = Object.keys(value).sort();
  if (keys.length > 64 || keys.some(key => key.length > 128 || !/^[A-Za-z0-9_-]+$/u.test(key))) {
    throw fail('CF_RESULT_INVALID', 'Access policy条件のキーが不正です');
  }
  return Object.fromEntries(keys.map(key => [key, canonicalAccessJson(value[key], depth + 1, budget)]));
}

/**
 * @param {unknown} policy
 * @returns {{ include: unknown[], require: unknown[], exclude: unknown[], conditionsSha256: string }}
 */
function accessPolicyConditions(policy) {
  if (!isObject(policy)) throw fail('CF_RESULT_INVALID', 'Access policy詳細が不正です');
  /** @type {Record<string, unknown[]>} */
  const conditions = {};
  for (const section of ACCESS_RULE_SECTIONS) {
    const rules = policy[section];
    if (!Array.isArray(rules) || rules.length > 128) {
      throw fail('CF_RESULT_INVALID', 'Access policy条件の観測が不完全です');
    }
    conditions[section] = rules.map(rule => {
      const canonical = canonicalAccessJson(rule);
      if (!isObject(canonical) || Object.keys(canonical).length !== 1) {
        throw fail('CF_RESULT_INVALID', 'Access policy ruleの観測結果が不正です');
      }
      return canonical;
    });
  }
  const encoded = JSON.stringify(conditions);
  if (Buffer.byteLength(encoded, 'utf8') > 65_536) throw fail('CF_RESULT_INVALID', 'Access policy条件の表示量が上限を超えています');
  const conditionsSha256 = createHash('sha256').update(encoded).digest('hex');
  return { ...conditions, conditionsSha256 };
}

/**
 * JSON quoting prevents terminal control sequences; escape invisible formatting characters as visible code points too.
 * @param {unknown} value
 */

/** Visible, wrap-friendly rendering of an untrusted string: control and formatting characters become code point escapes. */
const visible = value =>
  String(value).replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Escape control and formatting characters in untrusted display text.
    /[\u0000-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu,
    character => `\\u${character.codePointAt(0).toString(16).padStart(4, '0')}`,
  );
const quoted = value => `「${visible(value)}」`;
const idp = v => v?.identity_provider_id && `IdP ${v.identity_provider_id}`;
/** Known Access rule kinds -> [label, value extractor]. Full values are kept; only formatting is added. */
const RULE_LABELS = Object.freeze({
  email: ['メールアドレス完全一致', v => v?.email],
  email_domain: ['メールドメイン', v => v?.domain],
  email_list: ['メールリスト', v => v?.id],
  everyone: ['全員（認証済みか否かを問わない）', () => undefined],
  ip: ['IP範囲', v => v?.ip],
  ip_list: ['IPリスト', v => v?.id],
  geo: ['国コード', v => v?.country_code],
  group: ['Accessグループ', v => v?.id],
  service_token: ['サービストークン', v => v?.token_id],
  any_valid_service_token: ['有効なサービストークンすべて', () => undefined],
  certificate: ['クライアント証明書', () => undefined],
  common_name: ['証明書のコモンネーム', v => v?.common_name],
  login_method: ['ログイン方法（IdP）', v => v?.id],
  device_posture: ['デバイス姿勢', v => v?.integration_uid],
  auth_method: ['認証方式', v => v?.auth_method],
  warp: ['WARP接続', () => undefined],
  gsuite: ['Google Workspace グループ', v => [v?.email, idp(v)]],
  github_organization: ['GitHub organization', v => [v?.name, v?.team && `team ${v.team}`, idp(v)]],
  okta: ['Okta グループ', v => [v?.name, idp(v)]],
  azureAD: ['Entra ID グループ', v => [v?.id, idp(v)]],
  saml: ['SAML 属性', v => [v?.attribute_name && `${v.attribute_name}=${v.attribute_value}`, idp(v)]],
  oidc: ['OIDC クレーム', v => [v?.claim_name && `${v.claim_name}=${v.claim_value}`, idp(v)]],
});
/** @param {unknown} rule one-key observed rule */
function describeRule(rule) {
  if (!isObject(rule) || Object.keys(rule).length !== 1) return `未知の形式 ${quoted(JSON.stringify(rule))}`;
  const [kind, value] = Object.entries(rule)[0];
  const known = Object.hasOwn(RULE_LABELS, kind) ? RULE_LABELS[kind] : undefined;
  if (!known) return `未知の条件種別 ${visible(kind)} ${quoted(JSON.stringify(value))}`;
  const shown = known[1](value);
  const parts = (Array.isArray(shown) ? shown : [shown]).filter(part => part !== undefined && part !== '');
  // A known kind whose value we could not extract must still show its full observed value.
  if (parts.length === 0 && isObject(value) && Object.keys(value).length > 0) return `${known[0]} ${quoted(JSON.stringify(value))}`;
  return parts.length ? `${known[0]} ${parts.map(quoted).join(' ')}` : known[0];
}
const SECTION_TEXT = Object.freeze({
  include: ['include (OR)', 'いずれか1つに一致すれば対象'],
  require: ['require (AND)', 'すべてに一致することが必須'],
  exclude: ['exclude (NOT)', 'いずれか1つでも一致すれば除外'],
});

/**
 * Human-readable policy conditions for the local candidate selector (one line per section, no newlines). Empty
 * sections read as "なし" and unknown rule kinds are shown with their kind and value, never omitted. Not persisted.
 * @param {{ include: unknown[], require: unknown[], exclude: unknown[] }} policy
 * @returns {string[]}
 */
export function describeAccessPolicyConditions(policy) {
  return ACCESS_RULE_SECTIONS.map(section => {
    const [label, meaning] = SECTION_TEXT[section];
    const rules = Array.isArray(policy[section]) ? policy[section] : [];
    return `${label}: ${rules.length === 0 ? 'なし（条件なし）' : `${rules.map(describeRule).join(' ／ ')}（${meaning}）`}`;
  });
}

const SCOPE_PURPOSE = Object.freeze({
  'account:read': 'Account の一覧と所属の観測（読み取りのみ）',
  'zone:read': 'Zone（ドメイン）の一覧と所属の観測（読み取りのみ）',
  [CF_TOKEN_PROVISION_SCOPE]: '今回の配備専用の短寿命 Account API Token の発行（期限付き・終了時に失効）',
  'access-app.read': 'Access アプリケーションの現状観測（読み取りのみ）',
  'access-policy.read': 'Access policy の条件観測（再利用候補の確認、読み取りのみ）',
  'access-idp.read': 'Access の ID プロバイダー設定の観測（読み取りのみ）',
  'access-org.read': 'Zero Trust organization（team name）の観測（読み取りのみ）',
  'access-service-token.read': 'Access サービストークンの存在観測（読み取りのみ）',
  'access-tag.read': '観測用トークンへの Access Tags Read の委譲（読み取りのみ）',
  'access.read': '観測用トークンへの Access Apps and Policies Read の委譲（読み取りのみ）',
  'teams-connector-cloudflared.read': '観測用トークンへの Cloudflare One Connector: cloudflared Read の委譲（読み取りのみ）',
  'argotunnel.read': 'Tunnel の現状観測（読み取りのみ）',
  'dns.read': 'DNS レコードの現状観測（読み取りのみ）',
  'workers-routes.read': 'Worker ルートの現状観測（読み取りのみ）',
  'workers-scripts.read': 'Worker スクリプトの現状観測（読み取りのみ）',
  'access-app.write': 'Access アプリケーションの変更（承認後の配備で使用）',
  'access-policy.write': 'Access policy の変更（承認後の配備で使用）',
  'access-service-token.write': 'Access サービストークンの変更（承認後の配備で使用）',
  'access-tag.write': '配備用トークンへの Access Tags Write の委譲（承認後の配備で使用）',
  'access.write': '配備用トークンへの Access Apps and Policies Write の委譲（承認後の配備で使用）',
  'teams-connector-cloudflared.write': '配備用トークンへの Cloudflare One Connector: cloudflared Write の委譲（承認後の配備で使用）',
  'argotunnel.write': 'Tunnel の変更（承認後の配備で使用）',
  'dns.write': 'DNS レコードの変更（承認後の配備で使用）',
  'workers-routes.write': 'Worker ルートの変更（承認後の配備で使用）',
  'workers-scripts.write': 'Worker スクリプトの変更（承認後の配備で使用）',
});

/**
 * One Japanese line per OAuth scope explaining why this operation needs it. Unknown scopes are never omitted.
 * @param {readonly string[]} scopes
 * @returns {string[]}
 */
export function describeOAuthScopes(scopes) {
  return scopes.map(scope => {
    const purpose = Object.hasOwn(SCOPE_PURPOSE, scope)
      ? SCOPE_PURPOSE[scope]
      : '用途不明（このBootstrapの想定外の権限です。承認しないでください）';
    return `${visible(scope)}: ${purpose}`;
  });
}

/**
 * Compares observed token policies with the approved expectation.
 * @param {unknown} policies
 * @param {Record<string, string[]>} expected resource -> sorted permission ids
 */
function policiesMatch(policies, expected) {
  if (!Array.isArray(policies)) return false;
  /** @type {Record<string, string[]>} */
  const observed = {};
  for (const policy of policies) {
    if (!isObject(policy) || policy.effect !== 'allow' || !isObject(policy.resources)) return false;
    const resources = Object.entries(policy.resources);
    if (resources.length !== 1 || resources[0][1] !== '*') return false;
    const resource = resources[0][0];
    if (!Array.isArray(policy.permission_groups)) return false;
    const ids = policy.permission_groups.map(group => (isObject(group) ? group.id : undefined));
    if (ids.some(id => typeof id !== 'string')) return false;
    if (observed[resource]) return false;
    observed[resource] = /** @type {string[]} */ (ids).sort();
  }
  const expectedKeys = Object.keys(expected).sort();
  const observedKeys = Object.keys(observed).sort();
  if (expectedKeys.length !== observedKeys.length || expectedKeys.some((key, index) => key !== observedKeys[index])) return false;
  return expectedKeys.every(
    key => expected[key].length === observed[key].length && expected[key].every((id, index) => id === observed[key][index]),
  );
}

/**
 * Resolves the role plan against the official permission-group catalog.
 * @param {unknown} groups
 * @param {{ account: readonly string[], zone: readonly string[] }} plan
 * @param {string} accountId
 * @param {string} zoneId
 */
function resolvePermissions(groups, plan, accountId, zoneId) {
  if (!Array.isArray(groups)) throw fail('PERMISSION_UNRESOLVED', 'Cloudflare の権限グループ一覧を解釈できません');
  /** @type {any[]} */
  const policies = [];
  /** @type {Record<string, string[]>} */
  const expected = {};
  /** @type {string[]} */
  const names = [];
  for (const [kind, scope, scopeId, names_] of /** @type {const} */ ([
    ['account', ACCOUNT_SCOPE, accountId, plan.account],
    ['zone', ZONE_SCOPE, zoneId, plan.zone],
  ])) {
    if (names_.length === 0) continue;
    const resource = `${scope}.${scopeId}`;
    /** @type {string[]} */
    const ids = [];
    for (const name of names_) {
      const named = groups.filter(group => isObject(group) && group.name === name);
      if (named.length === 0) throw fail('PERMISSION_UNRESOLVED', `権限グループ「${name}」がカタログにありません（必要 scope: ${scope}）`);
      const matches = named.filter(group => Array.isArray(group.scopes) && group.scopes.includes(scope));
      if (matches.length === 0) throw fail('PERMISSION_UNRESOLVED', `権限グループ「${name}」の scope が一致しません（必要: ${scope}）`);
      // Token creation is the authoritative authorization check; is_selectable is not a rejection condition.
      if (matches.length > 1) throw fail('PERMISSION_UNRESOLVED', `権限グループ "${name}" が一意に解決できません`);
      const id = matches[0].id;
      if (typeof id !== 'string' || !HEX32.test(id))
        throw fail('PERMISSION_UNRESOLVED', `権限グループ「${name}」に正規 ID がありません（scope: ${scope}）`);
      if (ids.includes(id)) throw fail('PERMISSION_UNRESOLVED', `権限グループ "${name}" が重複しています`);
      ids.push(id);
      names.push(`${kind}:${name}`);
    }
    expected[resource] = [...ids].sort();
    policies.push({ effect: 'allow', permission_groups: ids.map(id => ({ id })), resources: { [resource]: '*' } });
  }
  if (policies.length === 0) throw fail('PERMISSION_UNRESOLVED', '権限の対象が空です');
  return { policies, expected, names: names.sort() };
}

/** Operator-facing reason when the official Device Flow notice has not arrived (no secret, no raw cf output). */
export function describeDeviceStall({ kind, bytes, host, detail }) {
  switch (kind) {
    case 'NO_OUTPUT':
      return 'Cloudflare 認証の案内をまだ受け取れていません（cf の出力なし）。この VM から Cloudflare の認証サーバー（HTTPS）へ到達できるか確認してください。Ctrl+C で安全に中断できます';
    case 'NO_NOTICE':
      return `cf は出力していますが、認証の案内文をまだ受け取っていません（${bytes} バイト）。しばらく待っても進まない場合は Ctrl+C で中断し、cf の版と出力形式を確認してください`;
    case 'URL_REJECTED':
      return `認証URLを表示しません。公式の https://dash.cloudflare.com 以外、または query/fragment 付きの宛先は拒否します（宛先: ${host ?? 'unknown'}）。Ctrl+C で中断できます`;
    case 'CODE_REJECTED':
      return `認証コードの形式を受け付けられないため表示を保留しています（${detail ?? '不明'}）。Ctrl+C で中断できます`;
    case 'EXPIRY_REJECTED':
      return `認証の有効期限の表記を認識できないため表示を保留しています（${detail ?? '不明'}）。Ctrl+C で中断できます`;
    case 'TEXT_MISMATCH':
      return `cf の案内文が想定の構成と異なるため表示を保留しています（${detail ?? '不明'}）。Ctrl+C で中断できます`;
    default:
      return 'cf の案内文の形式を認識できないため、表示を保留しています（固定版の出力形式と異なります）。Ctrl+C で中断できます';
  }
}

/**
 * @param {{
 *   runtime: { run: (args: string[], options?: any) => Promise<{ stdout: string }>, cleanup: () => Promise<void> },
 *   repositoryId: number,
 *   approve: (request: { id: string, title: string, details: string[], binding: unknown }) => Promise<boolean>,
 *   notice: (line: string) => void,
 *   clock?: () => Date,
 *   ttlMs?: number,
 *   stopSignal?: AbortSignal,
 *   canDisplayDeviceCode?: boolean,
 *   onDeviceCode?: (result: {url: string, code: string, expires: string, scopes: string[], scopeDescriptions: string[]}) => void,
 * }} options
 */
export function createCloudflareSession({
  runtime,
  repositoryId,
  approve,
  notice,
  clock = () => new Date(),
  ttlMs = 3600_000,
  stopSignal,
  canDisplayDeviceCode = true,
  onDeviceCode = () => {},
  deviceWaitMs,
}) {
  if (!runtime || typeof runtime.run !== 'function' || typeof runtime.cleanup !== 'function') {
    throw fail('CF_ARGUMENT_INVALID', 'cf の実行環境が渡されていません');
  }
  if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) throw fail('CF_ARGUMENT_INVALID', 'リポジトリIDが不正です');
  if (typeof approve !== 'function' || typeof notice !== 'function' || typeof clock !== 'function') {
    throw fail('CF_ARGUMENT_INVALID', '承認・通知・時計の各ポートが必要です');
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS)
    throw fail('CF_ARGUMENT_INVALID', 'トークンの有効期限が許容範囲外です');

  /** @type {Map<string, CloudflareTokenHandle>} */
  const issued = new Map();
  let closed = false;
  /** Aborts interruptible work (Device Flow, approvals, reads) when the session closes; token creation and revocation never use it. */
  const controller = new AbortController();
  /** @type {Set<Promise<unknown>>} */
  const inflight = new Set();
  /** Issues whose create response never arrived: the token id is unknown. @type {Array<{ name: string, accountId: string, expiresIso: string }>} */
  const lostIssues = [];
  let authenticated = false;
  let loginStarted = false;
  /** @type {Promise<{ revoked: string[], unknown: string[] }> | null} */
  let closing = null;
  /** @type {{ accountId: string, zoneId: string, zoneName: string } | null} */
  let target = null;

  const open = () => {
    if (closed) throw fail('SESSION_CLOSED', 'Cloudflare セッションは終了しています');
  };

  /**
   * @template T
   * @param {string[]} args
   * @param {any} [options]
   * @returns {Promise<T>}
   */
  // An explicit `signal` key (even undefined) opts out of the session's abort signal.
  const withSignal = options => (options && 'signal' in options ? options : { ...options, signal: controller.signal });
  const json = async (args, options) => parseCfJson(/** @type {string} */ ((await runtime.run(args, withSignal(options))).stdout));

  /** An approval wait ends when the session closes, and an answer that arrives after that is never acted on. */
  const ask = async request => {
    open();
    const pending = approve(request);
    pending.catch(() => {});
    /** @type {() => void} */
    let release = () => {};
    const closing = new Promise((_, reject) => {
      const onClose = () => reject(fail('SESSION_CLOSED', 'Cloudflare セッションは終了しています'));
      const onStop = () => reject(fail('INTERRUPTED', '中断要求を受けたため承認待ちを終了しました'));
      controller.signal.addEventListener('abort', onClose, { once: true });
      stopSignal?.addEventListener('abort', onStop, { once: true });
      if (stopSignal?.aborted) onStop();
      release = () => {
        controller.signal.removeEventListener('abort', onClose);
        stopSignal?.removeEventListener('abort', onStop);
      };
    });
    closing.catch(() => {});
    try {
      const answer = await Promise.race([pending, closing]);
      open();
      if (stopSignal?.aborted) throw fail('INTERRUPTED', '中断要求を受けたため承認結果を使いません');
      return answer;
    } finally {
      release();
    }
  };

  /**
   * @param {string[]} baseArgs
   * @param {{ accountId?: string }} [options]
   * @returns {Promise<any[]>}
   */
  const listAll = async (baseArgs, options) => {
    /** @type {any[]} */
    const items = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await json([...baseArgs, '--page', String(page), '--per-page', String(PAGE_SIZE)], options);
      if (!Array.isArray(batch) || batch.length > PAGE_SIZE) throw fail('CF_RESULT_INVALID', 'Cloudflare の一覧結果が不正です');
      items.push(...batch);
      if (batch.length < PAGE_SIZE) return items;
    }
    throw fail('CF_RESULT_INVALID', 'Cloudflare の一覧がページ上限を超えました');
  };

  /** @param {unknown} identity */
  const verifyIdentity = (identity, scopes) => {
    if (
      !isObject(identity) ||
      identity.authenticated !== true ||
      identity.tokenValid !== true ||
      typeof identity.authSource !== 'string' ||
      !identity.authSource.startsWith('OAuth token from ')
    ) {
      throw fail('NOT_AUTHENTICATED', 'Cloudflare cf の認証を隔離プロファイルで確認できませんでした');
    }
    const profile = isObject(identity.profile) ? identity.profile : {};
    if (profile.name !== 'default' || profile.source !== 'default' || profile.overridden !== false) {
      throw fail('NOT_AUTHENTICATED', 'Cloudflare cf のプロファイルが隔離された既定値ではありません');
    }
    if (scopes !== undefined) {
      const granted = Array.isArray(identity.scopes)
        ? identity.scopes.filter(s => typeof s === 'string' && !IGNORED_GRANT_SCOPES.has(s)).sort()
        : [];
      const requested = [...scopes].sort();
      if (granted.length !== requested.length || granted.some((s, i) => s !== requested[i])) {
        throw fail('SCOPE_MISMATCH', '付与された scope が承認された集合と一致しません');
      }
    }
  };

  const whoami = async () => json(['auth', 'whoami', '--json']);

  const isAuthenticated = async () => {
    open();
    const identity = await whoami();
    const ok = isObject(identity) && identity.authenticated === true && identity.tokenValid === true;
    authenticated = ok;
    return ok;
  };

  const requireAuthenticated = async () => {
    if (authenticated) return;
    if (!(await isAuthenticated())) throw fail('NOT_AUTHENTICATED', 'Cloudflare にまだ認証されていません');
  };

  const UNINTERRUPTIBLE = { signal: undefined };
  // Work that precedes any use of a token (selection reads, an issue's own checks) also ends on a stop request; checks of a
  // token that an in-flight operation is using (status) do not, so that operation can reach its safe end.
  const interruptible = stopSignal ? AbortSignal.any([controller.signal, stopSignal]) : controller.signal;
  const BEFORE_USE = { signal: interruptible };

  /**
   * Asks Cloudflare to delete a token by id. Never interrupted by the session's abort. The outcome is judged by
   * observation in `revocationEvidence`; a failed delete is reported, not hidden.
   * @param {string} id
   * @param {string} accountId
   * @returns {Promise<boolean>} whether the delete command itself succeeded
   */
  const deleteToken = async (id, accountId) => {
    try {
      await runtime.run(['accounts', 'tokens', 'delete', id, '--force'], { accountId, ...UNINTERRUPTIBLE });
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Observes the target token itself. Only evidence about this exact id counts: its own verify state, or its
   * presence/absence in a well-formed authenticated listing. A rejected call, a malformed or mismatched response
   * and an unobservable state are UNKNOWN, never proof of revocation.
   * @param {string} id
   * @param {string} accountId
   * @param {string} [token]
   * @returns {Promise<'REVOKED' | 'ACTIVE' | 'UNKNOWN'>}
   */
  const revocationEvidence = async (id, accountId, token) => {
    /** @param {unknown} status */
    const classify = status => (status === 'active' ? 'ACTIVE' : status === 'disabled' || status === 'expired' ? 'REVOKED' : 'UNKNOWN');
    if (token) {
      try {
        const verified = await json(['accounts', 'tokens', 'verify'], { token, accountId, ...UNINTERRUPTIBLE });
        if (isObject(verified) && verified.id === id) {
          const state = classify(verified.status);
          if (state !== 'UNKNOWN') return state;
        }
      } catch {
        // A rejected or failed verify says nothing about this token; fall through to the listing.
      }
    }
    try {
      const inventory = await listAll(['accounts', 'tokens', 'list', '--include-expired'], { accountId, ...UNINTERRUPTIBLE });
      if (!inventory.every(entry => isObject(entry) && typeof entry.id === 'string')) return 'UNKNOWN';
      const entry = inventory.find(item => item.id === id);
      if (!entry) return 'REVOKED';
      return classify(entry.status);
    } catch {
      return 'UNKNOWN';
    }
  };

  /**
   * @param {CloudflareTokenHandle} handle
   * @returns {Promise<'REVOKED' | 'UNKNOWN'>}
   */
  const revoke = async handle => {
    const deleted = await deleteToken(handle.id, handle.accountId);
    const evidence = await revocationEvidence(handle.id, handle.accountId, handle.token);
    if (evidence === 'REVOKED') {
      issued.delete(handle.id);
      notice(`一時トークンの失効を確認しました: ${handle.name}`);
      return 'REVOKED';
    }
    const why =
      evidence === 'ACTIVE'
        ? `削除後も有効です${deleted ? '' : '（delete コマンドも失敗）'}`
        : `${deleted ? '失効の証拠を得られません' : 'delete が失敗し失効の証拠もありません'}`;
    notice(`一時トークンの失効を確認できません（${why}。期限 ${handle.expiresOn.toISOString()} まで有効な可能性）: ${handle.name}`);
    return 'UNKNOWN';
  };

  const session = {
    /**
     * Starts the official Device Flow unless a verified login already exists.
     * @param {{ scopes: string[] }} request
     * @returns {Promise<{ status: 'ALREADY_AUTHENTICATED' | 'LOGGED_IN' }>}
     */
    async login({ scopes }) {
      open();
      if (
        !Array.isArray(scopes) ||
        scopes.length === 0 ||
        new Set(scopes).size !== scopes.length ||
        scopes.some(scope => typeof scope !== 'string' || !ALLOWED_SCOPES.has(scope))
      ) {
        throw fail('SCOPE_NOT_ALLOWED', '要求された cf scope が許可リストと一致しません');
      }
      const sorted = [...scopes].sort();
      if (await isAuthenticated()) {
        verifyIdentity(await whoami(), sorted);
        notice('既存の Cloudflare 認証を再利用します（再ログインなし）');
        return { status: 'ALREADY_AUTHENTICATED' };
      }
      if (!canDisplayDeviceCode)
        throw fail('NEEDS_TERMINAL', 'Cloudflare 本人認証に対話端末が必要です。SSH の TTY を割り当てて再実行してください（ssh -t）');
      notice('Cloudflare 本人認証を開始します。公式ページで本人確認と権限同意を行います');
      for (const line of describeOAuthScopes(sorted)) notice(`要求する権限 ${line}`);
      // A cancelled login can still create a profile, so cleanup must always run.
      loginStarted = true;
      try {
        await runtime.run(['auth', 'login', '--device', '--no-browser', '--no-use-keyring', '--scopes', ...sorted], {
          onDeviceCode: device => onDeviceCode({ ...device, scopes: sorted, scopeDescriptions: describeOAuthScopes(sorted) }),
          onDeviceStall: stall => notice(describeDeviceStall(stall)),
          deviceWaitMs,
          timeoutMs: LOGIN_TIMEOUT_MS,
          signal: stopSignal ? AbortSignal.any([controller.signal, stopSignal]) : controller.signal,
        });
      } catch {
        if (stopSignal?.aborted)
          throw fail(
            'INTERRUPTED',
            '中断要求により Cloudflare 認証を中止しました（子プロセスは終了済み）。再開するには codexia-bootstrap run を再実行してください',
          );
        throw fail(
          'LOGIN_FAILED',
          'Cloudflare 認証が完了しませんでした（期限切れ・中断・拒否のいずれか）。codexia-bootstrap run を再実行し、新しいコードで認証してください',
        );
      }
      verifyIdentity(await whoami(), sorted);
      authenticated = true;
      notice('Cloudflare 認証を隔離プロファイルで確認しました');
      return { status: 'LOGGED_IN' };
    },

    isAuthenticated,

    /** @returns {Promise<Array<{ id: string, name: string }>>} */
    async listAccounts() {
      open();
      await requireAuthenticated();
      const accounts = await listAll(['accounts', 'list'], BEFORE_USE);
      return accounts.map(account => {
        if (!isObject(account) || typeof account.id !== 'string' || !HEX32.test(account.id) || typeof account.name !== 'string') {
          throw fail('CF_RESULT_INVALID', 'Cloudflare のアカウント一覧が不正です');
        }
        return { id: account.id, name: account.name };
      });
    },

    /**
     * @param {string} accountId
     * @returns {Promise<Array<{ id: string, name: string, accountId: string | undefined }>>}
     */
    async listZones(accountId) {
      open();
      if (typeof accountId !== 'string' || !HEX32.test(accountId)) throw fail('CF_ARGUMENT_INVALID', 'アカウントIDが不正です');
      await requireAuthenticated();
      const zones = await listAll(['zones', 'list', '--account-id', accountId], BEFORE_USE);
      return zones.map(zone => {
        if (!isObject(zone) || typeof zone.id !== 'string' || !HEX32.test(zone.id) || typeof zone.name !== 'string') {
          throw fail('CF_RESULT_INVALID', 'Cloudflare のゾーン一覧が不正です');
        }
        const account = isObject(zone.account) ? zone.account.id : undefined;
        return { id: zone.id, name: zone.name.toLowerCase(), accountId: typeof account === 'string' ? account : undefined };
      });
    },

    /**
     * Reads the Zero Trust organization through the official cf OAuth session. The returned team name is derived only
     * from the observed auth_domain; this method neither creates nor updates the organization.
     * @param {string} accountId
     * @returns {Promise<{ authDomain: string, teamName: string }>}
     */
    async getZeroTrustOrganization(accountId) {
      open();
      if (typeof accountId !== 'string' || !HEX32.test(accountId)) throw fail('CF_ARGUMENT_INVALID', 'アカウントIDが不正です');
      await requireAuthenticated();
      const organization = await json(['zero-trust', 'organization', 'get'], { accountId, ...BEFORE_USE });
      if (
        !isObject(organization) ||
        typeof organization.auth_domain !== 'string' ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(organization.auth_domain)
      ) {
        throw fail('CF_RESULT_INVALID', 'Zero Trust organizationの観測結果が不正です');
      }
      const match = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.cloudflareaccess\.com$/u.exec(organization.auth_domain.toLowerCase());
      if (!match) throw fail('CF_RESULT_INVALID', 'Zero Trust organizationのauth_domainからteam nameを確認できません');
      return { authDomain: organization.auth_domain.toLowerCase(), teamName: match[1] };
    },

    /**
     * Lists reusable Access policies through official cf. Allow conditions are bounded, canonicalized and returned
     * for local inspection and digest binding; non-Allow candidates retain identity only.
     * @param {string} accountId
     * @returns {Promise<Array<{ id: string, name: string, decision: 'allow' | 'deny' | 'non_identity' | 'bypass', appCount: number | null,
     *   include?: unknown[], require?: unknown[], exclude?: unknown[], conditionsSha256?: string }>>}
     */
    async listAccessPolicies(accountId) {
      open();
      if (typeof accountId !== 'string' || !HEX32.test(accountId)) throw fail('CF_ARGUMENT_INVALID', 'アカウントIDが不正です');
      await requireAuthenticated();
      const policies = await listAll(['zero-trust', 'access', 'policies', 'list'], { accountId, ...BEFORE_USE });
      return policies.map(policy => {
        if (
          !isObject(policy) ||
          typeof policy.id !== 'string' ||
          !ACCESS_POLICY_ID.test(policy.id) ||
          typeof policy.name !== 'string' ||
          policy.name.length === 0 ||
          policy.name.length > 256 ||
          /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(policy.name) ||
          !['allow', 'deny', 'non_identity', 'bypass'].includes(policy.decision) ||
          (policy.app_count !== undefined && (!Number.isSafeInteger(policy.app_count) || policy.app_count < 0))
        ) {
          throw fail('CF_RESULT_INVALID', 'Access policy一覧の観測結果が不正です');
        }
        const identity = {
          id: policy.id,
          name: policy.name,
          decision: policy.decision,
          appCount: Number.isSafeInteger(policy.app_count) ? policy.app_count : null,
        };
        return policy.decision === 'allow' ? { ...identity, ...accessPolicyConditions(policy) } : identity;
      });
    },

    /**
     * Re-reads the selected shared Allow policy through the pinned official cf OAuth session immediately before its
     * existing exact Cloudflare Plan approval. This is read-only and never updates the shared policy.
     * @param {string} accountId
     * @param {string} policyId
     */
    async getAccessPolicy(accountId, policyId) {
      open();
      if (typeof accountId !== 'string' || !HEX32.test(accountId) || typeof policyId !== 'string' || !ACCESS_POLICY_ID.test(policyId)) {
        throw fail('CF_ARGUMENT_INVALID', 'Access policyの指定が不正です');
      }
      await requireAuthenticated();
      const policy = await json(['zero-trust', 'access', 'policies', 'get', policyId], { accountId, ...BEFORE_USE });
      if (
        !isObject(policy) ||
        policy.id !== policyId ||
        typeof policy.name !== 'string' ||
        policy.name.length === 0 ||
        policy.name.length > 256 ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(policy.name) ||
        policy.decision !== 'allow' ||
        (policy.app_count !== undefined && (!Number.isSafeInteger(policy.app_count) || policy.app_count < 0))
      ) {
        throw fail('CF_RESULT_INVALID', '選択した共有Allow policyの再観測結果が不正です');
      }
      return {
        id: policy.id,
        name: policy.name,
        decision: policy.decision,
        appCount: Number.isSafeInteger(policy.app_count) ? policy.app_count : null,
        ...accessPolicyConditions(policy),
      };
    },

    /**
     * Confirms that the zone belongs to the account and every hostname is in the zone.
     * @param {{ accountId: string, zoneId: string, hostnames: string[] }} request
     */
    async verifyTarget({ accountId, zoneId, hostnames }) {
      open();
      if (!Array.isArray(hostnames) || hostnames.length === 0 || hostnames.some(h => typeof h !== 'string')) {
        throw fail('CF_ARGUMENT_INVALID', 'ホスト名の指定が不正です');
      }
      if (typeof zoneId !== 'string' || !HEX32.test(zoneId)) throw fail('CF_ARGUMENT_INVALID', 'ゾーンIDが不正です');
      const zones = await session.listZones(accountId);
      const zone = zones.find(entry => entry.id === zoneId);
      if (!zone || (zone.accountId !== undefined && zone.accountId !== accountId)) {
        target = null;
        throw fail('TARGET_MISMATCH', '指定のゾーンが指定のアカウントに属していません');
      }
      for (const hostname of hostnames) {
        const host = hostname.toLowerCase();
        if (host !== zone.name && !host.endsWith(`.${zone.name}`)) {
          target = null;
          throw fail('TARGET_MISMATCH', 'ホスト名がゾーンの一部ではありません');
        }
      }
      target = { accountId, zoneId, zoneName: zone.name };
      notice(`対象を確認しました: アカウント・ゾーン ${zone.name}`);
      return { accountId, zoneId, zoneName: zone.name };
    },

    /**
     * Issues, verifies and returns a finite-lifetime account API token.
     * @param {{ role: string, accountId: string, zoneId: string }} request
     * @returns {Promise<CloudflareTokenHandle>}
     */
    async issue({ role, accountId, zoneId }) {
      open();
      const plan = Object.hasOwn(ROLE_PLANS, role) ? ROLE_PLANS[role] : undefined;
      if (!plan) throw fail('ROLE_UNKNOWN', '未知のトークン役割です');
      await requireAuthenticated();
      if (!target || target.accountId !== accountId || target.zoneId !== zoneId) {
        throw fail('TARGET_MISMATCH', '発行前に対象（アカウント・ゾーン）を verifyTarget で確認してください');
      }
      const groups = await json(['accounts', 'tokens', 'permission-groups', 'list'], { accountId, ...BEFORE_USE });
      const { policies, expected, names } = resolvePermissions(groups, plan, accountId, zoneId);

      const name = `codexia-${repositoryId}-${zoneId.slice(0, 8)}-${role}`;
      const now = clock();
      const inventory = await listAll(['accounts', 'tokens', 'list', '--include-expired'], { accountId, ...BEFORE_USE });
      const live = inventory.find(
        entry =>
          isObject(entry) &&
          entry.name === name &&
          entry.status !== 'expired' &&
          (typeof entry.expires_on !== 'string' || Date.parse(entry.expires_on) > now.getTime()),
      );
      if (live) {
        const until = typeof live.expires_on === 'string' ? live.expires_on : '未設定';
        throw Object.assign(
          fail('TOKEN_EXISTS', `同名の未失効トークンが既にあります（${name}、期限 ${until}）。無断で失効せず停止します`),
          {
            next: 'Cloudflare の Account token 一覧で同名の Token を確認して失効するか、期限後に再実行する',
          },
        );
      }

      const expiresOn = new Date(Math.floor((now.getTime() + ttlMs) / 1000) * 1000);
      const expiresIso = expiresOn.toISOString().replace(/\.000Z$/, 'Z');
      const approved = await ask({
        id: `cf-token:${role}`,
        title: 'Cloudflare 一時 Account API Token を発行',
        details: [
          `目的: ${role === 'observation' ? '実観測（配備資源は変更しない。Read系の権限のみ）' : `配備（${role}）`}`,
          'Cloudflare 上に Token を実際に作成し、終了時に失効します（認証資格の一時的な変更。配備資源の変更ではありません）',
          `役割: ${role}`,
          `名前: ${name}`,
          `アカウント: ${accountId}`,
          `ゾーン: ${target.zoneName}`,
          `期限: ${expiresIso}`,
          `権限: ${names.join(', ')}`,
        ],
        binding: { role, name, accountId, zoneId, permissions: names },
      });
      if (approved !== true) throw fail('NOT_APPROVED', 'トークン発行は承認されませんでした');

      /** @type {any} */
      let created;
      try {
        created = await json(
          ['accounts', 'tokens', 'create', '--name', name, '--expires-on', expiresIso, '--policies', JSON.stringify(policies)],
          { accountId, ...UNINTERRUPTIBLE },
        );
      } catch (error) {
        // The id is unknown for every failure: keep the residual lookup even when cf reports a rejection.
        // A failed call is not permission to repeat creation or delete by name.
        lostIssues.push({ name, accountId, expiresIso });
        const residual = `残存トークンを確認してください（失効できない場合は期限 ${expiresIso} まで有効）`;
        if (error instanceof CfRuntimeError) {
          const status = error.httpStatus;
          const details = error.apiErrorCode === undefined ? '' : ` / Cloudflare API code ${error.apiErrorCode}`;
          const http =
            typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? `（HTTP ${status}${details}）` : '';
          if (error.code === 'CF_REJECTED')
            throw fail('ISSUE_REJECTED', `Cloudflare が ${name} の発行を拒否したと cf が報告しました${http}。${residual}`);
          if (error.code === 'CF_API_FAILED')
            throw fail('ISSUE_API_FAILED', `Cloudflare API が ${name} の発行でサーバーエラーを返しました${http}。${residual}`);
          if (error.code === 'CF_RESULT_INVALID')
            throw fail('ISSUE_RESULT_INVALID', `cf が ${name} の発行結果を有効な JSON として返しませんでした。${residual}`);
          if (error.code === 'CF_TIMEOUT')
            throw fail('ISSUE_FAILED', `cf の期限超過により ${name} の発行結果を確認できませんでした。${residual}`);
        }
        throw fail('ISSUE_FAILED', `cf が ${name} の発行結果を確認できませんでした。${residual}`);
      }
      const createdId = isObject(created) && typeof created.id === 'string' && HEX32.test(created.id) ? created.id : null;
      const value = isObject(created) && typeof created.value === 'string' ? created.value : '';
      if (createdId === null) {
        lostIssues.push({ name, accountId, expiresIso });
        throw fail(
          'TOKEN_UNVERIFIED',
          `${name} の発行結果にトークンIDがなく、検証できません。残存トークンを確認してください（期限 ${expiresIso}）`,
        );
      }
      // From the moment the id is known the token is tracked, so every later failure (and close) can still revoke it.
      const early = new CloudflareTokenHandle(
        { id: createdId, name, role, accountId, zoneId, expiresOn },
        /^\S+$/.test(value) ? value : '',
      );
      issued.set(createdId, early);
      const stopUnverified = async (/** @type {string} */ reason) => {
        const outcome = await revoke(early);
        throw fail(
          'TOKEN_UNVERIFIED',
          outcome === 'REVOKED'
            ? `${name} の${reason}を検証できず、失効を確認しました`
            : `${name} の${reason}を検証できず、失効も確認できません（期限 ${expiresIso} まで有効な可能性。終了時に再試行します）`,
        );
      };
      const receiptOk =
        value.length > 0 &&
        /^\S+$/.test(value) &&
        created.name === name &&
        created.status === 'active' &&
        typeof created.expires_on === 'string' &&
        Date.parse(created.expires_on) === expiresOn.getTime() &&
        policiesMatch(created.policies, expected);
      if (!receiptOk) await stopUnverified('発行結果');
      const id = createdId;

      try {
        const verified = await json(['accounts', 'tokens', 'verify'], { token: value, accountId, ...BEFORE_USE });
        if (
          !isObject(verified) ||
          verified.id !== id ||
          verified.status !== 'active' ||
          typeof verified.expires_on !== 'string' ||
          Date.parse(verified.expires_on) !== expiresOn.getTime()
        ) {
          await stopUnverified('有効性');
        }
      } catch (error) {
        if (error instanceof CfRuntimeError && error.code === 'TOKEN_UNVERIFIED') throw error;
        await stopUnverified('有効性');
      }
      try {
        const metadata = await json(['accounts', 'tokens', 'get', id], { accountId, ...BEFORE_USE });
        if (
          !isObject(metadata) ||
          metadata.id !== id ||
          metadata.name !== name ||
          metadata.status !== 'active' ||
          typeof metadata.expires_on !== 'string' ||
          Date.parse(metadata.expires_on) !== expiresOn.getTime() ||
          !policiesMatch(metadata.policies, expected)
        ) {
          await stopUnverified('権限・期限');
        }
      } catch (error) {
        if (error instanceof CfRuntimeError && error.code === 'TOKEN_UNVERIFIED') throw error;
        await stopUnverified('権限・期限');
      }

      const handle = early;
      notice(`一時トークンを発行し検証しました: ${name}（期限 ${expiresIso}）`);
      return handle;
    },

    /**
     * @param {CloudflareTokenHandle} handle
     * @returns {Promise<'active' | 'expired' | 'revoked' | 'unknown'>}
     */
    async status(handle) {
      if (clock().getTime() >= handle.expiresOn.getTime()) return 'expired';
      try {
        const verified = await json(['accounts', 'tokens', 'verify'], { token: handle.token, accountId: handle.accountId });
        if (!isObject(verified) || verified.id !== handle.id) return 'unknown';
        if (verified.status === 'expired') return 'expired';
        if (verified.status === 'active') return 'active';
        if (verified.status === 'disabled') return 'revoked';
        return 'unknown';
      } catch {
        // A rejection (401/403) is a classification of stderr, not proof that this token was deleted.
        return 'unknown';
      }
    },

    /** @param {CloudflareTokenHandle} handle */
    async assertUsable(handle) {
      const state = await session.status(handle);
      if (state === 'active') return;
      if (state === 'expired') throw fail('EXPIRED', '一時トークンは期限切れです');
      if (state === 'revoked') throw fail('REVOKED', '一時トークンは失効しています');
      throw fail('TOKEN_UNVERIFIED', '一時トークンの状態を確認できません');
    },

    /** @param {CloudflareTokenHandle} handle */
    revoke(handle) {
      return revoke(handle);
    },

    /**
     * Lists unexpired tokens with this repository's naming convention (from a previous interrupted run).
     * Never revokes automatically.
     * @returns {Promise<Array<{ id: string, name: string, expiresOn: string | undefined }>>}
     */
    async residual() {
      open();
      if (!target) throw fail('TARGET_MISMATCH', '残存トークンの確認前に verifyTarget で対象を確認してください');
      await requireAuthenticated();
      const prefix = `codexia-${repositoryId}-${target.zoneId.slice(0, 8)}-`;
      const now = clock().getTime();
      const inventory = await listAll(['accounts', 'tokens', 'list', '--include-expired'], { accountId: target.accountId });
      return inventory
        .filter(
          entry =>
            isObject(entry) &&
            typeof entry.name === 'string' &&
            entry.name.startsWith(prefix) &&
            entry.status !== 'expired' &&
            (typeof entry.expires_on !== 'string' || Date.parse(entry.expires_on) > now),
        )
        .map(entry => ({
          id: String(entry.id),
          name: String(entry.name),
          expiresOn: typeof entry.expires_on === 'string' ? entry.expires_on : undefined,
        }));
    },

    /**
     * Revokes every token issued by this session, logs out the isolated profile and removes the runtime.
     * Idempotent.
     * @returns {Promise<{ revoked: string[], unknown: string[] }>}
     */
    close() {
      closing ??= (async () => {
        // 1. No new operation starts, interruptible work (Device Flow, approval waits, reads) is aborted, and every
        //    in-flight operation — including a token creation that cannot be interrupted — settles before anything is revoked,
        //    so a token created during shutdown is already tracked when it is revoked.
        closed = true;
        controller.abort();
        while (inflight.size) await Promise.allSettled([...inflight]);
        /** @type {string[]} */
        const revoked = [];
        /** @type {string[]} */
        const unknown = [];
        for (const handle of [...issued.values()]) {
          if ((await revoke(handle)) === 'REVOKED') revoked.push(handle.id);
          else unknown.push(handle.id);
        }
        // 2. A create whose response was lost: look for residual tokens by name, report them, never delete them.
        for (const lost of lostIssues) {
          unknown.push(`${lost.name}(id不明)`);
          try {
            const inventory = await listAll(['accounts', 'tokens', 'list', '--include-expired'], {
              accountId: lost.accountId,
              ...UNINTERRUPTIBLE,
            });
            const found = inventory.filter(entry => isObject(entry) && entry.name === lost.name && entry.status !== 'expired');
            notice(
              found.length
                ? `発行応答を失ったトークンが残存している可能性があります: ${found.map(entry => String(entry.id)).join(', ')}（無断で削除しません。期限 ${lost.expiresIso}）`
                : `発行応答を失ったトークンの残存は一覧で見つかりませんでした: ${lost.name}（確定ではありません。期限 ${lost.expiresIso}）`,
            );
          } catch {
            notice(`発行応答を失ったトークンの残存を確認できません: ${lost.name}（期限 ${lost.expiresIso} まで有効な可能性）`);
          }
        }
        // 3. Only after every child has exited: local logout, then removal of the isolated runtime and credentials.
        if (loginStarted) {
          try {
            await runtime.run(['auth', 'logout'], { timeoutMs: 15_000, ...UNINTERRUPTIBLE });
          } catch {
            notice('Cloudflare のログアウトを確認できませんでした。隔離プロファイルは削除します');
          }
        }
        await runtime.cleanup();
        authenticated = false;
        target = null;
        return { revoked, unknown };
      })();
      return closing;
    },
  };
  // Every operation is tracked so that close() can stop new work, abort what is interruptible and wait for the rest.
  for (const name of /** @type {const} */ ([
    'login',
    'isAuthenticated',
    'listAccounts',
    'listZones',
    'verifyTarget',
    'issue',
    'status',
    'assertUsable',
    'residual',
  ])) {
    const original = /** @type {(...args: any[]) => Promise<any>} */ (/** @type {any} */ (session)[name]);
    /** @type {any} */ (session)[name] = (/** @type {any[]} */ ...args) => {
      let pending;
      try {
        open();
        pending = original(...args);
      } catch (error) {
        return Promise.reject(error);
      }
      const settled = pending
        .catch(() => {})
        .then(() => {
          inflight.delete(settled);
        });
      inflight.add(settled);
      return pending;
    };
  }
  return session;
}
