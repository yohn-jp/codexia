import { getCurrentAdapter } from '@better-auth/core/context';
import { passkey } from '@better-auth/passkey';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import type { Pool } from 'pg';
import { isOwnerSessionFresh } from '../owner-security.js';
import { consumeOwnerSetupGrant, ownerSetupTableExists } from '../owner-setup-store.js';
import type { BetterAuthBootstrapRegistration, BetterAuthRuntimeConfig } from './configuration.js';
import {
  consumeGrant,
  PASSKEY_BOOTSTRAP_CONTEXT,
  PASSKEY_BOOTSTRAP_VERIFICATION_ID,
  PASSKEY_ENROLLMENT_HEADER,
  PASSKEY_OWNER_RECOVERY_CONTEXT,
  PASSKEY_RECOVERY_HEADER,
  passkeyOwnerRecoveryVerificationId,
  peekGrant,
} from './grants.js';
import { completePasskeyOwnerRecovery } from './owner-recovery.js';
import { type AuthRuntimeMode, requiresRegistrationSession } from './runtime-policy.js';

/**
 * Passkey management outside the normal owner runtime. The normal runtime enforces the same
 * contract through the owner-security plugin, so nothing is checked here for it.
 */
export function createPasskeyManagementGuard(mode: AuthRuntimeMode, ownerSubject: string | undefined) {
  return createAuthMiddleware(async ctx => {
    if (mode.kind === 'normal-owner') return;
    const path = ctx.path;
    if (path !== '/passkey/update-passkey' && path !== '/passkey/delete-passkey') return;
    if (mode.kind === 'first-owner-enrollment')
      return new Response('Passkey management is unavailable during first-owner enrollment', { status: 403 });
    const session = await getSessionFromCtx(ctx);
    if (!session || !ownerSubject || session.user.id !== ownerSubject) {
      return new Response('Passkey management is restricted to the configured owner', { status: 403 });
    }
    if (!isOwnerSessionFresh(session.session.createdAt)) {
      return new Response('Recent reauthentication is required for Passkey management', { status: 403 });
    }
    if (path === '/passkey/delete-passkey') {
      const passkeys = await ctx.context.adapter.findMany({ model: 'passkey', where: [{ field: 'userId', value: session.user.id }] });
      if (passkeys.length <= 1) {
        return new Response('The last Passkey cannot be removed', { status: 403 });
      }
    }
  });
}

