import * as oauth from 'oauth4webapi';
import type { GoogleDriveCredential } from './credential-vault.js';
import { GoogleDriveError } from './errors.js';

const authorizationServer: oauth.AuthorizationServer = {
  issuer: 'https://accounts.google.com',
  token_endpoint: 'https://oauth2.googleapis.com/token',
};
const expiryMarginMs = 60_000;

export interface GoogleDriveTokenSourceOptions {
  load: () => Promise<GoogleDriveCredential>;
  /** Persists a refreshed grant before it is used. */
  save: (credential: GoogleDriveCredential) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** Access tokens of one connection. Concurrent callers share a single refresh. */
export class GoogleDriveTokenSource {
  private refreshing: Promise<string> | undefined;

  constructor(private readonly options: GoogleDriveTokenSourceOptions) {}

  readonly accessToken = async (forceRefresh = false): Promise<string> => {
    if (this.refreshing) return this.refreshing;
    const credential = await this.options.load();
    const now = this.options.now?.() ?? Date.now();
    if (!forceRefresh && Date.parse(credential.expiry) - expiryMarginMs > now) return credential.accessToken;
    this.refreshing ??= this.refresh(credential).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  };

  private async refresh(credential: GoogleDriveCredential): Promise<string> {
    const client: oauth.Client = { client_id: credential.clientId };
    let token: oauth.TokenEndpointResponse;
    try {
      const response = await oauth.refreshTokenGrantRequest(
        authorizationServer,
        client,
        oauth.ClientSecretPost(credential.clientSecret),
        credential.refreshToken,
        { [oauth.customFetch]: this.options.fetchImpl ?? fetch, signal: AbortSignal.timeout(30_000) },
      );
      token = await oauth.processRefreshTokenResponse(authorizationServer, client, response);
    } catch (error) {
      const revoked = error instanceof oauth.ResponseBodyError && error.error === 'invalid_grant';
      throw new GoogleDriveError(revoked ? 'unauthorized' : 'unavailable', 'Google Drive authorization could not be refreshed');
    }
    if (typeof token.expires_in !== 'number' || token.expires_in <= 0) {
      throw new GoogleDriveError('unavailable', 'Google Drive token response is invalid');
    }
    const now = this.options.now?.() ?? Date.now();
    await this.options.save({
      ...credential,
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? credential.refreshToken,
      expiry: new Date(now + token.expires_in * 1_000).toISOString(),
    });
    return token.access_token;
  }
}
