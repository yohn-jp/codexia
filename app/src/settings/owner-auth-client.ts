import { authClient } from '../auth-client';
import { checkOwnerSession } from '../console/console-session';
import { confirmAuthMutation } from './owner-security-client';

/**
 * The single place that talks to Better Auth for owner passkey and session
 * management. Callers receive plain data or an error classified by the library's
 * error code, never by its message text.
 */

export interface PasskeyRecord {
  id: string;
  name?: string | null;
  createdAt?: string | Date | null;
  deviceType?: string | null;
  backedUp?: boolean;
}

export interface BetterAuthSession {
  id: string;
  token: string;
  createdAt?: string | Date | null;
  updatedAt?: string | Date | null;
  expiresAt?: string | Date | null;
  userAgent?: string | null;
}

export type AuthFailure = 'reauth-required' | 'last-passkey' | 'cancelled' | 'already-registered' | 'insecure-context' | 'unknown';

const failureByCode: Readonly<Record<string, AuthFailure>> = {
  SESSION_NOT_FRESH: 'reauth-required',
  OWNER_SECURITY_REAUTH_REQUIRED: 'reauth-required',
  OWNER_SECURITY_LAST_PASSKEY: 'last-passkey',
  // @simplewebauthn reports a dismissed or timed-out prompt (NotAllowedError) as a passthrough error.
  ERROR_CEREMONY_ABORTED: 'cancelled',
  ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY: 'cancelled',
  REGISTRATION_CANCELLED: 'cancelled',
  AUTH_CANCELLED: 'cancelled',
  ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED: 'already-registered',
  PREVIOUSLY_REGISTERED: 'already-registered',
  ERROR_INVALID_RP_ID: 'insecure-context',
  ERROR_INVALID_DOMAIN: 'insecure-context',
};

export function classifyAuthFailure(error: unknown): AuthFailure {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return (typeof code === 'string' && failureByCode[code]) || 'unknown';
}

function authData<T>(result: unknown, unavailable: string): T | null {
  if (!result || typeof result !== 'object') throw new Error(unavailable);
  if ('error' in result && result.error) throw result.error;
  if (!('data' in result)) throw new Error(unavailable);
  return (result.data as T | null | undefined) ?? null;
}

function hasId(data: unknown): data is { id: string } {
  return Boolean(data && typeof data === 'object' && 'id' in data && typeof data.id === 'string' && data.id);
}

const statusTrue = (data: unknown): boolean => Boolean(data && typeof data === 'object' && 'status' in data && data.status === true);

function requireRows<T>(rows: T[] | null, unavailable: string): T[] {
  if (!Array.isArray(rows)) throw new Error(unavailable);
  return rows;
}

export async function listPasskeys(): Promise<PasskeyRecord[]> {
  return requireRows(
    authData<PasskeyRecord[]>(await authClient.passkey.listUserPasskeys(), 'Passkey list is unavailable'),
    'Passkey list is unavailable',
  );
}

export async function addPasskey(name: string): Promise<void> {
  confirmAuthMutation(await authClient.passkey.addPasskey(name ? { name } : {}), hasId);
}

export async function renamePasskey(id: string, name: string): Promise<void> {
  confirmAuthMutation(await authClient.passkey.updatePasskey({ id, name }), data =>
    Boolean(data && typeof data === 'object' && 'passkey' in data && hasId(data.passkey) && data.passkey.id === id),
  );
}

export async function deletePasskey(id: string): Promise<void> {
  confirmAuthMutation(await authClient.passkey.deletePasskey({ id }), statusTrue);
}

export async function listSessions(): Promise<BetterAuthSession[]> {
  return requireRows(
    authData<BetterAuthSession[]>(await authClient.listSessions(), 'Session list is unavailable'),
    'Session list is unavailable',
  );
}

export async function revokeSession(token: string): Promise<void> {
  confirmAuthMutation(await authClient.revokeSession({ token }), statusTrue);
}

export async function revokeOtherSessions(): Promise<void> {
  confirmAuthMutation(await authClient.revokeOtherSessions(), statusTrue);
}

/** The current owner session token, or null when the session is not the owner's. */
export async function currentOwnerSessionToken(): Promise<string | null> {
  if ((await checkOwnerSession()) !== 'owner') return null;
  const current = authData<{ session?: { token?: string | null } | null }>(
    await authClient.getSession(),
    'Better Auth response is unavailable',
  );
  return current?.session?.token ?? null;
}

/** The signed-in account's display data, for a screen already admitted to the owner; null when there is no session. */
export async function currentAccountProfile(): Promise<{ name: string; email: string } | null> {
  const current = authData<{ user?: { name: string; email: string } | null }>(
    await authClient.getSession(),
    'Better Auth session is unavailable',
  );
  return current?.user ? { name: current.user.name, email: current.user.email } : null;
}

/** Signs in again with a passkey and returns the token of the session it created. */
export async function signInWithPasskey(): Promise<string | undefined> {
  const result = authData<{ session?: { token?: string | null } | null }>(
    await authClient.signIn.passkey(),
    'Better Auth response is unavailable',
  );
  return result?.session?.token ?? undefined;
}
