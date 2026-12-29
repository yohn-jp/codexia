import type { IncomingMessage, ServerResponse } from 'node:http';
import { type ActionDescriptor, MCP_OAUTH_SCOPE_BY_EFFECT, protectedResourceMetadataUrl } from '@codexia/contracts';
import type { FastifyRequest, HTTPMethods } from 'fastify';
import type { EventStreamAuthorization } from '../auth-credentials.js';
import { withMemberMutationLock } from '../better-auth/mutation-lock.js';
import type { createBetterAuthRuntime } from '../better-auth.js';
import { hasPermission, type MemberAccess, type MemberAccessStore, type MemberPermission, permittedProjectIds } from '../member-access.js';
import { createOAuthMcpAuthenticator, type OAuthMcpOptions, type OAuthMcpPrincipal } from '../oauth-mcp.js';
import { createOAuthOwnerAuthenticator, type OAuthOwnerOptions } from '../oauth-owner.js';
import { OAuthAuthenticationError } from '../oauth-token.js';
import type { Admission, AdmitRequest, WithCoauthorGrant } from './handler-context.js';
import {
  CORS_HEADERS,
  httpFailure,
  MCP_CORS_HEADERS,
  mcpChallenge,
  normalizeCorsOrigins,
  requestProtocol,
  sameOrigin,
  vary,
} from './http-support.js';
import type { RequestScopes, ServerLifecycle } from './lifecycle.js';
import { memberRequirement } from './member-policy.js';
import type { createProjectAccess } from './project-access.js';
import { publicationOrigin } from './publication.js';

type BetterAuthRuntime = NonNullable<ReturnType<typeof createBetterAuthRuntime>>;