export function createPasskeyPlugin(options: {
  readonly mode: AuthRuntimeMode;
  readonly config: BetterAuthRuntimeConfig;
  readonly bootstrap: BetterAuthBootstrapRegistration | undefined;
  readonly pool: Pool;
  readonly rpId: string;
  readonly origin: string;
}) {
  const { mode, config, bootstrap, pool } = options;
  const normalOwnerId = mode.kind === 'normal-owner' ? mode.ownerId : undefined;
  return passkey({
    rpID: options.rpId,
    rpName: 'Codexia',
    origin: options.origin,
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    ...(normalOwnerId
      ? {
          authentication: {
            async afterVerification({ ctx, clientData }) {
              // The maintained ceremony verifies the assertion before this policy binds it to the established owner.
              const credential = await ctx.context.adapter.findOne({
                model: 'passkey',
                where: [
                  { field: 'credentialID', value: clientData.id },
                  { field: 'userId', value: normalOwnerId },
                ],
              });
              if (!credential) throw new APIError('UNAUTHORIZED', { code: 'OWNER_SECURITY_OWNER_REQUIRED' });
            },
          },
        }
      : {}),
    registration: {
      requireSession: requiresRegistrationSession(mode),
      ...(mode.kind === 'setup-only'
        ? {
            async resolveUser({ context }) {
              const registration = bootstrap?.ownerSetup?.();
              if (!registration || context !== registration.ceremonyContext) {
                throw new Error('An authorized setup transaction is required');
              }
              return { id: registration.ownerId, name: registration.name, displayName: registration.name };
            },
          }
        : mode.kind === 'first-owner-enrollment'
          ? {
              async resolveUser({ ctx, context }) {
                const suppliedToken = ctx.request?.headers.get(PASSKEY_ENROLLMENT_HEADER) ?? '';
                if (context !== PASSKEY_BOOTSTRAP_CONTEXT || !suppliedToken) {
                  throw new Error('An operator-granted owner enrollment is required');
                }
                if (!(await peekGrant(ctx.context.internalAdapter, PASSKEY_BOOTSTRAP_VERIFICATION_ID, suppliedToken))) {
                  throw new Error('The owner enrollment grant is unavailable or expired');
                }
                const owner = mode.owner;
                return { id: owner.ownerId, name: owner.ownerName, displayName: owner.ownerName };
              },
            }
          : mode.kind === 'owner-recovery'
            ? {
                async resolveUser({ ctx, context }) {
                  const ownerId = mode.ownerId;
                  const token = ctx.request?.headers.get(PASSKEY_RECOVERY_HEADER) ?? '';
                  if (context !== PASSKEY_OWNER_RECOVERY_CONTEXT || !token || ownerId !== config.ownerSubject) {
                    throw new Error('An operator-granted owner recovery is required');
                  }
                  if (!(await peekGrant(ctx.context.internalAdapter, passkeyOwnerRecoveryVerificationId(ownerId), token))) {
                    throw new Error('The owner recovery grant is unavailable or expired');
                  }
                  const owner = await ctx.context.internalAdapter.findUserById(ownerId);
                  if (!owner) throw new Error('The configured owner is unavailable');
                  return { id: owner.id, name: owner.name, displayName: owner.name };
                },
              }
            : {}),
      async afterVerification({ ctx, user, context }) {
        if (mode.kind === 'setup-only') {
          const registration = bootstrap?.ownerSetup?.();
          if (
            !registration ||
            context !== registration.ceremonyContext ||
            user.id !== registration.ownerId ||
            ctx.body.createSession !== true
          ) {
            throw new Error('The verified ceremony does not match the authorized setup transaction');
          }
          // This adapter is the maintained Passkey plugin's PostgreSQL transaction.
          // A failed owner, credential, or session insertion rolls grant consumption back.
          await consumeOwnerSetupGrant(await getCurrentAdapter(ctx.context.adapter), registration);
          const owner = await ctx.context.internalAdapter.createUser(
            {
              id: registration.ownerId,
              name: registration.name,
              email: registration.email,
              emailVerified: false,
            },
            { method: 'passkey' },
          );
          if (owner.id !== registration.ownerId) throw new Error('The owner identity changed during registration');
          return;
        }
        if (mode.kind === 'first-owner-enrollment') {
          const bootstrapOwner = mode.owner;
          if (context !== PASSKEY_BOOTSTRAP_CONTEXT) throw new Error('Owner enrollment context is invalid');
          // The plugin accepts createSession=false, which skips its PostgreSQL transaction.
          // Refuse that request before claiming the one-time grant or creating the owner.
          if (ctx.body.createSession !== true || user.id !== bootstrapOwner.ownerId) {
            throw new Error('Owner enrollment requires an atomic session-creating registration');
          }
          const suppliedToken = ctx.request?.headers.get(PASSKEY_ENROLLMENT_HEADER) ?? '';
          if (!(await consumeGrant(ctx.context.internalAdapter, PASSKEY_BOOTSTRAP_VERIFICATION_ID, suppliedToken))) {
            throw new Error('The owner enrollment grant was already used or expired');
          }
          if (await ownerSetupTableExists(pool)) {
            throw new Error('A first-owner setup deployment is already recorded');
          }
          const existingOwner = await ctx.context.internalAdapter.findUserById(user.id);
          const anyUser = await ctx.context.adapter.findMany({ model: 'user', limit: 1 });
          if (existingOwner || anyUser.length > 0)
            throw new Error('Owner enrollment is only available for an empty authentication database');
          const createdOwner = await ctx.context.internalAdapter.createUser(
            {
              id: user.id,
              name: bootstrapOwner.ownerName,
              email: bootstrapOwner.ownerEmail,
              emailVerified: false,
            },
            { method: 'passkey' },
          );
          if (createdOwner.id !== bootstrapOwner.ownerId) {
            throw new Error('The owner ID could not be preserved during Passkey enrollment');
          }
          return;
        }
        if (mode.kind === 'owner-recovery') {
          const ownerId = mode.ownerId;
          if (
            context !== PASSKEY_OWNER_RECOVERY_CONTEXT ||
            ctx.body.createSession !== true ||
            ownerId !== config.ownerSubject ||
            user.id !== ownerId
          ) {
            throw new Error('Owner recovery requires the configured owner and an atomic session-creating registration');
          }
          const token = ctx.request?.headers.get(PASSKEY_RECOVERY_HEADER) ?? '';
          if (!(await consumeGrant(ctx.context.internalAdapter, passkeyOwnerRecoveryVerificationId(ownerId), token))) {
            throw new Error('The owner recovery grant was already used or expired');
          }
          await completePasskeyOwnerRecovery(ctx.context, ownerId);
          return { userId: ownerId };
        }
        const session = ctx.context.session;
        if (
          !session ||
          !config.ownerSubject ||
          user.id !== config.ownerSubject ||
          session.user.id !== config.ownerSubject ||
          !isOwnerSessionFresh(session.session.createdAt)
        ) {
          throw new Error('Passkey registration requires the configured owner and a fresh session');
        }
      },
    },
  });
}
