import { createHmac } from 'node:crypto';
import { mcpResourceUrl } from '@codexia/contracts';
import type { MemberAccessStore } from '../member-access.js';
import type { SetupRegistration } from '../owner-setup-store.js';

export interface BetterAuthRuntimeConfig {
  readonly databaseUrl: string;
  /** Prevent plugin initialization from writing during deployment verification. */
  readonly readOnlyDatabase?: boolean;
  /** Set only for the offline migration on protected, fresh setup installations. */
  readonly installOwnerSetupSchema?: boolean;
  readonly publicOrigin: string;
  /** Explicit Passkey RP ID for an isolated setup listener on a production-host subdomain. */
  readonly passkeyRpId?: string;
  readonly oidcIssuer?: string;
  readonly oidcClientId?: string;
  readonly oidcClientSecret?: string;
  /** Operator-approved HTTPS origins for owner-registered providers. Empty disables registration. */
  readonly oidcAllowedOrigins?: readonly string[];
  readonly authSecret: string;
  /** Protected root for the OAuth client secret storage key; defaults to authSecret. Setup-only runtimes keep a scoped signing secret but must share this root. */
  readonly clientSecretStorageRoot?: string;
  readonly oauthIntrospectionClientId: string;
  readonly oauthIntrospectionClientSecret: string;
  readonly ownerSubject?: string;
  readonly apiAudience?: string;
  readonly ownerClientIds: readonly string[];
  /** Replaces the official CIMD transport in the loopback fixtures; ignored without allowInsecureLoopbackForTests. */
  readonly fetchMetadataForTests?: typeof fetch;
  /** Additional users' business authorization in the application database; absent disables their admission. */
  readonly memberAccess?: MemberAccessStore;
  /** Which of the given application project IDs exist; used only when the owner assigns MCP projects. */
  readonly existingProjectIds?: (ids: readonly string[]) => Promise<readonly string[]>;
  /** Present only in the isolated, operator-authorized first-owner bootstrap runtime. */
  readonly passkeyBootstrap?: {
    readonly ownerId: string;
    readonly ownerEmail: string;
    readonly ownerName: string;
  };
  readonly allowInsecureLoopbackForTests?: boolean;
}

export interface BetterAuthBootstrapRegistration {
  readonly ownerOidcSubject?: string;
  readonly passkeyRecoveryOwnerId?: string;
  readonly ownerSetup?: () => SetupRegistration | undefined;
  readonly setupProvisioningOwner?: () => string | undefined;
  readonly nextClientId: () => string;
}

const CLIENT_SECRET_STORAGE_PURPOSE = 'codexia:oauth-client-secret:storage:v1';

