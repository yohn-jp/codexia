import { createHash, randomUUID } from 'node:crypto';
import {
  type ActionResult,
  type ChangeProposal,
  codePointLength,
  type FileRevision,
  type ModuleAction,
  type ModuleActionContext,
  type ModuleContext,
  orderKeyAt,
  SCENARIO_LABEL_MAX_LENGTH,
  type SnapshotId,
  snapshotKey,
  snapshotScopeRevision,
  type ValueSchema,
} from '@codexia/contracts';
import { isNarrativeSourceJson, type NarrativeChangeSet, narrativeChangeSetSchema } from '@codexia/contracts/narrative-change-set';
import { storyEntityListShape } from '@codexia/contracts/story-entities';
import { collectNotesPlainTexts } from '@codexia/contracts/story-notes';
import { fnv1aHash } from '@codexia/contracts/text-hash';
import {
  declaredInput,
  defineModuleAction,
  moduleActionInputError,
  validateModuleActionInput,
  withModuleCapability,
} from '@codexia/module-runtime/module-actions';
import YAML from 'yaml';
import { z } from 'zod/v4';
import { buildReaderModel, readerModelInput } from './actions/reader-model.js';
import {
  seriesBindingDelete,
  seriesBindingDeleteInput,
  seriesBindingGet,
  seriesBindingUpdate,
  seriesBindingUpdateInput,
  seriesCreate,
  seriesCreateInput,
  seriesDelete,
  seriesDeleteInput,
  seriesGet,
  seriesGetInput,
  seriesList,
  seriesOverlay,
  seriesUpdate,
  seriesUpdateInput,
} from './actions/series.js';
import {
  assertSourceRevision,
  assertStateProposalFresh,
  canonical,
  contentRevision,
  entityCollectionRevision,
  normalizeStoredProposal,
  readStateProposals,
  requestedOperationId,
  requiredText,
  retryFields,
  revisionFields,
  STATE_PROPOSALS_PATH,
  STORY_STATE_ROOT,
  type StateProposal,
  type StoredStateProposal,
  slugifyHint,
  sourceEntityRevision,
  stateProposalFile,
  storedProposal,
  stringValue,
} from './actions/support.js';
import {
  createZukanHandlers,
  staleSuggestionsForNotesEdit,
  zukanApproveInput,
  zukanCreateInput,
  zukanListInput,
  zukanRejectInput,
} from './actions/zukan.js';
import { findSceneChangeImpact } from './domain/changeImpact.js';
import { buildStoryContextPackage, contextPackageInput } from './domain/context.js';
import {
  analyzeThreadLifecycles,
  buildLocationMap,
  buildMentionDictionary,
  buildSceneContext,
  buildSceneLocationInfos,
  buildSceneTimelineEntries,
  buildStoryCooccurrence,
  collectSceneTextInputs,
  findMentions,
  findStateEventIdentityConflict,
  findThreadPayoffImpact,
  getBacklinks,
  getEntityAppearances,
  getEntityStateHistory,
  getGraphData,
  getThreadStatus,
  getThreadsOverview,
  getVolumeTree,
  getWorldStateAtScene,
  listRuleStateEvents,
  type StoryEntity,
  type StoryEntityType,
} from './domain/index.js';
import {
  applyNarrativeDecisions,
  type NarrativeDecision,
  type NarrativeDisposition,
  narrativeFindings,
  narrativeSourceFingerprint,
} from './domain/narrativeReview.js';
import { nativeKnowledge } from './domain/nativeKnowledge.js';
import { temporalScene } from './domain/temporal.js';
import { findUnreadableStateEntries, type SceneStateEvent } from './domain/worldState.js';
import { buildNarrativeChangeProposal, identifyNarrativeChangeSet, verifyNarrativeChangeSetReplay } from './narrativeChangeSet.js';
import { readStoryNotes } from './notes.js';
import {
  applyEntityPatch,
  buildOperation,
  isRecord,
  makeStoryRelation,
  nextSiblingOrder,
  type ObjectValue,
  orderChapterScenesWithInsertion,
  type ProposedWrite,
  pathForEntity,
  readTextFile,
  referencedEntityIds,
  SAFE_ID,
  STORY_ENTITY_TYPES,
  sanitizeEntityLabels,
  sceneManuscriptPath,
  sceneManuscriptStub,
  serializeEntityYaml,
  stableJson,
  storyEntityScopes,
  validateEntityReferences,
  validateNewRelationDirections,
  validateStateEventReferences,
  validateStateEventSemantics,
} from './operations.js';
import {
  entityFromMetadata,
  findSceneManuscript,
  type LoadedStorySnapshot,
  readStorySnapshot,
  requireStoryEntity,
  withStoryEntity,
} from './snapshot.js';

const REVIEW_PATH = `${STORY_STATE_ROOT}/v1/narrative-review.json`;
const SCENARIO_PATH = `${STORY_STATE_ROOT}/v1/scenarios.json`;

const ID_PREFIX: Partial<Record<StoryEntityType, string>> = {
  character: 'char-',
  location: 'loc-',
  item: 'item-',
  faction: 'faction-',
  lore: 'lore-',
  scene: 'sc-',
  chapter: 'ch-',
  volume: 'vol-',
  arc: 'arc-',
  thread: 'thread-',
  event: 'event-',
  dialogue_sketch: 'ds-',
};

type MaybeStoryTokenizer = {
  analyze(
    text: string,
    snapshot: SnapshotId,
    signal: AbortSignal,
  ): Promise<{
    tokens: Array<{ surface: string; pos: string; posDetail?: string[]; start: number; end: number }>;
  }>;
};

type StoryCapabilityContext = ModuleContext & {
  acquireCapability<T>(id: string): Promise<{ value: T; release(): Promise<void> }>;
};

const passThrough: ValueSchema = {
  parse(value) {
    return value;
  },
};
const ACTION_PROPOSALS = Symbol('story-action-proposals');
function withActionProposal<T>(value: T, proposal: ChangeProposal): T & { [ACTION_PROPOSALS]?: ChangeProposal[] } {
  return Object.assign(value as object, { [ACTION_PROPOSALS]: [proposal] }) as T & { [ACTION_PROPOSALS]?: ChangeProposal[] };
}
const entityIdInput = declaredInput(z.looseObject({ id: requiredText.describe('Story entity ID from list_entities') }));
const sceneFilterInput = declaredInput(z.looseObject({ sceneId: z.string().optional().describe('Limit the result to this scene ID') }));
const metadataPatch = z.record(z.string(), z.unknown()).describe('Entity fields to set; null removes a field');
const baseRevision = z.string().optional();
const operationId = z.string().optional().describe('Caller-chosen ID that makes a retry idempotent');
const emptyInput = declaredInput(z.looseObject({}));
const sceneId = requiredText.describe('Scene ID');
/** Fields a hypothetical or proposed state event carries; kind-specific rules are checked against the project. */
const stateEvent = z.looseObject({
  kind: z.string().describe('State event kind'),
  subject: requiredText.describe('Entity ID the event is about'),
  object: requiredText.nullable().describe('Target entity or value ID, or null'),
  payload: z.unknown().optional().describe('Kind-specific object'),
  eventId: z.unknown().optional(),
  propositionId: z.unknown().optional(),
  replacesEventId: z.unknown().optional(),
  evidence: z.unknown().optional().describe('Array of {sceneId, quote?}'),
  confidence: z.unknown().optional().describe('Number from 0 to 1'),
});
const alternativesMessage = 'Provide exactly two alternatives';
const alternatives = z
  .array(
    z.looseObject({
      label: requiredText,
      events: z.array(stateEvent).max(50, 'At most fifty hypothetical events per alternative'),
    }),
    { error: alternativesMessage },
  )
  .length(2, alternativesMessage);
