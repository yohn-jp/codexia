import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyReply } from 'fastify';
import { httpFailure, requestProtocol } from './http-support.js';

// Conversions between Node/Fastify transport objects and the Web Request/Response used by modules and Better Auth.

const MODULE_FORBIDDEN_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'content-security-policy',
  'x-frame-options',
  'x-content-type-options',
  'referrer-policy',
  'cache-control',
  'connection',
  'keep-alive',
  'content-length',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export async function serveModuleResponse(
  response: Response,
  raw: ServerResponse,
  signal: AbortSignal,
  publicResponse = false,
): Promise<void> {
  if (response.status < 200 || response.status > 599)
    throw httpFailure(502, 'MODULE_HTTP_INVALID_RESPONSE', 'Module returned an invalid HTTP response');
  response.headers.forEach((value, key) => {
    if (publicResponse && key.toLowerCase() === 'referrer-policy' && value.trim().toLowerCase() === 'no-referrer') {
      raw.setHeader(key, 'no-referrer');
      return;
    }
    if (!MODULE_FORBIDDEN_RESPONSE_HEADERS.has(key.toLowerCase()) && !key.toLowerCase().startsWith('access-control-'))
      raw.setHeader(key, value);
  });
  raw.statusCode = response.status;
  if (response.body === null) {
    raw.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body as never), raw, { signal });
}

export function createWebRequest(
  request: IncomingMessage,
  body: unknown,
  signal: AbortSignal,
  trustProxy: boolean,
  relativePath?: string,
): Request {
  const method = request.method ?? 'GET';
  const host = request.headers.host ?? 'localhost';
  const originalUrl = new URL(request.url ?? '/', `${requestProtocol(request, trustProxy)}//${host}`);
  if (relativePath !== undefined) originalUrl.pathname = `/${relativePath.replace(/^\/+/, '')}`;
  const url = originalUrl.href;
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (
      value === undefined ||
      ['host', 'connection', 'content-length', 'transfer-encoding', 'cookie', 'authorization', 'proxy-authorization'].includes(
        name.toLowerCase(),
      )
    )
      continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  const init: RequestInit = { method, headers, signal };
  if (body !== undefined && !['GET', 'HEAD'].includes(method)) init.body = JSON.stringify(body);
  return new Request(url, init);
}

export async function sendWebResponse(
  reply: FastifyReply,
  response: Response,
  headers: Record<string, string | string[]> = Object.fromEntries(response.headers),
): Promise<void> {
  reply.code(response.status).headers(headers);
  for (const name of ['connection', 'transfer-encoding', 'content-length']) reply.removeHeader(name);
  await reply.send(response.body ? Readable.fromWeb(response.body as never) : undefined);
}
