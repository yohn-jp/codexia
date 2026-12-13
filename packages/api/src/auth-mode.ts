export interface BetterAuthOidcSettings {
  oidcIssuer?: string;
  oidcClientId?: string;
  oidcClientSecret?: string;
}

/** Return the optional OIDC provider settings only when its complete tuple is configured. */
export function resolveBetterAuthOidcSettings(values: BetterAuthOidcSettings): BetterAuthOidcSettings {
  const { oidcIssuer, oidcClientId, oidcClientSecret } = values;
  if (oidcIssuer === undefined && oidcClientId === undefined && oidcClientSecret === undefined) return {};
  if (oidcIssuer === undefined || oidcClientId === undefined || oidcClientSecret === undefined) {
    throw new Error(
      'Better Auth OIDC settings require CODEXIA_OIDC_ISSUER, CODEXIA_OIDC_CLIENT_ID, and CODEXIA_OIDC_CLIENT_SECRET together',
    );
  }
  return { oidcIssuer, oidcClientId, oidcClientSecret };
}