const reviewReasonMessage = 'Provide a scoped reason (maximum 4000 characters)';
const createEntityInput = declaredInput(
  z.looseObject({
    type: requiredText.describe('Entity type; other keys become entity fields'),
    name: z.string().optional(),
    position: z.unknown().optional(),
    ...revisionFields,
  }),
);
const compareScenarioInput = declaredInput(z.looseObject({ sceneId, alternatives }));
const saveScenarioInput = declaredInput(
  z.looseObject({
    sceneId,
    alternatives,
    label: requiredText,
    sourceFingerprint: z.string().describe('Returned by story.scenario.compare'),
    id: z.string().optional(),
    ...retryFields,
  }),
);
const adoptScenarioInput = declaredInput(
  z.looseObject({
    id: z.string().describe('Saved scenario ID'),
    alternativeIndex: z
      .literal([0, 1], { error: 'alternativeIndex must be 0 or 1' })
      .describe('Which of the two saved alternatives to adopt'),
    sourceFingerprint: z.string().describe('Returned by story.scenario.compare'),
    ...retryFields,
  }),
);
const worldStateWorkbenchInput = declaredInput(z.looseObject({ sceneId: z.string().optional() }));
const worldStateImpactInput = declaredInput(
  z.looseObject({
    sceneId,
    patch: z
      .strictObject({
        world_time: z
          .strictObject({ earliest: z.number().int(), latest: z.number().int() })
          .nullable()
          .optional()
          .describe('In-world day range'),
        location: z.string().nullable().optional().describe('Location ID where the scene happens'),
        appears: z.array(z.string()).nullable().optional().describe('IDs of the entities present'),
        effects: z.array(z.record(z.string(), z.unknown())).nullable().optional().describe('Movement and item effects (replaces the list)'),
        state_events: z
          .array(z.record(z.string(), z.unknown()))
          .nullable()
          .optional()
          .describe('State events including their sceneId (replaces the list)'),
      })
      .refine(patch => Object.keys(patch).length > 0, 'patch must change at least one field')
      .describe('Unsaved scene metadata change, in the form story.scene.metadata.update accepts'),
    baseRevision: baseRevision.describe('Scene entity revision to reject a stale preview'),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Skip this many affected and unverified scenes; restart at 0 if projectVersion differs from the first page'),
    limit: z.number().int().min(1).max(200).optional().describe('Scenes returned per list; default 50'),
  }),
);
const listStateProposalsInput = declaredInput(z.looseObject({ sceneId: z.string().optional(), status: z.string().optional() }));
const createStateProposalInput = declaredInput(z.looseObject({ sceneId, event: stateEvent, id: z.string().optional(), ...retryFields }));
const updateStateProposalInput = declaredInput(
  z.looseObject({ id: requiredText.describe('State proposal ID'), event: stateEvent, ...retryFields }),
);
const decideStateProposalInput = declaredInput(z.looseObject({ id: z.string().describe('State proposal ID'), ...retryFields }));
const markStaleStateProposalsInput = declaredInput(z.looseObject({ sceneId, ...retryFields }));
/** The proposal identity of one operation ID, with the request it was first used for. */
function retryIdentity(context: ModuleActionContext, actionId: string, input: unknown) {
  const operationId = isRecord(input) ? requestedOperationId(input)?.trim() : undefined;
  if (!operationId) return undefined;
  const digest = (value: unknown) =>
    createHash('sha256')
      .update(JSON.stringify(canonical(value)))
      .digest('hex');
  const proposalId = `story-proposal-${digest([context.reader.snapshot.projectId, actionId, operationId])}`;
  const request = digest(input);
  return {
    proposalId,
    matches: (details: unknown) => isRecord(details) && details.request === request,
    evidence: {
      id: `${proposalId}-request`,
      snapshot: context.reader.snapshot,
      module: 'story' as const,
      kind: 'retry_request',
      paths: [],
      details: { request },
    },
  };
}

const LEGACY_INPUT_NAMES = { operation_id: 'operationId', base_revision: 'baseRevision', entity_revision: 'entityRevision' };

function assertNoLegacyInputNames(value: unknown): void {
  if (!isRecord(value)) return;
  for (const [legacy, name] of Object.entries(LEGACY_INPUT_NAMES)) {
    if (Object.hasOwn(value, legacy)) throw new TypeError(`${legacy} is not accepted; use ${name}`);
  }
}

function compareEntityListOrder(a: StoryEntity, b: StoryEntity): number {
  return (a.name ?? a.id).localeCompare(b.name ?? b.id, 'ja') || a.id.localeCompare(b.id);
}

function defineStoryAction<T>(
  id: string,
  effect: ModuleAction['effect'],
  inputSchema: ValueSchema<T>,
  handler: (input: T, context: ModuleActionContext) => Promise<unknown>,
  authorOnly?: true,
): ModuleAction {
  return defineModuleAction(
    id,
    effect,
    inputSchema,
    async (value, context) => {
      if (context.signal.aborted) throw context.signal.reason ?? new Error('Action cancelled');
      // Rejected before parsing: a dropped revision precondition or retry key would silently change the request.
      validateModuleActionInput(() => assertNoLegacyInputNames(value));
      const input = validateModuleActionInput(() => inputSchema.parse(value));
      const proposals: NonNullable<Extract<ActionResult, { ok: true }>['proposals']> = [];
      const retry = effect === 'propose' ? retryIdentity(context, id, input) : undefined;
      if (retry) {
        const existing = await context.findProposal?.(retry.proposalId);
        if (existing) {
          if (!existing.evidence?.some(item => item.id === retry.evidence.id && retry.matches(item.details)))
            throw Object.assign(new Error('The operation ID was already used for a different request'), {
              code: 'proposal_identity_conflict',
            });
          return { ok: true, snapshot: context.reader.snapshot, data: { replayed: true, proposalId: existing.id }, proposals: [existing] };
        }
      }
      let retryable = retry;
      const actionContext: ModuleActionContext = {
        ...context,
        async propose(operations, evidence, proposalId) {
          // A handler with its own proposal identity keeps its own replay rule.
          const identity = proposalId === undefined ? retryable : undefined;
          if (identity) retryable = undefined;
          const proposal = await context.propose(
            operations,
            identity ? [...(evidence ?? []), identity.evidence] : evidence,
            identity?.proposalId ?? proposalId,
          );
          proposals.push(proposal);
          return proposal;
        },
      };
      const returned = (await handler(input, actionContext)) as unknown;
      let data = returned;
      if (returned && typeof returned === 'object' && ACTION_PROPOSALS in returned) {
        const result = returned as { [ACTION_PROPOSALS]?: ChangeProposal[] };
        proposals.push(...(result[ACTION_PROPOSALS] ?? []));
        const clean = { ...(returned as Record<string, unknown>) };
        delete (clean as Record<PropertyKey, unknown>)[ACTION_PROPOSALS];
        data = clean;
      }
      if (context.signal.aborted) throw context.signal.reason ?? new Error('Action cancelled');
      return { ok: true, snapshot: context.reader.snapshot, data, ...(proposals.length ? { proposals } : {}) };
    },
    {
      ...(authorOnly ? { authorOnly } : {}),
      failureCode: 'story_action_failed',
      outputSchema: passThrough,
      retryable: false,
    },
  );
}

/** `order` is the scene's narrative position, the same one rule events carry; a scene outside the hierarchy has none. */
/** 対象シーンの物語順。全作品を走査するため、操作ごとに一度だけ算出する。 */
function narrativeOrderOf(story: LoadedStorySnapshot, sceneId: string): number {
  return buildSceneLocationInfos(story).data.find(info => info.sceneId === sceneId)?.order ?? 0;
}

function createStateEvent(
  input: { id?: string; event: z.output<typeof stateEvent> },
  scene: StoryEntity,
  order: number,
  manuscriptHash: string,
): StateProposal {
  const raw = input.event;
  const { subject, object } = raw;
  const payload = isRecord(raw.payload) ? raw.payload : {};
  const kind = validateStateEventSemantics(raw.kind, object, payload);
  const now = new Date().toISOString();
  const event = {
    sceneId: scene.id,
    order,
    kind,
    subject,
    object,
    payload,
    source: 'llm-draft',
    eventId: typeof raw.eventId === 'string' && raw.eventId ? raw.eventId : `state-${randomUUID()}`,
    propositionId: typeof raw.propositionId === 'string' && raw.propositionId ? raw.propositionId : `proposition-${randomUUID()}`,
    evidence: Array.isArray(raw.evidence) ? raw.evidence : [{ sceneId: scene.id }],
    confidence: typeof raw.confidence === 'number' ? Math.max(0, Math.min(1, raw.confidence)) : 0.5,
    createdAt: now,
    status: 'proposed',
    ...(typeof raw.replacesEventId === 'string' ? { replacesEventId: raw.replacesEventId } : {}),
  };
  return {
    id: input.id && SAFE_ID.test(input.id) ? input.id : `state-proposal-${randomUUID()}`,
    event,
    manuscriptHash,
    status: 'proposed',
    conflictEventIds: [],
    duplicateOfProposalId: null,
    history: [{ action: 'created', at: now, event }],
    createdAt: now,
    updatedAt: now,
  };
}

function scenarioSaveIdentity(projectId: string, operationId: string): { scenarioId: string; proposalId: string } {
  const trimmedOperationId = operationId.trim();
  const normalizedOperationId = trimmedOperationId.startsWith('story-') ? trimmedOperationId : `story-${trimmedOperationId}`;
  const digest = createHash('sha256')
    .update(JSON.stringify([projectId, normalizedOperationId]))
    .digest('hex');
  return { scenarioId: `scenario-${digest}`, proposalId: `story-scenario-save-${digest}` };
}

function entityWithRevision(
  entity: StoryEntity,
  story: LoadedStorySnapshot,
): StoryEntity & { revision: string; fileRevision: string | null } {
  return {
    ...entity,
    revision: sourceEntityRevision(entity),
    fileRevision: story.revisions.get(entity.filePath) ?? null,
  };
}

