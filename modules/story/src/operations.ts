import { randomUUID } from 'node:crypto';
import type {
  ChangeOperation,
  FileChange,
  FileRevision,
  ModuleActionContext,
  ScopeRevision,
  SnapshotReader,
  ValueSchema,
} from '@codexia/contracts';

export type ObjectValue = Record<string, unknown>;

export function isRecord(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type RelationEndpoint = { type: string };

function relationSignature(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const target = value.target ?? value.to ?? value.scene ?? value.id;
  if (typeof target !== 'string' || typeof value.kind !== 'string') return null;
  return `${target}\0${value.kind}`;
}

export function relationDirectionAllowed(from: RelationEndpoint, to: RelationEndpoint, kind: string): boolean {
  if (!['plants', 'planted', 'advances', 'payoff'].includes(kind)) return true;
  if (from.type === 'thread') return to.type === 'scene' && (kind === 'planted' || kind === 'payoff');
  if (from.type === 'scene') return to.type === 'thread' && (kind === 'plants' || kind === 'advances' || kind === 'payoff');
  return false;
}

export function invalidNewRelationKind(
  before: unknown,
  after: unknown,
  from: RelationEndpoint,
  entities: ReadonlyMap<string, RelationEndpoint>,
): string | null {
  const prior = new Set(Array.isArray(before) ? before.map(relationSignature).filter((value): value is string => value !== null) : []);
  if (!Array.isArray(after)) return null;
  for (const relation of after) {
    const signature = relationSignature(relation);
    if (!signature || prior.has(signature) || !isRecord(relation)) continue;
    const targetId = relation.target ?? relation.to ?? relation.scene ?? relation.id;
    const target = typeof targetId === 'string' ? entities.get(targetId) : undefined;
    const kind = String(relation.kind);
    if (!target || !relationDirectionAllowed(from, target, kind)) return kind;
  }
  return null;
}

export function parseRecord(value: unknown, label = 'input'): ObjectValue {
  if (!isRecord(value)) throw new TypeError(`${label} must be an object`);
  return value;
}

export function recordSchema<T extends ObjectValue = ObjectValue>(parse: (value: ObjectValue) => T = value => value as T): ValueSchema<T> {
  return {
    parse(value) {
      return parse(parseRecord(value));
    },
  };
}

export function stringField(value: unknown, label: string, required = true): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || (required && !value.trim())) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

export function readFieldRevisions(paths: Iterable<string>, known: ReadonlyMap<string, string>): FileRevision[] {
  const result = new Map<string, string | null>();
  for (const path of paths) result.set(path, known.get(path) ?? null);
  return [...result].map(([path, revision]) => ({ path, revision }));
}

export interface ProposedWrite {
  path: string;
  revision: string | null;
  content: string | null;
}

export function buildOperation(input: {
  reader: SnapshotReader;
  reads: FileRevision[];
  writes: ProposedWrite[];
  readScopes?: ScopeRevision[];
  message: string;
  effect: ChangeOperation['effect'];
  operationId?: string;
}): ChangeOperation {
  const requestedId = input.operationId?.trim();
  const id = requestedId ? (requestedId.startsWith('story-') ? requestedId : `story-${requestedId}`) : `story-${randomUUID()}`;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new TypeError('operationId must contain only letters, numbers, hyphens, and underscores');
  return {
    id,
    generation: 0,
    projectId: input.reader.snapshot.projectId,
    baseProjectVersion: input.reader.snapshot.projectVersion,
    effect: input.effect,
    reads: input.reads,
    ...(input.readScopes ? { readScopes: input.readScopes } : {}),
    writes: input.writes.map(
      (write): FileChange => ({
        path: write.path,
        revision: write.revision,
        content: write.content,
      }),
    ),
    message: input.message,
  };
}

export async function proposeOperation(
  context: ModuleActionContext,
  input: Omit<Parameters<typeof buildOperation>[0], 'reader'>,
): Promise<void> {
  const operation = buildOperation({ ...input, reader: context.reader });
  await context.propose([operation]);
}

export async function readTextFile(
  reader: SnapshotReader,
  path: string,
): Promise<{
  content: string;
  revision: string | null;
}> {
  const file = await reader.read(path);
  return file ? { content: file.content, revision: file.revision } : { content: '', revision: null };
}

export function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
