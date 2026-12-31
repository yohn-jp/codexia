/**
 * Owner-requested SSH steps of the SFTP backup setup: observe the server host key, create the dedicated
 * client key, append its public line to authorized_keys and prove the new key over an independent connection.
 *
 * Initial credentials exist only in the memory of the request that carries them. Every authenticated
 * connection is bound to the host key the Owner approved, before any credential is sent.
 */
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import ssh2, { type ConnectConfig, type FileEntryWithStats, type SFTPWrapper } from 'ssh2';

const { Client, utils } = ssh2;

export interface SshTarget {
  host: string;
  port: number;
}

/** Credentials the Owner supplies once, only to register the dedicated key. */
export type InitialSshCredential = { password: string } | { privateKey: string; passphrase?: string };

export type SftpSetupFailure =
  | 'ADDRESS_NOT_ALLOWED'
  | 'UNREACHABLE'
  | 'HOST_KEY_MISMATCH'
  | 'AUTH_FAILED'
  | 'REGISTRATION_UNSUPPORTED'
  | 'KEY_VERIFICATION_FAILED'
  | 'STORAGE_UNAVAILABLE';

export class SftpSetupError extends Error {
  constructor(readonly failure: SftpSetupFailure) {
    super(failure);
  }
}

/** Resolves the server name once; every connection of one setup step goes to the returned address. */
export type SshAddressResolver = (host: string) => Promise<string>;

const nonPublic = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  nonPublic.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  nonPublic.addSubnet(network, prefix, 'ipv6');

/** The API shares a network with internal services, so it only dials public addresses. */
export const resolvePublicSshAddress: SshAddressResolver = async host => {
  const addresses = await lookup(host, { all: true, verbatim: true }).catch(() => {
    throw new SftpSetupError('UNREACHABLE');
  });
  const [first] = addresses;
  if (!first) throw new SftpSetupError('UNREACHABLE');
  if (addresses.some(({ address }) => nonPublic.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4')))
    throw new SftpSetupError('ADDRESS_NOT_ALLOWED');
  return first.address;
};

const algorithms: ConnectConfig['algorithms'] = {
  serverHostKey: ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512', 'rsa-sha2-256'],
};
const timeoutMs = 20_000;

const openSshLine = (blob: Buffer) => `${blob.subarray(4, 4 + blob.readUInt32BE(0)).toString('ascii')} ${blob.toString('base64')}`;

/** Reads the host key during key exchange and aborts before user authentication starts. */
export async function observeSshHostKey(target: SshTarget, resolveAddress: SshAddressResolver = resolvePublicSshAddress): Promise<string> {
  const address = await resolveAddress(target.host);
  return new Promise((resolve, reject) => {
    const client = new Client();
    let observed: string | undefined;
    const finish = () => {
      client.end();
      if (observed) resolve(observed);
      else reject(new SftpSetupError('UNREACHABLE'));
    };
    client.on('error', finish);
    client.on('close', finish);
    client.connect({
      host: address,
      port: target.port,
      username: 'codexia-host-key-probe',
      algorithms,
      readyTimeout: timeoutMs,
      hostVerifier: (key: Buffer) => {
        observed = openSshLine(key);
        return false;
      },
    });
  });
}

interface Session {
  sftp: SFTPWrapper;
  end(): void;
}

async function connect(
  address: string,
  target: SshTarget & { username: string; hostKey: string },
  credential: InitialSshCredential,
  authFailure: SftpSetupFailure,
): Promise<Session> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let mismatch = false;
    const fail = (error?: Error & { level?: string }) => {
      client.end();
      reject(new SftpSetupError(mismatch ? 'HOST_KEY_MISMATCH' : error?.level === 'client-authentication' ? authFailure : 'UNREACHABLE'));
    };
    client.on('error', fail);
    client.on('close', () => fail());
    // Password servers may offer only keyboard-interactive; every prompt is the password.
    client.on('keyboard-interactive', (_name, _instructions, _language, prompts, respond) =>
      respond(prompts.map(() => ('password' in credential ? credential.password : ''))),
    );
    client.on('ready', () =>
      client.sftp((error, sftp) => {
        if (error) fail();
        else resolve({ sftp, end: () => client.end() });
      }),
    );
    try {
      client.connect({
        host: address,
        port: target.port,
        username: target.username,
        algorithms,
        readyTimeout: timeoutMs,
        hostVerifier: (key: Buffer) => {
          mismatch = openSshLine(key) !== target.hostKey;
          return !mismatch;
        },
        ...('password' in credential
          ? { password: credential.password, tryKeyboard: true }
          : { privateKey: credential.privateKey, ...(credential.passphrase ? { passphrase: credential.passphrase } : {}) }),
      });
    } catch {
      // ssh2 rejects an unreadable private key or a wrong passphrase synchronously.
      reject(new SftpSetupError(authFailure));
    }
  });
}

