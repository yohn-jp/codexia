export const UI_MODE_PREFERENCE_KEY = 'scriptorium:ui-mode';

export type UiMode = 'desktop';

export interface ApplicationResource {
  projectId?: string;
  volumeId?: string;
  chapterId?: string;
  sceneId?: string;
}

export interface ApplicationLocation {
  mode: UiMode;
  resource: ApplicationResource | null;
}

type StorageReader = Pick<Storage, 'getItem'>;
type StorageWriter = Pick<Storage, 'setItem'>;

function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isUiMode(value: unknown): value is UiMode {
  return value === 'desktop';
}

export function readUiModePreference(storage: StorageReader | null = browserStorage()): UiMode | null {
  if (!storage) return null;
  try {
    const value = storage.getItem(UI_MODE_PREFERENCE_KEY);
    return isUiMode(value) ? value : null;
  } catch {
    return null;
  }
}

export function rememberUiMode(mode: UiMode, storage: StorageWriter | null = browserStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(UI_MODE_PREFERENCE_KEY, mode);
    return true;
  } catch {
    return false;
  }
}

export function parseApplicationLocation(pathname: string): ApplicationLocation | null {
  let url: URL;
  try {
    url = new URL(pathname, 'http://codexia.invalid');
  } catch {
    return null;
  }
  const segments = url.pathname.split('/').filter(Boolean);
  const mode = segments[0];
  if (!isUiMode(mode)) return null;

  const resource: ApplicationResource = {};
  if (segments[1] === 'projects' && segments[2] !== undefined) {
    try {
      resource.projectId = decodeURIComponent(segments[2]);
      if (segments[3] === 'scenes' && segments[4] !== undefined) {
        resource.sceneId = decodeURIComponent(segments[4]);
      }
    } catch {
      return { mode, resource: null };
    }
  }
  const volumeId = url.searchParams.get('volume');
  const chapterId = url.searchParams.get('chapter');
  const projectId = url.searchParams.get('project');
  const sceneId = url.searchParams.get('scene');
  if (volumeId) resource.volumeId = volumeId;
  if (chapterId) resource.chapterId = chapterId;
  if (!resource.projectId && projectId) resource.projectId = projectId;
  if (!resource.sceneId && sceneId) resource.sceneId = sceneId;
  return { mode, resource: Object.keys(resource).length > 0 ? resource : null };
}

export function applicationPath(mode: UiMode, resource: ApplicationResource | null = null, currentSearch = ''): string {
  const path = resource?.projectId
    ? `/${mode}/projects/${encodeURIComponent(resource.projectId)}${resource.sceneId ? `/scenes/${encodeURIComponent(resource.sceneId)}` : ''}`
    : `/${mode}/`;
  const query = new URLSearchParams(currentSearch);
  for (const key of ['project', 'scene', 'volume', 'chapter']) query.delete(key);
  if (resource?.volumeId) query.set('volume', resource.volumeId);
  if (resource?.chapterId) query.set('chapter', resource.chapterId);
  const search = query.toString();
  return search ? `${path}?${search}` : path;
}

export const LIBRARY_PATH = '/desktop/';
export const LIBRARY_CREATE_PATH = `${LIBRARY_PATH}?action=create`;

/** Which Desktop screen an address shows. An address no screen owns is `unknown`, never the library. */
export type DesktopView =
  | { view: 'library' }
  | { view: 'work' }
  | { view: 'help'; article: string | null }
  | { view: 'drive-sync'; projectId: string; documentId: string | null }
  | { view: 'unknown' };

/** Entry addresses served since before the library existed. They name no work, so they show the library. */
const LIBRARY_SEGMENTS = new Set(['library', 'writing', 'reading', 'inspection', 'review', 'tools', 'settings']);

export function helpPath(article?: string, work?: ApplicationResource | null): string {
  const path = article ? `/desktop/help/${article}` : '/desktop/help/';
  if (!work?.projectId) return path;
  const query = new URLSearchParams({ project: work.projectId });
  if (work.sceneId) query.set('scene', work.sceneId);
  if (work.volumeId) query.set('volume', work.volumeId);
  if (work.chapterId) query.set('chapter', work.chapterId);
  return `${path}?${query}`;
}

/** Only a canonical work address is derived from a guide's contextual IDs. */
export function helpReturnPath(href: string): string | null {
  if (parseDesktopView(href).view !== 'help') return null;
  const resource = parseApplicationLocation(href)?.resource;
  return resource?.projectId ? applicationPath('desktop', resource) : null;
}

/** The sync management screen of a work; `documentId` marks the document the author came from. */
export function driveSyncPath(projectId: string, documentId?: string): string {
  const path = `/desktop/projects/${encodeURIComponent(projectId)}/drive-sync`;
  return documentId ? `${path}?document=${encodeURIComponent(documentId)}` : path;
}

export function parseDesktopView(href: string): DesktopView {
  const location = parseApplicationLocation(href);
  if (!location) return { view: 'unknown' };
  // The shape of the path decides first: a query naming a work never turns an unowned path into a manuscript.
  const segments = new URL(href, 'http://codexia.invalid').pathname.split('/').filter(Boolean);
  const [, screen, second, scenes, scene, ...rest] = segments;
  if (screen === 'help') return segments.length <= 3 ? { view: 'help', article: second ?? null } : { view: 'unknown' };
  if (screen === 'projects') {
    if (scenes === 'drive-sync' && segments.length === 4 && location.resource?.projectId) {
      const documentId = new URL(href, 'http://codexia.invalid').searchParams.get('document');
      return { view: 'drive-sync', projectId: location.resource.projectId, documentId };
    }
    const canonical = segments.length === 3 || (scenes === 'scenes' && scene !== undefined && rest.length === 0);
    return canonical && location.resource?.projectId ? { view: 'work' } : { view: 'unknown' };
  }
  if (segments.length > 2 || (screen !== undefined && !LIBRARY_SEGMENTS.has(screen))) return { view: 'unknown' };
  // The entry addresses name a work only through the query.
  return location.resource?.projectId || location.resource?.sceneId ? { view: 'work' } : { view: 'library' };
}