function allocateEntityId(type: StoryEntityType, entities: ReadonlyMap<string, StoryEntity>, hint?: string): string {
  const prefix = ID_PREFIX[type] ?? `${type.replace(/_/g, '-')}-`;
  const slug = hint?.trim() ? slugifyHint(hint) : '';
  const base = slug ? `${prefix}${slug}` : `${prefix}1`;
  if (!entities.has(base) && SAFE_ID.test(base)) return base;
  for (let n = 2; n < 10_000; n++) {
    const candidate = slug ? `${base}-${n}` : `${prefix}${n}`;
    if (!entities.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

async function prepareEntityUpdate(input: {
  story: LoadedStorySnapshot;
  context: ModuleActionContext;
  id: string;
  patch: ObjectValue;
  effect?: 'structure' | 'metadata';
}): Promise<{ entity: StoryEntity; raw: ObjectValue; content: string; path: string; revision: string; reads: FileRevision[] }> {
  const entity = input.story.entities.get(input.id);
  if (!entity) throw moduleActionInputError(`Entity not found: ${input.id}`);
  // A manuscript file holds the author's text, which entity YAML would replace.
  if (entity.type === 'manuscript') throw moduleActionInputError('A manuscript is edited through its text, not as an entity');
  if (typeof input.patch.type === 'string' && input.patch.type !== entity.type)
    throw moduleActionInputError("Cannot change an entity's `type`");
  const patch = { ...input.patch };
  if (patch['links[+]'] !== undefined) {
    if (patch.relations !== undefined || !isRecord(patch['links[+]']))
      throw moduleActionInputError('`links[+]` requires one link object without `relations`');
    const link = patch['links[+]'] as ObjectValue;
    const target = link.to ?? link.target;
    if (typeof target !== 'string' || !input.story.entities.has(target)) throw moduleActionInputError('Link target not found');
    const relations = Array.isArray(entity.raw.relations) ? [...entity.raw.relations] : [];
    relations.push(makeStoryRelation(target, String(link.type ?? link.kind ?? 'related')));
    patch.relations = relations;
    delete patch['links[+]'];
  }
  const next = applyEntityPatch(entity, patch);
  validateNewRelationDirections(entity.raw.relations, next.relations, entity, input.story.entities);
  validateEntityReferences(input.story.entities, next, { omitId: entity.id, duplicateIds: input.story.duplicateIds });
  const file = await readTextFile(input.context.reader, entity.filePath);
  if (file.revision === null) throw new TypeError(`Entity file is missing: ${entity.filePath}`);
  const reads: FileRevision[] = [{ path: entity.filePath, revision: file.revision }];
  for (const id of referencedEntityIds(next)) {
    if (id === entity.id) continue;
    const referenced = input.story.entities.get(id);
    if (!referenced) throw new TypeError(`Story reference is missing: ${id}`);
    const revision = input.story.revisions.get(referenced.filePath);
    if (!revision) throw new TypeError(`Referenced entity file is missing: ${referenced.filePath}`);
    if (!reads.some(entry => entry.path === referenced.filePath)) reads.push({ path: referenced.filePath, revision });
  }
  return { entity, raw: next, content: serializeEntityYaml(next), path: entity.filePath, revision: file.revision, reads };
}

function timelineInputs(story: LoadedStorySnapshot) {
  return buildSceneLocationInfos(story).data.map(info => {
    const scene = requireStoryEntity(story, info.sceneId);
    const chapter = info.chapterId ? story.entities.get(info.chapterId) : undefined;
    const context = buildSceneContext({ ...story, sceneId: scene.id }).data;
    return {
      sceneId: scene.id,
      order: info.order,
      text: context?.manuscript?.body ?? '',
      title: typeof scene.raw.title === 'string' && scene.raw.title.trim() ? scene.raw.title : (scene.name ?? scene.id),
      explicitDateMeta: [scene.raw.date, scene.raw.storyDate, scene.raw.calendarDate].some(value => typeof value === 'string'),
      locationId: info.locationId,
      locationName: info.locationId ? story.entities.get(info.locationId)?.name : undefined,
      characters: info.characterIds.map(id => ({ id, name: story.entities.get(id)?.name?.trim() || id })),
      chapterId: info.chapterId,
      chapterName: chapter?.name,
    };
  });
}

function collectTexts(entity: StoryEntity): string[] {
  const notes = readStoryNotes(entity.raw.notes);
  const result = notes ? collectNotesPlainTexts(notes) : [];
  if (entity.body) result.push(entity.body);
  return result;
}

function buildVoicePatterns(entity: StoryEntity): ObjectValue {
  const profiles = Array.isArray(entity.raw.voice_profiles)
    ? entity.raw.voice_profiles.filter(isRecord).filter(profile => typeof profile.id === 'string')
    : [];
  if (profiles.length) {
    const firstPerson = [
      ...new Set(
        profiles.flatMap(profile =>
          Array.isArray(profile.firstPerson) ? profile.firstPerson.filter((item): item is string => typeof item === 'string') : [],
        ),
      ),
    ];
    const sentenceEndings = [
      ...new Set(
        profiles.flatMap(profile =>
          Array.isArray(profile.sentenceEndings) ? profile.sentenceEndings.filter((item): item is string => typeof item === 'string') : [],
        ),
      ),
    ];
    return { ...(firstPerson.length ? { firstPerson } : {}), ...(sentenceEndings.length ? { sentenceEndings } : {}) };
  }
  const patterns = isRecord(entity.raw.voicePatterns) ? entity.raw.voicePatterns : {};
  const result: ObjectValue = {};
  for (const key of ['firstPerson', 'sentenceEndings'] as const) {
    const list = patterns[key];
    if (Array.isArray(list)) result[key] = list.filter((item): item is string => typeof item === 'string');
  }
  if (typeof patterns.tone === 'string' && patterns.tone.length) result.tone = patterns.tone;
  if (Object.keys(result).length) return result;
  const voice = isRecord(entity.raw.voice) ? entity.raw.voice : {};
  const voiceFirstPerson = voice.first_person;
  if (Array.isArray(voiceFirstPerson)) {
    const names = voiceFirstPerson
      .filter(isRecord)
      .map(item => item.name)
      .filter((item): item is string => typeof item === 'string');
    if (names.length) result.firstPerson = names;
  }
  const duality = isRecord(voice.duality) ? voice.duality : {};
  const outer = isRecord(duality.outer) ? duality.outer : {};
  const first = isRecord(outer.first_person) ? outer.first_person : {};
  if (!result.firstPerson) {
    const names = [first.name, first.reading].filter((item): item is string => typeof item === 'string' && item.length > 0);
    if (names.length) result.firstPerson = [...new Set(names)];
  }
  if (typeof outer.tone === 'string' && outer.tone.length) result.tone = outer.tone;
  return result;
}

function suggestedTagData(input: {
  entity: StoryEntity;
  entities: ReadonlyMap<string, StoryEntity>;
  tagsConfig: ObjectValue;
  tokenize: (text: string) => Promise<Array<{ surface: string; pos: string }>>;
}): Promise<Array<{ tag: string; score: number; reason: 'keyword' | 'mention' | 'both' }>> {
  return (async () => {
    const entity = input.entity;
    const texts = collectTexts(entity);
    const foundTerms = new Set<string>();
    for (const text of texts) {
      if (!text) continue;
      let current = '';
      const flush = () => {
        if (current.length >= 2 && !/^[\s\p{P}\p{S}0-9]+$/u.test(current)) foundTerms.add(current);
        current = '';
      };
      for (const token of await input.tokenize(text)) {
        if (token.pos === '名詞') current += token.surface;
        else flush();
      }
      flush();
    }
    const categories = isRecord(input.tagsConfig.categories) ? input.tagsConfig.categories : {};
    const keywordScores = new Map<string, number>();
    for (const [category, values] of Object.entries(categories)) {
      if (!Array.isArray(values) || !values.length) continue;
      const keywords = values.filter((value): value is string => typeof value === 'string');
      if (!keywords.length) continue;
      const hits = keywords.filter(keyword => foundTerms.has(keyword)).length;
      if (hits) keywordScores.set(category, hits / keywords.length);
    }
    const mentionDictionary = buildMentionDictionary(input.entities.values());
    const mentionedIds = new Set<string>();
    for (const text of texts) for (const id of findMentions(mentionDictionary, text)) if (id !== entity.id) mentionedIds.add(id);
    const tagCounts = new Map<string, number>();
    for (const id of mentionedIds) for (const tag of input.entities.get(id)?.tags ?? []) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    const result: Array<{ tag: string; score: number; reason: 'keyword' | 'mention' | 'both' }> = [];
    for (const tag of new Set([...keywordScores.keys(), ...tagCounts.keys()])) {
      if (entity.tags?.includes(tag)) continue;
      const keywordScore = keywordScores.get(tag) ?? 0;
      const mentionScore = mentionedIds.size ? (tagCounts.get(tag) ?? 0) / mentionedIds.size : 0;
      const score = keywordScore * 0.6 + mentionScore * 0.4;
      if (score < 0.3) continue;
      result.push({ tag, score, reason: keywordScore && mentionScore ? 'both' : keywordScore ? 'keyword' : 'mention' });
    }
    return result.sort((a, b) => b.score - a.score);
  })();
}

function compareScenario(story: LoadedStorySnapshot, input: ReturnType<typeof compareScenarioInput.parse>) {
  const { sceneId } = input;
  const scene = story.entities.get(sceneId);
  if (scene?.type !== 'scene') throw moduleActionInputError('Scene not found');
  const baseline = temporalScene(story, sceneId);
  const order = narrativeOrderOf(story, sceneId);
  const canonicalEvents = listRuleStateEvents(story).data;
  const canonicalIds = new Set(canonicalEvents.map(event => event.eventId).filter((id): id is string => typeof id === 'string'));
  const alternatives = input.alternatives.map((raw, index) => {
    // Explicit identities have the same meaning in comparison and adoption. Reserve
    // them first so an implicit preview identity can never shadow a real event.
    const usedIds = new Set(canonicalIds);
    for (const event of raw.events) {
      if (event.eventId === undefined) continue;
      const id = stringValue(event.eventId, 'event.eventId');
      if (id === event.replacesEventId || usedIds.has(id)) throw moduleActionInputError(`Conflicting Scenario event identity: ${id}`);
      usedIds.add(id);
    }
    const events = raw.events.map((event, eventIndex) => {
      const candidate = createStateEvent({ event }, scene, order, 'hypothetical').event;
      validateStateEventReferences(candidate, story.entities);
      if (candidate.replacesEventId !== undefined) {
        const replaced = canonicalEvents.filter(item => item.eventId === candidate.replacesEventId);
        if (
          replaced.length !== 1 ||
          replaced[0]?.source !== 'manual' ||
          (replaced[0].status !== undefined && replaced[0].status !== 'confirmed')
        ) {
          throw moduleActionInputError(`Replacement event not found, ambiguous or not confirmed: ${candidate.replacesEventId}`);
        }
      }
      let eventId = event.eventId as string | undefined;
      if (eventId === undefined) {
        eventId = `hypothesis-${index}-${eventIndex}`;
        while (usedIds.has(eventId)) eventId += '-next';
        usedIds.add(eventId);
      }
      return { ...candidate, eventId, source: 'manual', status: 'confirmed' } as unknown as SceneStateEvent;
    });
    return { label: raw.label, hypothetical: true, projection: temporalScene(story, sceneId, events) };
  });
  return {
    baseline,
    alternatives,
    sourceFingerprint: narrativeSourceFingerprint(story),
    adoption: 'author-approved-state-proposal-required',
  };
}
type SavedScenario = { id: string; label: string; sceneId: string; alternatives: unknown[]; sourceFingerprint: string; savedAt?: string };
async function readModuleRows<T>(context: ModuleActionContext, path: string): Promise<{ rows: T[]; revision: string | null }> {
  const file = await readTextFile(context.reader, path);
  const parsed = file.content.trim() ? JSON.parse(file.content) : [];
  if (!Array.isArray(parsed)) throw new TypeError('Invalid Story module records');
  return { rows: parsed as T[], revision: file.revision };
}
async function writeModuleRows(
  context: ModuleActionContext,
  path: string,
  revision: string | null,
  rows: unknown[],
  message: string,
  operationId?: string,
  reads: FileRevision[] = [],
  proposalId?: string,
) {
  const operation = buildOperation({
    reader: context.reader,
    reads: [{ path, revision }, ...reads],
    writes: [{ path, revision, content: stableJson(rows) }],
    message,
    effect: 'metadata',
    operationId,
  });
  await context.propose([operation], undefined, proposalId);
}
async function reviewFindings(context: ModuleActionContext, story: LoadedStorySnapshot, sceneId?: string) {
  const findings = await narrativeFindings(story, sceneId);
  // Diagnostics is optional; do not invent a result when it is unavailable.
  const diagnostics = await context.invoke('diagnostics.checkConsistency', {}).catch(() => null);
  let diagnosticsAvailable = false;
  if (diagnostics?.ok && snapshotKey(diagnostics.snapshot) === snapshotKey(context.reader.snapshot)) {
    diagnosticsAvailable = true;
    const data = diagnostics.data as { issues?: unknown[] };
    for (const issue of Array.isArray(data.issues) ? data.issues : []) {
      if (!isRecord(issue) || typeof issue.message !== 'string') continue;
      const path = typeof issue.filePath === 'string' ? issue.filePath : typeof issue.path === 'string' ? issue.path : undefined;
      const revision = path ? story.revisions.get(path) : undefined;
      if (!path || !revision) continue;
      const rule = typeof issue.code === 'string' ? issue.code : 'CONSISTENCY';
      const evidence = [{ path, revision }];
      const id = createHash('sha256')
        .update(JSON.stringify(['diagnostics', rule, evidence, issue.message]))
        .digest('hex');
      findings.push({
        id,
        rule: `DIAGNOSTICS_${rule}`,
        version: 1,
        severity: issue.severity === 'error' ? 'error' : 'warning',
        certainty: 'candidate',
        targets: [],
        message: issue.message,
        evidence,
      });
    }
  }
  const { rows } = await readModuleRows<NarrativeDecision>(context, REVIEW_PATH);
  return { findings: applyNarrativeDecisions(findings, rows), diagnosticsAvailable };
}

type StoryActionHandler<T = ObjectValue> = (input: T, context: ModuleActionContext) => Promise<unknown>;

const compareScenarioAction: StoryActionHandler<ReturnType<typeof compareScenarioInput.parse>> = async (input, context) =>
  compareScenario(await readStorySnapshot(context.reader, { includeManuscripts: true }), input);

const listScenariosAction: StoryActionHandler = async (_input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const { rows } = await readModuleRows<SavedScenario>(context, SCENARIO_PATH);
  const fingerprint = narrativeSourceFingerprint(story);
  return rows.map(row => ({ ...row, stale: row.sourceFingerprint !== fingerprint }));
};

const saveScenarioAction: StoryActionHandler<ReturnType<typeof saveScenarioInput.parse>> = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const comparison = compareScenario(story, input);
  if (input.sourceFingerprint !== comparison.sourceFingerprint)
    throw Object.assign(new Error('Story changed; compare alternatives again'), { code: 'stale_source' });
  const { rows, revision } = await readModuleRows<SavedScenario>(context, SCENARIO_PATH);
  const operationId = requestedOperationId(input);
  const identity = operationId ? scenarioSaveIdentity(context.reader.snapshot.projectId, operationId) : undefined;
  const id = input.id ?? identity?.scenarioId ?? randomUUID();
  if (!SAFE_ID.test(id)) throw moduleActionInputError('Invalid scenario id');
  const label = input.label.trim();
  if (codePointLength(label) > SCENARIO_LABEL_MAX_LENGTH) throw moduleActionInputError('Invalid scenario label');
  const saved: SavedScenario = {
    id,
    label,
    sceneId: input.sceneId,
    alternatives: input.alternatives,
    sourceFingerprint: comparison.sourceFingerprint,
  };
  await writeModuleRows(
    context,
    SCENARIO_PATH,
    revision,
    [...rows.filter(row => row.id !== id), saved],
    `Save hypothetical scenario ${label}`,
    operationId,
    [],
    identity?.proposalId,
  );
  return saved;
};

const adoptScenarioAction: StoryActionHandler<ReturnType<typeof adoptScenarioInput.parse>> = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const { rows, revision } = await readModuleRows<SavedScenario>(context, SCENARIO_PATH);
  const saved = rows.find(row => row.id === input.id);
  if (!saved) throw moduleActionInputError('Scenario not found');
  const fingerprint = narrativeSourceFingerprint(story);
  if (saved.sourceFingerprint !== fingerprint || input.sourceFingerprint !== fingerprint)
    throw Object.assign(new Error('Saved scenario is stale; compare and save again before adoption'), { code: 'stale_source' });
  // Saved rows are stored data, so they are read through the same declaration as a comparison request.
  const source = validateModuleActionInput(() => compareScenarioInput.parse(saved));
  compareScenario(story, source);
  const { alternativeIndex } = input;
  const alternative = source.alternatives[alternativeIndex] as (typeof source.alternatives)[number];
  const scene = requireStoryEntity(story, source.sceneId);
  const manuscriptPath = typeof scene.raw.manuscript === 'string' ? scene.raw.manuscript : undefined;
  const manuscript = findSceneManuscript(story.entities.values(), scene)?.body ?? '';
  const order = narrativeOrderOf(story, scene.id);
  const manuscriptHash = fnv1aHash(manuscript);
  const proposals = alternative.events.map(event => createStateEvent({ event }, scene, order, manuscriptHash));
  for (const proposal of proposals) validateStateEventReferences(proposal.event, story.entities);
  const pending = await readStateProposals(context.reader);
  const occupied = new Set<unknown>(listRuleStateEvents(story).data.map(event => event.eventId));
  for (const row of pending.rows) {
    const prior = normalizeStoredProposal(row);
    if (prior.status === 'proposed' || prior.status === 'stale') occupied.add(prior.event.eventId);
  }
  for (const proposal of proposals) {
    const id = proposal.event.eventId;
    if (occupied.has(id) || id === proposal.event.replacesEventId)
      throw moduleActionInputError(`Conflicting Scenario event identity: ${id}`);
    occupied.add(id);
  }
  const operation = buildOperation({
    reader: context.reader,
    reads: [
      { path: SCENARIO_PATH, revision },
      { path: STATE_PROPOSALS_PATH, revision: pending.revision },
      { path: scene.filePath, revision: story.revisions.get(scene.filePath) ?? null },
      ...(manuscriptPath ? [{ path: manuscriptPath, revision: story.revisions.get(manuscriptPath) ?? null }] : []),
    ],
    writes: [
      {
        path: STATE_PROPOSALS_PATH,
        revision: pending.revision,
        content: stateProposalFile([...pending.rows, ...proposals.map(proposal => storedProposal(proposal))]),
      },
    ],
    message: 'Submit scenario alternative as state proposals',
    effect: 'metadata',
    operationId: requestedOperationId(input),
  });
  await context.propose([operation]);
  return { scenarioId: saved.id, alternativeIndex, proposals };
};

const worldStateWorkbenchAction: StoryActionHandler<ReturnType<typeof worldStateWorkbenchInput.parse>> = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const scenes = [...story.entities.values()].filter(entity => entity.type === 'scene');
  const events = listRuleStateEvents(story).data;
  const proposals = (await readStateProposals(context.reader)).rows.map(row => normalizeStoredProposal(row));
  const { sceneId } = input;
  const filtered = sceneId ? proposals.filter(proposal => proposal.event.sceneId === sceneId) : proposals;
  return { scenes, events: sceneId ? events.filter(event => event.sceneId === sceneId) : events, proposals: filtered };
};

