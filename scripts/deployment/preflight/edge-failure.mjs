// Edge observation failure is never absence. Only a fixed, secret-free class is kept so an
// operator can tell denial, challenge, transport, invalid evidence and contradiction apart.
// The input error text (endpoint, status evidence, response) is never returned.
export function classifyEdgeFailure(error) {
  const message = error instanceof Error ? error.message : '';
  if (/^ACCESS_DENIED\b/u.test(message) || /\(HTTP (401|403)\)/u.test(message)) return 'edge-access-denied';
  if (/^EDGE_CHALLENGE\b/u.test(message)) return 'edge-challenge';
  if (/^IDENTITY_UNAVAILABLE\b/u.test(message) || /\(HTTP \d{3}\)/u.test(message)) return 'edge-upstream-error';
  if (
    /^(?:IDENTITY_INVALID_JSON\b|Invalid protected backend identity)/u.test(message) ||
    /could not be verified|pagination exceeded/u.test(message) ||
    error?.name === 'AssertionError'
  )
    return 'edge-invalid-evidence';
  if (/contradicts/u.test(message)) return 'edge-contradiction';
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || /fetch failed|timed? ?out/iu.test(message))
    return 'edge-unreachable';
  return 'edge-unclassified';
}
