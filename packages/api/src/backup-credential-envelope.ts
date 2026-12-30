/** Write-only provider credentials sealed to a protected executor RSA key. */
import { constants, createCipheriv, createHash, createPublicKey, publicEncrypt, randomBytes } from 'node:crypto';

export interface BackupCredential {
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  sftpPrivateKey?: string;
  sftpKeyPassphrase?: string;
  googleClientId?: string;
  googleClientSecret?: string;
  googleAccessToken?: string;
  googleRefreshToken?: string;
  googleTokenExpiry?: string;
  resticPassword?: string;
}

export interface SealedBackupCredential {
  version: 1;
  algorithm: 'RSA-OAEP-256+A256GCM';
  keyId: string;
  encryptedKey: string;
  nonce: string;
  ciphertext: string;
  tag: string;
}

const b64 = (value: Buffer) => value.toString('base64url');

export function backupCredentialKeyId(publicKeyPem: string): string {
  if (typeof publicKeyPem !== 'string' || /-----BEGIN [^-]*PRIVATE KEY-----/u.test(publicKeyPem)) {
    throw new TypeError('Executor public key PEM is required');
  }
  const key = createPublicKey(publicKeyPem);
  if (key.asymmetricKeyType !== 'rsa' || Number(key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new TypeError('Executor key must be RSA with at least 2048 bits');
  }
  const der = key.export({ type: 'spki', format: 'der' });
  return `sha256:${createHash('sha256').update(der).digest('hex')}`;
}

export function backupCredentialBinding(destination: {
  provider: string;
  prefix: string;
  endpoint?: string;
  region?: string;
  bucket?: string;
  addressing?: string;
  host?: string;
  port?: number;
  username?: string;
  hostKey?: string;
  folderId?: string;
  folderName?: string;
}): string {
  if (destination.provider === 'sftp') {
    return JSON.stringify([
      destination.provider,
      destination.host,
      destination.port,
      destination.username,
      destination.hostKey,
      destination.prefix,
    ]);
  }
  if (destination.provider === 'google-drive') {
    return JSON.stringify([destination.provider, destination.folderId, destination.folderName, destination.prefix]);
  }
  const { provider, endpoint, region, bucket, prefix, addressing } = destination;
  return JSON.stringify([provider, endpoint, region, bucket, prefix, addressing]);
}

export function sealBackupCredential(publicKeyPem: string, credential: BackupCredential, binding = ''): SealedBackupCredential {
  validateBackupCredential(credential);
  const keyId = backupCredentialKeyId(publicKeyPem);
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`codexia-backup-credential/v1:${keyId}:${binding}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(credential), 'utf8'), cipher.final()]);
  return {
    version: 1,
    algorithm: 'RSA-OAEP-256+A256GCM',
    keyId,
    encryptedKey: b64(publicEncrypt({ key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key)),
    nonce: b64(nonce),
    ciphertext: b64(ciphertext),
    tag: b64(cipher.getAuthTag()),
  };
}

export function validateBackupCredential(value: BackupCredential): void {
  const accessKeyIdValid = typeof value?.accessKeyId === 'string' && /^[\x21-\x7e]{1,128}$/u.test(value.accessKeyId);
  const secretAccessKeyValid = typeof value?.secretAccessKey === 'string' && /^[\x21-\x7e]{1,256}$/u.test(value.secretAccessKey);
  const resticPasswordValid = typeof value?.resticPassword === 'string' && /^[\x21-\x7e]{32,512}$/u.test(value.resticPassword);
  const sftpPrivateKeyValid =
    typeof value?.sftpPrivateKey === 'string' &&
    value.sftpPrivateKey.length <= 16_384 &&
    /^-----BEGIN (?:OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----/mu.test(value.sftpPrivateKey);
  const sftpPassphraseValid =
    typeof value?.sftpKeyPassphrase === 'string' && /^[\x20-\x7e]{1,1024}$/u.test(value.sftpKeyPassphrase);
  const googleFields = [
    value?.googleClientId,
    value?.googleClientSecret,
    value?.googleAccessToken,
    value?.googleRefreshToken,
    value?.googleTokenExpiry,
  ];
  const googleConfigured = googleFields.every(field => field !== undefined);
  const googleAbsent = googleFields.every(field => field === undefined);
  const googleCredentialsValid =
    googleConfigured &&
    /^[\x21-\x7e]{8,512}$/u.test(value.googleClientId ?? '') &&
    /^[\x21-\x7e]{8,512}$/u.test(value.googleClientSecret ?? '') &&
    /^[\x21-\x7e]{8,16384}$/u.test(value.googleAccessToken ?? '') &&
    /^[\x21-\x7e]{8,16384}$/u.test(value.googleRefreshToken ?? '') &&
    typeof value.googleTokenExpiry === 'string' &&
    Number.isFinite(Date.parse(value.googleTokenExpiry)) &&
    new Date(value.googleTokenExpiry).toISOString() === value.googleTokenExpiry;
  if (
    !value ||
    accessKeyIdValid !== secretAccessKeyValid ||
    (!resticPasswordValid && !accessKeyIdValid) ||
    (value.sessionToken !== undefined && (!accessKeyIdValid || !/^[\x21-\x7e]{1,4096}$/u.test(value.sessionToken))) ||
    (value.sftpPrivateKey !== undefined && !sftpPrivateKeyValid) ||
    (value.sftpKeyPassphrase !== undefined && (!sftpPrivateKeyValid || !sftpPassphraseValid)) ||
    (!googleAbsent && !googleCredentialsValid) ||
    (googleConfigured && (accessKeyIdValid || value.sftpPrivateKey !== undefined))
  ) {
    throw new TypeError('Invalid backup secret input');
  }
  if (
    Object.keys(value).some(
      key =>
        ![
          'accessKeyId',
          'secretAccessKey',
          'sessionToken',
          'sftpPrivateKey',
          'sftpKeyPassphrase',
          'googleClientId',
          'googleClientSecret',
          'googleAccessToken',
          'googleRefreshToken',
          'googleTokenExpiry',
          'resticPassword',
        ].includes(key),
    )
  ) {
    throw new TypeError('Unsupported backup secret field');
  }
}
