import { createHash } from 'node:crypto';
import type { FileRevision, ModuleActionContext, ProposalStatus, ValueSchema } from '@codexia/contracts';
import { snapshotKey } from '@codexia/contracts';
import { assertStoryNotes } from '@codexia/contracts/story-notes';
import { moduleActionInputError, parseRecord } from '@codexia/module-runtime/module-actions';
import type { StoryEntity } from '../domain/index.js';
import { appendProposedTextToNotes, readStoryNotes } from '../notes.js';
import { buildOperation, isRecord, type ObjectValue, type ProposedWrite, readTextFile } from '../operations.js';
import type { LoadedStorySnapshot } from '../snapshot.js';
import { readStorySnapshot } from '../snapshot.js';
import { canonical, requestedOperationId, stringValue } from './support.js';

const ZUKAN_SUGGESTIONS_PATH = 'meta/scriptorium/modules/story/zukan-suggestions.jsonl';

type StoredZukanSuggestion = ObjectValue & {
  id: string;
  entityId: string;
  blockPath: string;
  proposedText: string;
  evidence: Array<{ quote: string; sceneId?: string }>;
  status: 'pending' | 'approved' | 'rejected' | 'stale';
  source: 'manuscript' | 'sandbox';
  kind: 'fact' | 'dynamic' | 'habit' | null;
  sourceSessionId: string | null;
  sourceTurnRange: { start: number; end: number } | null;
  confidence: 'high' | 'low' | 'none' | null;
  createdAt: string;
  updatedAt: string;
  sourceHash?: string;
  sourceSnapshot?: number;
};

type ZukanEvidenceInput = { quote: string; sceneId?: string };

type ZukanSourceRead = { path: string; revision: string; source: string };

