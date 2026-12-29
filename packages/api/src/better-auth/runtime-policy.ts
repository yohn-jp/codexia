import type { BetterAuthBootstrapRegistration, BetterAuthRuntimeConfig } from './configuration.js';

/**
 * The approved runtime shapes. Callers (all create the runtime through createBetterAuthRuntime):
 * - normal-owner: server, Passkey owner recovery grant CLI, offline migration with an established owner.
 * - setup-only: owner-setup listener (bootstrap.ownerSetup).
 * - first-owner-enrollment: operator-granted first-owner Passkey (config.passkeyBootstrap) in bootstrap-auth or its grant CLI.
 * - owner-recovery: isolated recovery listener (bootstrap.passkeyRecoveryOwnerId).
 * - client-registration: a registration without any grant, authorised by the configured owner's session.
 * - limited-owner: read-only deployment verification and offline migration without an established owner;
 *   Passkey management is bound to the configured owner's fresh session without the owner-security plugin.
 */
export type AuthRuntimeMode =
  | { readonly kind: 'normal-owner'; readonly ownerId: string }
  | { readonly kind: 'setup-only' }
  | { readonly kind: 'first-owner-enrollment'; readonly owner: NonNullable<BetterAuthRuntimeConfig['passkeyBootstrap']> }
  | { readonly kind: 'owner-recovery'; readonly ownerId: string }
  | { readonly kind: 'client-registration' }
  | { readonly kind: 'limited-owner' };

/** Classify the runtime once. Callers already reject the combinations refused here; they are never merged by precedence. */
export function resolveAuthRuntimeMode(config: BetterAuthRuntimeConfig, bootstrap?: BetterAuthBootstrapRegistration): AuthRuntimeMode {
  const modes = [
    bootstrap?.ownerSetup ? 'setup-only' : undefined,
    config.passkeyBootstrap ? 'first-owner-enrollment' : undefined,
    bootstrap?.passkeyRecoveryOwnerId ? 'owner-recovery' : undefined,
  ].filter(Boolean);
  if (modes.length > 1) throw new Error('Better Auth runtime modes are mutually exclusive');
  if (bootstrap?.ownerSetup) return { kind: 'setup-only' };
  if (config.passkeyBootstrap) return { kind: 'first-owner-enrollment', owner: config.passkeyBootstrap };
  if (bootstrap?.passkeyRecoveryOwnerId) return { kind: 'owner-recovery', ownerId: bootstrap.passkeyRecoveryOwnerId };
  if (bootstrap) return { kind: 'client-registration' };
  if (!config.readOnlyDatabase && config.ownerSubject) return { kind: 'normal-owner', ownerId: config.ownerSubject };
  return { kind: 'limited-owner' };
}

/** A registration with no setup/enrollment/recovery grant requires the configured owner's session. */
export function requiresRegistrationSession(mode: AuthRuntimeMode): boolean {
  return mode.kind === 'normal-owner' || mode.kind === 'client-registration' || mode.kind === 'limited-owner';
}
