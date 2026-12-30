import { createHash, randomUUID } from 'node:crypto';
import * as oauth from 'oauth4webapi';

export const googleDriveFileScope = 'https://www.googleapis.com/auth/drive.file';

const authorizationServer: oauth.AuthorizationServer = {
  issuer: 'https://accounts.google.com',
  device_authorization_endpoint: 'https://oauth2.googleapis.com/device/code',
  token_endpoint: 'https://oauth2.googleapis.com/token',
};

export interface GoogleDeviceCredential {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
  expiry: string;
  folderId: string;
  folderName: string;
}

export type GoogleDevicePoll =
  | { state: 'pending'; retryAfterSeconds: number }
  | { state: 'authorized' }
  | { state: 'denied' }
  | { state: 'failed' }
  | { state: 'expired' };

interface DeviceSession {
  id: string;
  ownerBinding: string;
  revision: number;
  deviceCode: string;
  userCode: string;
  verificationUrl: 'https://www.google.com/device';
  folderName: string;
  existingFolderId?: string;
  expiresAt: number;
  intervalSeconds: number;
  pollNotBefore: number;
  status: 'pending' | 'authorized' | 'denied' | 'failed' | 'expired';
  credential?: GoogleDeviceCredential;
}

export function ownerDeviceBinding(cookieHeader: string | undefined) {
  const session = cookieHeader?.split(';').map(part => part.trim()).find(part => part.startsWith('__Host-codexia.session_token='));
  if (!session || session.length > 4096) throw new Error('Owner session is unavailable');
  return createHash('sha256').update(session).digest('base64url');
}

function normalizedGoogleDeviceResponse(response: Response) {
  if (!response.ok) return response;
  return response
    .clone()
    .json()
    .then(body => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return new Response('{}', { status: 502 });
      const result = body as Record<string, unknown>;
      const verificationUri = result.verification_uri ?? result.verification_url;
      if (verificationUri !== 'https://www.google.com/device') return new Response('{}', { status: 502 });
      return new Response(
        JSON.stringify({ ...result, verification_uri: verificationUri }),
        { status: response.status, headers: { 'Content-Type': 'application/json' } },
      );
    })
    .catch(() => new Response('{}', { status: 502 }));
}

