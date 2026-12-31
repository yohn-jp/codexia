/**
 * Cookie-only transport for public authentication entrypoint capabilities.
 * This file deliberately has no dependency on the author API transport, session
 * state, bearer credentials, or native runtime adapters.
 */
export interface GeneratedAuthMethodsOptions extends RequestInit {
  readonly fetcher?: typeof fetch;
  readonly schema?: { safeParse(value: unknown): { success: boolean } };
}

export async function generatedAuthMethodsFetch<T>(path: string, { fetcher, schema, ...init }: GeneratedAuthMethodsOptions): Promise<T> {
  if (path !== '/api/auth/codexia/auth-methods' && path !== '/api/auth/codexia/invitation/start') {
    throw new TypeError(`Unexpected public auth endpoint: ${path}`);
  }
  if (!schema) throw new TypeError('Generated auth methods schema is required');

  const headers = new Headers(init.headers);
  if (!headers.has('accept')) headers.set('accept', 'application/json');
  headers.delete('authorization');
  const response = await (fetcher ?? fetch)(path, {
    ...init,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  });
  return readApiResponse<T>(response, (value): value is T => schema.safeParse(value).success);
}

import { readApiResponse } from './api-error';