/** Read-only preview: the author applies the same patch through story.scene.metadata.update. */
const worldStateImpactAction: StoryActionHandler<ReturnType<typeof worldStateImpactInput.parse>> = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: false });
  const current = story.entities.get(input.sceneId);
  if (current?.type !== 'scene') throw moduleActionInputError('Scene not found');
  assertSourceRevision(input, sourceEntityRevision(current));
  const update = await prepareEntityUpdate({ story, context, id: current.id, patch: input.patch, effect: 'metadata' });
  // Only patched fields are checked, so an older saved entry does not block an unrelated preview.
  const unreadable = findUnreadableStateEntries(current.id, update.raw).filter(entry => Object.hasOwn(input.patch, entry.split('[', 1)[0]));
  if (unreadable.length > 0) throw moduleActionInputError(`The world state cannot read: ${unreadable.join(', ')}`);
  for (const event of input.patch.state_events ?? []) {
    if (event.object !== undefined && event.object !== null && typeof event.object !== 'string')
      throw moduleActionInputError('State event object must be an entity ID or null');
    if (event.payload !== undefined && !isRecord(event.payload)) throw moduleActionInputError('State event payload must be an object');
    validateStateEventSemantics(event.kind, event.object ?? null, isRecord(event.payload) ? event.payload : {});
    validateStateEventReferences(event, story.entities, { duplicateIds: story.duplicateIds });
  }
  const { data } = findSceneChangeImpact({
    before: story,
    after: withStoryEntity(story, requireStoryEntityProjection(current, update.raw)),
    sceneId: current.id,
    revisionOf: sourceEntityRevision,
  });
  const offset = input.offset ?? 0;
  const end = offset + (input.limit ?? 50);
  return {
    impact: {
      ...data,
      affected: data.affected.slice(offset, end),
      unverified: data.unverified.slice(offset, end),
      totals: { affected: data.affected.length, unverified: data.unverified.length },
      nextOffset: end < Math.max(data.affected.length, data.unverified.length) ? end : null,
    },
  };
};

