/**
 * Encryption at rest of the Google grant used by drive sync. Unlike backup credentials, which only the executor
 * can open, the sync worker has to use these, so they are sealed with a symmetric key read from a protected file.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export interface GoogleDriveCredential {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
  /** ISO 8601 expiry of the access token. */
  expiry: string;
}

export interface SealedGoogleDriveCredential {
  version: 1;
  algorithm: 'A256GCM';
  keyId: string;
  nonce: string;
  ciphertext: string;
  tag: string;
}

const credentialFields = ['clientId', 'clientSecret', 'accessToken', 'refreshToken', 'expiry'] as const;

export class GoogleDriveCredentialVault {
  private readonly keyId: string;

  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new TypeError('Drive sync credential key must be 32 bytes');
    this.keyId = `sha256:${createHash('sha256').update(key).digest('hex')}`;
  }

  /** The file holds 32 random bytes in base64. */
  static async fromKeyFile(path: string): Promise<GoogleDriveCredentialVault> {
    return new GoogleDriveCredentialVault(Buffer.from((await readFile(path, 'utf8')).trim(), 'base64'));
  }

  /** `binding` identifies the owning row, so an envelope copied to another connection does not open. */
  seal(credential: GoogleDriveCredential, binding: string): SealedGoogleDriveCredential {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(this.additionalData(binding));
    const plaintext = JSON.stringify(Object.fromEntries(credentialFields.map(field => [field, credential[field]])));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      version: 1,
      algorithm: 'A256GCM',
      keyId: this.keyId,
      nonce: nonce.toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
    };
  }

  open(envelope: SealedGoogleDriveCredential, binding: string): GoogleDriveCredential {
    if (envelope?.version !== 1 || envelope.algorithm !== 'A256GCM' || envelope.keyId !== this.keyId) {
      throw new TypeError('Unsupported drive sync credential envelope');
    }
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(envelope.nonce, 'base64url'), { authTagLength: 16 });
    decipher.setAAD(this.additionalData(binding));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64url')), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8')) as GoogleDriveCredential;
  }

  private additionalData(binding: string) {
    return Buffer.from(`codexia-drive-sync-credential/v1:${this.keyId}:${binding}`, 'utf8');
  }
}