function collectManuscriptSources(
  story: LoadedStorySnapshot,
  evidence: ZukanEvidenceInput[],
  sourceSessionId: string | null,
  sourceTurnRange: { start: number; end: number } | null,
  sourceReads: Map<string, ZukanSourceRead>,
): ObjectValue {
  if (sourceSessionId !== null || sourceTurnRange !== null)
    throw moduleActionInputError('Manuscript suggestions cannot include sandbox session metadata');
  for (const item of evidence) {
    if (!item.sceneId) throw moduleActionInputError('Manuscript evidence must identify its source scene');
    const scene = story.entities.get(item.sceneId);
    if (scene?.type !== 'scene' || story.duplicateIds.has(item.sceneId) || typeof scene.raw.manuscript !== 'string') {
      throw zukanSourceError(`Manuscript evidence scene is missing or ambiguous: ${item.sceneId}`);
    }
    const manuscript = [...story.entities.values()].find(
      candidate => candidate.type === 'manuscript' && candidate.filePath === scene.raw.manuscript,
    );
    if (!manuscript || typeof manuscript.body !== 'string')
      throw zukanSourceError(`Manuscript evidence source is missing: ${item.sceneId}`);
    if (!sourceContainsQuote(manuscript.body, item.quote))
      throw zukanSourceError(`Manuscript evidence changed after generation: ${item.sceneId}`);
    const sceneRevision = story.revisions.get(scene.filePath);
    const manuscriptRevision = story.revisions.get(manuscript.filePath);
    if (!sceneRevision || !manuscriptRevision) throw zukanSourceError(`Manuscript evidence revision is unavailable: ${item.sceneId}`);
    sourceReads.set(scene.filePath, { path: scene.filePath, revision: sceneRevision, source: `scene:${scene.id}` });
    sourceReads.set(manuscript.filePath, {
      path: manuscript.filePath,
      revision: manuscriptRevision,
      source: `manuscript:${scene.id}`,
    });
  }
  return {
    source: 'manuscript',
    sources: [...sourceReads.values()]
      .map(({ path, revision, source: sourceId }) => ({ path, revision, sourceId }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  };
}

function collectSandboxSources(
  story: LoadedStorySnapshot,
  source: StoredZukanSuggestion['source'],
  entityId: string,
  sourceSessionId: string | null,
  sourceTurnRange: { start: number; end: number } | null,
  evidence: ZukanEvidenceInput[],
  sourceReads: Map<string, ZukanSourceRead>,
): ObjectValue {
  if (!sourceSessionId || !sourceTurnRange) throw moduleActionInputError('Sandbox suggestions require sourceSessionId and sourceTurnRange');
  const sketch = story.entities.get(sourceSessionId);
  if (sketch?.type !== 'dialogue_sketch' || story.duplicateIds.has(sourceSessionId)) {
    throw zukanSourceError(`Sandbox source session is missing or ambiguous: ${sourceSessionId}`);
  }
  const lines = dialogueSketchLines(sketch.raw.lines);
  if (sourceTurnRange.end >= lines.length) throw zukanSourceError('Sandbox source turn range is stale');
  const selected = lines.slice(sourceTurnRange.start, sourceTurnRange.end + 1);
  const participants = new Set([
    ...(Array.isArray(sketch.raw.participantEntityIds)
      ? sketch.raw.participantEntityIds.filter((id): id is string => typeof id === 'string')
      : []),
    ...selected.map(line => line.speakerEntityId),
  ]);
  if (!participants.has(entityId)) throw zukanSourceError('Sandbox suggestion entity is not a participant in the selected source turns');
  const transcript = selected.map(line => line.text).join('\n');
  if (evidence.some(item => !sourceContainsQuote(transcript, item.quote)))
    throw zukanSourceError('Sandbox evidence changed after generation');
  const sketchRevision = story.revisions.get(sketch.filePath);
  if (!sketchRevision) throw zukanSourceError(`Sandbox source revision is unavailable: ${sourceSessionId}`);
  sourceReads.set(sketch.filePath, { path: sketch.filePath, revision: sketchRevision, source: `sandbox:${sourceSessionId}` });
  return {
    source,
    sourceSessionId,
    sourceTurnRange,
    sources: [...sourceReads.values()].map(({ path, revision, source: sourceId }) => ({ path, revision, sourceId })),
  };
}

function staleSuggestionsForSourceReplacement(
  rows: StoredZukanSuggestion[],
  entityId: string,
  blockPath: string,
  source: StoredZukanSuggestion['source'],
  sourceSessionId: string | null,
  sourceHash: string,
  evidence: ZukanEvidenceInput[],
): { rows: StoredZukanSuggestion[]; staleCount: number } {
  const sourceSceneIds = new Set(
    source === 'manuscript' ? evidence.flatMap(item => (item.sceneId ? [item.sceneId] : [])) : [sourceSessionId as string],
  );
  let staleCount = 0;
  const updatedRows = rows.map(row => {
    const existingSources =
      row.source === 'manuscript'
        ? row.evidence.flatMap(item => (item.sceneId ? [item.sceneId] : []))
        : row.sourceSessionId
          ? [row.sourceSessionId]
          : [];
    if (
      row.status !== 'pending' ||
      row.entityId !== entityId ||
      row.blockPath !== blockPath ||
      row.source !== source ||
      (row.sourceSessionId ?? null) !== sourceSessionId ||
      row.sourceHash === undefined ||
      row.sourceHash === sourceHash ||
      !existingSources.some(sourceId => sourceSceneIds.has(sourceId))
    )
      return row;
    staleCount++;
    return suggestionForWrite(row, 'stale');
  });
  return { rows: updatedRows, staleCount };
}

function parseOptionalJson(value: unknown, label: string): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new TypeError(`${label} contains malformed JSON`);
  }
}

