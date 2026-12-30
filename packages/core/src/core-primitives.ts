import { createHash } from 'node:crypto';
import { assertProjectPath, codePointLength, DOCUMENT_TITLE_MAX_LENGTH } from '@codexia/contracts';
import { type DocumentId, PersistenceError, type ProjectId } from '@codexia/persistence-contracts';

export class CoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CoreError';
  }
}

export const ARTIFACTS = 'core.artifacts';
/** Proposal records stored before Native ChangeSets; read-only history. */
export const LEGACY_PROPOSAL_AUTHORITY = 'core.authority.proposals';
export const RETIRED_PROJECT_SETTINGS_PATH = 'meta/project.yaml';
export const RETIRED_KNOWLEDGE_CONTEXT_PATH = 'meta/scriptorium/knowledge-context/v1.json';
/** Preserved in portable archives; live authoring neither projects nor writes it. */
export const RETIRED_NLP_FEATURE_SETTINGS_PATH = 'meta/scriptorium/modules/nlp/feature-settings.json';
export const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const pid = (value: string) => value as ProjectId;
export function fail(status: number, code: string, message: string): never {
  throw new CoreError(status, code, message);
}

export function rethrowHierarchyConflict(error: unknown): never {
  if (error instanceof PersistenceError) {
    const resource = error.details?.resource;
    if (resource === 'hierarchy_id_exists' || resource === 'hierarchy_path_exists' || resource === 'hierarchy_path_reserved') {
      fail(409, resource, error.message);
    }
  }
  throw error;
}

export function safePath(value: string): void {
  assertProjectPath(value);
}
/** Refuses a title that is newly set. A longer title stored earlier stays valid until its author changes it. */
export function assertDocumentTitle(title: string, stored?: string): void {
  if (title !== stored && codePointLength(title) > DOCUMENT_TITLE_MAX_LENGTH)
    fail(422, 'document_title_too_long', `Document title must be at most ${DOCUMENT_TITLE_MAX_LENGTH} characters`);
}
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
export function stableId(projectId: string, key: string): DocumentId {
  const value = hash(`${projectId}\0${key}`);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-5${value.slice(13, 16)}-a${value.slice(17, 20)}-${value.slice(20, 32)}` as DocumentId;
}

export function isJsonValue(value: unknown, active = new WeakSet<object>(), depth = 0): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || depth > 32) return false;
  if (active.has(value)) return false;
  if (!Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
  }
  active.add(value);
  const valid = Array.isArray(value)
    ? value.every(item => isJsonValue(item, active, depth + 1))
    : Object.values(value as Record<string, unknown>).every(item => isJsonValue(item, active, depth + 1));
  active.delete(value);
  return valid;
}
