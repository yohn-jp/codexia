/** Google implementation of the sync engine's DriveProvider. */
import { createHash, randomUUID } from 'node:crypto';
import { GoogleDriveDeviceFlow } from '../../backup-google-device-flow.js';
import type { DriveAuthorizationPoll, DriveClient, DriveProvider, SealedDriveCredential } from '../drive-client.js';
import { probeConditionalUpdate } from './cas-probe.js';
import type { GoogleDriveCredential, GoogleDriveCredentialVault, SealedGoogleDriveCredential } from './credential-vault.js';
import { GoogleDriveClient } from './drive-api.js';
import { GoogleHttp, type GoogleHttpOptions } from './http.js';
import { GoogleDriveTokenSource } from './token-source.js';

/** The backup device flow without its folder: drive sync creates its folders through the DriveClient. */
class DriveSyncDeviceFlow extends GoogleDriveDeviceFlow {
  protected override async bindDriveFolder(): Promise<string> {
    return '';
  }
}

// The device flow binds a flow to a configuration revision, which drive sync does not have.
const flowRevision = 0;

export interface GoogleDriveProviderOptions extends GoogleHttpOptions {
  vault: GoogleDriveCredentialVault;
  clientId?: string;
  clientSecret?: string;
}

interface Grant {
  credential: GoogleDriveCredential;
  persist: (next: SealedDriveCredential) => Promise<void>;
  tokens: GoogleDriveTokenSource;
}

export class GoogleDriveProvider implements DriveProvider {
  readonly clientConfigured: boolean;
  private readonly flow: DriveSyncDeviceFlow;
  private readonly http: GoogleHttp;
  /** Only the latest started flow may still grant access. */
  private latestFlow: string | undefined;
  /** Keyed by refresh token, so that every client of a connection shares one refresh. */
  private readonly grants = new Map<string, Grant>();

  constructor(private readonly options: GoogleDriveProviderOptions) {
    this.clientConfigured = options.clientId !== undefined && options.clientSecret !== undefined;
    this.flow = new DriveSyncDeviceFlow(options.clientId, options.clientSecret, options.fetchImpl, options.now);
    this.http = new GoogleHttp(options);
  }

  async startAuthorization(ownerBinding: string, client?: { clientId: string; clientSecret: string }) {
    const started = await this.flow.start(ownerBinding, flowRevision, { folderName: `codexia-${randomUUID()}` }, client);
    this.latestFlow = started.flowId;
    return started;
  }

  async pollAuthorization(ownerBinding: string, flowId: string): Promise<DriveAuthorizationPoll> {
    if (flowId !== this.latestFlow) return { state: 'expired' };
    const poll = await this.flow.poll(ownerBinding, flowRevision, flowId);
    if (poll.state !== 'authorized') return poll;
    // Disconnected or replaced while Google was answering.
    if (flowId !== this.latestFlow) return { state: 'expired' };
    const { folderId: _folderId, folderName: _folderName, ...credential } = this.flow.consume(ownerBinding, flowRevision, flowId);
    return { state: 'authorized', credential: this.seal(credential) };
  }

  cancelAuthorization(ownerBinding: string, flowId: string): void {
    this.flow.cancel(ownerBinding, flowRevision, flowId);
  }

  cancelAuthorizations(): void {
    this.latestFlow = undefined;
  }

  client(sealed: SealedDriveCredential, persist: (next: SealedDriveCredential) => Promise<void>): GoogleDriveClient {
    const grant = this.grant(this.options.vault.open(sealed as unknown as SealedGoogleDriveCredential), persist);
    return new GoogleDriveClient(this.http, grant.tokens.accessToken);
  }

  probeConditionalUpdate(client: DriveClient, folderId: string) {
    if (!(client instanceof GoogleDriveClient)) throw new TypeError('A Google Drive client is required');
    return probeConditionalUpdate(client, folderId);
  }

  private seal(credential: GoogleDriveCredential): SealedDriveCredential {
    return { ...this.options.vault.seal(credential) };
  }

  private grant(credential: GoogleDriveCredential, persist: Grant['persist']): Grant {
    const key = createHash('sha256').update(credential.refreshToken).digest('base64url');
    const existing = this.grants.get(key);
    if (existing) {
      existing.persist = persist;
      if (Date.parse(credential.expiry) > Date.parse(existing.credential.expiry)) existing.credential = credential;
      return existing;
    }
    const grant: Grant = {
      credential,
      persist,
      tokens: new GoogleDriveTokenSource({
        load: async () => grant.credential,
        save: async next => {
          await grant.persist(this.seal(next));
          grant.credential = next;
        },
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.now ? { now: this.options.now } : {}),
      }),
    };
    this.grants.set(key, grant);
    return grant;
  }
}
