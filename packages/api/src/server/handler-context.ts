import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ActionDescriptor, LocalInference } from '@codexia/contracts';
import type { ActionHostContext, ModuleRuntime } from '@codexia/module-runtime';
import type { ChangeSetResult } from '@codexia/persistence-contracts';
import type { FastifyReply } from 'fastify';
import type { EventStreamAuthorization } from '../auth-credentials.js';
import type { ContractAdmission } from '../http-contract.js';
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
export type WithCoauthorGrant = (
  action: (
    grant: { subject: string; clientId: string; grantRevision: number; assertActive: () => void } | undefined,
  ) => Promise<ChangeSetResult>,
) => Promise<ChangeSetResult>;

export interface AdmittedRequest {
  projectId: string;
  isAuthor: boolean;
  ownerId: string | undefined;
  isBearer: boolean;
  canReviewPrivateChangeSets: boolean;
  admittedMcpClient: OAuthMcpPrincipal | undefined;
  streamAuthorization: EventStreamAuthorization | undefined;
  mcpAllowedEffects: readonly ActionDescriptor['effect'][] | undefined;
  requireMcpEffect: (effect: ActionDescriptor['effect']) => void;
  /** Re-reads the MCP client's stored permission before a later stage or result of this request. */
  requireCurrentMcpAssignment: () => Promise<void>;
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
