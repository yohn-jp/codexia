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
  | { state: 'authorized'; folderName: string; folderId: string }
  | { state: 'denied' }
  | { state: 'failed' }
  | { state: 'expired' };

interface DeviceSession {
  id: string;
  ownerBinding: string;
  revision: number;
  clientId: string;
  clientSecret: string;
  deviceCode: string;
  userCode: string;
  verificationUrl: 'https://www.google.com/device';
  folderName: string;
  existingFolderId?: string;
  expiresAt: number;
  intervalSeconds: number;
  pollNotBefore: number;
  status: 'pending' | 'authorized' | 'denied' | 'failed' | 'expired';
  polling: boolean;
  credential?: GoogleDeviceCredential;
}

export function ownerDeviceBinding(cookieHeader: string | undefined) {
  const session = cookieHeader
    ?.split(';')
    .map(part => part.trim())
    .find(part => part.startsWith('__Host-codexia.session_token='));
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
      return new Response(JSON.stringify({ ...result, verification_uri: verificationUri }), {
        status: response.status,
        headers: { 'Content-Type': 'application/json' },
      });
    })
    .catch(() => new Response('{}', { status: 502 }));
}

function validToken(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && value.length <= 16_384 && !/[^!-~]/u.test(value);
}

function authorizedResult({ folderName, folderId }: GoogleDeviceCredential): GoogleDevicePoll {
  return { state: 'authorized', folderName, folderId };
}

export class GoogleDevicePendingError extends Error {}

export class GoogleDriveDeviceFlow {
  private readonly sessions = new Map<string, DeviceSession>();
  private readonly starting = new Set<string>();
  constructor(
    private readonly clientId?: string,
    private readonly clientSecret?: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    if ((clientId !== undefined || clientSecret !== undefined) && !this.validClient(clientId, clientSecret))
      throw new TypeError('Google OAuth client credentials are invalid');
  }

  get hasRegisteredClient() {
    return this.clientId !== undefined;
  }

  private validClient(id?: string, secret?: string) {
    return id !== undefined && secret !== undefined && /^[\x21-\x7e]{8,512}$/u.test(id) && /^[\x21-\x7e]{8,512}$/u.test(secret);
  }

  async start(
    ownerBinding: string,
    revision: number,
    folder: { folderName: string; folderId?: string },
    credentials?: { clientId: string; clientSecret: string },
  ) {
    const clientId = credentials?.clientId ?? this.clientId;
    const clientSecret = credentials?.clientSecret ?? this.clientSecret;
    if (!clientId || !clientSecret || !this.validClient(clientId, clientSecret))
      throw new TypeError('Google OAuth client credentials are invalid');
    const client: oauth.Client = { client_id: clientId };
    if (!ownerBinding || !Number.isSafeInteger(revision) || revision < 0) throw new TypeError('Google Drive flow binding is invalid');
    if (!/^codexia-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(folder.folderName)) {
      throw new TypeError('Google Drive folder name is invalid');
    }
    if (folder.folderId !== undefined && !/^[A-Za-z0-9_-]{10,256}$/u.test(folder.folderId)) {
      throw new TypeError('Google Drive folder ID is invalid');
    }
    const startKey = `${ownerBinding}:${revision}`;
    if (this.starting.has(startKey)) throw new GoogleDevicePendingError('Google Drive authorization is already pending');
    this.prune();
    const replacing = [...this.sessions.values()].some(session => session.ownerBinding === ownerBinding && session.revision === revision);
    if (this.sessions.size >= 128 && !replacing) throw new Error('Too many Google Drive authorization attempts are active');
    this.starting.add(startKey);
    try {
      const response = await oauth.deviceAuthorizationRequest(
        authorizationServer,
        client,
        oauth.None(),
        { scope: googleDriveFileScope },
        { [oauth.customFetch]: this.fetchImpl },
      );
      const deviceResponse = await oauth.processDeviceAuthorizationResponse(
        authorizationServer,
        client,
        await normalizedGoogleDeviceResponse(response),
      );
      if (!/^[A-Za-z0-9-]{4,32}$/u.test(deviceResponse.user_code) || deviceResponse.expires_in < 30 || deviceResponse.expires_in > 3600) {
        throw new Error('Google Drive device authorization response is invalid');
      }
      const now = this.now();
      const intervalSeconds = Math.max(5, Math.min(60, deviceResponse.interval ?? 5));
      const session: DeviceSession = {
        id: randomUUID(),
        ownerBinding,
        revision,
        clientId,
        clientSecret,
        deviceCode: deviceResponse.device_code,
        userCode: deviceResponse.user_code,
        verificationUrl: 'https://www.google.com/device',
        folderName: folder.folderName,
        ...(folder.folderId ? { existingFolderId: folder.folderId } : {}),
        expiresAt: now + deviceResponse.expires_in * 1000,
        intervalSeconds,
        pollNotBefore: now + intervalSeconds * 1000,
        status: 'pending',
        polling: false,
      };
      this.prune();
      for (const [id, previous] of this.sessions) {
        if (previous.ownerBinding === ownerBinding && previous.revision === revision) {
          previous.status = 'denied';
          previous.deviceCode = '';
          previous.credential = undefined;
          this.sessions.delete(id);
        }
      }
      if (this.sessions.size >= 128) throw new Error('Too many Google Drive authorization attempts are active');
      this.sessions.set(session.id, session);
      return {
        flowId: session.id,
        verificationUrl: session.verificationUrl,
        userCode: session.userCode,
        expiresAt: new Date(session.expiresAt).toISOString(),
        intervalSeconds,
      };
    } finally {
      this.starting.delete(startKey);
    }
  }