function normalizeZukanSuggestion(value: ObjectValue): StoredZukanSuggestion {
  const id = value.id;
  const entityId = value.entityId ?? value.entity_id;
  const blockPath = value.blockPath ?? value.block_path;
  const proposedText = value.proposedText ?? value.proposed_text;
  const evidenceValue = parseOptionalJson(value.evidence ?? value.evidence_json, 'Zukan evidence');
  const evidence =
    Array.isArray(evidenceValue) &&
    evidenceValue.every(
      item =>
        isRecord(item) &&
        typeof item.quote === 'string' &&
        item.quote.length > 0 &&
        (item.sceneId === undefined || typeof item.sceneId === 'string'),
    )
      ? (evidenceValue as StoredZukanSuggestion['evidence'])
      : null;
  const status = value.status;
  const source = value.source;
  const kind = value.kind ?? null;
  const sourceSessionId = value.sourceSessionId ?? value.source_session_id ?? null;
  const turnRangeValue = parseOptionalJson(
    value.sourceTurnRange !== undefined ? value.sourceTurnRange : value.source_turn_range_json,
    'Zukan turn range',
  );
  const sourceTurnRange =
    turnRangeValue === null
      ? null
      : isRecord(turnRangeValue) &&
          Number.isInteger(turnRangeValue.start) &&
          Number.isInteger(turnRangeValue.end) &&
          Number(turnRangeValue.start) >= 0 &&
          Number(turnRangeValue.end) >= Number(turnRangeValue.start)
        ? { start: Number(turnRangeValue.start), end: Number(turnRangeValue.end) }
        : undefined;
  const confidence = value.confidence ?? null;
  const createdAt = value.createdAt ?? value.created_at;
  const updatedAt = value.updatedAt ?? value.updated_at;
  if (
    typeof id !== 'string' ||
    !id ||
    typeof entityId !== 'string' ||
    !entityId ||
    typeof blockPath !== 'string' ||
    !blockPath ||
    typeof proposedText !== 'string' ||
    !proposedText ||
    !evidence ||
    !new Set(['pending', 'approved', 'rejected', 'stale']).has(String(status)) ||
    !new Set(['manuscript', 'sandbox']).has(String(source)) ||
    (kind !== null && !new Set(['fact', 'dynamic', 'habit']).has(String(kind))) ||
    (sourceSessionId !== null && typeof sourceSessionId !== 'string') ||
    sourceTurnRange === undefined ||
    (confidence !== null && !new Set(['high', 'low', 'none']).has(String(confidence))) ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string' ||
    (value.sourceHash !== undefined && (typeof value.sourceHash !== 'string' || !/^[a-f0-9]{64}$/u.test(value.sourceHash))) ||
    (value.sourceSnapshot !== undefined && !Number.isSafeInteger(value.sourceSnapshot))
  ) {
    throw new TypeError('Story zukan-suggestions JSONL contains a malformed suggestion row');
  }
  return {
    ...value,
    id,
    entityId,
    blockPath,
    proposedText,
    evidence,
    status: status as StoredZukanSuggestion['status'],
    source: source as StoredZukanSuggestion['source'],
    kind: kind as StoredZukanSuggestion['kind'],
    sourceSessionId: sourceSessionId as string | null,
    sourceTurnRange,
    confidence: confidence as StoredZukanSuggestion['confidence'],
    createdAt,
    updatedAt,
  };
}

async function readZukanSuggestions(context: ModuleActionContext): Promise<{
  rows: StoredZukanSuggestion[];
  revision: string | null;
}> {
  const file = await readTextFile(context.reader, ZUKAN_SUGGESTIONS_PATH);
  const rows = file.content
    .split(/\r?\n/)
    .filter(line => line.trim())
    .map(line => {
      const value: unknown = JSON.parse(line);
      if (!isRecord(value)) throw new TypeError('Story zukan-suggestions JSONL contains a non-object row');
      return normalizeZukanSuggestion(value);
    });
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new TypeError('Story zukan suggestion IDs are duplicated');
  return { rows, revision: file.revision };
}

function suggestionTimestampAfter(previous: string): string {
  const prior = Date.parse(previous);
  if (!Number.isFinite(prior)) throw new TypeError('Zukan suggestion updatedAt must be a valid timestamp');
  return new Date(prior + 1).toISOString();
}

function suggestionForWrite(row: StoredZukanSuggestion, status: StoredZukanSuggestion['status']): StoredZukanSuggestion {
  const updatedAt = suggestionTimestampAfter(row.updatedAt);
  return { ...row, status, updatedAt, updated_at: updatedAt };
}

