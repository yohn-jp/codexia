import { authClient } from '../auth-client';
import { checkOwnerSession } from '../console/console-session';

type AuthResult<T> = { data?: T | null; error?: unknown };
type SessionPayload = { session?: { token?: string | null } | null };

function responseData<T>(value: unknown): T | null {
  if (!value || typeof value !== 'object') throw new Error('Better Auth response is unavailable');
  const result = value as AuthResult<T>;
  if (result.error) throw result.error;
  if (!('data' in result)) throw new Error('Better Auth response is unavailable');
  return result.data ?? null;
}

async function ownerSessionToken(): Promise<string | null> {
  if ((await checkOwnerSession()) !== 'owner') return null;
  const result = responseData<SessionPayload>(await authClient.getSession());
  return result?.session?.token ?? null;
}

export async function requireFreshOwnerPasskey(): Promise<void> {
  const previousToken = await ownerSessionToken();
  if (!previousToken) throw new Error('OWNER_SESSION_REQUIRED');
  const result = responseData<SessionPayload>(await authClient.signIn.passkey());
  const nextToken = await ownerSessionToken();
  if (!nextToken || nextToken === previousToken || nextToken !== result?.session?.token) {
    throw new Error('OWNER_SECURITY_REAUTH_REQUIRED');
  }
}
