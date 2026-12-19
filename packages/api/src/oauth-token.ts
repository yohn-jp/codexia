import { oauthTokenId } from './auth-credentials.js';

export interface OAuthAccessTokenClaims {
  readonly issuer: string;
  readonly subject: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly expiresAt: number;
  readonly tokenId: string;
  readonly sessionId?: string;
}

export interface OAuthAccessTokenVerifierOptions {
  readonly issuer: string;
  readonly audience: string;
  /** Calls the authoritative access-token-only introspection endpoint without caching. */
  readonly introspectAccessToken: (token: string) => Promise<unknown>;
}

export class OAuthAuthenticationError extends Error {
  constructor(
    readonly status: 401 | 403 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'OAuthAuthenticationError';
  }
}

function assertHttpsEndpoint(value: string, label: string, allowInsecureLoopbackForTests: boolean): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be an absolute HTTPS URL`);
  }
  const testLoopback =
    allowInsecureLoopbackForTests &&
    process.env.NODE_ENV === 'test' &&
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!testLoopback && url.protocol !== 'https:') || url.username || url.password || url.hash || url.search) {
    throw new Error(`${label} must be an absolute HTTPS URL without credentials, query, or fragment`);
  }
  return url;
}

const SPACE_DELIMITED_SCOPES = /^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/u;

export function createOAuthAccessTokenVerifier(options: OAuthAccessTokenVerifierOptions, allowInsecureLoopbackForTests = false) {
  assertHttpsEndpoint(options.issuer, 'OAuth issuer', allowInsecureLoopbackForTests);
  assertHttpsEndpoint(options.audience, 'OAuth audience', allowInsecureLoopbackForTests);
  if (typeof options.introspectAccessToken !== 'function') throw new TypeError('OAuth access-token introspection is required');

  return async (token: string): Promise<OAuthAccessTokenClaims> => {
    if (!/^[A-Za-z0-9._~+/-]+=*$/u.test(token)) {
      throw new OAuthAuthenticationError(401, 'OAUTH_TOKEN_INVALID', 'OAuth access token is invalid');
    }
    let result: unknown;
    try {
      result = await options.introspectAccessToken(token);
    } catch {
      throw new OAuthAuthenticationError(503, 'OAUTH_TOKEN_STATUS_UNAVAILABLE', 'OAuth access-token status is unavailable');
    }
    if (result === null || typeof result !== 'object') {
      throw new OAuthAuthenticationError(503, 'OAUTH_TOKEN_STATUS_UNAVAILABLE', 'OAuth access-token status is unavailable');
    }
    const payload = result as Record<string, unknown>;
    if (payload.active === false) {
      throw new OAuthAuthenticationError(401, 'OAUTH_TOKEN_INACTIVE', 'OAuth access token is inactive');
    }
    if (
      payload.active !== true ||
      payload.iss !== options.issuer ||
      payload.aud !== options.audience ||
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp) ||
      payload.exp <= Math.floor(Date.now() / 1000) ||
      typeof payload.sub !== 'string' ||
      !payload.sub.trim() ||
      typeof payload.client_id !== 'string' ||
      !payload.client_id.trim() ||
      (payload.sid !== undefined && (typeof payload.sid !== 'string' || !payload.sid.trim())) ||
      (payload.azp !== undefined && payload.azp !== payload.client_id) ||
      payload.cnf !== undefined ||
      typeof payload.token_type !== 'string' ||
      payload.token_type.toLowerCase() !== 'bearer' ||
      typeof payload.scope !== 'string' ||
      !SPACE_DELIMITED_SCOPES.test(payload.scope)
    ) {
      throw new OAuthAuthenticationError(401, 'OAUTH_TOKEN_INVALID', 'OAuth access token is invalid or unverifiable');
    }
    return {
      issuer: options.issuer,
      subject: payload.sub,
      clientId: payload.client_id,
      scopes: [...new Set(payload.scope.split(' '))],
      expiresAt: payload.exp * 1000,
      tokenId: oauthTokenId(token),
      ...(typeof payload.sid === 'string' ? { sessionId: payload.sid } : {}),
    };
  };
}