function changedNotesBlockPaths(beforeValue: unknown, afterValue: unknown): string[] {
  const before = readStoryNotes(beforeValue),
    after = readStoryNotes(afterValue);
  const changed: string[] = [];
  const key = (block: unknown): string => (block === undefined ? '' : JSON.stringify(block));
  const beforeLead = before?.lead ?? [],
    afterLead = after?.lead ?? [];
  for (let index = 0; index < Math.max(beforeLead.length, afterLead.length); index++) {
    if (key(beforeLead[index]) !== key(afterLead[index])) changed.push(`lead.${index}`);
  }
  const beforeSections = before?.sections ?? [],
    afterSections = after?.sections ?? [];
  for (let sectionIndex = 0; sectionIndex < Math.max(beforeSections.length, afterSections.length); sectionIndex++) {
    const beforeBody = beforeSections[sectionIndex]?.body ?? [],
      afterBody = afterSections[sectionIndex]?.body ?? [];
    for (let bodyIndex = 0; bodyIndex < Math.max(beforeBody.length, afterBody.length); bodyIndex++) {
      if (key(beforeBody[bodyIndex]) !== key(afterBody[bodyIndex])) changed.push(`sections.${sectionIndex}.body.${bodyIndex}`);
    }
  }
  return changed;
}

export async function staleSuggestionsForNotesEdit(
  context: ModuleActionContext,
  entityId: string,
  beforeNotes: unknown,
  afterNotes: unknown,
): Promise<{ reads: FileRevision[]; writes: ProposedWrite[] }> {
  const changed = new Set(changedNotesBlockPaths(beforeNotes, afterNotes));
  if (changed.size === 0) return { reads: [], writes: [] };
  const { rows, revision } = await readZukanSuggestions(context);
  let staleCount = 0;
  const updated = rows.map(row => {
    if (row.entityId !== entityId || row.status !== 'pending' || !changed.has(row.blockPath)) return row;
    staleCount++;
    return suggestionForWrite(row, 'stale');
  });
  if (staleCount === 0) return { reads: [], writes: [] };
  return {
    reads: [{ path: ZUKAN_SUGGESTIONS_PATH, revision }],
    writes: [{ path: ZUKAN_SUGGESTIONS_PATH, revision, content: zukanSuggestionFile(updated) }],
  };
}

function zukanSuggestionFile(rows: readonly StoredZukanSuggestion[]): string {
  return rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');
}

export function zukanCreateSchema(): ValueSchema<ObjectValue> {
  return {
    parse(value) {
      const input = parseRecord(value);
      for (const key of ['entityId', 'proposedText', 'source']) {
        if (typeof input[key] !== 'string' || !String(input[key]).trim()) throw new TypeError(`${key} must be a non-empty string`);
      }
      if (!Array.isArray(input.evidence)) throw new TypeError('evidence must be an array');
      if (input.blockPath !== undefined && typeof input.blockPath !== 'string') throw new TypeError('blockPath must be a string');
      if (input.source !== 'manuscript' && input.source !== 'sandbox') throw new TypeError('source must be manuscript or sandbox');
      if (input.kind !== undefined && input.kind !== null && !['fact', 'dynamic', 'habit'].includes(String(input.kind)))
        throw new TypeError('kind must be fact, dynamic, habit, or null');
      for (const key of ['sourceSessionId', 'operationId', 'operation_id']) {
        if (input[key] !== undefined && input[key] !== null && typeof input[key] !== 'string')
          throw new TypeError(`${key} must be a string`);
      }
      if (input.confidence !== undefined && input.confidence !== null && !['high', 'low', 'none'].includes(String(input.confidence)))
        throw new TypeError('confidence must be high, low, none, or null');
      if (
        input.sourceTurnRange !== undefined &&
        input.sourceTurnRange !== null &&
        (!isRecord(input.sourceTurnRange) ||
          !Number.isSafeInteger(input.sourceTurnRange.start) ||
          !Number.isSafeInteger(input.sourceTurnRange.end) ||
          Number(input.sourceTurnRange.start) < 0 ||
          Number(input.sourceTurnRange.end) < Number(input.sourceTurnRange.start))
      ) {
        throw new TypeError('sourceTurnRange must contain a non-negative inclusive start/end range');
      }
      return input;
    },
  };
}

