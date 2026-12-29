import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ActionDescriptor, LocalInference } from '@codexia/contracts';
import type { CoauthorGrant } from '@codexia/core';
import type { ActionHostContext, ModuleRuntime } from '@codexia/module-runtime';
import type { FastifyReply } from 'fastify';
import type { EventStreamAuthorization } from '../auth-credentials.js';
import type { ContractAdmission } from '../http-contract.js';
import type { MemberAccess } from '../member-access.js';
import type { OAuthMcpPrincipal } from '../oauth-mcp.js';

// Contracts between request admission and the handlers it dispatches to.

export type AdmissionPolicy = 'public' | 'api' | 'persistence' | 'mcp' | 'mcp-module';

export type RuntimeHttpHost = ModuleRuntime & {
  metadata?: () => unknown;
  invokeHttp?: (
    id: string,
    contributionId: string,
    request: Request,
    host: ActionHostContext,
    localInference?: LocalInference,
  ) => Promise<Response>;
};

/** Identity, authorization closures and cancellation produced by one successful admission. */
/** A write grant is never supplied by a tool caller; execution is bracketed by the owner auth writer lock. */
export type WithCoauthorGrant = <T>(
  /** `mayManage` is false for an additional user who may not change the work's settings. */
  action: (grant: CoauthorGrant | undefined, mayManage: boolean) => Promise<T>,
) => Promise<T>;

export interface AdmittedRequest {
  /** Set for an additional user; the owner is unrestricted and has none. */
  member: MemberAccess | undefined;
  /** Projects this principal may read; undefined for the owner. */
  allowedProjectIds: readonly string[] | undefined;
  /** Re-reads the assignment, re-authorizes the operation and returns what the handler derives from it. */
  recheckMember: () => Promise<
    Pick<AdmittedRequest, 'member' | 'allowedProjectIds' | 'canReviewPrivateChangeSets' | 'mcpAllowedEffects' | 'resolvePublishingAuthor'>
  >;
  projectId: string;
  isAuthor: boolean;
  ownerId: string | undefined;
  isBearer: boolean;
  canReviewPrivateChangeSets: boolean;
  admittedMcpClient: OAuthMcpPrincipal | undefined;
  streamAuthorization: EventStreamAuthorization | undefined;
  mcpAllowedEffects: readonly ActionDescriptor['effect'][] | undefined;
  requireMcpEffect: (effect: ActionDescriptor['effect']) => void;
  /** Revalidates the selected and previously referenced projects; additionally checks and remembers new references. */
  requireCurrentMcpAssignment: (projectIds?: readonly string[]) => Promise<void>;
  requireAuthorSession: () => Promise<string>;
  authorizeActionProposal: () => Promise<void>;
  resolveNativeProposalActor: (() => Promise<string>) | undefined;
  resolvePublishingAuthor: (() => Promise<string>) | undefined;
  withCoauthorGrant?: WithCoauthorGrant;
  signal: AbortSignal;
}

export type AdmitRequest = (
  request: IncomingMessage,
  response: ServerResponse,
  params: Record<string, string>,
  query: URLSearchParams,
  policy: AdmissionPolicy,
  deadline?: AbortSignal,
  declared?: ContractAdmission,
  /** Contract operation; members are admitted to classified operations only. */
  operationId?: string,
) => Promise<AdmittedRequest>;

export type Admission = AdmittedRequest & {
  params: Record<string, string>;
  query: URLSearchParams;
  crossOrigin: boolean;
};

export type SendJson = (status: number, value: unknown) => void;

export type Handler = (
  context: Admission & {
    request: IncomingMessage;
    response: ServerResponse;
    reply: FastifyReply;
    parsedBody: unknown;
    json: SendJson;
    reject: (status: number, code: string, message: string) => void;
  },
) => Promise<void>;
