/** External MCP endpoint of this installation, on the same public origin as the console. */
export function mcpEndpointUrl(origin: string, projectId?: string): string {
  const url = new URL('/mcp', origin);
  if (projectId !== undefined) url.searchParams.set('projectId', projectId);
  return url.href;
}

/**
 * Observe publication as an external client does: without the console's cookies and without following redirects.
 * Only a published endpoint reaches the API, whose bearer challenge names the protected resource metadata; the
 * management gateway redirects or denies an unpublished path.
 */
export async function probeMcpPublication(fetcher: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await fetcher('/mcp', {
      method: 'POST',
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    return response.status === 401 && (response.headers.get('www-authenticate')?.includes('resource_metadata=') ?? false);
  } catch {
    return false;
  }
}