function validToken(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && value.length <= 16_384 && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

export class GoogleDriveDeviceFlow {
  private readonly sessions = new Map<string, DeviceSession>();
  private readonly client: oauth.Client;
  private readonly clientAuthentication: oauth.ClientAuth;

  constructor(
    clientId: string,
    clientSecret: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    if (!/^[\x21-\x7e]{8,512}$/u.test(clientId) || !/^[\x21-\x7e]{8,512}$/u.test(clientSecret)) {
      throw new TypeError('Google OAuth client credentials are invalid');
    }
    this.client = { client_id: clientId };
    this.clientAuthentication = oauth.ClientSecretPost(clientSecret);
    this.clientId = clientId;
    this.clientSecret = clientSecret;
  }

  private readonly clientId: string;
  private readonly clientSecret: string;

  async start(ownerBinding: string, revision: number, folder: { folderName: string; folderId?: string }) {
    if (!ownerBinding || !Number.isSafeInteger(revision) || revision < 0) throw new TypeError('Google Drive flow binding is invalid');
    if (!/^codexia-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(folder.folderName)) {
      throw new TypeError('Google Drive folder name is invalid');
    }
    if (folder.folderId !== undefined && !/^[A-Za-z0-9_-]{10,256}$/u.test(folder.folderId)) {
      throw new TypeError('Google Drive folder ID is invalid');
    }
    this.prune();
    for (const [id, session] of this.sessions) {
      if (session.ownerBinding === ownerBinding && session.revision === revision) this.sessions.delete(id);
    }
    if (this.sessions.size >= 128) throw new Error('Too many Google Drive authorization attempts are active');
    const response = await oauth.deviceAuthorizationRequest(
      authorizationServer,
      this.client,
      oauth.None(),
      { scope: googleDriveFileScope },
      { [oauth.customFetch]: this.fetchImpl },
    );
    const deviceResponse = await oauth.processDeviceAuthorizationResponse(
      authorizationServer,
      this.client,
      await normalizedGoogleDeviceResponse(response),
    );
    if (!/^[A-Za-z0-9-]{4,32}$/u.test(deviceResponse.user_code) || deviceResponse.expires_in < 30 || deviceResponse.expires_in > 3600) {
      throw new Error('Google Drive device authorization response is invalid');
    }
    const intervalSeconds = Math.max(5, Math.min(60, deviceResponse.interval ?? 5));
    const session: DeviceSession = {
      id: randomUUID(),
      ownerBinding,
      revision,
      deviceCode: deviceResponse.device_code,
      userCode: deviceResponse.user_code,
      verificationUrl: 'https://www.google.com/device',
      folderName: folder.folderName,
      ...(folder.folderId ? { existingFolderId: folder.folderId } : {}),
      expiresAt: this.now() + deviceResponse.expires_in * 1000,
      intervalSeconds,
      pollNotBefore: this.now() + intervalSeconds * 1000,
      status: 'pending',
    };
    this.sessions.set(session.id, session);
    return {
      flowId: session.id,
      verificationUrl: session.verificationUrl,
      userCode: session.userCode,
      expiresAt: new Date(session.expiresAt).toISOString(),
      intervalSeconds,
    };
  }

  async poll(ownerBinding: string, revision: number, id: string): Promise<GoogleDevicePoll> {
    const session = this.get(ownerBinding, revision, id);
    if (session.status !== 'pending') return { state: session.status };
    if (this.now() >= session.expiresAt) {
      session.status = 'expired';
      session.deviceCode = '';
      return { state: 'expired' };
    }
    if (this.now() < session.pollNotBefore) {
      return { state: 'pending', retryAfterSeconds: Math.max(1, Math.ceil((session.pollNotBefore - this.now()) / 1000)) };
    }
    session.pollNotBefore = this.now() + session.intervalSeconds * 1000;
    const response = await oauth.deviceCodeGrantRequest(
      authorizationServer,
      this.client,
      this.clientAuthentication,
      session.deviceCode,
      { [oauth.customFetch]: this.fetchImpl },
    );
    try {
      const token = await oauth.processDeviceCodeResponse(authorizationServer, this.client, response);
      const grantedScopes = typeof token.scope === 'string' ? token.scope.split(/\s+/u).filter(Boolean) : [];
      if (
        !validToken(token.access_token) ||
        !validToken(token.refresh_token) ||
        token.token_type !== 'bearer' ||
        grantedScopes.length !== 1 ||
        grantedScopes[0] !== googleDriveFileScope ||
        typeof token.expires_in !== 'number' ||
        !Number.isFinite(token.expires_in) ||
        token.expires_in <= 0 ||
        token.expires_in > 86_400
      ) {
        session.status = 'denied';
        session.deviceCode = '';
        return { state: 'denied' };
      }
      let folderId: string;
      try {
        folderId = await this.bindDriveFolder(session, token.access_token);
      } catch {
        session.status = 'failed';
        session.deviceCode = '';
        return { state: 'failed' };
      }
      session.credential = {
        clientId: this.clientId,
        clientSecret: this.clientSecret,
        accessToken: token.access_token,
        refreshToken: token.refresh_token,
        expiry: new Date(this.now() + token.expires_in * 1000).toISOString(),
        folderId,
        folderName: session.folderName,
      };
      session.status = 'authorized';
      session.deviceCode = '';
      return { state: 'authorized' };
    } catch (error) {
      if (!(error instanceof oauth.ResponseBodyError)) throw new Error('Google Drive authorization could not be checked');
      if (error.error === 'authorization_pending') return { state: 'pending', retryAfterSeconds: session.intervalSeconds };
      if (error.error === 'slow_down') {
        session.intervalSeconds = Math.min(60, session.intervalSeconds + 5);
        session.pollNotBefore = this.now() + session.intervalSeconds * 1000;
        return { state: 'pending', retryAfterSeconds: session.intervalSeconds };
      }
      if (error.error === 'access_denied') session.status = 'denied';
      else if (error.error === 'expired_token') session.status = 'expired';
      else throw new Error('Google Drive authorization could not be checked');
      session.deviceCode = '';
      return { state: session.status };
    }
  }

  consume(ownerBinding: string, revision: number, id: string): GoogleDeviceCredential {
    const session = this.get(ownerBinding, revision, id);
    if (session.status !== 'authorized' || !session.credential) throw new Error('Google Drive authorization is not complete');
    const { credential } = session;
    this.sessions.delete(id);
    return credential;
  }

  cancel(ownerBinding: string, revision: number, id: string) {
    const session = this.get(ownerBinding, revision, id);
    session.deviceCode = '';
    session.credential = undefined;
    this.sessions.delete(id);
  }

  private get(ownerBinding: string, revision: number, id: string) {
    const session = this.sessions.get(id);
    if (!session || session.ownerBinding !== ownerBinding || session.revision !== revision) throw new Error('Google Drive authorization was not found');
    return session;
  }

  private async bindDriveFolder(session: DeviceSession, accessToken: string) {
    const headers = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
    if (session.existingFolderId) {
      const response = await this.fetchImpl(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(session.existingFolderId)}?fields=id,name,mimeType`,
        { headers },
      );
      if (!response.ok) throw new Error('Existing Google Drive folder is unavailable');
      const body: unknown = await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Google Drive folder response is invalid');
      const folder = body as Record<string, unknown>;
      if (
        folder.id !== session.existingFolderId ||
        folder.name !== session.folderName ||
        folder.mimeType !== 'application/vnd.google-apps.folder'
      ) throw new Error('Existing Google Drive folder identity changed');
      return session.existingFolderId;
    }
    const response = await this.fetchImpl('https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: session.folderName, mimeType: 'application/vnd.google-apps.folder' }),
    });
    if (!response.ok) throw new Error('Google Drive folder could not be created');
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Google Drive folder response is invalid');
    const folder = body as Record<string, unknown>;
    if (
      typeof folder.id !== 'string' ||
      !/^[A-Za-z0-9_-]{10,256}$/u.test(folder.id) ||
      folder.name !== session.folderName ||
      folder.mimeType !== 'application/vnd.google-apps.folder'
    ) throw new Error('Google Drive folder identity is invalid');
    return folder.id;
  }

  private prune() {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now || session.status === 'denied' || session.status === 'failed' || session.status === 'expired') this.sessions.delete(id);
    }
  }
}