export function assertHttpsUrl(value: string, name: string, allowInsecureLoopbackForTests = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute HTTPS URL`);
  }
  const isTestLoopback =
    allowInsecureLoopbackForTests &&
    process.env.NODE_ENV === 'test' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === 'localhost') &&
    parsed.protocol === 'http:';
  if ((!isTestLoopback && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.hash || parsed.search) {
    throw new Error(`${name} must be an absolute HTTPS URL without credentials, query, or fragment`);
  }
  return parsed;
}

export interface ResolvedRuntimeConfiguration {
  readonly publicOrigin: URL;
  readonly passkeyRpId: string;
  readonly issuer: string;
  /** Normalized upstream OIDC issuer without a trailing slash, when configured. */
  readonly oidcIssuer: string | undefined;
  /** The complete legacy OIDC tuple; present exactly when oidcIssuer is. */
  readonly oidc:
    | { readonly issuer: string; readonly configuredIssuer: string; readonly clientId: string; readonly clientSecret: string }
    | undefined;
  readonly audience: string;
  /** Resource identifier of the public MCP endpoint; MCP tokens never share the owner API audience. */
  readonly mcpResource: string;
  readonly clientSecretStorageKey: string;
}

/**
 * Validate and normalize the runtime settings. This opens no database connection and
 * keeps the established rejection order so a rejected configuration never reaches PostgreSQL.
 */
export function resolveRuntimeConfiguration(config: BetterAuthRuntimeConfig): ResolvedRuntimeConfiguration {
  let databaseUrl: URL;
  try {
    databaseUrl = new URL(config.databaseUrl);
  } catch {
    throw new Error('CODEXIA_AUTH_DATABASE_URL must be an absolute PostgreSQL URL without query or fragment');
  }
  if (!new Set(['postgres:', 'postgresql:']).has(databaseUrl.protocol) || !databaseUrl.hostname || databaseUrl.search || databaseUrl.hash) {
    throw new Error('CODEXIA_AUTH_DATABASE_URL must be an absolute PostgreSQL URL without query or fragment');
  }
  const publicOrigin = assertHttpsUrl(config.publicOrigin, 'CODEXIA_PUBLIC_ORIGIN', config.allowInsecureLoopbackForTests);
  if (publicOrigin.pathname !== '/') throw new Error('CODEXIA_PUBLIC_ORIGIN must be an origin without a path');
  const passkeyRpId = config.passkeyRpId ?? publicOrigin.hostname;
  if (publicOrigin.hostname !== passkeyRpId && !publicOrigin.hostname.endsWith(`.${passkeyRpId}`)) {
    throw new Error('Passkey RP ID must be the public auth hostname or its parent domain');
  }
  const issuer = new URL('/api/auth', publicOrigin).toString();
  const oidcValues = [config.oidcIssuer, config.oidcClientId, config.oidcClientSecret];
  if (oidcValues.some(Boolean) && oidcValues.some(value => !value)) {
    throw new Error('CODEXIA_OIDC_ISSUER, CODEXIA_OIDC_CLIENT_ID, and CODEXIA_OIDC_CLIENT_SECRET must be configured together');
  }
  const oidcIssuer = config.oidcIssuer
    ? assertHttpsUrl(config.oidcIssuer, 'CODEXIA_OIDC_ISSUER', config.allowInsecureLoopbackForTests).toString().replace(/\/$/u, '')
    : undefined;
  const audience = config.apiAudience ?? new URL('/api', publicOrigin).toString();
  assertHttpsUrl(audience, 'CODEXIA_API_AUDIENCE', config.allowInsecureLoopbackForTests);
  if (new URL(audience).pathname !== '/api') throw new Error('CODEXIA_API_AUDIENCE must identify the public API resource');
  const mcpResource = mcpResourceUrl(audience);
  if (
    !config.databaseUrl.trim() ||
    (config.oidcClientId !== undefined && !config.oidcClientId.trim()) ||
    (config.oidcClientSecret !== undefined && config.oidcClientSecret.length < 16) ||
    config.authSecret.length < 32 ||
    config.oauthIntrospectionClientId.trim() === '' ||
    config.oauthIntrospectionClientSecret.length < 16 ||
    config.ownerClientIds.length === 0 ||
    config.ownerClientIds.some(id => !id.trim())
  ) {
    throw new Error(
      'Better Auth requires PostgreSQL, complete optional OIDC credentials, a 32-character auth secret, a confidential introspection client, and owner client IDs',
    );
  }
  if (
    config.passkeyBootstrap &&
    (!config.passkeyBootstrap.ownerId.trim() ||
      !config.passkeyBootstrap.ownerEmail.trim() ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(config.passkeyBootstrap.ownerEmail) ||
      !config.passkeyBootstrap.ownerName.trim())
  ) {
    throw new Error('Passkey owner bootstrap requires a stable owner ID, valid email, and display name');
  }
  const clientSecretStorageKey = createHmac('sha256', config.clientSecretStorageRoot ?? config.authSecret)
    .update(CLIENT_SECRET_STORAGE_PURPOSE)
    .digest('hex');
  const oidc =
    config.oidcIssuer && oidcIssuer && config.oidcClientId && config.oidcClientSecret
      ? { issuer: oidcIssuer, configuredIssuer: config.oidcIssuer, clientId: config.oidcClientId, clientSecret: config.oidcClientSecret }
      : undefined;
  return { publicOrigin, passkeyRpId, issuer, oidcIssuer, oidc, audience, mcpResource, clientSecretStorageKey };
}
