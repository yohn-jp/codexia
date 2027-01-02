import { currentOwnerSessionToken, signInWithPasskey } from './owner-auth-client';

export async function requireFreshOwnerPasskey(): Promise<void> {
  const previousToken = await currentOwnerSessionToken();
  if (!previousToken) throw new Error('OWNER_SESSION_REQUIRED');
  const signedInToken = await signInWithPasskey();
  const nextToken = await currentOwnerSessionToken();
  if (!nextToken || nextToken === previousToken || nextToken !== signedInToken) {
    throw new Error('OWNER_SECURITY_REAUTH_REQUIRED');
  }
}
