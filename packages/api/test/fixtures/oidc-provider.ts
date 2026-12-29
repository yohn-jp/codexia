import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

/** A controllable provider: it echoes the requested nonce unless a scenario overrides it. */
export async function startOidcProvider() {
  const keys = await generateKeyPair('RS256');
  /** Signs with a key the provider never publishes. */
  const unpublished = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k', use: 'sig', alg: 'RS256' };
  const codes = new Map<string, { nonce: string; challenge: string }>();
  const idp = {
    issuer: '',
    subject: 'upstream-owner',
    email: 'owner@example.test' as string | undefined,
    emailVerified: true,
    nonceOverride: undefined as string | undefined,
    audienceOverride: undefined as string | undefined,
    issuerOverride: undefined as string | undefined,
    foreignKey: false,
    tokenEndpoint: undefined as string | undefined,
    redirectDiscovery: false,
    close: async () => {},
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', idp.issuer);
    const json = (value: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (url.pathname === '/.well-known/openid-configuration' && idp.redirectDiscovery) {
      response.writeHead(302, { location: `${idp.issuer}/moved` });
      response.end();
    } else if (url.pathname === '/.well-known/openid-configuration' || url.pathname === '/moved') {
      json({
        issuer: idp.issuer,
        authorization_endpoint: `${idp.issuer}/authorize`,
        token_endpoint: idp.tokenEndpoint ?? `${idp.issuer}/token`,
        jwks_uri: `${idp.issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
      });
    } else if (url.pathname === '/jwks') json({ keys: [jwk] });
    else if (url.pathname === '/authorize') {
      const nonce = url.searchParams.get('nonce');
      const challenge = url.searchParams.get('code_challenge');
      if (!nonce || !challenge) return json({ error: 'invalid_request' }, 400);
      const code = randomUUID();
      codes.set(code, { nonce, challenge });
      const callback = new URL(url.searchParams.get('redirect_uri') ?? '');
      callback.searchParams.set('code', code);
      callback.searchParams.set('state', url.searchParams.get('state') ?? '');
      response.writeHead(302, { location: callback.toString() });
      response.end();
    } else if (url.pathname === '/token') {
      const form = new URLSearchParams(await body(request));
      const issued = codes.get(form.get('code') ?? '');
      const challenge = createHash('sha256')
        .update(form.get('code_verifier') ?? '')
        .digest('base64url');
      if (issued?.challenge !== challenge) return json({ error: 'invalid_grant' }, 400);
      const idToken = await new SignJWT({ email: idp.email, email_verified: idp.emailVerified, nonce: idp.nonceOverride ?? issued.nonce })
        .setProtectedHeader({ alg: 'RS256', kid: 'k' })
        .setIssuer(idp.issuerOverride ?? idp.issuer)
        .setAudience(idp.audienceOverride ?? 'managed-client')
        .setSubject(idp.subject)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(idp.foreignKey ? unpublished.privateKey : keys.privateKey);
      json({ access_token: 'upstream', token_type: 'Bearer', expires_in: 300, id_token: idToken });
    } else json({}, 404);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  idp.issuer = `http://127.0.0.1:${address.port}`;
  idp.close = () => new Promise<void>(resolve => server.close(() => resolve()));
  return idp;
}
