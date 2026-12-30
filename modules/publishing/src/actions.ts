import { randomUUID } from 'node:crypto';
import type { ActionResult, ModuleAction, ModuleActionContext, ValueSchema } from '@codexia/contracts';
import { HIERARCHY_KINDS, PUBLISHING_EPISODES_KEY, PUBLISHING_SHARE_GRANTS_KEY } from '@codexia/contracts';
import { declaredInput } from '@codexia/module-runtime/module-actions';
import { z } from 'zod/v4';
import { readEpubBibleEntries } from './bible.js';
import { mergeEpisodeMap, readEpisodeMap } from './episodes.js';
import { buildEpubExport } from './epub.js';
import { createShareGrant, readShareGrants, type ShareGrant, safeShareGrant } from './grants.js';
import { buildPlaintextExport } from './plaintext.js';
import { readPublishingProjectFromCore, resolveShareScope, type ShareScope } from './project.js';
import { collectScenesForVerticalPrint, composeVerticalPrintText } from './verticalPrint.js';

type RecordValue = Record<string, unknown>;
type Runner<I, O> = (input: I, context: ModuleActionContext) => Promise<O> | O;

function object(value: unknown, label = 'input'): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as RecordValue;
}

function outputObject(value: unknown): RecordValue {
  return object(value, 'Action output');
}

function valueSchema<T>(parse: (value: unknown) => T): ValueSchema<T> {
  return { parse };
}

function defineAction<I, O>(inputSchema: ValueSchema<I>, id: string, effect: ModuleAction['effect'], run: Runner<I, O>): ModuleAction {
  return {
    id,
    effect,
    inputSchema,
    outputSchema: valueSchema(outputObject),
    async invoke(input, context): Promise<ActionResult> {
      const data = await run(input as I, context);
      return { ok: true, snapshot: context.reader.snapshot, data };
    },
  };
}

/** Proposals made through `proposeOwnModuleRecord`, which only an author holding publish permission has. */
function publishingWrite<I, O>(inputSchema: ValueSchema<I>, id: string, run: Runner<I, O>): ModuleAction {
  return { ...defineAction(inputSchema, id, 'propose', run), publishingAuthorOnly: true };
}

const optionalString = (label: string) => z.string({ error: `${label} must be a string` }).optional();
const optionalFlag = (label: string) =>
  z
    .boolean({ error: `${label} must be a boolean` })
    .optional()
    .transform(value => value ?? false);
const emptyInput = declaredInput(z.looseObject({}));

const scopeIdRequired = 'A volume or chapter ID is required';
const scopeError = { error: 'scope must be all, volume, or chapter' };
const scopeId = 'Volume or chapter ID; required unless scope is all';
// Unions rather than refinements, so the published schema states the same conditions that validation enforces.
const exportScope = <T extends z.ZodRawShape>(extra: T) =>
  z.discriminatedUnion(
    'scope',
    [
      z.object({ ...extra, scope: z.literal('all', scopeError), id: optionalString('id').describe(scopeId) }),
      z.object({
        ...extra,
        scope: z.enum(['volume', 'chapter'], scopeError),
        id: z.string({ error: scopeIdRequired }).regex(/\S/u, scopeIdRequired).describe(scopeId),
      }),
    ],
    scopeError,
  );

const dialect = z.enum(['kakuyomu', 'narou'], { error: 'dialect must be kakuyomu or narou' }).optional();
/** Either markup is left in place, or no platform dialect is requested. */
const markupChoice = z.union([z.object({ stripMarkup: z.literal(false).optional() }), z.object({ dialect: z.never().optional() })], {
  error: 'stripMarkup and dialect are mutually exclusive',
});

const verticalInput = declaredInput(exportScope({}));
const plaintextInput = declaredInput(z.intersection(exportScope({ stripMarkup: optionalFlag('stripMarkup'), dialect }), markupChoice));
const epubInput = declaredInput(
  exportScope({
    coverPath: optionalString('coverPath'),
    title: optionalString('title'),
    subtitle: optionalString('subtitle'),
    includeBibleAppendix: optionalFlag('includeBibleAppendix'),
  }),
);
const episodesInput = declaredInput(
  z.object({
    episodes: z
      .array(z.unknown(), { error: 'episodes must be an array' })
      .describe('Each: {id, number, title, scope: volume|chapter, scopeId, publishedAt?, sceneIds?}; null clears the last two'),
  }),
);
const requiredId = (message: string) => z.string({ error: 'id must be a string' }).refine(id => id.trim() !== '', message);
const shareCreateInput = declaredInput(
  z
    .object({
      kind: z.enum(HIERARCHY_KINDS, { error: 'kind must be volume, chapter, or scene' }),
      id: requiredId('A share scope ID is required'),
      label: optionalString('label'),
      expiresInHours: z.coerce.number({ error: 'expiresInHours must be a number' }).optional(),
    })
    .transform(({ kind, id, label, expiresInHours }) => ({
      scope: { kind, id } satisfies ShareScope,
      ...(label === undefined ? {} : { label }),
      ...(expiresInHours === undefined ? {} : { expiresInHours }),
    })),
);
const shareRevokeInput = declaredInput(z.object({ id: requiredId('A share grant ID is required') }));