function defaultZukanBlockPath(notesValue: unknown): string {
  const notes = readStoryNotes(notesValue);
  if (!notes || notes.lead.length === 0) return 'lead.0';
  for (let index = notes.lead.length - 1; index >= 0; index--) {
    if (notes.lead[index]?.type === 'paragraph') return `lead.${index}`;
  }
  return `lead.${notes.lead.length}`;
}

function validateZukanBlockPath(value: string): void {
  const match = /^(?:lead\.(\d+)|sections\.(\d+)\.body\.(\d+))$/u.exec(value);
  if (!match) throw moduleActionInputError('blockPath must be lead.<index> or sections.<index>.body.<index>');
  const indices = match
    .slice(1)
    .filter((item): item is string => item !== undefined)
    .map(Number);
  if (indices.some(index => !Number.isSafeInteger(index) || index < 0 || index > 1000)) {
    throw moduleActionInputError('blockPath indices must be between 0 and 1000');
  }
}

function normalizeZukanEvidence(value: unknown): ZukanEvidenceInput[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 64 ||
    !value.every(
      item =>
        isRecord(item) &&
        typeof item.quote === 'string' &&
        !!item.quote.trim() &&
        item.quote.length <= 20_000 &&
        (item.sceneId === undefined || (typeof item.sceneId === 'string' && !!item.sceneId.trim())),
    )
  ) {
    throw moduleActionInputError('evidence must contain 1 to 64 quoted source references');
  }
  return value.map(item => ({
    quote: (item as ObjectValue).quote as string,
    ...((item as ObjectValue).sceneId === undefined ? {} : { sceneId: (item as ObjectValue).sceneId as string }),
  }));
}

function compactSourceText(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

function sourceContainsQuote(source: string, quote: string): boolean {
  const normalizedQuote = compactSourceText(quote);
  return normalizedQuote.length > 0 && compactSourceText(source).includes(normalizedQuote);
}

function dialogueSketchLines(value: unknown): Array<{ speakerEntityId: string; text: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item =>
    isRecord(item) &&
    typeof item.speakerEntityId === 'string' &&
    item.speakerEntityId.trim() &&
    typeof item.text === 'string' &&
    item.text.trim()
      ? [{ speakerEntityId: item.speakerEntityId, text: item.text }]
      : [],
  );
}

function zukanIdentity(
  value: Pick<
    StoredZukanSuggestion,
    'entityId' | 'blockPath' | 'proposedText' | 'evidence' | 'source' | 'kind' | 'sourceSessionId' | 'sourceTurnRange' | 'confidence'
  >,
): string {
  return JSON.stringify(
    canonical({
      entityId: value.entityId,
      blockPath: value.blockPath,
      proposedText: value.proposedText.trim(),
      evidence: value.evidence,
      source: value.source,
      kind: value.kind,
      sourceSessionId: value.sourceSessionId,
      sourceTurnRange: value.sourceTurnRange,
      confidence: value.confidence,
    }),
  );
}

function zukanDigest(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
}

function zukanNoteBlock(notesValue: unknown, blockPath: string): unknown {
  const notes = readStoryNotes(notesValue);
  const lead = /^lead\.(\d+)$/u.exec(blockPath);
  if (lead) return notes?.lead[Number(lead[1])] ?? null;
  const section = /^sections\.(\d+)\.body\.(\d+)$/u.exec(blockPath);
  if (!section) return null;
  return notes?.sections[Number(section[1])]?.body[Number(section[2])] ?? null;
}

function zukanSourceError(message: string, code = 'operation_precondition_conflict'): Error {
  return Object.assign(new Error(message), { code });
}