const listStateProposalsAction: StoryActionHandler<ReturnType<typeof listStateProposalsInput.parse>> = async (input, context) => {
  const proposals = (await readStateProposals(context.reader)).rows.map(row => normalizeStoredProposal(row));
  return proposals.filter(
    proposal =>
      (input.sceneId === undefined || proposal.event.sceneId === input.sceneId) &&
      (input.status === undefined || proposal.status === input.status),
  );
};

async function proposeStateProposalsWrite(
  context: ModuleActionContext,
  revision: string | null,
  rows: readonly StoredStateProposal[],
  message: string,
  input: ObjectValue,
) {
  await context.propose([
    buildOperation({
      reader: context.reader,
      reads: [{ path: STATE_PROPOSALS_PATH, revision }],
      writes: [{ path: STATE_PROPOSALS_PATH, revision, content: stateProposalFile(rows) }],
      message,
      effect: 'metadata',
      operationId: requestedOperationId(input),
    }),
  ]);
}

const createStateProposalAction: StoryActionHandler<ReturnType<typeof createStateProposalInput.parse>> = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const scene = story.entities.get(input.sceneId);
  if (scene?.type !== 'scene') throw moduleActionInputError(`Scene not found: ${input.sceneId}`);
  const manuscript = findSceneManuscript(story.entities.values(), scene)?.body ?? '';
  const proposal = createStateEvent(input, scene, narrativeOrderOf(story, scene.id), fnv1aHash(manuscript));
  validateStateEventReferences(proposal.event, story.entities);
  const { rows, revision } = await readStateProposals(context.reader);
  if (rows.some(row => row.id === proposal.id))
    throw Object.assign(new Error(`State proposal already exists: ${proposal.id}`), { code: 'proposal_conflict' });
  await proposeStateProposalsWrite(
    context,
    revision,
    [...rows, storedProposal(proposal)],
    `Propose world-state event for ${scene.id}`,
    input,
  );
  return proposal;
};

const updateStateProposalAction: StoryActionHandler<ReturnType<typeof updateStateProposalInput.parse>> = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const { rows, revision } = await readStateProposals(context.reader);
  const index = rows.findIndex(row => row.id === input.id);
  const stored = rows[index];
  if (!stored) throw moduleActionInputError(`State proposal not found: ${input.id}`);
  const prior = normalizeStoredProposal(stored);
  if (prior.status !== 'proposed' && prior.status !== 'stale') throw moduleActionInputError('State proposal is not editable');
  const scene = story.entities.get(String(prior.event.sceneId));
  if (scene?.type !== 'scene') throw moduleActionInputError('State proposal scene not found');
  const manuscript = findSceneManuscript(story.entities.values(), scene)?.body ?? '';
  const updated = createStateEvent({ id: prior.id, event: input.event }, scene, narrativeOrderOf(story, scene.id), fnv1aHash(manuscript));
  validateStateEventReferences(updated.event, story.entities);
  updated.createdAt = prior.createdAt;
  updated.history = [...prior.history, { action: 'edited', at: updated.updatedAt, event: updated.event }];
  rows[index] = storedProposal(updated, rows[index]);
  await proposeStateProposalsWrite(context, revision, rows, `Edit world-state proposal ${prior.id}`, input);
  return updated;
};

const approveStateProposalAction: StoryActionHandler<ReturnType<typeof decideStateProposalInput.parse>> = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const { rows, revision } = await readStateProposals(context.reader);
  const index = rows.findIndex(row => row.id === input.id);
  const stored = rows[index];
  if (!stored) throw moduleActionInputError(`State proposal not found: ${input.id}`);
  const prior = normalizeStoredProposal(stored);
  const scene = story.entities.get(String(prior.event.sceneId));
  if (scene?.type !== 'scene') throw moduleActionInputError('State proposal scene not found');
  const manuscriptPath = typeof scene.raw.manuscript === 'string' ? scene.raw.manuscript : undefined;
  const manuscript = findSceneManuscript(story.entities.values(), scene)?.body ?? '';
  assertStateProposalFresh(prior, fnv1aHash(manuscript));
  validateStateEventReferences(prior.event, story.entities);
  const identityConflict = findStateEventIdentityConflict(story, prior.event);
  if (identityConflict) throw moduleActionInputError(identityConflict);
  const event = { ...prior.event, source: 'manual', status: 'confirmed' };
  const rawEvents = Array.isArray(scene.raw.state_events) ? scene.raw.state_events : [];
  const now = new Date().toISOString();
  const updatedProposal = {
    ...prior,
    status: 'approved',
    updatedAt: now,
    history: [...prior.history, { action: 'approved', at: now, event }],
  };
  rows[index] = storedProposal(updatedProposal, rows[index]);
  const sceneFile = await readTextFile(context.reader, scene.filePath);
  if (sceneFile.revision === null) throw new TypeError(`Scene file is missing: ${scene.filePath}`);
  const sceneRaw = { ...scene.raw, state_events: [...rawEvents, event] };
  const operation = buildOperation({
    reader: context.reader,
    reads: [
      { path: scene.filePath, revision: sceneFile.revision },
      { path: STATE_PROPOSALS_PATH, revision },
      ...(manuscriptPath ? [{ path: manuscriptPath, revision: story.revisions.get(manuscriptPath) ?? null }] : []),
    ],
    writes: [
      { path: scene.filePath, revision: sceneFile.revision, content: serializeEntityYaml(sceneRaw) },
      { path: STATE_PROPOSALS_PATH, revision, content: stateProposalFile(rows) },
    ],
    ...(typeof prior.event.eventId === 'string'
      ? { readScopes: [{ prefix: 'plot', revision: await snapshotScopeRevision(context.reader, 'plot') }] }
      : {}),
    message: `Confirm world-state event from proposal ${prior.id}`,
    effect: 'metadata',
    operationId: requestedOperationId(input),
  });
  await context.propose([operation]);
  return updatedProposal;
};

const rejectStateProposalAction: StoryActionHandler<ReturnType<typeof decideStateProposalInput.parse>> = async (input, context) => {
  const { rows, revision } = await readStateProposals(context.reader);
  const index = rows.findIndex(row => row.id === input.id);
  const stored = rows[index];
  if (!stored) throw moduleActionInputError(`State proposal not found: ${input.id}`);
  const prior = normalizeStoredProposal(stored);
  if (prior.status !== 'proposed' && prior.status !== 'stale') throw moduleActionInputError('State proposal is not rejectable');
  const now = new Date().toISOString();
  const updated = {
    ...prior,
    status: 'rejected',
    updatedAt: now,
    history: [...prior.history, { action: 'rejected', at: now, event: prior.event }],
  };
  rows[index] = storedProposal(updated, rows[index]);
  await proposeStateProposalsWrite(context, revision, rows, `Reject world-state proposal ${prior.id}`, input);
  return updated;
};

const markStaleStateProposalsAction: StoryActionHandler<ReturnType<typeof markStaleStateProposalsInput.parse>> = async (input, context) => {
  const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
  const scene = story.entities.get(input.sceneId);
  if (scene?.type !== 'scene') throw moduleActionInputError('Scene not found');
  const hash = fnv1aHash(findSceneManuscript(story.entities.values(), scene)?.body ?? '');
  const { rows, revision } = await readStateProposals(context.reader);
  const changed: StateProposal[] = [];
  for (const [index, row] of rows.entries()) {
    const proposal = normalizeStoredProposal(row);
    if (proposal.event.sceneId !== scene.id || proposal.status !== 'proposed' || proposal.manuscriptHash === hash) continue;
    const now = new Date().toISOString();
    const updated = {
      ...proposal,
      status: 'stale',
      updatedAt: now,
      history: [...proposal.history, { action: 'stale', at: now, event: proposal.event }],
    };
    rows[index] = storedProposal(updated, row);
    changed.push(updated);
  }
  if (!changed.length) return [];
  await proposeStateProposalsWrite(context, revision, rows, `Mark stale world-state proposals for ${scene.id}`, input);
  return changed;
};

