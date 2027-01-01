import { type ConsoleDestination, isConsoleDestination } from './console-navigation';

export const CONSOLE_RETURN_FALLBACK = '/desktop/';

const HANDOFF_PREFIX = 'codexia.console.return.v1:';
const HANDOFF_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export interface ConsoleReturnStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function safeAuthorPath(path: string): string | null {
  if (!path.startsWith('/desktop/') && path !== '/desktop') return null;
  if (path.startsWith('//') || path.includes('\\') || hasControlCharacters(path)) return null;
  let url: URL;
  try {
    url = new URL(path, 'https://codexia.invalid');
  } catch {
    return null;
  }
  if (
    url.origin !== 'https://codexia.invalid' ||
    url.username ||
    url.password ||
    (url.pathname !== '/desktop' && !url.pathname.startsWith('/desktop/'))
  )
    return null;
  for (const key of ['code', 'state', 'iss', 'error', 'error_description', 'access_token', 'refresh_token', 'id_token']) {
    url.searchParams.delete(key);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Saves only a same-tab Desktop return path and hands the console an opaque reference. */
export function createConsoleReturnLocation(
  currentPath: string,
  storage: ConsoleReturnStorage,
  createId: () => string = () => crypto.randomUUID(),
  destination: ConsoleDestination = '/console',
): string {
  if (!isConsoleDestination(destination)) throw new Error('Invalid console destination.');
  const target = safeAuthorPath(currentPath);
  if (!target) throw new Error('A safe Desktop return location is unavailable.');
  const id = createId();
  if (!HANDOFF_ID.test(id)) throw new Error('A console return reference could not be created.');
  storage.setItem(`${HANDOFF_PREFIX}${id}`, target);
  return `${destination}?return=${encodeURIComponent(id)}`;
}

/** Resolves the opaque one-tab handoff without accepting a URL from the query string. */
export function resolveConsoleReturnLocation(
  search: string,
  storage: ConsoleReturnStorage,
): { readonly target: string; readonly id: string | null } {
  const params = new URLSearchParams(search);
  const values = params.getAll('return');
  const id = values[0];
  if (values.length !== 1 || id === undefined || !HANDOFF_ID.test(id)) return { target: CONSOLE_RETURN_FALLBACK, id: null };
  const stored = storage.getItem(`${HANDOFF_PREFIX}${id}`);
  const target = stored ? safeAuthorPath(stored) : null;
  if (!target) return { target: CONSOLE_RETURN_FALLBACK, id };
  return { target, id };
}

/** Removes the handoff before navigating back to the saved authoring route. */
export function consumeConsoleReturnLocation(search: string, storage: ConsoleReturnStorage): string {
  const resolved = resolveConsoleReturnLocation(search, storage);
  if (resolved.id) storage.removeItem(`${HANDOFF_PREFIX}${resolved.id}`);
  return resolved.target;
}
