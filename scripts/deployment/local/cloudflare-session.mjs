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
import { CfRuntimeError, parseCfJson } from './cf-runtime.mjs';

/** Official cf scopes permitted for login (mirrors cmd/codexiactl cfReadScopes / cfWriteScopes). */
export const CF_READ_SCOPES = Object.freeze([
  'access-app.read', 'access-idp.read', 'access-org.read', 'access-policy.read', 'access-service-token.read',
  'account:read', 'argotunnel.read', 'dns.read', 'workers-routes.read', 'workers-scripts.read', 'zone:read',
]);
export const CF_WRITE_SCOPES = Object.freeze([
  'access-app.write', 'access-policy.write', 'access-service-token.write', 'account_api_tokens:create',
  'argotunnel.write', 'dns.write', 'workers-routes.write', 'workers-scripts.write',
]);
const ALLOWED_SCOPES = new Set([...CF_READ_SCOPES, ...CF_WRITE_SCOPES]);
/** Scopes reported by whoami that are not part of the requested product grant. */
const IGNORED_GRANT_SCOPES = new Set(['openid', 'offline_access']);

const ACCOUNT_SCOPE = 'com.cloudflare.api.account';
const ZONE_SCOPE = 'com.cloudflare.api.account.zone';
const HEX32 = /^[0-9a-f]{32}$/;
const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const LOGIN_TIMEOUT_MS = 20 * 60 * 1000;
const HOST = 'api.cloudflare.com';

/**
 * Permission plans per role. Names are resolved strictly against the live
 * catalog. Write-permission names for infrastructure are not yet verified
 * against a real account; a missing name fails closed.
 * @type {Record<string, { account: string[], zone: string[] }>}
 */
const ROLE_PLANS = {
  infrastructure: {
    account: ['Cloudflare Tunnel Write', 'Access: Apps and Policies Write', 'Access: Service Tokens Write', 'Workers Scripts Write'],
    zone: ['DNS Write', 'Workers Routes Write'],
  },
  observation: { account: ['Workers Scripts Read'], zone: ['Workers Routes Read'] },
  publication: { account: ['Workers Editor'], zone: [] },
};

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
    const ids = policy.permission_groups.map((group) => (isObject(group) ? group.id : undefined));
    if (ids.some((id) => typeof id !== 'string')) return false;
    if (observed[resource]) return false;
    observed[resource] = /** @type {string[]} */ (ids).sort();
  }
  const expectedKeys = Object.keys(expected).sort();
  const observedKeys = Object.keys(observed).sort();
  if (expectedKeys.length !== observedKeys.length || expectedKeys.some((key, index) => key !== observedKeys[index])) return false;
  return expectedKeys.every((key) => expected[key].length === observed[key].length && expected[key].every((id, index) => id === observed[key][index]));
}

/**
 * Resolves the role plan against the official permission-group catalog.
 * @param {unknown} groups
 * @param {{ account: string[], zone: string[] }} plan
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
      const matches = groups.filter((group) => isObject(group) && group.name === name && Array.isArray(group.scopes) && group.scopes.includes(scope));
      if (matches.length === 0) throw fail('PERMISSION_UNRESOLVED', `権限グループ "${name}" がカタログに見つかりません`);
      // is_selectable is only a filter on top of exact name and scope matching.
      const selectable = matches.filter((group) => group.is_selectable !== false && typeof group.id === 'string' && HEX32.test(group.id));
      if (selectable.length !== 1) throw fail('PERMISSION_UNRESOLVED', `権限グループ "${name}" が一意に解決できません`);
      const id = /** @type {string} */ (selectable[0].id);
      if (ids.includes(id)) throw fail('PERMISSION_UNRESOLVED', `権限グループ "${name}" が重複しています`);
      ids.push(id);
      names.push(`${kind}:${name}`);
    }
    expected[resource] = [...ids].sort();
    policies.push({ effect: 'allow', permission_groups: ids.map((id) => ({ id })), resources: { [resource]: '*' } });
  }
  if (policies.length === 0) throw fail('PERMISSION_UNRESOLVED', '権限の対象が空です');
  return { policies, expected, names: names.sort() };
}

/**
 * @param {{
 *   runtime: { run: (args: string[], options?: any) => Promise<{ stdout: string }>, cleanup: () => Promise<void> },
 *   repositoryId: number,
 *   approve: (request: { id: string, title: string, details: string[], binding: unknown }) => Promise<boolean>,
 *   notice: (line: string) => void,
 *   clock?: () => Date,
 *   ttlMs?: number,
 * }} options
 */