const declaredNarrativeInput = declaredInput(narrativeChangeSetSchema);
const narrativeInput: ValueSchema<NarrativeChangeSet> = {
  ...declaredNarrativeInput,
  parse(value) {
    if (!isNarrativeSourceJson(value))
      throw moduleActionInputError('NarrativeChangeSet exceeds source JSON limits or contains unsafe JSON');
    return declaredNarrativeInput.parse(value);
  },
};
const proposeNarrativeChangeSetAction: StoryActionHandler<NarrativeChangeSet> = async (input, context) => {
  const source = identifyNarrativeChangeSet(context, input);
  const existingResult = await context.invoke('core.proposals.get', { proposalId: source.coreProposalId });
  if (existingResult.ok) {
    const replayed = verifyNarrativeChangeSetReplay(existingResult.data, source);
    return withActionProposal(replayed.summary, replayed.proposal);
  }
  if (!new Set(['PROPOSAL_NOT_FOUND', 'proposal_not_found']).has(existingResult.error.code)) {
    throw Object.assign(new Error(`Unable to verify existing Core proposal identity: ${existingResult.error.message}`), {
      code: existingResult.error.code,
    });
  }
  const converted = await buildNarrativeChangeProposal(context, input, source);
  await context.propose(converted.operations, converted.evidence, converted.proposalId);
  return converted.summary;
};

const createEntityAction: StoryActionHandler<ReturnType<typeof createEntityInput.parse>> = async (input, context) => {
  const type = input.type as StoryEntityType;
  if (!STORY_ENTITY_TYPES.has(type)) throw moduleActionInputError(`Unsupported entity type: ${type}`);
  const story = await readStorySnapshot(context.reader);
  const collectionRevision = entityCollectionRevision(story.entities.values());
  const treeRevision = contentRevision(getVolumeTree(story).data);
  const { baseRevision } = input;
  if (baseRevision !== undefined && baseRevision !== collectionRevision && !(type === 'scene' && baseRevision === treeRevision)) {
    throw Object.assign(new Error(`Stale baseRevision: Story entities changed; current revision is ${collectionRevision}`), {
      code: 'operation_precondition_conflict',
    });
  }
  const data: ObjectValue = { ...input };
  for (const field of ['type', 'baseRevision', 'operationId', 'position']) delete data[field];
  const hint =
    typeof data.slug === 'string'
      ? data.slug
      : typeof data.name === 'string'
        ? data.name
        : typeof data.title === 'string'
          ? data.title
          : undefined;
  const slugId =
    type === 'scene' && typeof data.slug === 'string' ? (data.slug.startsWith('sc-') ? data.slug : `sc-${data.slug}`) : undefined;
  const id = typeof data.id === 'string' && data.id ? data.id : (slugId ?? allocateEntityId(type, story.entities, hint));
  delete data.slug;
  if (type === 'scene' && data.volume === undefined) data.volume = story.entities.get(String(data.chapter))?.raw.volume;
  if (story.entities.has(id) || story.duplicateIds.has(id))
    throw Object.assign(new Error(`Entity with id "${id}" already exists or is duplicated`), { code: 'entity_conflict' });
  data.id = id;
  data.type = type;
  if (type === 'scene' && Array.isArray(data.characters)) {
    if (!data.characters.every(character => typeof character === 'string'))
      throw moduleActionInputError('characters must be a string array');
    const relations = Array.isArray(data.relations) ? [...data.relations] : [];
    for (const character of data.characters as string[]) {
      if (story.entities.get(character)?.type !== 'character') throw moduleActionInputError(`Character not found: ${character}`);
      relations.push(makeStoryRelation(character, 'appears'));
    }
    data.relations = relations;
    delete data.characters;
  }
  sanitizeEntityLabels(data);
  if ((type === 'chapter' || type === 'scene') && (data.order === undefined || data.order === null)) {
    data.order = nextSiblingOrder(story.entities.values(), type, type === 'chapter' ? data.volume : data.chapter);
  }
  if (type === 'chapter') {
    const volume = story.entities.get(String(data.volume));
    if (volume?.type !== 'volume') throw moduleActionInputError('`volume` must reference an existing volume id');
  }
  if (type === 'scene') {
    const chapter = story.entities.get(String(data.chapter));
    if (chapter?.type !== 'chapter') throw moduleActionInputError('`chapter` must reference an existing chapter id');
    const volume = story.entities.get(String(data.volume));
    if (volume?.type !== 'volume') throw moduleActionInputError('`volume` must reference an existing volume id');
    if (chapter.raw.volume !== data.volume) throw moduleActionInputError('Scene chapter must belong to its volume');
    data.manuscript = sceneManuscriptPath(String(data.volume), String(data.chapter), id);
    if (data.location !== undefined && story.entities.get(String(data.location))?.type !== 'location')
      throw moduleActionInputError('location must reference an existing location');
  }
  validateEntityReferences(story.entities, data, { duplicateIds: story.duplicateIds });
  const referenceReads: FileRevision[] = [];
  for (const referenceId of referencedEntityIds(data)) {
    const referenced = story.entities.get(referenceId);
    if (!referenced || story.duplicateIds.has(referenceId))
      throw Object.assign(new Error(`Story reference is missing or ambiguous: ${referenceId}`), {
        code: 'operation_precondition_conflict',
      });
    const referenceRevision = story.revisions.get(referenced.filePath);
    if (!referenceRevision) throw new TypeError(`Referenced entity file is missing: ${referenced.filePath}`);
    if (!referenceReads.some(entry => entry.path === referenced.filePath))
      referenceReads.push({ path: referenced.filePath, revision: referenceRevision });
  }
  const path = pathForEntity(type, id, data);
  const current = await readTextFile(context.reader, path);
  if (current.revision !== null) throw Object.assign(new Error(`File already exists: ${path}`), { code: 'entity_conflict' });
  const filesToWrite: ProposedWrite[] = [{ path, revision: null, content: serializeEntityYaml(data) }];
  const readPaths = new Set([path]);
  if (type === 'scene') {
    const manuscript = String(data.manuscript);
    const manuscriptFile = await readTextFile(context.reader, manuscript);
    if (manuscriptFile.revision !== null) throw Object.assign(new Error(`File already exists: ${manuscript}`), { code: 'entity_conflict' });
    filesToWrite.push({ path: manuscript, revision: null, content: sceneManuscriptStub(id, data.title) });
    readPaths.add(manuscript);
  }
  const reads: FileRevision[] = [{ path, revision: null }];
  if (type === 'scene') {
    const hasPosition = input.position !== undefined;
    if (hasPosition && (!Number.isInteger(input.position) || (input.position as number) < 1))
      throw moduleActionInputError('position must be a positive integer');
    if (hasPosition) {
      const finalIds = orderChapterScenesWithInsertion(
        story.entities.values(),
        String(data.chapter),
        id,
        input.position as number,
        story.documentOrderByEntityId,
      );
      data.order = orderKeyAt(finalIds.indexOf(id) + 1);
      filesToWrite[0] = { path, revision: null, content: serializeEntityYaml(data) };
      for (const sceneId of finalIds) {
        if (sceneId === id) continue;
        const sibling = requireStoryEntity(story, sceneId);
        const revision = story.revisions.get(sibling.filePath);
        if (!revision) throw new TypeError(`Scene file is missing: ${sibling.filePath}`);
        reads.push({ path: sibling.filePath, revision });
        const nextOrder = orderKeyAt(finalIds.indexOf(sceneId) + 1);
        if (sibling.raw.order !== nextOrder) {
          filesToWrite.push({
            path: sibling.filePath,
            revision,
            content: serializeEntityYaml({ ...sibling.raw, order: nextOrder }),
          });
        }
      }
    }
  }
  for (const parentId of [data.volume, data.chapter]) {
    if (typeof parentId === 'string') {
      const parent = story.entities.get(parentId);
      if (parent) reads.push({ path: parent.filePath, revision: story.revisions.get(parent.filePath) ?? null });
    }
  }
  for (const filePath of readPaths) if (!reads.some(entry => entry.path === filePath)) reads.push({ path: filePath, revision: null });
  const completeReads = [...new Map([...reads, ...referenceReads].map(entry => [entry.path, entry])).values()];
  const operation = buildOperation({
    reader: context.reader,
    reads: completeReads,
    readScopes: await storyEntityScopes(context.reader),
    writes: filesToWrite,
    message: `Create Story ${type} ${id}`,
    effect: type === 'scene' || type === 'chapter' || type === 'volume' ? 'structure' : 'metadata',
    operationId: requestedOperationId(input),
  });
  await context.propose([operation]);
  return { id, type, name: typeof data.name === 'string' ? data.name : undefined, tags: data.tags, filePath: path, raw: data };
};

/** Re-project an updated entity so its response matches the next read of the same metadata. */
function requireStoryEntityProjection(current: StoryEntity, raw: ObjectValue): StoryEntity {
  const next = entityFromMetadata(current.filePath, raw, current.id, current.type);
  if (!next) throw new TypeError(`Story entity projection failed: ${current.id}`);
  return next;
}

