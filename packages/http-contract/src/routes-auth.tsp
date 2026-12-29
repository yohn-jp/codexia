import "@typespec/http";
import "@typespec/openapi";
using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace Codexia.Http;

@tag("auth-adapter") @useAuth(NoAuth)
@extension("x-codexia-admission", #{ kind: "auth" })
@route("/api/auth/codexia/auth-methods") @get @operationId("auth_methods_get")
op getAuthMethods(): AuthMethodsResponse | BetterAuthRateLimited;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true })
@extension("x-codexia-credential-policy", "Better Auth session cookie is checked against the configured owner subject. The cookie is not an OWNER-API bearer credential.")
@route("/api/auth/codexia/owner-session") @post @operationId("owner_session_confirm_post")
op confirmOwnerSession(
  @header("Origin") origin: string,
  @body body: OwnerSessionRequest,
): OwnerSessionResponse | { @statusCode _: 400; @header("Cache-Control") cacheControl: "no-store"; @body body: ApiError; } |
  { @statusCode _: 401; @header("Cache-Control") cacheControl: "no-store"; @body body: ApiError; } |
  { @statusCode _: 403; @header("Cache-Control") cacheControl: "no-store"; @body body: ApiError; };

model OAuthConsentContextRequest {
  oauth_query: string;
  ...Record<never>;
}

model OAuthConsentRow {
  id: string;
  clientId: string;
  scopes: string[];
  createdAt?: utcDateTime;
  updatedAt?: utcDateTime;
  ...Record<unknown>;
}

model OAuthConsentRowList is Array<OAuthConsentRow>;

@tag("auth-adapter")
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true })
@useAuth(OwnerSessionCookie)
@route("/api/auth/oauth2/consent-context") @post @operationId("auth_consent_context_post")
op getOAuthConsentContext(@body body: OAuthConsentContextRequest): OAuthConsentContextBody | { @statusCode _: 400; @body body: ApiError; } | { @statusCode _: 401; @body body: ApiError; } | { @statusCode _: 403; @body body: ApiError; } | JsonBodyRejected;