async function existingZukanCreateProposal(
  context: ModuleActionContext,
  proposalId: string,
  identityHash: string,
): Promise<{ suggestion: StoredZukanSuggestion; proposalStatus: ProposalStatus } | null> {
  const available = await context.listActions();
  if (!available.some(candidate => candidate.id === 'core.proposals.get')) return null;
  const result = await context.invoke('core.proposals.get', { proposalId });
  if (!result.ok) {
    if (new Set(['PROPOSAL_NOT_FOUND', 'proposal_not_found']).has(result.error.code)) return null;
    throw Object.assign(new Error(result.error.message), { code: result.error.code });
  }
  const data = result.data as { proposal: ProposalStatus };
  const status = data.proposal;
  if (status.payloadComplete === false) {
    throw Object.assign(new Error('The original complete Zukan proposal payload is unavailable for recovery'), {
      code: 'proposal_payload_unavailable',
    });
  }
  const storedEvidence = status.proposal.evidence?.find(item => item.kind === 'story.zukan-suggestion.create.v1');
  const details = isRecord(storedEvidence?.details) ? storedEvidence.details : null;
  if (!details || details.identityHash !== identityHash || !isRecord(details.suggestion)) {
    throw Object.assign(new Error('The stable Zukan proposal ID is already bound to different evidence'), {
      code: 'suggestion_identity_conflict',
    });
  }
  const suggestion = normalizeZukanSuggestion(details.suggestion);
  if (snapshotKey(status.proposal.snapshot) === snapshotKey(context.reader.snapshot)) {
    await context.propose(status.proposal.operations, status.proposal.evidence, status.proposal.id);
  }
  return { suggestion, proposalStatus: status };
}

type ZukanHandlerDependencies = {
  sourceEntityRevision: (entity: StoryEntity) => string;
  prepareEntityUpdate: (input: {
    story: LoadedStorySnapshot;
    context: ModuleActionContext;
    id: string;
    patch: ObjectValue;
    effect?: 'structure' | 'metadata';
  }) => Promise<{ entity: StoryEntity; raw: ObjectValue; content: string; path: string; revision: string; reads: FileRevision[] }>;
};