async function proposeEntityMetadataUpdate(
  input: ObjectValue,
  context: ModuleActionContext,
  options: {
    id: string;
    patch: ObjectValue;
    requireScene?: boolean;
    messagePrefix: string;
  },
) {
  const story = await readStorySnapshot(context.reader);
  const { id, patch } = options;
  const current = story.entities.get(id);
  if (!current || (options.requireScene && current.type !== 'scene')) {
    throw moduleActionInputError(options.requireScene ? 'Scene not found' : `Entity not found: ${id}`);
  }
  assertSourceRevision(input, sourceEntityRevision(current));
  const update = await prepareEntityUpdate({
    story,
    context,
    id: current.id,
    patch,
    ...(options.requireScene ? { effect: 'metadata' as const } : {}),
  });
  const freshness = Object.hasOwn(patch, 'notes')
    ? await staleSuggestionsForNotesEdit(context, current.id, current.raw.notes, update.raw.notes)
    : { reads: [], writes: [] };
  const operation = buildOperation({
    reader: context.reader,
    operationId: requestedOperationId(input),
    reads: [...update.reads, ...freshness.reads],
    writes: [{ path: update.path, revision: update.revision, content: update.content }, ...freshness.writes],
    message: `${options.messagePrefix} ${current.id}`,
    effect: 'metadata',
  });
  await context.propose([operation]);
  const next = requireStoryEntityProjection(current, update.raw);
  return { ...next, revision: sourceEntityRevision(next) };
}