@tag("auth-adapter")
@extension("x-codexia-admission", #{ kind: "auth" })
@useAuth(OwnerSessionCookie)
@route("/api/auth/oauth2/get-consents") @get @operationId("auth_list_consents_get")
op listOAuthConsents(): OAuthConsentRowList | { @statusCode _: 401; @body body: ApiError; } | { @statusCode _: 403; @body body: ApiError; };

model OwnerSecurityIdentity {
  provider: "unavailable" | "unconfigured" | "staged" | "verified" | "active" | "disabled";
  clients: {
    @minLength(1) clientId: string;
    name: string;
    scopes: OwnerSecurityNonEmptyString[];
    redirectUris: OwnerSecurityNonEmptyString[];
    disabled: boolean;
  }[];
  consents: {
    @minLength(1) id: string;
    @minLength(1) clientId: string;
    scopes: OwnerSecurityNonEmptyString[];
    updatedAt: utcDateTime;
    @pattern("^[A-Za-z0-9_-]{43}$") revision: string;
  }[];
}

model OwnerConsentWithdrawalRequest {
  @minLength(1) id: string;
  @minLength(1) clientId: string;
  @minItems(1) scopes: OwnerSecurityNonEmptyString[];
  @pattern("^[A-Za-z0-9_-]{43}$") revision: string;
  ...Record<never>;
}

@minLength(1)
scalar OwnerSecurityNonEmptyString extends string;

model OwnerConsentWithdrawalReceipt {
  consentRemoved: true;
  grantRevoked: true;
}

model OwnerSecurityError {
  code: string;
  message: string;
}

model OwnerSecurityResponse<Status extends int32, Body> {
  @statusCode statusCode: Status;
  @header("Cache-Control") cacheControl: "no-store";
  @body body: Body;
}

model BetterAuthRateLimited {
  @statusCode statusCode: 429;
  @header("Cache-Control") cacheControl: "no-store";
  @header("X-Retry-After") retryAfter: string;
  @body body: { message: string; };
}

alias OwnerSecurityAdmissionFailure =
  | OwnerSecurityResponse<401, OwnerSecurityError>
  | OwnerSecurityResponse<403, OwnerSecurityError | ApiError>
  | BetterAuthRateLimited;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth" })
@route("/api/auth/codexia/owner-security/identity") @get @operationId("owner_security_identity_get")
op getOwnerSecurityIdentity():
  | OwnerSecurityResponse<200, OwnerSecurityIdentity>
  | OwnerSecurityAdmissionFailure
  | OwnerSecurityResponse<500, OwnerSecurityError>;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/revoke-consent") @post @operationId("owner_security_revoke_consent_post")
op revokeOwnerSecurityConsent(@header("Origin") origin: string, @body body: OwnerConsentWithdrawalRequest):
  | OwnerSecurityResponse<200, OwnerConsentWithdrawalReceipt>
  | OwnerSecurityAdmissionFailure
  | OwnerSecurityResponse<400, OwnerSecurityError | ApiError>
  | OwnerSecurityResponse<404, OwnerSecurityError>
  | OwnerSecurityResponse<409, OwnerSecurityError>
  | OwnerSecurityResponse<413, ApiError>
  | OwnerSecurityResponse<415, ApiError>
  | OwnerSecurityResponse<500, OwnerSecurityError>;

model OwnerOidcProvider {
  issuer: string;
  clientId: string;
  displayName: string;
  verified: boolean;
}

model OwnerOidcSummary {
  status: "unavailable" | "unconfigured" | "staged" | "verified" | "active" | "disabled";
  revision: int32;
  allowedOrigins: string[];
  callbackURL: url;
  active: OwnerOidcProvider | null;
  candidate: OwnerOidcProvider | null;
  disabled: boolean;
  lastCheckedAt: utcDateTime | null;
  operationId: string | null;
}

model OwnerOidcCommand {
  @format("uuid") operationId: string;
  @minValue(0) revision: int32;
  ...Record<never>;
}

model OwnerOidcStageRequest {
  @format("uuid") operationId: string;
  @minValue(0) revision: int32;
  issuer: url;
  @minLength(1) @maxLength(512) clientId: string;
  @minLength(16) @maxLength(1024) clientSecret: string;
  ...Record<never>;
}

model OwnerOidcRemoveRequest {
  @format("uuid") operationId: string;
  @minValue(0) revision: int32;
  target: "candidate" | "active";
  ...Record<never>;
}

/** `url` is null when this operation identity already started its verification. */
model OwnerOidcLinkStarted {
  url: url | null;
}

alias OwnerOidcMutationFailure =
  | OwnerSecurityAdmissionFailure
  | OwnerSecurityResponse<400, OwnerSecurityError | ApiError>
  | OwnerSecurityResponse<404, OwnerSecurityError>
  | OwnerSecurityResponse<409, OwnerSecurityError>
  | OwnerSecurityResponse<412, OwnerSecurityError>
  | OwnerSecurityResponse<413, ApiError>
  | OwnerSecurityResponse<415, ApiError>
  | OwnerSecurityResponse<500, OwnerSecurityError>;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth" })
@route("/api/auth/codexia/owner-security/oidc") @get @operationId("owner_oidc_get")
op getOwnerOidc():
  | OwnerSecurityResponse<200, OwnerOidcSummary>
  | OwnerSecurityAdmissionFailure
  | OwnerSecurityResponse<500, OwnerSecurityError>;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/oidc/stage") @post @operationId("owner_oidc_stage_post")
op stageOwnerOidc(@header("Origin") origin: string, @body body: OwnerOidcStageRequest):
  | OwnerSecurityResponse<200, OwnerOidcSummary>
  | OwnerOidcMutationFailure;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/oidc/link") @post @operationId("owner_oidc_link_start_post")
op linkOwnerOidc(@header("Origin") origin: string, @body body: OwnerOidcCommand):
  | OwnerSecurityResponse<200, OwnerOidcLinkStarted>
  | OwnerOidcMutationFailure;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/oidc/activate") @post @operationId("owner_oidc_activate_post")
op activateOwnerOidc(@header("Origin") origin: string, @body body: OwnerOidcCommand):
  | OwnerSecurityResponse<200, OwnerOidcSummary>
  | OwnerOidcMutationFailure;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/oidc/disable") @post @operationId("owner_oidc_disable_post")
op disableOwnerOidc(@header("Origin") origin: string, @body body: OwnerOidcCommand):
  | OwnerSecurityResponse<200, OwnerOidcSummary>
  | OwnerOidcMutationFailure;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/oidc/remove") @post @operationId("owner_oidc_remove_post")
op removeOwnerOidc(@header("Origin") origin: string, @body body: OwnerOidcRemoveRequest):
  | OwnerSecurityResponse<200, OwnerOidcSummary>
  | OwnerOidcMutationFailure;

model OwnerSetupKeyInput {
  @pattern("^[A-Za-z0-9_-]{43}$")
  key: string;
  ...Record<never>;
}

const OWNER_SETUP_TRANSACTION_HEADER = "x-codexia-setup-transaction";

model OwnerSetupProfileInput {
  @minLength(1)
  @maxLength(120)
  name: string;

  @format("email")
  @maxLength(254)
  email: string;
  ...Record<never>;
}

model OwnerSetupTransaction {
  transaction: string;
  ...Record<never>;
}

model OwnerSetupState {
  state: "waiting" | "setup-pending" | "expired" | "blocked" | "active";
  ...Record<never>;
}

model OwnerSetupEnrolled {
  state: "owner-enrolled";
  clientsReady: boolean;
  ...Record<never>;
}

union OwnerSetupStatusResponse {
  SetupState: OwnerSetupState,
  OwnerEnrolled: OwnerSetupEnrolled,
}

model OwnerSetupCompleted {
  state: "owner-enrolled";
  clientsReady: true;
  sessionConfirmed: boolean;
  ...Record<never>;
}

model OwnerSetupSuccess<Body> {
  @statusCode statusCode: 200;
  @header("Cache-Control") cacheControl: "no-store";
  @body body: Body;
}

model OwnerSetupError {
  code: "SETUP_SAME_ORIGIN_REQUIRED" | "SETUP_KEY_INVALID" | "SETUP_TRANSACTION_INVALID" | "SETUP_PROFILE_INVALID" |
    "SETUP_CLOSED" | "SETUP_REQUEST_INVALID" | "SETUP_RATE_LIMIT" | "SETUP_UNAVAILABLE" | "SETUP_ONLY";
  ...Record<never>;
}

model OwnerSetupInvalid {
  @statusCode statusCode: 400;
  @header("Cache-Control") cacheControl: "no-store";
  @body body: OwnerSetupError;
}

model OwnerSetupDenied {
  @statusCode statusCode: 403;
  @header("Cache-Control") cacheControl: "no-store";
  @body body: OwnerSetupError;
}

model OwnerSetupBodyTooLarge {
  @statusCode statusCode: 413;
  @header("Cache-Control") cacheControl: "no-store";
  @body body: OwnerSetupError;
}

model OwnerSetupRateLimited {
  @statusCode statusCode: 429;
  @header("Cache-Control") cacheControl: "no-store";
  @header("Retry-After") retryAfter: string;
  @body body: OwnerSetupError;
}

model OwnerSetupUnavailable {
  @statusCode statusCode: 503;
  @header("Cache-Control") cacheControl: "no-store";
  @body body: OwnerSetupError;
}

model OwnerSetupReadinessUnavailableBody {
  code: "SETUP_UNAVAILABLE";
  ...Record<never>;
}

model OwnerSetupReadinessUnavailable {
  @statusCode statusCode: 503;
  @header("Cache-Control") cacheControl: "no-store";
  @body body: OwnerSetupReadinessUnavailableBody;
}

@tag("auth-adapter") @useAuth(NoAuth)
@extension("x-codexia-admission", #{ kind: "auth" })
@route("/api/auth/codexia/setup/status") @get @operationId("owner_setup_status_get")
op getOwnerSetupStatus(): OwnerSetupSuccess<OwnerSetupStatusResponse> | OwnerSetupDenied | OwnerSetupRateLimited | OwnerSetupUnavailable;

@tag("auth-adapter") @useAuth(NoAuth)
@extension("x-codexia-admission", #{ kind: "setup" })
@route("/api/auth/codexia/setup/authorize") @post @operationId("owner_setup_authorize_post")
op authorizeOwnerSetup(@body body: OwnerSetupKeyInput):
  OwnerSetupSuccess<OwnerSetupTransaction> | OwnerSetupInvalid | OwnerSetupDenied | OwnerSetupBodyTooLarge |
  OwnerSetupRateLimited | OwnerSetupUnavailable;

@tag("auth-adapter") @useAuth(NoAuth)
@extension("x-codexia-admission", #{ kind: "setup" })
@route("/api/auth/codexia/setup/profile") @post @operationId("owner_setup_profile_post")
op setOwnerSetupProfile(
  @header(OWNER_SETUP_TRANSACTION_HEADER) transaction: string,
  @body body: OwnerSetupProfileInput,
): OwnerSetupSuccess<OwnerSetupTransaction> | OwnerSetupInvalid | OwnerSetupDenied | OwnerSetupBodyTooLarge |
  { @statusCode statusCode: 409; @header("Cache-Control") cacheControl: "no-store"; @body body: OwnerSetupError; } |
  OwnerSetupUnavailable;

@tag("auth-adapter") @useAuth(NoAuth)
@extension("x-codexia-admission", #{ kind: "setup" })
@route("/api/auth/codexia/setup/complete") @post @operationId("owner_setup_complete_post")
op completeOwnerSetup(
  @header(OWNER_SETUP_TRANSACTION_HEADER) transaction: string,
  @body body: Record<never>,
): OwnerSetupSuccess<OwnerSetupCompleted> | OwnerSetupInvalid | OwnerSetupDenied | OwnerSetupBodyTooLarge | OwnerSetupUnavailable;

union DelegationMode { "deny", "propose", "apply" }
union ProposalOnlyMode { "deny", "propose" }
model ProjectDelegation {
  compute: boolean;
  effects: {
    manuscript: DelegationMode;
    structure: DelegationMode;
    metadata: DelegationMode;
    `project-settings`: DelegationMode;
    settings: ProposalOnlyMode;
    migration: ProposalOnlyMode;
  };
}
model McpClientGrant {
  clientId: string;
  delegations: Record<ProjectDelegation>;
}

model McpClientList {
  revision: int32;
  clients: McpClientGrant[];
}

model McpClientSetRequest {
  @minLength(1) @maxLength(2048) clientId: string;
  delegations: Record<ProjectDelegation>;
  @minValue(0) revision: int32;
  ...Record<never>;
}

@format("uuid") scalar McpProjectId extends string;

model McpClientRemoveRequest {
  @minLength(1) @maxLength(2048) clientId: string;
  @minValue(0) revision: int32;
  ...Record<never>;
}

alias McpClientMutationFailure =
  | OwnerSecurityAdmissionFailure
  | OwnerSecurityResponse<400, OwnerSecurityError | ApiError>
  | OwnerSecurityResponse<404, OwnerSecurityError>
  | OwnerSecurityResponse<412, OwnerSecurityError>
  | OwnerSecurityResponse<413, ApiError>
  | OwnerSecurityResponse<415, ApiError>
  | OwnerSecurityResponse<500, OwnerSecurityError>
  | OwnerSecurityResponse<503, OwnerSecurityError>;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth" })
@route("/api/auth/codexia/owner-security/mcp-clients") @get @operationId("mcp_clients_get")
op getMcpClients():
  | OwnerSecurityResponse<200, McpClientList>
  | OwnerSecurityAdmissionFailure
  | OwnerSecurityResponse<500, OwnerSecurityError>;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/mcp-clients/set") @post @operationId("mcp_clients_set_post")
op setMcpClient(@header("Origin") origin: string, @body body: McpClientSetRequest):
  | OwnerSecurityResponse<200, McpClientList>
  | McpClientMutationFailure;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/mcp-clients/remove") @post @operationId("mcp_clients_remove_post")
op removeMcpClient(@header("Origin") origin: string, @body body: McpClientRemoveRequest):
  | OwnerSecurityResponse<200, McpClientList>
  | McpClientMutationFailure;

model MemberProjectGrant {
  projectId: McpProjectId;
  @minItems(1) @maxItems(6) permissions: MemberPermission[];
  ...Record<never>;
}

model MemberSummary {
  userId: string;
  name: string;
  email: string;
  issuer: string;
  subject: string;
  active: boolean;
  createProjects: boolean;
  projects: MemberProjectGrant[];
}

model MemberInvitationSummary {
  invitationId: string;
  issuer: string;
  email: string | null;
  subject: string | null;
  expiresAt: utcDateTime;
}

model MemberList {
  members: MemberSummary[];
  invitations: MemberInvitationSummary[];
}

/** Exactly one of email or subject names the intended recipient. */
model MemberInviteRequest {
  @maxLength(320) email?: string;
  @minLength(1) @maxLength(255) subject?: string;
  @minValue(1) @maxValue(720) expiresInHours?: int32;
  ...Record<never>;
}

model MemberInvitationCreated {
  invitationId: string;
  /** Shown once; the token is stored only as a digest. */
  url: string;
  expiresAt: utcDateTime;
}

model MemberInvitationRevokeRequest {
  @minLength(1) @maxLength(64) invitationId: string;
  ...Record<never>;
}

model MemberAccessRequest {
  @minLength(1) @maxLength(255) userId: string;
  createProjects: boolean;
  @maxItems(500) projects: MemberProjectGrant[];
  ...Record<never>;
}

model MemberStatusRequest {
  @minLength(1) @maxLength(255) userId: string;
  active: boolean;
  ...Record<never>;
}

model MemberSessionsRevokeRequest {
  @minLength(1) @maxLength(255) userId: string;
  ...Record<never>;
}

model MemberMcpDelegation {
  clientId: string;
  delegations: Record<ProjectDelegation>;
}

model MemberMcpDelegationList {
  availableClientIds: string[];
  clients: MemberMcpDelegation[];
}

model MemberMcpSetRequest {
  @minLength(1) @maxLength(2048) clientId: string;
  delegations: Record<ProjectDelegation>;
  ...Record<never>;
}

model MemberMcpRemoveRequest {
  @minLength(1) @maxLength(2048) clientId: string;
  ...Record<never>;
}

model InvitationStartRequest {
  @minLength(1) @maxLength(128) token: string;
  ...Record<never>;
}

model InvitationStarted {
  url: string;
}

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth" })
@route("/api/auth/codexia/owner-security/members") @get @operationId("members_get")
op getMembers():
  | OwnerSecurityResponse<200, MemberList>
  | OwnerSecurityAdmissionFailure
  | OwnerSecurityResponse<500, OwnerSecurityError>;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/members/invite") @post @operationId("members_invite_post")
op inviteMember(@header("Origin") origin: string, @body body: MemberInviteRequest):
  | OwnerSecurityResponse<200, MemberInvitationCreated>
  | McpClientMutationFailure;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/members/invitation-revoke") @post @operationId("members_invitation_revoke_post")
op revokeMemberInvitation(@header("Origin") origin: string, @body body: MemberInvitationRevokeRequest):
  | OwnerSecurityResponse<200, MemberList>
  | McpClientMutationFailure;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/members/access") @post @operationId("members_access_post")
op setMemberAccess(@header("Origin") origin: string, @body body: MemberAccessRequest):
  | OwnerSecurityResponse<200, MemberList>
  | McpClientMutationFailure;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/members/status") @post @operationId("members_status_post")
op setMemberStatus(@header("Origin") origin: string, @body body: MemberStatusRequest):
  | OwnerSecurityResponse<200, MemberList>
  | McpClientMutationFailure;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true, reauth: "fresh" })
@route("/api/auth/codexia/owner-security/members/revoke-sessions") @post @operationId("members_sessions_revoke_post")
op revokeMemberSessions(@header("Origin") origin: string, @body body: MemberSessionsRevokeRequest):
  | OwnerSecurityResponse<200, MemberList>
  | McpClientMutationFailure;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth" })
@route("/api/auth/codexia/member/mcp-clients") @get @operationId("member_mcp_clients_get")
op getMemberMcpClients():
  | OwnerSecurityResponse<200, MemberMcpDelegationList>
  | OwnerSecurityAdmissionFailure
  | OwnerSecurityResponse<500, OwnerSecurityError>;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true })
@route("/api/auth/codexia/member/mcp-clients/set") @post @operationId("member_mcp_clients_set_post")
op setMemberMcpClient(@header("Origin") origin: string, @body body: MemberMcpSetRequest):
  | OwnerSecurityResponse<200, MemberMcpDelegationList>
  | McpClientMutationFailure;

@tag("auth-adapter") @useAuth(OwnerSessionCookie)
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true })
@route("/api/auth/codexia/member/mcp-clients/remove") @post @operationId("member_mcp_clients_remove_post")
op removeMemberMcpClient(@header("Origin") origin: string, @body body: MemberMcpRemoveRequest):
  | OwnerSecurityResponse<200, MemberMcpDelegationList>
  | McpClientMutationFailure;

/** Unauthenticated: the unguessable token selects an invitation; the verified OIDC identity still has to match it. */
@tag("auth-adapter")
@extension("x-codexia-admission", #{ kind: "auth", exactOrigin: true })
@route("/api/auth/codexia/invitation/start") @post @operationId("member_invitation_start_post")
op startMemberInvitation(@header("Origin") origin: string, @body body: InvitationStartRequest):
  | OwnerSecurityResponse<200, InvitationStarted>
  | McpClientMutationFailure;