export function createCloudflareSession({ runtime, repositoryId, approve, notice, clock = () => new Date(), ttlMs = 3600_000 }) {
  if (!runtime || typeof runtime.run !== 'function' || typeof runtime.cleanup !== 'function') {
    throw fail('CF_ARGUMENT_INVALID', 'cf の実行環境が渡されていません');
  }
  if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) throw fail('CF_ARGUMENT_INVALID', 'リポジトリIDが不正です');
  if (typeof approve !== 'function' || typeof notice !== 'function' || typeof clock !== 'function') {
    throw fail('CF_ARGUMENT_INVALID', '承認・通知・時計の各ポートが必要です');
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) throw fail('CF_ARGUMENT_INVALID', 'トークンの有効期限が許容範囲外です');

  /** @type {Map<string, CloudflareTokenHandle>} */
  const issued = new Map();
  let closed = false;
  let authenticated = false;
  let loginStarted = false;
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
  const json = async (args, options) => parseCfJson(/** @type {string} */ ((await runtime.run(args, options)).stdout));

  /**
   * @param {string[]} baseArgs
   * @param {{ accountId?: string }} [options]
   * @returns {Promise<any[]>}
   */
  const listAll = async (baseArgs, options) => {
    /** @type {any[]} */
    const items = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await json(
        [...baseArgs, '--page', String(page), '--per-page', String(PAGE_SIZE)],
        options,
      );
      if (!Array.isArray(batch) || batch.length > PAGE_SIZE) throw fail('CF_RESULT_INVALID', 'Cloudflare の一覧結果が不正です');
      items.push(...batch);
      if (batch.length < PAGE_SIZE) return items;
    }
    throw fail('CF_RESULT_INVALID', 'Cloudflare の一覧がページ上限を超えました');
  };

  /** @param {unknown} identity */
  const verifyIdentity = (identity, scopes) => {
    if (!isObject(identity) || identity.authenticated !== true || identity.tokenValid !== true ||
      typeof identity.authSource !== 'string' || !identity.authSource.startsWith('OAuth token from ')) {
      throw fail('NOT_AUTHENTICATED', 'Cloudflare cf の認証を隔離プロファイルで確認できませんでした');
    }
    const profile = isObject(identity.profile) ? identity.profile : {};
    if (profile.name !== 'default' || profile.source !== 'default' || profile.overridden !== false) {
      throw fail('NOT_AUTHENTICATED', 'Cloudflare cf のプロファイルが隔離された既定値ではありません');
    }
    if (scopes !== undefined) {
      const granted = Array.isArray(identity.scopes) ? identity.scopes.filter((s) => typeof s === 'string' && !IGNORED_GRANT_SCOPES.has(s)).sort() : [];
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
    const ok = isObject(identity) && identity.authenticated === true;
    if (ok) authenticated = true;
    return ok;
  };

  const requireAuthenticated = async () => {
    if (authenticated) return;
    if (!(await isAuthenticated())) throw fail('NOT_AUTHENTICATED', 'Cloudflare にまだ認証されていません');
  };

  /**
   * Removes a token by id. Errors are swallowed here and judged by observation.
   * @param {string} id
   * @param {string} accountId
   */
  const deleteToken = async (id, accountId) => {
    try {
      await runtime.run(['accounts', 'tokens', 'delete', id, '--force'], { accountId });
    } catch {
      // Confirmed or refuted by observation in confirmRevocation.
    }
  };

  /**
   * @param {string} id
   * @param {string} accountId
   * @param {string} [token]
   */
  const confirmRevocation = async (id, accountId, token) => {
    if (token !== undefined) {
      try {
        const verified = await json(['accounts', 'tokens', 'verify'], { token, accountId });
        if (!(isObject(verified) && verified.status === 'active' && verified.id === id)) return true;
        return false;
      } catch (error) {
        if (error instanceof CfRuntimeError && error.code === 'CF_REJECTED') return true;
      }
    }
    try {
      const inventory = await listAll(['accounts', 'tokens', 'list', '--include-expired'], { accountId });
      return !inventory.some((entry) => isObject(entry) && entry.id === id);
    } catch {
      return false;
    }
  };

  /**
   * @param {CloudflareTokenHandle} handle
   * @returns {Promise<'REVOKED' | 'UNKNOWN'>}
   */
  const revoke = async (handle) => {
    await deleteToken(handle.id, handle.accountId);
    const gone = await confirmRevocation(handle.id, handle.accountId, handle.token);
    if (gone) {
      issued.delete(handle.id);
      notice(`一時トークンを失効しました: ${handle.name}`);
      return 'REVOKED';
    }
    notice(`一時トークンの失効を確認できませんでした（期限 ${handle.expiresOn.toISOString()} まで有効な可能性）: ${handle.name}`);
    return 'UNKNOWN';
  };

  const session = {
    /**
     * Starts the official Device Flow unless a verified login already exists.
     * @param {{ scopes: string[], host?: string }} request
     * @returns {Promise<{ status: 'ALREADY_AUTHENTICATED' | 'LOGGED_IN' }>}
     */
    async login({ scopes, host = HOST }) {
      open();
      if (!Array.isArray(scopes) || scopes.length === 0 || new Set(scopes).size !== scopes.length ||
        scopes.some((scope) => typeof scope !== 'string' || !ALLOWED_SCOPES.has(scope))) {
        throw fail('SCOPE_NOT_ALLOWED', '要求された cf scope が許可リストと一致しません');
      }
      const sorted = [...scopes].sort();
      if (await isAuthenticated()) {
        verifyIdentity(await whoami(), sorted);
        notice('既存の Cloudflare 認証を再利用します（再ログインなし）');
        return { status: 'ALREADY_AUTHENTICATED' };
      }
      const approved = await approve({
        id: 'cf-login',
        title: 'Cloudflare cf の Device Flow で運用者を認証',
        details: [
          `要求 scope: ${sorted.join(' ')}`,
          '保存先: tmpfs 上の隔離 HOME（OAuth 資格を一時的に平文保存。承認範囲 tmpfs-only。終了時に logout と削除）',
          'ユーザーコードは端末へ直接表示され、ログには残りません',
        ],
        binding: { scopes: sorted, host },
      });
      if (approved !== true) throw fail('NOT_APPROVED', 'Cloudflare 認証は承認されませんでした');
      notice('端末に表示される認証コードを、公式 Cloudflare 検証ページで入力してください');
      // A cancelled login can still create a profile, so cleanup must always run.
      loginStarted = true;
      try {
        await runtime.run(
          ['auth', 'login', '--device', '--no-browser', '--no-use-keyring', '--scopes', ...sorted],
          { stdio: 'inherit', timeoutMs: LOGIN_TIMEOUT_MS },
        );
      } catch {
        throw fail('LOGIN_FAILED', 'Cloudflare 認証が完了しませんでした（期限切れ・中断・拒否）');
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
      const accounts = await listAll(['accounts', 'list']);
      return accounts.map((account) => {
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
      const zones = await listAll(['zones', 'list', '--account-id', accountId]);
      return zones.map((zone) => {
        if (!isObject(zone) || typeof zone.id !== 'string' || !HEX32.test(zone.id) || typeof zone.name !== 'string') {
          throw fail('CF_RESULT_INVALID', 'Cloudflare のゾーン一覧が不正です');
        }
        const account = isObject(zone.account) ? zone.account.id : undefined;
        return { id: zone.id, name: zone.name.toLowerCase(), accountId: typeof account === 'string' ? account : undefined };
      });
    },

    /**
     * Confirms that the zone belongs to the account and every hostname is in the zone.
     * @param {{ accountId: string, zoneId: string, hostnames: string[] }} request
     */
    async verifyTarget({ accountId, zoneId, hostnames }) {
      open();
      if (!Array.isArray(hostnames) || hostnames.length === 0 || hostnames.some((h) => typeof h !== 'string')) {
        throw fail('CF_ARGUMENT_INVALID', 'ホスト名の指定が不正です');
      }
      if (typeof zoneId !== 'string' || !HEX32.test(zoneId)) throw fail('CF_ARGUMENT_INVALID', 'ゾーンIDが不正です');
      const zones = await session.listZones(accountId);
      const zone = zones.find((entry) => entry.id === zoneId);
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
      const plan = Object.prototype.hasOwnProperty.call(ROLE_PLANS, role) ? ROLE_PLANS[role] : undefined;
      if (!plan) throw fail('ROLE_UNKNOWN', '未知のトークン役割です');
      await requireAuthenticated();
      if (!target || target.accountId !== accountId || target.zoneId !== zoneId) {
        throw fail('TARGET_MISMATCH', '発行前に対象（アカウント・ゾーン）を verifyTarget で確認してください');
      }
      const groups = await json(['accounts', 'tokens', 'permission-groups', 'list'], { accountId });
      const { policies, expected, names } = resolvePermissions(groups, plan, accountId, zoneId);

      const name = `codexia-${repositoryId}-${zoneId.slice(0, 8)}-${role}`;
      const now = clock();
      const inventory = await listAll(['accounts', 'tokens', 'list', '--include-expired'], { accountId });
      const live = inventory.some((entry) => isObject(entry) && entry.name === name && (
        entry.status !== 'expired' && (typeof entry.expires_on !== 'string' || Date.parse(entry.expires_on) > now.getTime())
      ));
      if (live) throw fail('TOKEN_EXISTS', `同名の未失効トークンが既にあります（${name}）。無断で失効せず停止します`);

      const expiresOn = new Date(Math.floor((now.getTime() + ttlMs) / 1000) * 1000);
      const expiresIso = expiresOn.toISOString();
      const approved = await approve({
        id: `cf-token:${role}`,
        title: 'Cloudflare 一時 Account API Token を発行',
        details: [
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
          { accountId },
        );
      } catch {
        throw fail('ISSUE_FAILED', `Cloudflare が ${name} の発行を確認できませんでした。残存トークンを確認してください`);
      }
      const createdId = isObject(created) && typeof created.id === 'string' && HEX32.test(created.id) ? created.id : null;
      const value = isObject(created) && typeof created.value === 'string' ? created.value : '';
      const receiptOk = createdId !== null && value.length > 0 && /^\S+$/.test(value) && created.name === name &&
        created.status === 'active' && typeof created.expires_on === 'string' && Date.parse(created.expires_on) === expiresOn.getTime() &&
        policiesMatch(created.policies, expected);
      if (!receiptOk) {
        if (createdId) await deleteToken(createdId, accountId);
        throw fail('TOKEN_UNVERIFIED', `${name} の発行結果を検証できず、トークンを失効させました`);
      }
      const id = /** @type {string} */ (createdId);
      const stopUnverified = async (/** @type {string} */ reason) => {
        await deleteToken(id, accountId);
        throw fail('TOKEN_UNVERIFIED', `${name} の${reason}を検証できず、トークンを失効させました`);
      };

      try {
        const verified = await json(['accounts', 'tokens', 'verify'], { token: value, accountId });
        if (!isObject(verified) || verified.id !== id || verified.status !== 'active' ||
          typeof verified.expires_on !== 'string' || Date.parse(verified.expires_on) !== expiresOn.getTime()) {
          await stopUnverified('有効性');
        }
      } catch (error) {
        if (error instanceof CfRuntimeError && error.code === 'TOKEN_UNVERIFIED') throw error;
        await stopUnverified('有効性');
      }
      try {
        const metadata = await json(['accounts', 'tokens', 'get', id], { accountId });
        if (!isObject(metadata) || metadata.id !== id || metadata.name !== name || metadata.status !== 'active' ||
          typeof metadata.expires_on !== 'string' || Date.parse(metadata.expires_on) !== expiresOn.getTime() ||
          !policiesMatch(metadata.policies, expected)) {
          await stopUnverified('権限・期限');
        }
      } catch (error) {
        if (error instanceof CfRuntimeError && error.code === 'TOKEN_UNVERIFIED') throw error;
        await stopUnverified('権限・期限');
      }

      const handle = new CloudflareTokenHandle({ id, name, role, accountId, zoneId, expiresOn }, value);
      issued.set(id, handle);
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
      } catch (error) {
        if (error instanceof CfRuntimeError && error.code === 'CF_REJECTED') return 'revoked';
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
        .filter((entry) => isObject(entry) && typeof entry.name === 'string' && entry.name.startsWith(prefix) &&
          entry.status !== 'expired' && (typeof entry.expires_on !== 'string' || Date.parse(entry.expires_on) > now))
        .map((entry) => ({ id: String(entry.id), name: String(entry.name), expiresOn: typeof entry.expires_on === 'string' ? entry.expires_on : undefined }));
    },

    /**
     * Revokes every token issued by this session, logs out the isolated profile and removes the runtime.
     * Idempotent.
     * @returns {Promise<{ revoked: string[], unknown: string[] }>}
     */
    async close() {
      if (closed) return { revoked: [], unknown: [] };
      closed = true;
      /** @type {string[]} */
      const revoked = [];
      /** @type {string[]} */
      const unknown = [];
      for (const handle of [...issued.values()]) {
        if ((await revoke(handle)) === 'REVOKED') revoked.push(handle.id);
        else unknown.push(handle.id);
      }
      if (loginStarted) {
        try {
          await runtime.run(['auth', 'logout'], { timeoutMs: 15_000 });
        } catch {
          notice('Cloudflare のログアウトを確認できませんでした。隔離プロファイルは削除します');
        }
      }
      await runtime.cleanup();
      authenticated = false;
      target = null;
      return { revoked, unknown };
    },
  };
  return session;
}
