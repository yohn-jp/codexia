/** Resolve only same-origin API paths. Desktop author requests use Cookie Session auth. */
export function apiRequestUrl(path: string): string {
  if (
    !path.startsWith('/api/') ||
    path.startsWith('//') ||
    path.includes('\\') ||
    !new URL(path, 'https://codexia.invalid').pathname.startsWith('/api/')
  ) {
    throw new Error('Only same-origin Codexia API paths are allowed.');
  }
  return path;
}
