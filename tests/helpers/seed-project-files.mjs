import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

// The root has no YAML dependency of its own; resolve the one Core reads hierarchy metadata with.
// Resolved on first use: a container harness with JSON metadata has no repository layout to resolve it from.
const parseYaml = content => createRequire(new URL('../../packages/core/package.json', import.meta.url))('yaml').parse(content);

const HIERARCHY = [
  ['volume', /^plot\/volumes\/[^/]+\/volume\.yaml$/u],
  ['chapter', /^plot\/volumes\/[^/]+\/chapters\/[^/]+\/chapter\.yaml$/u],
  ['scene', /^plot\/volumes\/[^/]+\/chapters\/[^/]+\/scenes\/[^/]+\.yaml$/u],
];
const PATH_MAPPINGS = 'core.document-paths';

/**
 * Seeds the canonical PostgreSQL records behind authored paths: hierarchy YAML becomes documents with their path mapping,
 * a mapped manuscript path updates its document, and every other path is a stored source file.
 */
export async function seedProjectFiles(persistence, projectId, files, parseMetadata = parseYaml) {
  const actor = { authorId: 'module-acceptance-owner', clientId: 'module-acceptance' };
  const manuscripts = new Set();
  await persistence.transaction(async tx => {
    const mappings = new Map((await tx.listModuleRecords(projectId, PATH_MAPPINGS)).map(record => [record.value.metadataPath, record]));
    const documentIds = new Map([...mappings.values()].map(record => [`${record.value.metadata.id}`, record.key]));
    for (const [kind, pattern] of HIERARCHY) {
      for (const [path, content] of Object.entries(files).filter(([path]) => pattern.test(path))) {
        const metadata = parseMetadata(content);
        const existing = mappings.get(path);
        if (existing) {
          await tx.saveHierarchyPathMapping({ projectId, documentId: existing.key, ...existing.value, metadata });
          continue;
        }
        const manuscriptPath =
          kind === 'scene'
            ? (metadata.manuscript ??
              path.replace(/^plot\/volumes\/(.*)\.yaml$/u, 'manuscript/$1.md').replace(/\/(chapters|scenes)\//gu, '/'))
            : undefined;
        const parent = kind === 'scene' ? metadata.chapter : kind === 'chapter' ? metadata.volume : undefined;
        const created = await tx.createDocument({
          projectId,
          documentId: randomUUID(),
          parentId: parent === undefined ? null : documentIds.get(`${parent}`),
          kind,
          title: String(metadata.title ?? metadata.name ?? metadata.id),
          orderKey: String(metadata.order ?? documentIds.size),
          markdown: (manuscriptPath && files[manuscriptPath]) || '',
          authorId: actor.authorId,
          idempotencyKey: randomUUID(),
        });
        documentIds.set(`${metadata.id}`, created.document.id);
        if (manuscriptPath) manuscripts.add(manuscriptPath);
        await tx.saveHierarchyPathMapping({
          projectId,
          documentId: created.document.id,
          metadataPath: path,
          ...(manuscriptPath ? { manuscriptPath } : {}),
          metadata,
        });
      }
    }
    const byManuscript = new Map([...mappings.values()].map(record => [record.value.manuscriptPath, record.key]));
    for (const [path, content] of Object.entries(files)) {
      if (HIERARCHY.some(([, pattern]) => pattern.test(path)) || manuscripts.has(path)) continue;
      if (byManuscript.has(path)) {
        const document = await tx.getDocument(projectId, byManuscript.get(path));
        const revision = await tx.getRevision(projectId, document.id, document.headRevisionId);
        await tx.saveDocument({
          projectId,
          documentId: document.id,
          baseRevisionId: revision.id,
          changes: [{ fromUtf16: 0, toUtf16: revision.markdown.length, insert: content }],
          resultingSha256: createHash('sha256').update(content).digest('hex'),
          ...actor,
          idempotencyKey: randomUUID(),
        });
        continue;
      }
      if (path.startsWith('manuscript/')) throw new Error(`Seed ${path} together with its scene metadata`);
      const stored = await tx.getModuleRecord(projectId, 'core.artifacts', path);
      await tx.saveModuleRecord({
        projectId,
        moduleId: 'core.artifacts',
        key: path,
        value: { content, encoding: 'utf8' },
        expectedVersion: stored?.version ?? null,
      });
    }
  });
}
