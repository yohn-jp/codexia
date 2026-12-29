import { authMethodsGet } from './generated/auth-methods/client';

const UPSTREAM_PROVIDER_ID = 'workspace-oidc';

/** The Better Auth login redirect carries an opaque, signed OAuth authorization request. */
export function hasSignedOAuthPrompt(search: string): boolean {
  try {
    const params = new URLSearchParams(search);
    const single = (name: string) => {
      const values = params.getAll(name);
      return values.length === 1 && Boolean(values[0]);
    };
    return single('sig') && single('exp') && single('client_id') && single('redirect_uri') && single('state');
  } catch {
    return false;
  }
}

/** Returns the fixed login page with its original opaque authorization query intact. */
export function oauthLoginCallbackURL(search: string): string {
  if (!search.startsWith('?') || !hasSignedOAuthPrompt(search)) {
    throw new Error('認証リクエストを確認できません。Codexiaからサインインをやり直してください。');
  }
  return `/oauth/login${search}`;
}

/** Continues only to the fixed consent route; the server verifies this opaque query before display or approval. */
export function oauthConsentContinuationURL(search: string): string {
  if (!search.startsWith('?') || !hasSignedOAuthPrompt(search)) {
    throw new Error('認証リクエストを確認できません。Codexiaからサインインをやり直してください。');
  }
  return `/oauth/consent${search}`;
}

const MANAGED_PROVIDER_KEY = 'codexia-owner-oidc';

interface UpstreamSignInClient {
  signIn: { social(input: { provider: string; callbackURL: string }): Promise<{ error?: unknown } | unknown> };
  $fetch(path: string, options: { method: 'POST'; body: { providerId: string; callbackURL: string } }): Promise<unknown>;
}

/** The owner-activated provider supersedes the legacy operator-configured one; the browser names only the fixed key. */
export function startUpstreamSignIn(client: UpstreamSignInClient, managed: boolean, callbackURL: string): Promise<unknown> {
  return managed
    ? client.$fetch('/sign-in/sso', { method: 'POST', body: { providerId: MANAGED_PROVIDER_KEY, callbackURL } })
    : client.signIn.social({ provider: UPSTREAM_PROVIDER_ID, callbackURL });
}

/** Starts upstream OIDC while preserving Better Auth's signed request across the provider callback. */
export async function continueOAuthLogin(client: UpstreamSignInClient, authorizationSearch: string, managed = false): Promise<void> {
  // A thrown transport error carries the client library's English text, so it is reported like a refusal.
  const result = await startUpstreamSignIn(client, managed, oauthLoginCallbackURL(authorizationSearch)).catch(error => ({ error }));
  if (result && typeof result === 'object' && 'error' in result && result.error) {
    throw new Error('サインインを開始できませんでした。IDプロバイダーが利用可能になってから再試行してください。');
  }
}

/** Starts the maintained Passkey authentication flow before continuing to fixed consent. */
export async function continuePasskeyLogin(
  client: {
    signIn: { passkey(): Promise<{ error?: unknown } | unknown> };
  },
  authorizationSearch: string,
): Promise<void> {
  if (!authorizationSearch.startsWith('?') || !hasSignedOAuthPrompt(authorizationSearch)) {
    throw new Error('認証リクエストを確認できません。Codexiaからサインインをやり直してください。');
  }
  const result = await client.signIn.passkey().catch(error => ({ error }));
  if (result && typeof result === 'object' && 'error' in result && result.error) {
    throw new Error('パスキーでサインインできませんでした。もう一度試すか、設定されたIDプロバイダーを利用してください。');
  }
}

export interface AuthMethodAvailability {
  readonly passkey: true;
  readonly upstreamOidc: boolean;
  readonly managedOidc: boolean;
}

/** Reads the server's public sign-in capability without relying on deployment environment assumptions. */
export async function fetchAuthMethodAvailability(fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<AuthMethodAvailability> {
  let value: unknown;
  try {
    value = await authMethodsGet({
      headers: { accept: 'application/json' },
      ...(signal ? { signal } : {}),
      fetcher,
    });
  } catch {
    throw new Error('Sign-in methods could not be loaded.');
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    (value as Record<string, unknown>).passkey !== true ||
    typeof (value as Record<string, unknown>).upstreamOidc !== 'boolean' ||
    typeof (value as Record<string, unknown>).managedOidc !== 'boolean'
  ) {
    throw new Error('Sign-in methods could not be loaded.');
  }
  return value as AuthMethodAvailability;
}

/** The invitation token travels in the fragment, so it never reaches a server log or a referrer. */
export function invitationToken(hash: string): string | undefined {
  const value = new URLSearchParams(hash.replace(/^#/u, '')).get('invitation');
  return value && /^[A-Za-z0-9_-]{43}$/u.test(value) ? value : undefined;
}

/** Starts the identity-provider sign-in that the invitation is bound to and returns the provider address. */
export async function startInvitationSignIn(token: string, fetcher: typeof fetch = fetch): Promise<string> {
  const response = await fetcher('/api/auth/codexia/invitation/start', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  }).catch(() => undefined);
  const body: unknown = response?.ok ? await response.json().catch(() => undefined) : undefined;
  const url = body && typeof body === 'object' ? (body as { url?: unknown }).url : undefined;
  if (typeof url !== 'string') throw new Error('招待を利用できません。期限切れ、使用済み、または取り消された可能性があります。');
  return url;
}