export function createRequestAdmission(dependencies: {
  betterAuth: BetterAuthRuntime;
  oauthOwner?: OAuthOwnerOptions;
  oauthMcp?: OAuthMcpOptions;
  corsAllowedOrigins?: readonly string[];
  trustProxy: boolean;
  access: ReturnType<typeof createProjectAccess>;
  requestScopes: RequestScopes;
  lifecycle: ServerLifecycle;
  memberAccess?: MemberAccessStore;
}) {
  const {
    betterAuth,
    oauthOwner,
    oauthMcp,
    corsAllowedOrigins: configuredCorsOrigins,
    trustProxy,
    access,
    requestScopes,
    lifecycle,
    memberAccess,
  } = dependencies;
  const authenticateOAuthOwner = oauthOwner ? createOAuthOwnerAuthenticator(oauthOwner) : undefined;
  const authenticateOAuthMcp = oauthMcp ? createOAuthMcpAuthenticator(oauthMcp) : undefined;
  const publicBetterAuth =
    betterAuth.audience?.startsWith('https://') && betterAuth.issuer?.startsWith('https://') ? betterAuth : undefined;
  const oauthResource = oauthMcp?.audience ?? publicBetterAuth?.mcpResource;
  const oauthAuthorizationServer = oauthMcp?.issuer ?? publicBetterAuth?.issuer;
  const oauthMcpMetadataUrl = oauthResource ? protectedResourceMetadataUrl(oauthResource) : undefined;
  const oauthMcpMetadata =
    oauthResource && oauthAuthorizationServer ? { resource: oauthResource, authorizationServer: oauthAuthorizationServer } : undefined;
  const corsAllowedOrigins = normalizeCorsOrigins(configuredCorsOrigins);
  const { assertAssignedProject, findAuthorizedProject } = access;

  const publicAuthorities = new Set(
    [oauthResource, oauthAuthorizationServer, betterAuth.issuer]
      .filter((url): url is string => typeof url === 'string')
      .map(url => new URL(url).host),
  );
  const checkRequestTarget = (request: IncomingMessage, mcp: boolean): void => {
    const rawPath = (request.url ?? '/').split('?', 1)[0] ?? '/';
    if (
      !rawPath.startsWith('/') ||
      rawPath.startsWith('//') ||
      Array.from(rawPath).some(character => character <= ' ' || character === '\x7f' || character === '\\')
    ) {
      throw httpFailure(400, 'INVALID_PATH', 'Request target must use an origin-relative path');
    }
    const host = request.headers.host;
    if (!host || /[\s,@/\\?#]/u.test(host)) throw httpFailure(400, 'HOST_INVALID', 'Request Host is invalid');
    let target: URL;
    try {
      target = new URL(`${requestProtocol(request, trustProxy)}//${host}`);
    } catch {
      throw httpFailure(400, 'HOST_INVALID', 'Request Host is invalid');
    }
    const published = publicationOrigin(request.socket);
    if (published && rawPath !== '/health/ready' && host !== published.host)
      throw httpFailure(403, 'HOST_DENIED', 'Unexpected publication host');
    const forwardedHost = request.headers['x-forwarded-host'];
    if (trustProxy && forwardedHost !== undefined && forwardedHost !== host) {
      throw httpFailure(400, 'HOST_INVALID', 'Forwarded Host does not match the request Host');
    }
    if (mcp && publicAuthorities.size > 0 && !publicAuthorities.has(target.host)) {
      throw httpFailure(403, 'MCP_HOST_DENIED', 'Request Host is not configured for MCP');
    }
  };
  const checkOrigin = (request: IncomingMessage, response: ServerResponse, isApiRoute: boolean, mcpStreamableRoute: boolean) => {
    checkRequestTarget(request, mcpStreamableRoute);
    const originHeader = request.headers.origin;
    const crossOrigin = originHeader !== undefined && !sameOrigin(request, trustProxy);
    if (isApiRoute && crossOrigin) {
      vary(response, 'Origin');
      vary(response, 'Access-Control-Request-Method');
      vary(response, 'Access-Control-Request-Headers');
      if (typeof originHeader !== 'string' || !corsAllowedOrigins.has(originHeader)) {
        throw httpFailure(403, 'CORS_ORIGIN_DENIED', 'Cross-origin API access is not configured for this origin');
      }
      if (request.headers.cookie !== undefined) {
        throw httpFailure(403, 'CORS_COOKIE_DENIED', 'Cross-origin API access requires bearer credentials without cookies');
      }
      response.setHeader('Access-Control-Allow-Origin', originHeader);
      if (mcpStreamableRoute) response.setHeader('Access-Control-Expose-Headers', 'MCP-Protocol-Version, WWW-Authenticate');
    }

    return crossOrigin;
  };
  const checkCorsPreflight = (request: IncomingMessage, response: ServerResponse, methods: readonly HTTPMethods[], mcp: boolean): void => {
    const requestedMethod = request.headers['access-control-request-method'];
    if (typeof requestedMethod !== 'string' || !methods.includes(requestedMethod.toUpperCase() as HTTPMethods)) {
      throw httpFailure(403, 'CORS_METHOD_DENIED', 'Cross-origin API method is not allowed');
    }
    const rawHeaders = request.headers['access-control-request-headers'];
    const requestedHeaders =
      typeof rawHeaders === 'string' && rawHeaders.trim() ? rawHeaders.split(',').map(header => header.trim().toLowerCase()) : [];
    const available = (header: string) => CORS_HEADERS.get(header) ?? (mcp ? MCP_CORS_HEADERS.get(header) : undefined);
    if (requestedHeaders.some(header => !available(header))) {
      throw httpFailure(403, 'CORS_HEADER_DENIED', 'Cross-origin API request headers are not allowed');
    }
    response.setHeader('Access-Control-Allow-Methods', requestedMethod.toUpperCase());
    if (requestedHeaders.length)
      response.setHeader('Access-Control-Allow-Headers', [...new Set(requestedHeaders)].map(available).join(', '));
  };
  const checkPathParams = (params: Record<string, string>): void => {
    for (const param of Object.values(params)) {
      if (
        Array.from(param).some(character => character < ' ' || character === '\x7f' || character === '/' || character === '\\') ||
        param === '.' ||
        param === '..'
      ) {
        throw httpFailure(400, 'INVALID_ID', 'Invalid route parameter');
      }
    }
  };
  const admitOwnerCookieSession = async (headers: Headers, write: boolean, members = false) => {
    let session: Awaited<ReturnType<typeof betterAuth.admitOwnerSession>>;
    try {
      session = await betterAuth.admitOwnerSession(headers, { write, fresh: false, members });
    } catch {
      throw httpFailure(503, 'OWNER_SESSION_UNAVAILABLE', 'Owner session verification is unavailable');
    }
    if (session.status === 403) throw httpFailure(403, 'OWNER_SESSION_DENIED', 'Owner session admission was denied');
    if (session.status !== 200 || !Number.isFinite(session.expiresAt) || session.expiresAt <= Date.now()) {
      throw httpFailure(401, 'UNAUTHORIZED', 'A valid owner session is required');
    }
    return session;
  };
  /** The stored assignment, read again for every decision. A user without one holds no permission. */
  const readMember = async (userId: string): Promise<MemberAccess> => {
    let access: MemberAccess | undefined;
    try {
      if (!memberAccess) throw new Error('Member authorization is not configured');
      access = await memberAccess.read(userId);
    } catch {
      throw httpFailure(503, 'MEMBER_AUTHORIZATION_UNAVAILABLE', 'Member permissions could not be read');
    }
    const found = access ?? { userId, active: true, createProjects: false, projects: new Map() };
    if (!found.active) throw httpFailure(403, 'MEMBER_SUSPENDED', 'This account is suspended');
    return found;
  };
  const assertMemberOperation = (access: MemberAccess, operationId: string | undefined, projectId: string): void => {
    const requirement = operationId ? memberRequirement(operationId) : undefined;
    const denied = () => httpFailure(403, 'MEMBER_OPERATION_DENIED', 'This operation is not permitted for this account');
    if (!requirement) throw denied();
    if (requirement === 'filtered') return;
    if (requirement === 'create') {
      if (!access.createProjects) throw denied();
      return;
    }
    // Hiding an unassigned work matches the response for a work that does not exist.
    if (!projectId || !hasPermission(access, projectId, 'read')) throw httpFailure(404, 'PROJECT_NOT_FOUND', 'Project was not found');
    if (requirement !== 'read-then-effect' && !hasPermission(access, projectId, requirement)) throw denied();
  };
  const admit: AdmitRequest = async (request, response, params, query, policy, deadline, declared, operationId) => {
    if (declared?.exactOrigin && !sameOrigin(request, trustProxy)) {
      throw httpFailure(403, 'CROSS_ORIGIN_REQUEST', 'The authentication operation requires the exact same origin');
    }
    const standaloneMcpRoute = policy === 'mcp';
    const mcpStreamableRoute = standaloneMcpRoute || policy === 'mcp-module';
    const needsAuth = policy !== 'public';
    const isRead = request.method === 'GET' || request.method === 'HEAD';
    let resolvedProjectId = params.projectId ?? '';
    // An explicit descriptor policy delegates to the existing action resolver.
    const declaredMcp = declared?.mcp;
    const authHeader = request.headers.authorization;
    const bearer = typeof authHeader === 'string' && /^bearer /iu.test(authHeader) ? authHeader.slice(7) : '';
    const challenge = (invalidToken = false) => {
      const header =
        mcpStreamableRoute && oauthMcpMetadataUrl
          ? mcpChallenge(oauthMcpMetadataUrl)
          : `Bearer realm="codexia"${invalidToken ? ', error="invalid_token"' : ''}`;
      response.setHeader('WWW-Authenticate', header);
    };
    const rejectOAuth = (error: unknown): never => {
      const failure =
        error instanceof OAuthAuthenticationError
          ? error
          : new OAuthAuthenticationError(401, 'OAUTH_TOKEN_INVALID', 'OAuth access token is invalid or unverifiable');
      if (failure.status === 401) challenge(true);
      throw httpFailure(failure.status, failure.code, failure.message);
    };
    let oauthPrincipal: ReturnType<NonNullable<typeof authenticateOAuthOwner>['authorize']> | undefined;
    let sessionOwnerId: string | undefined;
    let memberId: string | undefined;
    let streamAuthorization: EventStreamAuthorization | undefined;
    // Cookie credentials can only establish an author principal on author API routes.
    if (needsAuth && request.headers.cookie && (await betterAuth.hasSessionCookie(request.headers.cookie))) {
      if (authHeader !== undefined) {
        throw httpFailure(403, 'AMBIGUOUS_CREDENTIALS', 'Send only one authentication credential');
      }
      if (policy === 'api' || policy === 'persistence') {
        const session = await admitOwnerCookieSession(betterAuth.toHeaders(request.headers), !isRead, true);
        sessionOwnerId = session.ownerId;
        if (session.member) memberId = session.ownerId;
        const headers = betterAuth.toHeaders(request.headers);
        streamAuthorization = {
          expiresAt: session.expiresAt,
          sessionId: session.sessionId,
          ...(session.member ? { memberUserId: session.ownerId } : {}),
          revalidate: async () => void (await admitOwnerCookieSession(headers, false, true)),
        };
      }
    }
    // OAuth admission returns the verified identity and policy fields.
    let admittedMcpClient: OAuthMcpPrincipal | undefined;
    // The per-project Streamable HTTP route is the same MCP entrance as /mcp and admits only MCP clients.
    if (mcpStreamableRoute) {
      if (!oauthMcpMetadataUrl) throw httpFailure(503, 'MCP_OAUTH_UNAVAILABLE', 'Standalone MCP OAuth is not configured');
      if (!bearer || !authenticateOAuthMcp) {
        challenge();
        throw httpFailure(401, 'UNAUTHORIZED', 'MCP OAuth authentication required');
      }
    }
    if (needsAuth && bearer && (authenticateOAuthOwner || authenticateOAuthMcp)) {
      try {
        // Owner and MCP tokens have distinct audiences; only a token that fails owner verification can be an MCP token.
        const ownerClaims = mcpStreamableRoute
          ? undefined
          : await authenticateOAuthOwner?.verify(bearer).catch((error: unknown) => {
              if (authenticateOAuthMcp && error instanceof OAuthAuthenticationError && error.status === 401) return undefined;
              throw error;
            });
        if (ownerClaims && authenticateOAuthOwner) {
          const owner = authenticateOAuthOwner;
          const activeMember = async (subject: string) => (await betterAuth.isActiveMember?.(subject)) === true;
          const member = await activeMember(ownerClaims.subject);
          oauthPrincipal = owner.authorize(ownerClaims, member);
          if (member) memberId = oauthPrincipal.subject;
          streamAuthorization = {
            ...(member ? { memberUserId: oauthPrincipal.subject } : {}),
            revalidate: async () => {
              const claims = await owner.verify(bearer);
              owner.authorize(claims, await activeMember(claims.subject));
            },
            expiresAt: oauthPrincipal.expiresAt,
            oauthTokenId: oauthPrincipal.tokenId,
            oauthGrantId: oauthPrincipal.grantId,
            ...(oauthPrincipal.sessionId ? { sessionId: oauthPrincipal.sessionId } : {}),
          };
        } else if (authenticateOAuthMcp) {
          admittedMcpClient = await authenticateOAuthMcp.authorize(await authenticateOAuthMcp.verify(bearer));
          if (admittedMcpClient.member) memberId = admittedMcpClient.userId;
        }
      } catch (error) {
        rejectOAuth(error);
      }
    }
    if (standaloneMcpRoute && admittedMcpClient) {
      const requested = query.getAll('projectId');
      if (requested.length > 1 || requested[0] === '') {
        throw httpFailure(400, 'INVALID_PROJECT', 'Specify at most one projectId');
      }
      const assigned = admittedMcpClient.projectIds;
      const projectId = requested[0] ?? (assigned.length === 1 ? assigned[0] : undefined);
      if (!projectId)
        throw httpFailure(400, 'MCP_PROJECT_REQUIRED', 'Specify projectId when the OAuth client has several project assignments');
      assertAssignedProject(projectId, assigned);
      resolvedProjectId = projectId;
    }
    if (admittedMcpClient && policy === 'persistence') {
      throw httpFailure(403, 'OAUTH_MCP_PERSISTENCE_DENIED', 'Standalone MCP clients cannot use the direct persistence API');
    }
    deadline?.throwIfAborted();
    const ownerId = sessionOwnerId ?? oauthPrincipal?.subject;
    const isAuthor = ownerId !== undefined;
    const isBearer = Boolean(admittedMcpClient);
    // Replaced by every later read, so decisions after admission see the assignment as it is then.
    let member = needsAuth && memberId !== undefined ? await readMember(memberId) : undefined;
    const holds = (permission: MemberPermission): boolean => !member || hasPermission(member, resolvedProjectId, permission);
    const effectPermission = (effect: ActionDescriptor['effect']): MemberPermission => (effect === 'propose' ? 'propose' : 'read');
    const hasAuth = isAuthor || isBearer;
    // Without a selected work there is nothing to check yet: the handler restricts results to the assignment.
    const holdsEffect = (effect: ActionDescriptor['effect']): boolean => !resolvedProjectId || holds(effectPermission(effect));
    const effects = ['read', 'compute', 'propose'] as const;
    const requireMcpEffect = (effect: ActionDescriptor['effect']): void => {
      if (!holdsEffect(effect)) throw httpFailure(403, 'MEMBER_OPERATION_DENIED', 'This operation is not permitted for this account');
      if (!admittedMcpClient) return;
      const requiredScope = MCP_OAUTH_SCOPE_BY_EFFECT[effect];
      if (admittedMcpClient.scopes.includes(requiredScope)) return;
      if (oauthMcpMetadataUrl) response.setHeader('WWW-Authenticate', mcpChallenge(oauthMcpMetadataUrl, requiredScope));
      throw httpFailure(403, 'OAUTH_MCP_SCOPE_REQUIRED', `Access token does not grant ${requiredScope}`);
    };
    if (admittedMcpClient && (declaredMcp === 'read' || (!declared && isRead && !mcpStreamableRoute))) {
      requireMcpEffect('read');
    }
    if (!hasAuth && needsAuth) {
      challenge();
      throw httpFailure(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const requireAuthorSession = async (): Promise<string> => {
      if (!isAuthor) throw httpFailure(403, 'AUTHOR_SESSION_REQUIRED', 'An authenticated author identity is required');
      return member?.userId ?? 'owner';
    };
    /** An additional user's session or token must still be in force at the moment of a change. */
    const revalidateMemberCredential = async (): Promise<void> => {
      if (!member) return;
      try {
        await streamAuthorization?.revalidate?.();
      } catch (error) {
        if (error instanceof OAuthAuthenticationError) rejectOAuth(error);
        throw error;
      }
    };
    const authorizeActionProposal = async (): Promise<void> => {
      // Also reached by a background job after the response, when nothing else holds the assignment still.
      await revalidateMemberCredential();
      if (member) member = await readMember(member.userId);
      requireMcpEffect('propose');
      if (!isAuthor && !isBearer)
        throw httpFailure(403, 'AUTHOR_SESSION_REQUIRED', 'An authenticated author or bearer identity is required to propose changes');
    };
    const resolveNativeProposalActor = hasAuth
      ? async (): Promise<string> => {
          await authorizeActionProposal();
          // An MCP proposal is attributed to its client as well, so another client cannot replay its identity.
          if (admittedMcpClient) return `mcp:${admittedMcpClient.clientId}:${admittedMcpClient.userId}`;
          return member?.userId ?? 'owner';
        }
      : undefined;
    const withCoauthorGrant: WithCoauthorGrant | undefined =
      admittedMcpClient && authenticateOAuthMcp && betterAuth.withCoauthorGrant
        ? async action => {
            const change = () =>
              betterAuth.withCoauthorGrant(
                admittedMcpClient.clientId,
                resolvedProjectId,
                async revision => {
                  // Re-check the actual bearer in the same lock as revocation and grant mutations.
                  // Even a request already admitted when the mode changed cannot inherit the new grant.
                  const current = await authenticateOAuthMcp
                    .verify(bearer)
                    .then(claims => authenticateOAuthMcp.authorize(claims))
                    .catch(rejectOAuth);
                  // The member's own assignment bounds the client at the moment of the change.
                  if (current.member) {
                    member = await readMember(current.userId);
                    if (!hasPermission(member, resolvedProjectId, 'propose'))
                      throw httpFailure(403, 'MEMBER_OPERATION_DENIED', 'This operation is not permitted for this account');
                  }
                  assertAssignedProject(resolvedProjectId, current.projectIds);
                  if (!current.scopes.includes(MCP_OAUTH_SCOPE_BY_EFFECT.propose))
                    throw httpFailure(403, 'OAUTH_MCP_SCOPE_REQUIRED', 'Access token does not grant mcp:propose');
                  deadline?.throwIfAborted();
                  const mayManage = !current.member || (member !== undefined && hasPermission(member, resolvedProjectId, 'manage'));
                  if (revision === undefined) return action(undefined, mayManage);
                  return action(
                    {
                      subject: current.userId,
                      clientId: current.clientId,
                      grantRevision: revision,
                      assertActive: () => {
                        deadline?.throwIfAborted();
                        if (current.authorization.expiresAt <= Date.now())
                          throw httpFailure(401, 'OAUTH_TOKEN_EXPIRED', 'OAuth token expired during the change');
                      },
                    },
                    mayManage,
                  );
                },
                admittedMcpClient.userId,
              );
            // Same order as every other change: the member lock first, then the credential lock.
            return admittedMcpClient.member ? withMemberMutationLock(admittedMcpClient.userId, change) : change();
          }
        : undefined;
    const referencedProjects = new Set(resolvedProjectId ? [resolvedProjectId] : []);
    const requireCurrentMcpAssignment = async (projectIds: readonly string[] = []): Promise<void> => {
      if (!admittedMcpClient || !authenticateOAuthMcp) return;
      try {
        const assigned = await authenticateOAuthMcp.assignedProjects(admittedMcpClient.clientId, admittedMcpClient.userId);
        if (!resolvedProjectId && [...referencedProjects, ...projectIds].some(id => !assigned.includes(id)))
          throw httpFailure(403, 'OAUTH_MCP_CLIENT_NOT_ALLOWED', 'MCP client assignment changed during the request');
        for (const id of referencedProjects) assertAssignedProject(id, assigned);
        for (const id of projectIds) assertAssignedProject(id, assigned);
        for (const id of projectIds) referencedProjects.add(id);
      } catch (error) {
        if (!(error instanceof OAuthAuthenticationError)) throw error;
        rejectOAuth(error);
      }
    };
    if (needsAuth && lifecycle.shuttingDown && !isRead) {
      throw httpFailure(503, 'SHUTTING_DOWN', 'The server is draining and is not accepting new mutations');
    }
    if (admittedMcpClient && resolvedProjectId && !(await findAuthorizedProject(resolvedProjectId, admittedMcpClient.projectIds))) {
      throw httpFailure(404, 'PROJECT_NOT_FOUND', 'Project was not found');
    }
    if (admittedMcpClient && declaredMcp === 'deny') {
      throw httpFailure(403, 'AUTHOR_SESSION_REQUIRED', 'An authenticated author identity is required');
    }
    if (member) assertMemberOperation(member, operationId, resolvedProjectId);
    if (admittedMcpClient && declaredMcp === 'propose') requireMcpEffect('propose');
    /** Everything a handler derives from the assignment, taken from the latest read. */
    const assignmentView = () => ({
      member,
      allowedProjectIds: admittedMcpClient ? admittedMcpClient.projectIds : member ? permittedProjectIds(member) : undefined,
      canReviewPrivateChangeSets: isAuthor && holds('publish'),
      resolvePublishingAuthor: isAuthor && holds('publish') ? requireAuthorSession : undefined,
      mcpAllowedEffects:
        admittedMcpClient || member
          ? effects.filter(
              effect => (!admittedMcpClient || admittedMcpClient.scopes.includes(MCP_OAUTH_SCOPE_BY_EFFECT[effect])) && holdsEffect(effect),
            )
          : undefined,
    });
    /** Re-read inside the member's mutation lock, immediately before the handler changes anything. */
    const recheckMember = async () => {
      await revalidateMemberCredential();
      if (member) {
        member = await readMember(member.userId);
        assertMemberOperation(member, operationId, resolvedProjectId);
      }
      return assignmentView();
    };
    return {
      ...assignmentView(),
      recheckMember,
      projectId: resolvedProjectId,
      isAuthor,
      ownerId,
      isBearer,
      admittedMcpClient,
      streamAuthorization,
      requireMcpEffect,
      requireCurrentMcpAssignment,
      requireAuthorSession,
      authorizeActionProposal,
      resolveNativeProposalActor,
      ...(withCoauthorGrant ? { withCoauthorGrant } : {}),
      signal: requestScopes.signalFor(request, response),
    };
  };
  const admitLocalInferenceUpgrade = async (request: IncomingMessage, areModulesEnabled: () => boolean) => {
    const match = /^\/api\/projects\/([^/?#]+)\/local-inference$/u.exec(request.url ?? '');
    if (!match) throw httpFailure(404, 'NOT_FOUND', 'Route not found');
    if (request.headers.authorization !== undefined || !sameOrigin(request, trustProxy))
      throw httpFailure(403, 'CROSS_ORIGIN_REQUEST', 'Local inference requires a same-origin owner session');
    checkRequestTarget(request, true);
    let projectId: string;
    try {
      projectId = decodeURIComponent(match[1]);
    } catch {
      throw httpFailure(400, 'INVALID_ID', 'Invalid route parameter');
    }
    checkPathParams({ projectId });
    if (lifecycle.shuttingDown) throw httpFailure(503, 'SHUTTING_DOWN', 'The server is shutting down');
    const headers = betterAuth.toHeaders(request.headers);
    const session = await admitOwnerCookieSession(headers, false, true);
    const memberUserId = session.member ? session.ownerId : undefined;
    /** A member bridges its own device, for a work it may still read. */
    const assigned = async () => !memberUserId || hasPermission(await readMember(memberUserId), projectId, 'read');
    if (!areModulesEnabled() || !(await assigned()) || !(await findAuthorizedProject(projectId)))
      throw httpFailure(404, 'PROJECT_NOT_FOUND', 'Project was not found');
    if (lifecycle.shuttingDown) throw httpFailure(503, 'SHUTTING_DOWN', 'The server is shutting down');
    return {
      projectId,
      memberUserId,
      session,
      validateSession: async () => {
        const current = await betterAuth.admitOwnerSession(headers, { write: false, fresh: false, members: true });
        return current.status === 200 && (await assigned()) ? current : undefined;
      },
    };
  };
  const routeContexts = new WeakMap<FastifyRequest, Admission>();

  return {
    admit,
    admitLocalInferenceUpgrade,
    checkCorsPreflight,
    checkOrigin,
    checkPathParams,
    routeContexts,
    oauthMcpMetadata,
    oauthMcpMetadataUrl,
  };
}
