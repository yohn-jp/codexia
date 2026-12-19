import type { IncomingMessage, ServerResponse } from 'node:http';
import { httpContractHeaderWireName } from '../http-contract.js';
import { OAUTH_MCP_SCOPES } from '../oauth-mcp.js';
import { publicationOrigin } from './publication.js';

// Pure HTTP request/response helpers shared by the single admission path in server.ts.
export const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
export const POSTGRES_REVISION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export interface HttpFailure {
  status: number;
  code: string;
  message: string;
}

export function httpFailure(status: number, code: string, message: string): HttpFailure {
  return { status, code, message };
}

/** Read a path parameter that the route pattern guarantees; a missing value is a malformed request. */
export function requirePathParam(params: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = params[name];
  if (value === undefined) throw httpFailure(400, 'INVALID_PATH_PARAMETER', `Path parameter ${name} is required`);
  return value;
}

export function mcpChallenge(metadataUrl: string, requiredScope?: string): string {
  return `Bearer ${[
    ...(requiredScope ? ['error="insufficient_scope"'] : []),
    `resource_metadata="${metadataUrl}"`,
    `scope="${requiredScope ?? OAUTH_MCP_SCOPES.join(' ')}"`,
  ].join(', ')}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function requestPath(request: IncomingMessage): string {
  return new URL(request.url ?? '/', 'http://localhost').pathname;
}

export function requestProtocol(request: IncomingMessage, trustProxy: boolean): 'http:' | 'https:' {
  if (publicationOrigin(request.socket)) return 'https:';
  if (trustProxy) {
    const forwarded = request.headers['x-forwarded-proto'];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',', 1)[0]?.trim();
    if (first === 'https') return 'https:';
  }
  return (request.socket as typeof request.socket & { encrypted?: boolean }).encrypted ? 'https:' : 'http:';
}

export function sameOrigin(request: IncomingMessage, trustProxy: boolean): boolean {
  const origin = request.headers.origin;
  const host = request.headers.host;
  if (typeof origin !== 'string' || typeof host !== 'string') return false;
  try {
    const parsed = new URL(origin);
    const target = new URL(`${requestProtocol(request, trustProxy)}//${host}`);
    return parsed.origin === target.origin && parsed.pathname === '/' && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}

export const CORS_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
export const VERSION_PATHS = ['/api/version', '/api/browser/version'];
const RECENT_ACTIVITY_ORDER_WIRE_NAME = httpContractHeaderWireName('project_recent_activity_put');
export const RECENT_ACTIVITY_ORDER_HEADER = RECENT_ACTIVITY_ORDER_WIRE_NAME.toLowerCase();
export const CORS_HEADERS = new Map([
  ['authorization', 'Authorization'],
  ['content-type', 'Content-Type'],
  ['idempotency-key', 'Idempotency-Key'],
  ['x-client-id', 'X-Client-Id'],
  [RECENT_ACTIVITY_ORDER_HEADER, RECENT_ACTIVITY_ORDER_WIRE_NAME],
  ['prefer', 'Prefer'],
]);
export const MCP_CORS_HEADERS = new Map([
  ['mcp-protocol-version', 'MCP-Protocol-Version'],
  ['mcp-method', 'Mcp-Method'],
  ['mcp-name', 'Mcp-Name'],
]);

export function normalizeCorsOrigins(origins: readonly string[] | undefined): ReadonlySet<string> {
  const normalized = new Set<string>();
  for (const origin of origins ?? []) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error('CORS origins must be exact normalized HTTPS origins');
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== origin ||
      parsed.hostname.includes('*') ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      normalized.has(origin)
    ) {
      throw new Error('CORS origins must be unique exact normalized HTTPS origins');
    }
    normalized.add(origin);
  }
  return normalized;
}

export function vary(response: ServerResponse, value: string): void {
  const current = response.getHeader('Vary');
  const values = new Set(
    (Array.isArray(current) ? current.join(',') : String(current ?? ''))
      .split(',')
      .map(item => item.trim())
      .filter(Boolean),
  );
  values.add(value);
  response.setHeader('Vary', [...values].join(', '));
}

export function setSecurityHeaders(response: ServerResponse, styleNonce: string): void {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'same-origin');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader(
    'Content-Security-Policy',
    `default-src 'self'; style-src 'self' 'nonce-${styleNonce}' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; style-src-attr 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
  );
  response.setHeader('Cache-Control', 'no-store');
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

export function serializeParsedJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== 'string') throw httpFailure(400, 'INVALID_JSON', 'Request body must be a JSON value');
  return serialized;
}

export function isHttpFailure(error: unknown): error is HttpFailure {
  return isRecord(error) && typeof error.status === 'number' && typeof error.code === 'string' && typeof error.message === 'string';
}

export function sendError(response: ServerResponse, error: unknown): void {
  if (isHttpFailure(error)) {
    sendJson(response, error.status, { error: error.message, code: error.code });
    return;
  }
  console.error('Unhandled Codexia API error', error);
  sendJson(response, 500, { error: 'Internal server error', code: 'INTERNAL_ERROR' });
}

export function isPostgresRevisionId(value: unknown): value is string {
  return typeof value === 'string' && POSTGRES_REVISION_ID.test(value);
}

export function queryOf(request: IncomingMessage): URLSearchParams {
  return new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`).searchParams;
}

export function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Reflect.ownKeys(value).every(key => typeof key === 'string' && allowed.has(key));
}

export function boundedInt(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value === '') return fallback;
  if (!/^\d+$/u.test(value)) throw httpFailure(400, 'INVALID_LIMIT', 'Limit must be a positive integer');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    throw httpFailure(400, 'INVALID_LIMIT', `Limit must be from ${min} to ${max}`);
  return parsed;
}
