import { createMcpProtectedResourceMetadataResponse } from '@codexia/contracts';
import type { createBetterAuthRuntime } from '../../better-auth.js';
import type { Handler } from '../handler-context.js';
import { hasOnlyKeys, httpFailure, isRecord, requestProtocol, sameOrigin } from '../http-support.js';
import { sendWebResponse } from '../web-bridge.js';

// Better Auth owner-session adapters and OAuth metadata. Better Auth keeps its own protocol validation and error bodies.
export interface AuthHandlerDependencies {
  betterAuth: ReturnType<typeof createBetterAuthRuntime>;
  trustProxy: boolean;
  oauthMcpMetadata: { resource: string; authorizationServer: string } | undefined;
}

export function createAuthHandlers(deps: AuthHandlerDependencies): Record<string, Handler> {
  const { betterAuth, trustProxy, oauthMcpMetadata } = deps;
  return {
    auth_consent_context_post: async ({ request, parsedBody, json, reject }) => {
      if (!sameOrigin(request, trustProxy)) {
        reject(403, 'CROSS_ORIGIN_REQUEST', 'OAuth consent context requires a same-origin request');
        return;
      }
      const body = parsedBody;
      if (!isRecord(body) || !hasOnlyKeys(body, new Set(['oauth_query'])) || typeof body.oauth_query !== 'string' || !body.oauth_query) {
        reject(400, 'OAUTH_CONSENT_CONTEXT_INVALID', 'OAuth consent context request is invalid');
        return;
      }
      try {
        const context = await betterAuth.getConsentContext(betterAuth.toHeaders(request.headers), body.oauth_query);
        json(200, context);
      } catch {
        reject(request.headers.cookie ? 403 : 401, 'OAUTH_CONSENT_CONTEXT_DENIED', 'OAuth consent context could not be verified');
      }
      return;
    },
    owner_setup_status_get: async ({ request, response, json, crossOrigin }) => {
      response.setHeader('Cache-Control', 'no-store');
      if (crossOrigin || request.headers.authorization !== undefined) {
        json(403, { code: 'SETUP_SAME_ORIGIN_REQUIRED' });
        return;
      }
      json(200, { state: 'active' });
      return;
    },
    owner_session_confirm_post: async ({ request, json, reject }) => {
      if (!sameOrigin(request, trustProxy)) {
        reject(403, 'CROSS_ORIGIN_REQUEST', 'Owner session confirmation requires the exact same origin');
        return;
      }
      if (request.headers.authorization !== undefined) {
        reject(403, 'OWNER_SESSION_COOKIE_REQUIRED', 'Owner session confirmation does not accept bearer credentials');
        return;
      }
      const result = await betterAuth.checkOwnerSession(betterAuth.toHeaders(request.headers));
      if (result.status === 200) json(200, { authenticated: true });
      else if (result.status === 403) reject(403, 'OWNER_SESSION_REQUIRED', 'Owner session confirmation was denied');
      else reject(401, 'AUTHENTICATION_REQUIRED', 'A valid owner session is required');
      return;
    },
    auth_list_consents_get: async ({ request, json, reject, crossOrigin }) => {
      if (crossOrigin) {
        reject(403, 'CROSS_ORIGIN_REQUEST', 'OAuth consent listing requires a same-origin request');
        return;
      }
      const result = await betterAuth.listOwnerOAuthConsents(betterAuth.toHeaders(request.headers));
      if (result.status === 200) json(200, result.consents);
      else reject(result.status, 'OAUTH_CONSENT_LIST_DENIED', 'OAuth consent listing requires the owner session');
      return;
    },
    authorizationServerMetadata: async ({ request, reply }) => {
      const metadataRequest = new Request(
        `${requestProtocol(request, trustProxy)}//${request.headers.host ?? 'localhost'}${request.url ?? '/'}`,
        { headers: betterAuth.toHeaders(request.headers) },
      );
      await sendWebResponse(reply, await betterAuth.authorizationServerMetadata(metadataRequest));
      return;
    },
    protectedResourceMetadata: async ({ reply }) => {
      if (!oauthMcpMetadata) throw httpFailure(404, 'NOT_FOUND', 'MCP protected resource metadata is not configured');
      await sendWebResponse(reply, createMcpProtectedResourceMetadataResponse(oauthMcpMetadata));
      return;
    },
    betterAuthWeb: async ({ request, reply, parsedBody, signal }) => {
      const host = request.headers.host ?? 'localhost';
      const authUrl = `${requestProtocol(request, trustProxy)}//${host}${request.url ?? '/'}`;
      const headers = betterAuth.toHeaders(request.headers);
      headers.delete('connection');
      headers.delete('content-length');
      headers.delete('host');
      headers.delete('transfer-encoding');
      const authMethod = request.method ?? 'GET';
      let body: BodyInit | undefined;
      if (authMethod !== 'GET' && authMethod !== 'HEAD' && parsedBody !== undefined) {
        body = typeof parsedBody === 'string' ? parsedBody : JSON.stringify(parsedBody);
      }
      const authRequest = new Request(authUrl, { method: authMethod, headers, signal, ...(body !== undefined ? { body } : {}) });
      const authResponse = await betterAuth.handler(authRequest);
      const responseHeaders: Record<string, string | string[]> = Object.fromEntries(authResponse.headers.entries());
      const cookies = authResponse.headers.getSetCookie();
      if (cookies.length) responseHeaders['set-cookie'] = cookies;
      await sendWebResponse(reply, authResponse, responseHeaders);
      return;
    },
  };
}