  async poll(
    ownerBinding: string,
    revision: number,
    id: string,
    requireCurrentRevision?: () => Promise<unknown>,
  ): Promise<GoogleDevicePoll> {
    const session = this.get(ownerBinding, revision, id);
    const inactive = this.inactiveResult(session);
    if (inactive) return inactive;
    if (session.status === 'authorized' && session.credential) return authorizedResult(session.credential);
    if (session.status !== 'pending') return { state: session.status === 'authorized' ? 'failed' : session.status };
    const now = this.now();
    if (session.polling || now < session.pollNotBefore) {
      return { state: 'pending', retryAfterSeconds: Math.max(1, Math.ceil((session.pollNotBefore - now) / 1000)) };
    }
    session.polling = true;
    session.pollNotBefore = now + session.intervalSeconds * 1000;
    try {
      const client: oauth.Client = { client_id: session.clientId };
      const response = await oauth.deviceCodeGrantRequest(
        authorizationServer,
        client,
        oauth.ClientSecretPost(session.clientSecret),
        session.deviceCode,
        {
          [oauth.customFetch]: this.fetchImpl,
        },
      );
      const afterGrant = this.inactiveResult(session);
      if (afterGrant) return afterGrant;
      let token: Awaited<ReturnType<typeof oauth.processDeviceCodeResponse>>;
      try {
        token = await oauth.processDeviceCodeResponse(authorizationServer, client, response);
      } catch (error) {
        const afterResponse = this.inactiveResult(session);
        if (afterResponse) return afterResponse;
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
      const afterToken = this.inactiveResult(session);
      if (afterToken) return afterToken;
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
      await requireCurrentRevision?.();
      const beforeFolder = this.inactiveResult(session);
      if (beforeFolder) return beforeFolder;
      let folderId: string;
      try {
        folderId = await this.bindDriveFolder(session, token.access_token);
      } catch {
        const afterFolderFailure = this.inactiveResult(session);
        if (afterFolderFailure) return afterFolderFailure;
        session.status = 'failed';
        session.deviceCode = '';
        return { state: 'failed' };
      }
      const afterFolder = this.inactiveResult(session);
      if (afterFolder) return afterFolder;
      session.credential = {
        clientId: session.clientId,
        clientSecret: session.clientSecret,
        accessToken: token.access_token,
        refreshToken: token.refresh_token,
        expiry: new Date(this.now() + token.expires_in * 1000).toISOString(),
        folderId,
        folderName: session.folderName,
      };
      session.status = 'authorized';
      session.deviceCode = '';
      return authorizedResult(session.credential);
    } catch (error) {
      const afterError = this.inactiveResult(session);
      if (afterError) return afterError;
      throw error instanceof Error ? error : new Error('Google Drive authorization could not be checked');
    } finally {
      session.polling = false;
    }
  }

  consume(ownerBinding: string, revision: number, id: string): GoogleDeviceCredential {
    const session = this.get(ownerBinding, revision, id);
    const inactive = this.inactiveResult(session);
    if (inactive) throw new Error('Google Drive authorization is not complete');
    if (session.status !== 'authorized' || !session.credential) throw new Error('Google Drive authorization is not complete');
    const { credential } = session;
    this.sessions.delete(id);
    return credential;
  }

  cancel(ownerBinding: string, revision: number, id: string) {
    const session = this.get(ownerBinding, revision, id);
    session.status = 'denied';
    session.deviceCode = '';
    session.credential = undefined;
    this.sessions.delete(id);
  }

  private inactiveResult(session: DeviceSession): GoogleDevicePoll | undefined {
    if (this.sessions.get(session.id) !== session && session.status === 'pending') return { state: 'denied' };
    if (this.now() >= session.expiresAt) {
      session.status = 'expired';
      session.deviceCode = '';
      session.credential = undefined;
      return { state: 'expired' };
    }
    if (session.status !== 'pending' && session.status !== 'authorized') return { state: session.status };
    return undefined;
  }

  private get(ownerBinding: string, revision: number, id: string) {
    const session = this.sessions.get(id);
    if (!session || session.ownerBinding !== ownerBinding || session.revision !== revision)
      throw new Error('Google Drive authorization was not found');
    return session;
  }

  private async bindDriveFolder(session: DeviceSession, accessToken: string) {
    const headers = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
    if (session.existingFolderId) {
      const response = await this.fetchImpl(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(session.existingFolderId)}?fields=id,name,mimeType`,
        { headers, redirect: 'error' },
      );
      if (!response.ok) throw new Error('Existing Google Drive folder is unavailable');
      const body: unknown = await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Google Drive folder response is invalid');
      const folder = body as Record<string, unknown>;
      if (
        folder.id !== session.existingFolderId ||
        folder.name !== session.folderName ||
        folder.mimeType !== 'application/vnd.google-apps.folder'
      )
        throw new Error('Existing Google Drive folder identity changed');
      return session.existingFolderId;
    }
    const response = await this.fetchImpl('https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType', {
      method: 'POST',
      redirect: 'error',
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
    )
      throw new Error('Google Drive folder identity is invalid');
    return folder.id;
  }

  private prune() {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now || session.status === 'denied' || session.status === 'failed' || session.status === 'expired')
        this.sessions.delete(id);
    }
  }
}
