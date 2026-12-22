import { OWNER_OIDC_PROVIDER_KEY } from './owner-oidc.js';

/**
 * Public SSO entrances. Callers name only the fixed provider key; the server selects the active record,
 * and the registered callback URL is served by Better Auth's shared callback, which reads the record from state.
 */
export function createOwnerOidcHandler(
  issuer: string,
  activeRecord: () => Promise<string | undefined>,
  next: (request: Request) => Promise<Response>,
) {
  const issuerPath = new URL(issuer).pathname;
  const unavailable = () => Response.json({ code: 'OWNER_OIDC_UNAVAILABLE', message: 'OWNER_OIDC_UNAVAILABLE' }, { status: 404 });
  return async function handler(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const relative = url.pathname.slice(issuerPath.length);
    if (relative === `/sso/callback/${OWNER_OIDC_PROVIDER_KEY}`) {
      url.pathname = `${issuerPath}/sso/callback`;
      return next(new Request(url, { method: request.method, headers: request.headers }));
    }
    if (relative === '/sign-in/sso') {
      // Provider origins are trusted for server requests only; they never start a sign-in from a browser.
      const origin = request.headers.get('origin');
      if (origin !== null && origin !== new URL(issuer).origin) return unavailable();
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (body?.providerId !== OWNER_OIDC_PROVIDER_KEY) return unavailable();
      // The approved provider origins are trusted for server requests only, never as a browser return target.
      const returnsHere = (value: unknown) =>
        value === undefined || (typeof value === 'string' && URL.parse(value, issuer)?.origin === new URL(issuer).origin);
      if (!returnsHere(body.callbackURL) || !returnsHere(body.errorCallbackURL)) return unavailable();
      const providerId = await activeRecord();
      if (!providerId) return unavailable();
      const headers = new Headers(request.headers);
      headers.delete('content-length');
      return next(
        new Request(url, {
          method: request.method,
          headers,
          // `oauth_query` carries the signed downstream authorization request across the provider round trip.
          body: JSON.stringify({
            providerId,
            callbackURL: body.callbackURL,
            errorCallbackURL: body.errorCallbackURL,
            oauth_query: body.oauth_query,
          }),
        }),
      );
    }
    if (relative === '/sso' || relative.startsWith('/sso/')) return unavailable();
    return next(request);
  };
}
