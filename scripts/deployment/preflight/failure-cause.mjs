// A stopped lifecycle operation names only a fixed, secret-free cause class next to its stage. The input error text
// (paths, endpoints, evidence values, responses) is never returned or printed.
export function classifyPreflightFailure(error) {
  const message = error instanceof Error ? error.message : '';
  if (/^Stale or future deployment observation/u.test(message)) return 'stale-observation';
  if (error?.name === 'AssertionError' || /^Invalid /u.test(message)) return 'invalid-evidence';
  if (error instanceof SyntaxError) return 'unreadable-evidence';
  if (/^(?:ENOENT|EEXIST|EACCES|EPERM|EISDIR|ENOTDIR)$/u.test(error?.code ?? '')) return 'evidence-file';
  return 'unexpected';
}
