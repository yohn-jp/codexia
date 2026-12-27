import { oauthProvider } from '@better-auth/oauth-provider';
import { CODEXIA_OWNER_SCOPE, MCP_OAUTH_SCOPES, OFFLINE_ACCESS_SCOPE } from '@codexia/contracts';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { genericOAuth } from 'better-auth/plugins';
import { decodeJwt } from 'jose';
import type { BetterAuthBootstrapRegistration, ResolvedRuntimeConfiguration } from './configuration.js';

export const OIDC_PROVIDER_ID = 'workspace-oidc';
export const ACCESS_TOKEN_LIFETIME_SECONDS = 300;
export const SUPPORTED_OAUTH_SCOPES = [OFFLINE_ACCESS_SCOPE, CODEXIA_OWNER_SCOPE, ...MCP_OAUTH_SCOPES] as const;
export const OWNER_PUBLIC_SCOPES = [OFFLINE_ACCESS_SCOPE, CODEXIA_OWNER_SCOPE] as const;
export const MCP_CLIENT_SCOPES = [OFFLINE_ACCESS_SCOPE, ...MCP_OAUTH_SCOPES] as const;
export const CONFIDENTIAL_TOKEN_AUTH_METHODS = ['client_secret_basic', 'client_secret_post', 'private_key_jwt'] as const;

/** The frozen legacy OIDC provider; bootstrap runtimes pin the account subject to the approved identity. */
export function createLegacyOidcPlugin(
  oidc: NonNullable<ResolvedRuntimeConfiguration['oidc']>,
  approvedBootstrapOidcSubject: string | undefined,
) {
  return genericOAuth({
    config: [
      {
        providerId: OIDC_PROVIDER_ID,
        name: 'Workspace identity provider',
        clientId: oidc.clientId,
        clientSecret: oidc.clientSecret,
        discoveryUrl: `${oidc.issuer}/.well-known/openid-configuration`,
        requireIdTokenVerification: true,
        ...(approvedBootstrapOidcSubject
          ? {
              accountSubject({ tokens }) {
                // Better Auth verifies the signature, audience, expiry, and nonce before calling this resolver.
                const claims = tokens.idToken && decodeJwt(tokens.idToken);
                if (!claims || claims.iss !== oidc.configuredIssuer || claims.sub !== approvedBootstrapOidcSubject) {
                  throw new Error('OIDC identity is outside the approved bootstrap account');
                }
                return claims.sub;
              },
            }
          : {}),
        pkce: true,
        // Only the isolated bootstrap, which pins the account subject above, may create the approved owner.
        // Every serving runtime signs in an already linked owner; an unapproved IdP user never creates a user, account or session.
        disableSignUp: !approvedBootstrapOidcSubject,
        scopes: ['openid', 'email', 'profile'],
      },
    ],
  });
}

export function createOAuthProviderPlugin(options: {
  readonly audience: string;
  readonly mcpResource: string;
  readonly clientSecretStorageKey: string;
  readonly introspectionClientSecret: string;
  readonly bootstrap: BetterAuthBootstrapRegistration | undefined;
}) {
  const { audience, mcpResource, clientSecretStorageKey, bootstrap } = options;
  return oauthProvider({
    loginPage: '/oauth/login',
    consentPage: '/oauth/consent',
    accessTokenExpiresIn: ACCESS_TOKEN_LIFETIME_SECONDS,
    refreshTokenExpiresIn: 30 * 24 * 60 * 60,
    disableJwtPlugin: true,
    storeTokens: 'hashed',
    storeClientSecret: {
      encrypt: data => symmetricEncrypt({ key: clientSecretStorageKey, data }),
      decrypt: data => symmetricDecrypt({ key: clientSecretStorageKey, data }),
    },
    enforcePerClientResources: true,
    refreshTokenReuseInterval: 0,
    requireOpenId: false,
    allowPublicClientPrelogin: true,
    scopes: [...SUPPORTED_OAUTH_SCOPES],
    resources: [
      {
        identifier: audience,
        name: 'Codexia API',
        accessTokenTtl: ACCESS_TOKEN_LIFETIME_SECONDS,
        allowedScopes: [...SUPPORTED_OAUTH_SCOPES],
      },
      {
        identifier: mcpResource,
        name: 'Codexia MCP',
        accessTokenTtl: ACCESS_TOKEN_LIFETIME_SECONDS,
        allowedScopes: [...MCP_CLIENT_SCOPES],
      },
    ],
    clientRegistrationDefaultScopes: [...MCP_CLIENT_SCOPES],
    clientRegistrationDefaultResources: [mcpResource],
    clientRegistrationAllowedResources: [mcpResource],
    grantTypes: ['authorization_code', 'refresh_token'],
    advertisedMetadata: {
      scopes_supported: [...SUPPORTED_OAUTH_SCOPES],
      token_endpoint_auth_methods_supported: ['none', ...CONFIDENTIAL_TOKEN_AUTH_METHODS],
    },
    clientRegistrationRequirePKCE: true,
    ...(bootstrap
      ? {
          generateClientId: bootstrap.nextClientId,
          generateClientSecret: () => options.introspectionClientSecret,
        }
      : {}),
  });
}