type Callback<T> = (error: Error | null | undefined, value: T) => void;
const call = <T>(action: (callback: Callback<T>) => void) =>
  new Promise<T>((resolve, reject) => action((error, value) => (error ? reject(error) : resolve(value))));
const done = (action: (callback: (error?: Error | null) => void) => void) =>
  new Promise<void>((resolve, reject) => action(error => (error ? reject(error) : resolve())));
/** SFTP status 2: the path does not exist. */
const missing = (error: unknown) => (error as { code?: unknown }).code === 2;

const lstat = (sftp: SFTPWrapper, path: string) =>
  call<FileEntryWithStats['attrs']>(callback => sftp.lstat(path, callback)).catch(error => {
    if (missing(error)) return null;
    throw error;
  });

const authorizedKeys = '.ssh/authorized_keys';

/**
 * Appends one line. The file is never rewritten, replaced or re-moded, so existing keys and their options stay.
 * Anything that is not a plain directory and file is left to the Owner.
 */
async function appendAuthorizedKey(sftp: SFTPWrapper, publicKey: string) {
  const directory = await lstat(sftp, '.ssh');
  if (!directory) await done(callback => sftp.mkdir('.ssh', { mode: 0o700 }, callback));
  else if (!directory.isDirectory()) throw new SftpSetupError('REGISTRATION_UNSUPPORTED');
  const file = await lstat(sftp, authorizedKeys);
  if (file && !file.isFile()) throw new SftpSetupError('REGISTRATION_UNSUPPORTED');
  const current = file ? (await call<Buffer>(callback => sftp.readFile(authorizedKeys, callback))).toString('utf8') : '';
  const blob = publicKey.split(' ')[1] ?? '';
  if (current.split('\n').some(line => line.split(/\s+/u).includes(blob))) return;
  const separator = current === '' || current.endsWith('\n') ? '' : '\n';
  await done(callback => sftp.appendFile(authorizedKeys, `${separator}${publicKey}\n`, { mode: 0o600 }, callback));
}

/** Creates the prefix and proves that the dedicated key may write, read and delete inside it. */
async function proveStorageAccess(sftp: SFTPWrapper, prefix: string) {
  let path = '';
  for (const part of prefix.split('/')) {
    path = path ? `${path}/${part}` : part;
    const existing = await lstat(sftp, path);
    if (!existing) await done(callback => sftp.mkdir(path, callback));
    else if (!existing.isDirectory() && !existing.isSymbolicLink()) throw new SftpSetupError('STORAGE_UNAVAILABLE');
  }
  const probe = `${path}/.codexia-access-${randomUUID()}`;
  await done(callback => sftp.writeFile(probe, probe, callback));
  try {
    const observed = await call<Buffer>(callback => sftp.readFile(probe, callback));
    if (observed.toString('utf8') !== probe) throw new SftpSetupError('STORAGE_UNAVAILABLE');
  } finally {
    await done(callback => sftp.unlink(probe, callback));
  }
}

export function generateBackupSshKey() {
  const comment = `codexia-backup-${new Date().toISOString().slice(0, 10)}`;
  const { private: privateKey, public: publicLine } = utils.generateKeyPairSync('ed25519', { comment });
  const [algorithm, blob] = publicLine.split(' ');
  return { privateKey, publicKey: `${algorithm} ${blob} ${comment}` };
}

/** Registers the dedicated key with the Owner's one-time credential, then reconnects with the new key only. */
export async function registerBackupSshKey(
  target: SshTarget & { username: string; hostKey: string; prefix: string },
  credential: InitialSshCredential,
  key: { privateKey: string; publicKey: string },
  resolveAddress: SshAddressResolver = resolvePublicSshAddress,
): Promise<void> {
  const address = await resolveAddress(target.host);
  const initial = await connect(address, target, credential, 'AUTH_FAILED');
  try {
    await appendAuthorizedKey(initial.sftp, key.publicKey);
  } catch (error) {
    throw error instanceof SftpSetupError ? error : new SftpSetupError('REGISTRATION_UNSUPPORTED');
  } finally {
    initial.end();
  }
  const dedicated = await connect(address, target, { privateKey: key.privateKey }, 'KEY_VERIFICATION_FAILED');
  try {
    await proveStorageAccess(dedicated.sftp, target.prefix);
  } catch (error) {
    throw error instanceof SftpSetupError ? error : new SftpSetupError('STORAGE_UNAVAILABLE');
  } finally {
    dedicated.end();
  }
}
