import { oauthProvider } from '@better-auth/oauth-provider';
import { CODEXIA_OWNER_SCOPE, MCP_CLIENT_SCOPES, MCP_OAUTH_SCOPES, OFFLINE_ACCESS_SCOPE } from '@codexia/contracts';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import type { BetterAuthBootstrapRegistration } from './configuration.js';

export const ACCESS_TOKEN_LIFETIME_SECONDS = 300;
export const SUPPORTED_OAUTH_SCOPES = [OFFLINE_ACCESS_SCOPE, CODEXIA_OWNER_SCOPE, ...MCP_OAUTH_SCOPES] as const;
export const OWNER_PUBLIC_SCOPES = [OFFLINE_ACCESS_SCOPE, CODEXIA_OWNER_SCOPE] as const;
export const CONFIDENTIAL_TOKEN_AUTH_METHODS = ['client_secret_basic', 'client_secret_post', 'private_key_jwt'] as const;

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
