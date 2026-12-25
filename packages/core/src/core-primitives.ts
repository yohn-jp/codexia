import { createHash } from 'node:crypto';
import { assertProjectPath, codePointLength, DOCUMENT_TITLE_MAX_LENGTH } from '@codexia/contracts';
import type { Document, DocumentId, JsonObject, ProjectId } from '@codexia/persistence-contracts';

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
export const RETIRED_PROJECT_SETTINGS_PATH = 'meta/project.yaml';
export const RETIRED_KNOWLEDGE_CONTEXT_PATH = 'meta/scriptorium/knowledge-context/v1.json';
/** Preserved in portable archives; live authoring neither projects nor writes it. */
export const RETIRED_NLP_FEATURE_SETTINGS_PATH = 'meta/scriptorium/modules/nlp/feature-settings.json';
export const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const pid = (value: string) => value as ProjectId;
export function fail(status: number, code: string, message: string): never {
  throw new CoreError(status, code, message);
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
export function storyMetadata(mapping: JsonObject | undefined): JsonObject {
  const metadata = mapping?.metadata;
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
}
export function storyDocumentId(document: Document, metadata: JsonObject): string {
  return typeof metadata.id === 'string' ? metadata.id : document.id;
}
export function stableId(projectId: string, key: string): DocumentId {
  const value = hash(`${projectId}\0${key}`);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-5${value.slice(13, 16)}-a${value.slice(17, 20)}-${value.slice(20, 32)}` as DocumentId;
}
