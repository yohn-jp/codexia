import { randomUUID } from 'node:crypto';
import type { ActionResult, ModuleAction, ModuleActionContext, ValueSchema } from '@codexia/contracts';
import { PUBLISHING_EPISODES_KEY, PUBLISHING_SHARE_GRANTS_KEY } from '@codexia/contracts';
import { readEpubBibleEntries } from './bible.js';
import { mergeEpisodeMap, readEpisodeMap } from './episodes.js';
import { buildEpubExport, type EpubExportOptions } from './epub.js';
import { createShareGrant, readShareGrants, type ShareGrant, safeShareGrant } from './grants.js';
import { buildPlaintextExport, type PlaintextOptions } from './plaintext.js';
import { readPublishingProjectFromCore, resolveShareScope, type ShareScope } from './project.js';
import { collectScenesForVerticalPrint, composeVerticalPrintText } from './verticalPrint.js';

type RecordValue = Record<string, unknown>;
type Parser<T> = (value: unknown) => T;
type Runner<I, O> = (input: I, context: ModuleActionContext) => Promise<O> | O;

function object(value: unknown, label = 'input'): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as RecordValue;
}

function string(value: unknown, label: string): string;
function string(value: unknown, label: string, optional: boolean): string | undefined;
function string(value: unknown, label: string, optional = false): string | undefined {
  if (optional && value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  return value;
}

function boolean(value: unknown, label: string, fallback = false): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`);
  return value;
}

function outputObject(value: unknown): RecordValue {
  return object(value, 'Action output');
}

function valueSchema<T>(parse: Parser<T>): ValueSchema<T> {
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

function parseScopeExport(value: unknown): PlaintextOptions['scope'] {
  if (value === 'all' || value === 'volume' || value === 'chapter') return value;
  throw new Error('scope must be all, volume, or chapter');
}

function parseExportInput(value: unknown): PlaintextOptions {
  const data = object(value);
  const scope = parseScopeExport(data.scope);
  const id = string(data.id, 'id', true);
  if (scope !== 'all' && !id?.trim()) throw new Error('A volume or chapter ID is required');
  return { scope, ...(id === undefined ? {} : { id }) };
}

function parsePlaintextInput(value: unknown): PlaintextOptions {
  const data = object(value);
  const base = parseExportInput(data);
  const stripMarkup = boolean(data.stripMarkup, 'stripMarkup');
  const dialect = data.dialect;
  if (dialect !== undefined && dialect !== 'kakuyomu' && dialect !== 'narou') throw new Error('dialect must be kakuyomu or narou');
  if (stripMarkup && dialect) throw new Error('stripMarkup and dialect are mutually exclusive');
  return { ...base, stripMarkup, ...(dialect ? { dialect } : {}) };
}

function parseEpubInput(value: unknown): EpubExportOptions {
  const data = object(value);
  const base = parseExportInput(data);
  const coverPath = string(data.coverPath, 'coverPath', true);
  const title = string(data.title, 'title', true);
  const subtitle = string(data.subtitle, 'subtitle', true);
  return {
    ...base,
    ...(coverPath === undefined ? {} : { coverPath }),
    ...(title === undefined ? {} : { title }),
    ...(subtitle === undefined ? {} : { subtitle }),
    includeBibleAppendix: boolean(data.includeBibleAppendix, 'includeBibleAppendix'),
  };
}

function parseVerticalInput(value: unknown): { scope: PlaintextOptions['scope']; id?: string } {
  return parseExportInput(value);
}

function parseEpisodeInput(value: unknown): { episodes: unknown[] } {
  const data = object(value);
  if (!Array.isArray(data.episodes)) throw new Error('episodes must be an array');
  return { episodes: data.episodes };
}

function parseShareCreateInput(value: unknown): { scope: ShareScope; label?: string; expiresInHours?: number } {
  const data = object(value);
  if (data.kind !== 'volume' && data.kind !== 'chapter' && data.kind !== 'scene') throw new Error('kind must be volume, chapter, or scene');
  const id = string(data.id, 'id');
  if (!id.trim()) throw new Error('A share scope ID is required');
  const label = string(data.label, 'label', true);
  const expiresInHours = data.expiresInHours === undefined ? undefined : Number(data.expiresInHours);
  if (expiresInHours !== undefined && !Number.isFinite(expiresInHours)) throw new Error('expiresInHours must be a number');
  return {
    scope: { kind: data.kind, id },
    ...(label === undefined ? {} : { label }),
    ...(expiresInHours === undefined ? {} : { expiresInHours }),
  };
}

function parseShareRevokeInput(value: unknown): { id: string } {
  const data = object(value);
  const id = string(data.id, 'id');
  if (!id.trim()) throw new Error('A share grant ID is required');
  return { id };
}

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
    defineAction(valueSchema(parsePlaintextInput), 'publishing.export.plaintext', 'compute', async (input, context) => {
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
    defineAction(valueSchema(parseEpubInput), 'publishing.export.epub', 'compute', async (input, context) => {
      const project = await readPublishingProjectFromCore(context, input);
      const bibleEntries = input.includeBibleAppendix ? await readEpubBibleEntries(context.reader) : [];
      const exported = await buildEpubExport(project, input, context.reader, bibleEntries);
      return { filename: exported.filename, mediaType: 'application/epub+zip', contentBase64: exported.buffer.toString('base64') };
    }),
  );

  actions.push(
    defineAction(valueSchema(parseVerticalInput), 'publishing.export.vertical-print', 'compute', async (input, context) => {
      const project = await readPublishingProjectFromCore(context, input);
      const scenes = collectScenesForVerticalPrint(project, input.scope, input.id);
      const text = composeVerticalPrintText(scenes.map(scene => ({ id: scene.id, title: scene.title, body: scene.body })));
      return { text, sectionCount: scenes.length };
    }),
  );

  actions.push(
    defineAction(
      valueSchema(value => object(value)),
      'publishing.project.tree',
      'read',
      async (_input, context) => {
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
      },
    ),
  );

  actions.push(
    defineAction(
      valueSchema(value => object(value)),
      'publishing.episodes.read',
      'read',
      async (_input, context) => {
        const { document } = await readEpisodeMap(context);
        return { episodes: document.episodes };
      },
    ),
  );

  actions.push(
    defineAction(valueSchema(parseEpisodeInput), 'publishing.episodes.propose', 'propose', async (input, context) => {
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
    defineAction(
      valueSchema(value => object(value)),
      'publishing.shares.list',
      'read',
      async (_input, context) => {
        const { grants } = await readShareGrants(context);
        const now = Date.now();
        return {
          shares: grants.map(grant => ({ ...safeShareGrant(grant), active: !grant.revokedAt && Date.parse(grant.expiresAt) > now })),
        };
      },
    ),
  );

  actions.push(
    defineAction(valueSchema(parseShareCreateInput), 'publishing.shares.create', 'propose', async (input, context) => {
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
    defineAction(valueSchema(parseShareRevokeInput), 'publishing.shares.revoke', 'propose', async (input, context) => {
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