export function createZukanHandlers(dependencies: ZukanHandlerDependencies) {
  const { sourceEntityRevision, prepareEntityUpdate } = dependencies;
  type ZukanActionHandler = (input: ObjectValue, context: ModuleActionContext) => Promise<unknown>;
  const list: ZukanActionHandler = async (input, context) => {
    const { rows } = await readZukanSuggestions(context);
    const story = await readStorySnapshot(context.reader);
    const entityId = typeof input.entityId === 'string' ? input.entityId : undefined;
    const status = typeof input.status === 'string' ? input.status : 'pending';
    if (!new Set(['pending', 'approved', 'rejected', 'stale', 'all']).has(status))
      throw moduleActionInputError('status must be pending, approved, rejected, stale, or all');
    const matching = rows.filter(row => !entityId || row.entityId === entityId);
    const suggestions = matching
      .filter(row => status === 'all' || row.status === status)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(row => {
        const entity = story.entities.get(row.entityId);
        return {
          ...row,
          ...(entity?.name ? { entityName: entity.name } : {}),
          ...(entity ? { entityRevision: sourceEntityRevision(entity) } : {}),
        };
      });
    return { pendingCount: matching.filter(row => row.status === 'pending').length, suggestions };
  };
  const create: ZukanActionHandler = async (input, context) => {
    const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
    const entityId = stringValue(input.entityId, 'entityId');
    const entity = story.entities.get(entityId);
    if (!entity || story.duplicateIds.has(entityId)) throw moduleActionInputError(`Zukan entity is missing or ambiguous: ${entityId}`);
    const proposedText = stringValue(input.proposedText, 'proposedText').trim();
    if (!proposedText || proposedText.length > 20_000) throw moduleActionInputError('proposedText must contain 1 to 20000 characters');
    const source = input.source as StoredZukanSuggestion['source'];
    const evidence = normalizeZukanEvidence(input.evidence);
    const blockPath =
      typeof input.blockPath === 'string' && input.blockPath.trim() ? input.blockPath.trim() : defaultZukanBlockPath(entity.raw.notes);
    validateZukanBlockPath(blockPath);
    const kind = (input.kind ?? null) as StoredZukanSuggestion['kind'];
    const confidence = (input.confidence ?? null) as StoredZukanSuggestion['confidence'];
    const sourceSessionId = typeof input.sourceSessionId === 'string' && input.sourceSessionId.trim() ? input.sourceSessionId.trim() : null;
    const sourceTurnRange =
      input.sourceTurnRange === undefined || input.sourceTurnRange === null
        ? null
        : { start: Number((input.sourceTurnRange as ObjectValue).start), end: Number((input.sourceTurnRange as ObjectValue).end) };
    const sourceReads = new Map<string, ZukanSourceRead>();
    const sourceContext: ObjectValue =
      source === 'manuscript'
        ? collectManuscriptSources(story, evidence, sourceSessionId, sourceTurnRange, sourceReads)
        : collectSandboxSources(story, source, entityId, sourceSessionId, sourceTurnRange, evidence, sourceReads);

    const entityFileRevision = story.revisions.get(entity.filePath);
    if (!entityFileRevision) throw zukanSourceError(`Zukan target entity revision is unavailable: ${entityId}`);
    const sourceHash = zukanDigest({
      entityId,
      entityFilePath: entity.filePath,
      entityFileRevision,
      blockPath,
      noteBlock: zukanNoteBlock(entity.raw.notes, blockPath),
      sourceContext,
    });
    const identity = {
      entityId,
      blockPath,
      proposedText,
      evidence,
      source,
      kind,
      sourceSessionId,
      sourceTurnRange,
      confidence,
    } satisfies Pick<
      StoredZukanSuggestion,
      'entityId' | 'blockPath' | 'proposedText' | 'evidence' | 'source' | 'kind' | 'sourceSessionId' | 'sourceTurnRange' | 'confidence'
    >;
    const requestedId = requestedOperationId(input);
    const operationDigest = requestedId ? createHash('sha256').update(requestedId).digest('hex') : undefined;
    const operationId = operationDigest ? `story-zukan-create-${operationDigest}` : undefined;
    const identityHash = zukanDigest({ identity, sourceHash, ...(requestedId ? { operationId: requestedId } : {}) });
    const id = `zukan-${identityHash}`;
    const { rows, revision } = await readZukanSuggestions(context);
    const proposalId = operationDigest ? `story-zukan-op-${operationDigest}` : `story-zukan-${identityHash}`;
    if (requestedId) {
      const replay = await existingZukanCreateProposal(context, proposalId, identityHash);
      if (replay)
        return {
          suggestion: { ...replay.suggestion, ...(entity.name ? { entityName: entity.name } : {}) },
          created: false,
          replayed: true,
          proposalStatus: replay.proposalStatus,
        };
    }
    const duplicate = rows.find(
      row =>
        row.id === id ||
        (row.sourceHash === sourceHash && zukanIdentity(row) === zukanIdentity(identity)) ||
        (row.sourceHash === undefined && zukanIdentity(row) === zukanIdentity(identity)),
    );
    if (duplicate) return { suggestion: { ...duplicate, ...(entity.name ? { entityName: entity.name } : {}) }, created: false };

    if (!requestedId) {
      const replay = await existingZukanCreateProposal(context, proposalId, identityHash);
      if (replay)
        return {
          suggestion: { ...replay.suggestion, ...(entity.name ? { entityName: entity.name } : {}) },
          created: false,
          replayed: true,
          proposalStatus: replay.proposalStatus,
        };
    }

    const now = new Date().toISOString();
    const suggestion: StoredZukanSuggestion = {
      id,
      ...identity,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      sourceHash,
      sourceSnapshot: context.reader.snapshot.projectVersion,
    };
    const { rows: updatedRows, staleCount } = staleSuggestionsForSourceReplacement(
      rows,
      entityId,
      blockPath,
      source,
      sourceSessionId,
      sourceHash,
      evidence,
    );
    const allRows = [...updatedRows, suggestion];
    const reads = [
      { path: ZUKAN_SUGGESTIONS_PATH, revision },
      { path: entity.filePath, revision: entityFileRevision },
      ...[...sourceReads.values()].map(({ path, revision: fileRevision }) => ({ path, revision: fileRevision })),
    ];
    const evidenceRecord = {
      id: `zukan-${identityHash}`,
      snapshot: context.reader.snapshot,
      module: 'story' as const,
      kind: 'story.zukan-suggestion.create.v1',
      paths: reads,
      details: { identityHash, sourceHash, suggestion },
    };
    const operation = buildOperation({
      reader: context.reader,
      reads,
      writes: [{ path: ZUKAN_SUGGESTIONS_PATH, revision, content: zukanSuggestionFile(allRows) }],
      message: `Create pending Zukan suggestion ${id}`,
      effect: 'metadata',
      operationId: operationId ?? `zukan-create-${id}`,
    });
    await context.propose([operation], [evidenceRecord], proposalId);
    return {
      suggestion: { ...suggestion, ...(entity.name ? { entityName: entity.name } : {}) },
      created: true,
      staledPendingCount: staleCount,
    };
  };
  const approve: ZukanActionHandler = async (input, context) => {
    const story = await readStorySnapshot(context.reader);
    const { rows, revision } = await readZukanSuggestions(context);
    const index = rows.findIndex(row => row.id === input.id);
    if (index < 0) throw moduleActionInputError(`Zukan suggestion not found: ${String(input.id)}`);
    const prior = rows[index] as StoredZukanSuggestion;
    if (prior.status !== 'pending') throw moduleActionInputError(`Zukan suggestion is not pending: ${prior.id}`);
    const entity = story.entities.get(prior.entityId);
    if (!entity || story.duplicateIds.has(prior.entityId))
      throw moduleActionInputError(`Zukan entity is missing or ambiguous: ${prior.entityId}`);
    const expectedEntityRevision = input.entityRevision ?? input.entity_revision;
    if (expectedEntityRevision !== undefined && expectedEntityRevision !== sourceEntityRevision(entity)) {
      throw Object.assign(new Error('The Zukan entity changed after this suggestion was selected'), {
        code: 'operation_precondition_conflict',
      });
    }
    const previousNotes = entity.raw.notes;
    assertStoryNotes(previousNotes);
    const notes = appendProposedTextToNotes(previousNotes, prior.blockPath, prior.proposedText);
    const update = await prepareEntityUpdate({ story, context, id: entity.id, patch: { notes }, effect: 'metadata' });
    const changedBlocks = new Set(changedNotesBlockPaths(entity.raw.notes, notes));
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
      if (rowIndex === index) continue;
      const row = rows[rowIndex] as StoredZukanSuggestion;
      if (row.entityId === entity.id && row.status === 'pending' && changedBlocks.has(row.blockPath)) {
        rows[rowIndex] = suggestionForWrite(row, 'stale');
      }
    }
    const updated = suggestionForWrite(prior, 'approved');
    rows[index] = updated;
    const operation = buildOperation({
      reader: context.reader,
      reads: [...update.reads, { path: ZUKAN_SUGGESTIONS_PATH, revision }],
      writes: [
        { path: update.path, revision: update.revision, content: update.content },
        { path: ZUKAN_SUGGESTIONS_PATH, revision, content: zukanSuggestionFile(rows) },
      ],
      message: `Approve Zukan suggestion ${prior.id}`,
      effect: 'metadata',
      operationId: requestedOperationId(input),
    });
    await context.propose([operation]);
    const nextEntity = { ...entity, raw: update.raw };
    return {
      suggestion: { ...updated, ...(entity.name ? { entityName: entity.name } : {}) },
      entityRevision: sourceEntityRevision(nextEntity),
    };
  };
  const reject: ZukanActionHandler = async (input, context) => {
    const { rows, revision } = await readZukanSuggestions(context);
    const index = rows.findIndex(row => row.id === input.id);
    if (index < 0) throw moduleActionInputError(`Zukan suggestion not found: ${String(input.id)}`);
    const prior = rows[index] as StoredZukanSuggestion;
    if (prior.status !== 'pending') throw moduleActionInputError(`Zukan suggestion is not pending: ${prior.id}`);
    const updated = suggestionForWrite(prior, 'rejected');
    rows[index] = updated;
    const operation = buildOperation({
      reader: context.reader,
      reads: [{ path: ZUKAN_SUGGESTIONS_PATH, revision }],
      writes: [{ path: ZUKAN_SUGGESTIONS_PATH, revision, content: zukanSuggestionFile(rows) }],
      message: `Reject Zukan suggestion ${prior.id}`,
      effect: 'metadata',
      operationId: requestedOperationId(input),
    });
    await context.propose([operation]);
    return { suggestion: updated };
  };
  return { list, create, approve, reject };
}