function makeActions(moduleContext: StoryCapabilityContext): ModuleAction[] {
  const read = 'read' as const;
  const propose = 'propose' as const;
  const compute = 'compute' as const;
  const zukan = createZukanHandlers({ sourceEntityRevision, prepareEntityUpdate });
  return [
    defineStoryAction('story.changes.propose', propose, narrativeInput, proposeNarrativeChangeSetAction),
    defineStoryAction('story.snapshot.materialize', read, emptyInput, async (_input, context) => {
      const snapshot = await readStorySnapshot(context.reader);
      return { entities: snapshot.entities.size, links: snapshot.links.length };
    }),
    defineStoryAction('story.entities.list', read, declaredInput(z.strictObject(storyEntityListShape)), async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      const entities = [...story.entities.values()]
        .filter(entity => (!input.type || entity.type === input.type) && (!input.tag || entity.tags?.includes(input.tag)))
        .sort(compareEntityListOrder);
      const page = entities
        .slice(input.offset, input.offset + input.limit)
        .map(entity =>
          input.detail
            ? entityWithRevision(entity, story)
            : { id: entity.id, type: entity.type, name: entity.name ?? entity.raw.title, revision: sourceEntityRevision(entity) },
        );
      const next = input.offset + page.length;
      return { total: entities.length, entities: page, ...(next < entities.length ? { next_offset: next } : {}) };
    }),
    defineStoryAction('story.entities.collection-revision', read, emptyInput, async (_input, context) => {
      const story = await readStorySnapshot(context.reader);
      return { revision: entityCollectionRevision(story.entities.values()) };
    }),
    defineStoryAction('story.entities.get', read, entityIdInput, async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      const entity = story.entities.get(input.id);
      return entity ? entityWithRevision(entity, story) : null;
    }),
    defineStoryAction('story.entities.create', propose, createEntityInput, createEntityAction),
    defineStoryAction(
      'story.entities.update',
      propose,
      declaredInput(
        z.looseObject({
          id: requiredText.describe('Story entity ID'),
          patch: metadataPatch,
          baseRevision: requiredText.describe('Entity revision returned by story.entities.get'),
          operationId,
        }),
      ),
      (input, context) =>
        proposeEntityMetadataUpdate(input, context, {
          id: input.id,
          patch: input.patch,
          messagePrefix: 'Update Story entity',
        }),
    ),
    defineStoryAction(
      'story.scene.metadata.update',
      propose,
      declaredInput(
        z.looseObject({
          sceneId: requiredText.describe('Scene ID'),
          patch: metadataPatch,
          baseRevision: baseRevision.describe('Scene entity revision to reject a stale update'),
          operationId,
        }),
      ),
      (input, context) =>
        proposeEntityMetadataUpdate(input, context, {
          id: input.sceneId,
          patch: input.patch,
          requireScene: true,
          messagePrefix: 'Update Story scene metadata',
        }),
    ),
    defineStoryAction(
      'story.entities.backlinks',
      read,
      entityIdInput,
      async (input, context) => getBacklinks({ ...(await readStorySnapshot(context.reader)), toId: input.id }).data,
    ),
    defineStoryAction(
      'story.entities.appearances',
      read,
      entityIdInput,
      async (input, context) => getEntityAppearances({ ...(await readStorySnapshot(context.reader)), entityId: input.id }).data,
    ),
    defineStoryAction('story.entities.voice-patterns', read, entityIdInput, async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      const entity = story.entities.get(input.id);
      if (!entity) return null;
      return buildVoicePatterns(entity);
    }),
    defineStoryAction('story.entities.freshness', read, entityIdInput, async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      const id = input.id;
      const entity = story.entities.get(id);
      if (!entity) return null;
      const mentionable = [...story.entities.values()].filter(item =>
        ['character', 'location', 'item', 'faction', 'event', 'lore', 'thread'].includes(item.type),
      );
      const dictionary = buildMentionDictionary(mentionable);
      const scenes = [...story.entities.values()].filter(item => item.type === 'scene');
      const mentionedIn = new Set<string>();
      for (const scene of scenes) {
        const text = findSceneManuscript(story.entities.values(), scene)?.body;
        if (text && findMentions(dictionary, text).includes(id)) mentionedIn.add(scene.id);
      }
      const baseline =
        isRecord(entity.raw.notesMentionBaseline) && Array.isArray(entity.raw.notesMentionBaseline.sceneIds)
          ? entity.raw.notesMentionBaseline.sceneIds.filter((value): value is string => typeof value === 'string')
          : null;
      const current = [...mentionedIn].sort((a, b) => a.localeCompare(b));
      const known = new Set(baseline ?? []);
      const newMentionSceneIds = baseline ? current.filter(sceneId => !known.has(sceneId)) : [];
      return {
        entityId: id,
        newMentionCount: newMentionSceneIds.length,
        newMentionSceneIds,
        notesUpdatedAt:
          baseline && isRecord(entity.raw.notesMentionBaseline) && typeof entity.raw.notesMentionBaseline.updatedAt === 'string'
            ? entity.raw.notesMentionBaseline.updatedAt
            : null,
      };
    }),
    defineStoryAction('story.entities.suggested-tags', compute, entityIdInput, async (input, context) => {
      const story = await readStorySnapshot(context.reader);
      const entity = story.entities.get(input.id);
      if (!entity) throw moduleActionInputError(`Entity not found: ${input.id}`);
      const config = await context.reader.read('meta/tags.yaml');
      const tagsConfig = config ? (YAML.parse(config.content) as ObjectValue) : { categories: {} };
      return withModuleCapability(
        moduleContext,
        'nlp.tokenizer',
        context.signal,
        async (tokenizer: MaybeStoryTokenizer) =>
          suggestedTagData({
            entity,
            entities: story.entities,
            tagsConfig: isRecord(tagsConfig) ? tagsConfig : { categories: {} },
            tokenize: async text => (await tokenizer.analyze(text, context.reader.snapshot, context.signal)).tokens,
          }),
        {
          onAcquireError: () =>
            Object.assign(new Error('Suggested tags require the optional NLP tokenizer. Enable the NLP module and retry.'), {
              code: 'feature_unavailable',
            }),
        },
      );
    }),
    defineStoryAction('story.tags.list', read, emptyInput, async (_input, context) => {
      const story = await readStorySnapshot(context.reader);
      return [...new Set([...story.entities.values()].flatMap(entity => entity.tags ?? []))].sort((a, b) => a.localeCompare(b));
    }),
    defineStoryAction(
      'story.scene.context',
      read,
      declaredInput(z.union([z.looseObject({ sceneId }), z.strictObject({ allManuscripts: z.literal(true) })])),
      async (input, context) => {
        const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
        if (!('sceneId' in input)) {
          const scenes = [...story.entities.values()].filter(entity => entity.type === 'scene').sort(compareEntityListOrder);
          const manuscripts = scenes.flatMap(scene => {
            if (context.signal.aborted) throw context.signal.reason ?? new Error('Action cancelled');
            const body = buildSceneContext({ ...story, sceneId: scene.id }).data?.manuscript?.body;
            return body === undefined ? [] : [{ sceneId: scene.id, body }];
          });
          return { sceneCount: scenes.length, manuscripts };
        }
        const scene = story.entities.get(input.sceneId);
        const result = buildSceneContext({ ...story, sceneId: input.sceneId }).data;
        if (!result || !scene) return null;
        const manuscript = result.manuscript;
        return {
          ...result,
          sceneRevision: sourceEntityRevision(scene),
          sceneFileRevision: story.revisions.get(scene.filePath) ?? null,
          manuscriptPath: manuscript?.filePath ?? (typeof scene.raw.manuscript === 'string' ? scene.raw.manuscript : null),
          manuscriptRevision: manuscript ? sourceEntityRevision(manuscript) : null,
          manuscriptFileRevision: manuscript ? (story.revisions.get(manuscript.filePath) ?? null) : null,
        };
      },
    ),
    defineStoryAction('story.volumes.tree', read, emptyInput, async (_input, context) => {
      const tree = getVolumeTree(await readStorySnapshot(context.reader)).data;
      return { tree, revision: contentRevision(tree) };
    }),
    defineStoryAction(
      'story.threads.overview',
      read,
      emptyInput,
      async (_input, context) => getThreadsOverview(await readStorySnapshot(context.reader)).data,
    ),
    defineStoryAction(
      'story.threads.status',
      read,
      declaredInput(
        z.looseObject({
          at: z.string().optional().describe('Scene ID at which to evaluate thread status'),
          threadId: z.string().optional().describe('Limit the result to this thread ID'),
        }),
      ),
      async (input, context) =>
        (
          await getThreadStatus({
            ...(await readStorySnapshot(context.reader, { includeManuscripts: true })),
            ...(input.at !== undefined ? { at: input.at } : {}),
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
          })
        ).data,
    ),
    defineStoryAction(
      'story.threads.lifecycle',
      read,
      declaredInput(
        z.looseObject({
          threadId: z.string().optional().describe('Limit the result to this thread ID'),
          plantSceneId: z
            .string()
            .optional()
            .describe(
              'With threadId: a scene that plants the thread and is about to stop doing so. Returns only the explicitly registered payoff scenes to revisit, without reading manuscripts',
            ),
        }),
      ),
      async (input, context) => {
        if (input.plantSceneId !== undefined) {
          const { threadId, plantSceneId } = input;
          if (threadId === undefined) throw new TypeError('threadId is required with plantSceneId');
          const story = await readStorySnapshot(context.reader, { includeManuscripts: false });
          return { impact: findThreadPayoffImpact({ ...story, threadId, plantSceneId }).data };
        }
        const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
        const scenes = collectSceneTextInputs(story).data;
        const lifecycle = await analyzeThreadLifecycles({ ...story, scenes });
        const ids = input.threadId !== undefined ? new Set([input.threadId]) : null;
        return {
          snapshots: lifecycle.data.snapshots.filter(item => !ids || ids.has(item.threadId)),
          warnings: lifecycle.data.warnings.filter(item => !ids || ids.has(item.threadId)),
        };
      },
    ),
    defineStoryAction(
      'story.graph.query',
      read,
      declaredInput(
        z.looseObject({
          types: z.array(z.string(), { error: 'types must be a string array' }).optional().describe('Entity types to include'),
          maxNodes: z.unknown().optional().describe('Integer from 1 to 2000; default 1000'),
        }),
      ),
      async (input, context) => {
        const types = input.types as StoryEntityType[] | undefined;
        const story = await readStorySnapshot(context.reader, {
          includeNativeDocuments: types === undefined || types.includes('manuscript'),
        });
        const graph = getGraphData({ ...story, types }).data;
        const maxNodes =
          typeof input.maxNodes === 'number' && Number.isInteger(input.maxNodes) ? Math.max(1, Math.min(2000, input.maxNodes)) : 1000;
        const nodes = graph.nodes.slice(0, maxNodes);
        const nodeIds = new Set(nodes.map(node => node.id));
        return { nodes, edges: graph.edges.filter(edge => nodeIds.has(edge.from) && nodeIds.has(edge.to)) };
      },
    ),
    defineStoryAction(
      'story.cooccurrence',
      read,
      declaredInput(
        z.looseObject({
          sceneIds: z
            .array(z.string().min(1).max(256), { error: 'sceneIds must be an array of at most 10000 scene IDs' })
            .max(10_000, 'sceneIds must be an array of at most 10000 scene IDs')
            .optional(),
        }),
      ),
      async (input, context) => {
        const story = await readStorySnapshot(context.reader);
        return buildStoryCooccurrence({ ...story, sceneIds: input.sceneIds });
      },
    ),
    defineStoryAction(
      'story.map.query',
      read,
      emptyInput,
      async (_input, context) => buildLocationMap(await readStorySnapshot(context.reader)).data,
    ),
    defineStoryAction('story.timeline.query', read, sceneFilterInput, async (input, context) => {
      const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
      const entries = buildSceneTimelineEntries({ snapshot: context.reader.snapshot, scenes: timelineInputs(story) }).data;
      return input.sceneId !== undefined ? entries.filter(entry => entry.sceneId === input.sceneId) : entries;
    }),
    defineStoryAction(
      'story.world-state.temporal',
      read,
      declaredInput(z.looseObject({ sceneId: requiredText.describe('Scene ID') })),
      async (input, context) => temporalScene(await readStorySnapshot(context.reader), input.sceneId),
    ),
    defineStoryAction('story.world-state.impact', read, worldStateImpactInput, worldStateImpactAction),
    defineStoryAction('story.knowledge.links', read, sceneFilterInput, async (input, context) => {
      if (!context.reader.knowledge) {
        throw Object.assign(new Error('Knowledge links are unavailable for this snapshot'), { code: 'snapshot_unavailable' });
      }
      const story = await readStorySnapshot(context.reader, { includeManuscripts: false });
      return nativeKnowledge(context.reader, story, input.sceneId);
    }),
    defineStoryAction('story.context.package', read, contextPackageInput, async (input, context) => {
      return buildStoryContextPackage(context.reader, input, page => context.invoke('core.vocabulary.list', page));
    }),

    defineStoryAction('story.narrative.review', read, sceneFilterInput, async (input, context) => {
      const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
      return reviewFindings(context, story, input.sceneId);
    }),
    defineStoryAction(
      'story.narrative.disposition',
      propose,
      declaredInput(
        z.looseObject({
          id: requiredText.describe('Finding ID from story.narrative.review'),
          status: z.enum(['confirmed', 'rejected', 'held', 'exception'], { error: 'Invalid review disposition' }),
          reason: z
            .string({ error: reviewReasonMessage })
            .max(4000, reviewReasonMessage)
            .refine(value => value.trim() !== '', reviewReasonMessage),
          sceneId: z.string().optional(),
          ...retryFields,
        }),
      ),
      async (input, context) => {
        const story = await readStorySnapshot(context.reader, { includeManuscripts: true });
        const current = await reviewFindings(context, story, input.sceneId);
        const item = current.findings.find(f => f.id === input.id);
        if (!item) throw Object.assign(new Error('Finding changed; refresh review'), { code: 'stale_source' });
        const status: NarrativeDisposition = input.status;
        const reason = input.reason.trim();
        const { rows, revision } = await readModuleRows<NarrativeDecision>(context, REVIEW_PATH);
        const decision = { id: item.id, status, reason, evidence: item.evidence };
        await writeModuleRows(
          context,
          REVIEW_PATH,
          revision,
          [...rows.filter(row => row.id !== item.id), decision],
          `Review narrative finding ${item.id}`,
          requestedOperationId(input),
          item.evidence,
        );
        return decision;
      },
    ),
    defineStoryAction('story.scenario.compare', read, compareScenarioInput, compareScenarioAction),
    defineStoryAction('story.scenario.list', read, emptyInput, listScenariosAction),
    defineStoryAction('story.scenario.save', propose, saveScenarioInput, saveScenarioAction),
    defineStoryAction('story.scenario.adopt', propose, adoptScenarioInput, adoptScenarioAction),
    defineStoryAction(
      'story.world-state.at-scene',
      read,
      declaredInput(z.looseObject({ sceneId })),
      async (input, context) => getWorldStateAtScene({ ...(await readStorySnapshot(context.reader)), sceneId: input.sceneId }).data,
    ),
    defineStoryAction(
      'story.world-state.history',
      read,
      declaredInput(z.looseObject({ entityId: requiredText.describe('Story entity ID') })),
      async (input, context) => getEntityStateHistory({ ...(await readStorySnapshot(context.reader)), entityId: input.entityId }).data,
    ),
    defineStoryAction('story.world-state.workbench', read, worldStateWorkbenchInput, worldStateWorkbenchAction),
    defineStoryAction('story.state-proposals.list', read, listStateProposalsInput, listStateProposalsAction),
    defineStoryAction('story.state-proposals.create', propose, createStateProposalInput, createStateProposalAction),
    defineStoryAction('story.state-proposals.update', propose, updateStateProposalInput, updateStateProposalAction),
    defineStoryAction('story.state-proposals.approve', propose, decideStateProposalInput, approveStateProposalAction, true),
    defineStoryAction('story.state-proposals.reject', propose, decideStateProposalInput, rejectStateProposalAction, true),
    defineStoryAction('story.state-proposals.stale', propose, markStaleStateProposalsInput, markStaleStateProposalsAction),
    defineStoryAction('story.zukan-suggestions.list', read, zukanListInput, zukan.list),
    defineStoryAction('story.zukan-suggestions.create', propose, zukanCreateInput, zukan.create),
    defineStoryAction('story.zukan-suggestions.approve', propose, zukanApproveInput, zukan.approve, true),
    defineStoryAction('story.zukan-suggestions.reject', propose, zukanRejectInput, zukan.reject, true),
    defineStoryAction('story.reader-model.build', compute, readerModelInput, buildReaderModel),
    defineStoryAction('story.series.list', read, emptyInput, seriesList),
    defineStoryAction('story.series.get', read, seriesGetInput, seriesGet),
    defineStoryAction('story.series.create', propose, seriesCreateInput, seriesCreate),
    defineStoryAction('story.series.update', propose, seriesUpdateInput, seriesUpdate),
    defineStoryAction('story.series.delete', propose, seriesDeleteInput, seriesDelete),
    defineStoryAction('story.series.binding.get', read, emptyInput, seriesBindingGet),
    defineStoryAction('story.series.binding.update', propose, seriesBindingUpdateInput, seriesBindingUpdate),
    defineStoryAction('story.series.binding.delete', propose, seriesBindingDeleteInput, seriesBindingDelete),
    defineStoryAction('story.series.overlay', read, emptyInput, seriesOverlay),
  ];
}

export function createStoryActions(context: ModuleContext): ModuleAction[] {
  return makeActions(context as StoryCapabilityContext);
}