async function proposeShareGrants(context: ModuleActionContext, grants: ShareGrant[], expectedVersion: number | null) {
  if (!context.proposeOwnModuleRecord) throw new Error('Publishing share proposals are unavailable');
  return context.proposeOwnModuleRecord({
    key: PUBLISHING_SHARE_GRANTS_KEY,
    value: { version: 1, grants: [...grants].sort((left, right) => left.id.localeCompare(right.id)) },
    expectedVersion,
    idempotencyKey: randomUUID(),
  });
}

export function createPublishingActions(): ModuleAction[] {
  const actions: ModuleAction[] = [];

  actions.push(
    defineAction(plaintextInput, 'publishing.export.plaintext', 'compute', async (input, context) => {
      const project = await readPublishingProjectFromCore(context, input);
      const exported = buildPlaintextExport(project, input);
      return {
        filename: exported.filename,
        mediaType: 'text/plain; charset=utf-8',
        contentBase64: Buffer.from(exported.text, 'utf8').toString('base64'),
      };
    }),
  );

  actions.push(
    defineAction(epubInput, 'publishing.export.epub', 'compute', async (input, context) => {
      const project = await readPublishingProjectFromCore(context, input);
      const bibleEntries = input.includeBibleAppendix ? await readEpubBibleEntries(context.reader) : [];
      const exported = await buildEpubExport(project, input, context.reader, bibleEntries);
      return { filename: exported.filename, mediaType: 'application/epub+zip', contentBase64: exported.buffer.toString('base64') };
    }),
  );

  actions.push(
    defineAction(verticalInput, 'publishing.export.vertical-print', 'compute', async (input, context) => {
      const project = await readPublishingProjectFromCore(context, input);
      const scenes = collectScenesForVerticalPrint(project, input.scope, input.id);
      const text = composeVerticalPrintText(scenes.map(scene => ({ id: scene.id, title: scene.title, body: scene.body })));
      return { text, sectionCount: scenes.length };
    }),
  );

  actions.push(
    defineAction(emptyInput, 'publishing.project.tree', 'read', async (_input, context) => {
      const project = await readPublishingProjectFromCore(context, { includeManuscripts: false });
      return {
        title: project.title,
        rootSceneCount: project.rootScenes?.length ?? 0,
        rootScenes: (project.rootScenes ?? []).map(scene => ({ id: scene.id, title: scene.title })),
        volumes: project.volumes.map(volume => ({
          id: volume.id,
          title: volume.title,
          chapters: volume.chapters.map(chapter => ({
            id: chapter.id,
            title: chapter.title,
            scenes: chapter.scenes.map(scene => ({ id: scene.id, title: scene.title })),
          })),
        })),
      };
    }),
  );

  actions.push(
    defineAction(emptyInput, 'publishing.episodes.read', 'read', async (_input, context) => {
      const { document } = await readEpisodeMap(context);
      return { episodes: document.episodes };
    }),
  );

  actions.push(
    publishingWrite(episodesInput, 'publishing.episodes.propose', async (input, context) => {
      if (!context.proposeOwnModuleRecord) throw new Error('Publishing episode proposals are unavailable');
      const existing = await readEpisodeMap(context);
      const document = mergeEpisodeMap(existing.document, input.episodes);
      const changeSet = await context.proposeOwnModuleRecord({
        key: PUBLISHING_EPISODES_KEY,
        value: { version: 1, document },
        expectedVersion: existing.version,
        idempotencyKey: randomUUID(),
      });
      return {
        episodes: document.episodes,
        proposalId: changeSet.id,
        changeSet,
        activation: 'requires author approval and PostgreSQL apply',
      };
    }),
  );

  actions.push(
    defineAction(emptyInput, 'publishing.shares.list', 'read', async (_input, context) => {
      const { grants } = await readShareGrants(context);
      const now = Date.now();
      return {
        shares: grants.map(grant => ({ ...safeShareGrant(grant), active: !grant.revokedAt && Date.parse(grant.expiresAt) > now })),
      };
    }),
  );

  actions.push(
    publishingWrite(shareCreateInput, 'publishing.shares.create', async (input, context) => {
      const project = await readPublishingProjectFromCore(context, { includeManuscripts: false });
      resolveShareScope(project, input.scope);
      const { grants, version } = await readShareGrants(context);
      const { grant, rawToken } = createShareGrant(input);
      const changeSet = await proposeShareGrants(context, [...grants, grant], version);
      return {
        share: safeShareGrant(grant),
        token: rawToken,
        proposalId: changeSet.id,
        changeSet,
        activation: 'This link becomes readable only after author approval and PostgreSQL apply.',
      };
    }),
  );

  actions.push(
    publishingWrite(shareRevokeInput, 'publishing.shares.revoke', async (input, context) => {
      const existing = await readShareGrants(context);
      const index = existing.grants.findIndex(grant => grant.id === input.id);
      const prior = existing.grants[index];
      if (!prior) throw new Error('Share grant not found');
      let revokedAt = prior.revokedAt;
      if (!prior.revokedAt) {
        const revoked = {
          ...prior,
          grantVersion: prior.grantVersion + 1,
          revocationVersion: prior.revocationVersion + 1,
          revokedAt: new Date().toISOString(),
        };
        existing.grants[index] = revoked;
        revokedAt = revoked.revokedAt;
      }
      const changeSet = await proposeShareGrants(context, existing.grants, existing.version);
      return {
        id: input.id,
        revokedAt,
        proposalId: changeSet.id,
        changeSet,
        activation: 'Revocation reaches public readers after the change is approved and applied.',
      };
    }),
  );

  return actions;
}
