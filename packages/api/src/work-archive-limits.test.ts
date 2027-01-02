import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { EvidenceId, KnowledgeGraphBatchLimits, KnowledgeNodeId, Persistence, ProjectId } from '@codexia/persistence-contracts';
import { exportWorkArchive } from './work-archive.js';

const projectId = randomUUID() as ProjectId;
const nodeId = randomUUID() as KnowledgeNodeId;
const documentId = randomUUID();
const revisionId = randomUUID();
const evidenceId = randomUUID() as EvidenceId;
const quoteSha256 = createHash('sha256').update('x').digest('hex');
const records = (count: number, build: (index: number) => Record<string, unknown>) =>
  Array.from({ length: count }, (_, index) => build(index));
const mentionNodeIds = Array.from({ length: 999 }, () => randomUUID());

const aliasRows = (count: number) =>
  records(count, i => ({
    id: randomUUID(),
    nodeId,
    surface: `a${i}`,
    normalized: `a${i}`,
    scope: null,
    status: 'confirmed',
  }));
const relationRows = (count: number) =>
  records(count, i => ({
    id: randomUUID(),
    sourceId: nodeId,
    targetId: nodeId,
    type: `r${i}`,
    attributes: {},
    validity: {},
    status: 'confirmed',
  }));
const mentionRows = (count: number) =>
  records(count, i => ({
    evidenceId,
    nodeId: mentionNodeIds[i] ?? randomUUID(),
    status: 'confirmed',
    source: `s${i}`,
    confidence: null,
    extractorVersion: null,
  }));
const assertionRows = (count: number) =>
  records(count, () => ({
    id: randomUUID(),
    proposition: {},
    modality: 'stated',
    perspective: 'narrator',
    narrativeTime: {},
    confidence: null,
    status: 'confirmed',
  }));

function mentionStore(count: number): Persistence {
  return persistence({
    listAllKnowledgeNodes: async () => mentionNodeIds.map(id => ({ id, type: 'person', name: 'A', attributes: {}, status: 'confirmed' })),
    listMentionLinks: async (_project: unknown, _evidence: unknown, limit = 500) => mentionRows(count).slice(0, limit),
  });
}

function assertionStore(count: number): Persistence {
  const assertions = assertionRows(count);
  return persistence({
    listAssertions: async () => assertions,
    listEvidenceAssertions: async (_project: unknown, _evidence: unknown, limit = 100) =>
      records(count, i => ({ assertionId: assertions[i]?.id, evidenceId, role: 'supports' })).slice(0, limit),
  });
}

function persistence(
  overrides: Record<string, unknown> &
    Partial<
      Record<
        'listKnowledgeAliases' | 'listKnowledgeRelations' | 'listMentionLinks' | 'listEvidenceAssertions',
        (_project: ProjectId, _node: KnowledgeNodeId | EvidenceId, limit: number) => Promise<Record<string, unknown>[]>
      >
    >,
): Persistence {
  const reader = {
    getProject: async () => ({ id: projectId, title: 'Fixture', settings: {}, version: 1, createdAt: '', updatedAt: '' }),
    listDocuments: async () => [
      { id: documentId, parentId: null, kind: 'scene', title: 'Scene', orderKey: '0', headRevisionId: revisionId },
    ],
    getDocumentHeadMarkdownBytes: async (_scope: ProjectId, heads: readonly unknown[]) => heads.length,
    getDocumentHeadRevisions: async () => [{ documentId, revisionId, revision: { id: revisionId, markdown: 'x' } }],
    listAllKnowledgeNodes: async () => [{ id: nodeId, type: 'person', name: 'A', attributes: {}, status: 'confirmed' }],
    async *scanKnowledgeGraphBatches(project: ProjectId, nodes: readonly KnowledgeNodeId[], limits: KnowledgeGraphBatchLimits) {
      const aliases: { nodeId: KnowledgeNodeId; alias: Record<string, unknown> }[] = [];
      const relations: { nodeId: KnowledgeNodeId; relation: Record<string, unknown> }[] = [];
      for (const nodeId of nodes) {
        const aliasRows = await overrides.listKnowledgeAliases?.(project, nodeId, limits.aliasesPerNode);
        const relationRows = await overrides.listKnowledgeRelations?.(project, nodeId, limits.relationsPerNode);
        for (const alias of aliasRows ?? []) aliases.push({ nodeId, alias });
        for (const relation of relationRows ?? []) relations.push({ nodeId, relation });
      }
      yield { aliases, relations };
    },
    listEvidenceDocumentIds: async () => [documentId],
    listDocumentEvidence: async () => [
      { id: evidenceId, documentId, revisionId, fromUtf16: 0, toUtf16: 1, quoteSha256, status: 'confirmed' },
    ],
    async *scanEvidenceLinkPages(
      project: ProjectId,
      ids: readonly EvidenceId[],
      limits: { mentionsPerAnchor: number; assertionsPerAnchor: number },
    ) {
      for (const evidenceId of ids) {
        yield {
          evidenceId,
          mentions: (await overrides.listMentionLinks?.(project, evidenceId, limits.mentionsPerAnchor)) ?? [],
          assertions: (await overrides.listEvidenceAssertions?.(project, evidenceId, limits.assertionsPerAnchor)) ?? [],
        };
      }
    },
    listAssertions: async () => [],
    getModuleRecord: async () => undefined,
    listModuleRecords: async () => [],
    listPortableModuleRecords: async () => ({ records: (async function* () {})(), omittedAuthorityModules: [] }),
    ...overrides,
  };
  return {
    read: work => work(reader as never),
    transaction: async () => {
      throw new Error('unused');
    },
    close: async () => {},
  } as Persistence;
}

test('archive export rejects full alias, relation, mention, and assertion-evidence pages', async t => {
  const cases = [
    [
      'aliases',
      [1000, 1001],
      (count: number) =>
        persistence({ listKnowledgeAliases: async (_project: unknown, _node: unknown, limit = 500) => aliasRows(count).slice(0, limit) }),
    ],
    [
      'relations',
      [1000, 1001],
      (count: number) =>
        persistence({
          listKnowledgeRelations: async (_project: unknown, _node: unknown, limit = 500) => relationRows(count).slice(0, limit),
        }),
    ],
    ['mentions', [1000, 1001], (count: number) => mentionStore(count)],
    ['assertion evidence', [200, 201], (count: number) => assertionStore(count)],
  ] as const;
  for (const [name, counts, createStore] of cases)
    for (const count of counts) {
      await t.test(`${name} at ${count}`, async () => {
        await assert.rejects(exportWorkArchive(createStore(count), projectId), { code: 'WORK_ARCHIVE_LIMIT' });
      });
    }
});

test('archive export returns every row immediately below each bounded page limit', async t => {
  const cases: readonly [string, Persistence, (archive: Awaited<ReturnType<typeof exportWorkArchive>>) => number, number][] = [
    [
      '999 aliases',
      persistence({ listKnowledgeAliases: async (_project: unknown, _node: unknown, limit = 500) => aliasRows(999).slice(0, limit) }),
      archive => archive.knowledge.aliases.length,
      999,
    ],
    [
      '999 relations',
      persistence({ listKnowledgeRelations: async (_project: unknown, _node: unknown, limit = 500) => relationRows(999).slice(0, limit) }),
      archive => archive.knowledge.relations.length,
      999,
    ],
    ['999 mentions', mentionStore(999), archive => archive.evidence.mentions.length, 999],
    ['199 assertion evidence links', assertionStore(199), archive => archive.evidence.assertionEvidence.length, 199],
  ];
  for (const [name, store, countOf, expected] of cases)
    await t.test(name, async () => {
      assert.equal(countOf(await exportWorkArchive(store, projectId)), expected);
    });
});

test('archive export rejects an incomplete retained-evidence document inventory', async () => {
  await assert.rejects(
    exportWorkArchive(
      persistence({
        listEvidenceDocumentIds: async () => Array.from({ length: 1000 }, () => randomUUID()),
      }),
      projectId,
    ),
    { code: 'WORK_ARCHIVE_LIMIT' },
  );
});

test('portable archive reports internal authority namespaces without one omission per snapshot', async () => {
  const archive = await exportWorkArchive(
    persistence({
      listPortableModuleRecords: async () => ({
        records: (async function* () {})(),
        omittedAuthorityModules: ['core.authority.snapshots'],
      }),
      listModuleRecords: async () => {
        assert.fail('export must not load historical authority bodies');
      },
    }),
    projectId,
  );
  assert.deepEqual(archive.omittedRecords, ['core.authority.snapshots:*']);
});

test('portable export bounds the authority inventory and stops before records when it overflows', async () => {
  for (const count of [0, 9_999, 10_000, 10_001]) {
    let recordsRead = 0;
    let readLimit: number | undefined;
    const pending = exportWorkArchive(
      persistence({
        listPortableModuleRecords: async (_project: unknown, limit: number) => {
          readLimit = limit;
          return {
            records: (async function* () {
              recordsRead++;
              yield { moduleId: 'story', key: 'note', value: {} };
            })(),
            omittedAuthorityModules: Array.from({ length: Math.min(count, limit) }, (_, index) => `core.authority.${index}`),
          };
        },
      }),
      projectId,
    );
    if (count <= 10_000) assert.equal((await pending).omittedRecords.length, count);
    else await assert.rejects(pending, { status: 413, code: 'WORK_ARCHIVE_LIMIT' });
    assert.equal(readLimit, 10_001);
    assert.equal(recordsRead, count <= 10_000 ? 1 : 0);
  }
});

test('portable export counts project settings before later reads and authority inventory', async () => {
  for (const [settingsCount, authorityCount] of [
    [10_001, 0],
    [10_000, 1],
    [9_999, 1],
  ] as const) {
    let documentsRead = 0;
    let inventoryLimit: number | undefined;
    let recordsRead = 0;
    const settings = Object.fromEntries(Array.from({ length: settingsCount }, (_, index) => [`secret${index}`, index]));
    const pending = exportWorkArchive(
      persistence({
        getProject: async () => ({ id: projectId, title: 'Fixture', settings, version: 1, createdAt: '', updatedAt: '' }),
        listDocuments: async () => {
          documentsRead++;
          return [{ id: documentId, parentId: null, kind: 'scene', title: 'Scene', orderKey: '0', headRevisionId: revisionId }];
        },
        listPortableModuleRecords: async (_project: unknown, limit: number) => {
          inventoryLimit = limit;
          return {
            records: (async function* () {
              recordsRead++;
              yield { moduleId: 'story', key: 'note', value: {} };
            })(),
            omittedAuthorityModules: Array.from({ length: Math.min(authorityCount, limit) }, (_, index) => `core.authority.${index}`),
          };
        },
      }),
      projectId,
    );
    if (settingsCount + authorityCount <= 10_000) {
      const archive = await pending;
      assert.equal(archive.omittedRecords.length, 10_000);
      assert.deepEqual(archive.project.settings, {});
      assert.equal(recordsRead, 1);
    } else {
      await assert.rejects(pending, { status: 413, code: 'WORK_ARCHIVE_LIMIT' });
      assert.equal(recordsRead, 0);
    }
    assert.equal(documentsRead, settingsCount > 10_000 ? 0 : 1);
    assert.equal(inventoryLimit, settingsCount > 10_000 ? undefined : 10_001 - settingsCount);
  }
});

test('portable export counts retained and omitted records separately and stops at the first excess', async () => {
  for (const count of [10_000, 10_001]) {
    let read = 0;
    const records = (async function* () {
      yield { moduleId: 'story', key: 'secret-note', value: { text: 'excluded' } };
      for (let index = 0; index < count; index++) {
        read++;
        yield { moduleId: 'story', key: `note:${index}`, value: {} };
      }
      if (count > 10_000) assert.fail('export must stop reading at the first excess record');
    })();
    const pending = exportWorkArchive(
      persistence({ listPortableModuleRecords: async () => ({ records, omittedAuthorityModules: [] }) }),
      projectId,
    );
    if (count === 10_000) {
      const archive = await pending;
      assert.equal(archive.moduleRecords.length, count);
      assert.deepEqual(archive.omittedRecords, ['story:secret-note']);
    } else await assert.rejects(pending, { status: 413, code: 'WORK_ARCHIVE_LIMIT' });
    assert.equal(read, count);
  }
});

test('portable export stops scanning module records when the retained JSON exceeds 8 MiB', async () => {
  const records = (async function* () {
    yield { moduleId: 'story', key: 'secret-note', value: { text: 'x'.repeat(9 * MiB) } };
    yield { moduleId: 'story', key: 'note', value: { text: String.fromCharCode(92).repeat(4 * MiB + 1) } };
    assert.fail('export must not consume a record after certain byte overflow');
  })();
  await assert.rejects(
    exportWorkArchive(persistence({ listPortableModuleRecords: async () => ({ records, omittedAuthorityModules: [] }) }), projectId),
    { status: 413, code: 'WORK_ARCHIVE_TOO_LARGE' },
  );
});

test('portable export accepts exactly 8 MiB of emitted JSON without charging excluded values or stored metadata', async () => {
  const archiveWith = (text: string) =>
    exportWorkArchive(
      persistence({
        listPortableModuleRecords: async () => ({
          records: (async function* () {
            yield { moduleId: 'story', key: 'secret-note', value: { text: 'x'.repeat(9 * MiB) } };
            yield { moduleId: 'story', key: 'note', value: { text }, version: 1 };
          })(),
          omittedAuthorityModules: [],
        }),
      }),
      projectId,
    );
  const overhead = Buffer.byteLength(JSON.stringify(await archiveWith('')), 'utf8');
  const text = 'a'.repeat(8 * MiB - overhead);
  assert.equal(Buffer.byteLength(JSON.stringify(await archiveWith(text)), 'utf8'), 8 * MiB);
  await assert.rejects(archiveWith(`${text}a`), { status: 413, code: 'WORK_ARCHIVE_TOO_LARGE' });
});

test('portable export checks the byte total once and reads 100 exact canonical revision bodies in one batch', async () => {
  const documents = Array.from({ length: 100 }, () => ({
    id: randomUUID(),
    headRevisionId: randomUUID(),
    parentId: null,
    kind: 'scene',
    title: 'Scene',
    orderKey: '0',
  }));
  const heads = documents.map(({ id, headRevisionId }) => ({ documentId: id, revisionId: headRevisionId }));
  let revisionReads = 0;
  let byteReads = 0;
  const archive = await exportWorkArchive(
    persistence({
      listDocuments: async () => documents,
      listEvidenceDocumentIds: async () => [],
      getRevision: async (_project: unknown, _document: unknown, id: string) => {
        revisionReads++;
        return { id, markdown: id };
      },
      getDocumentHeadMarkdownBytes: async (scope: ProjectId, requested: typeof heads) => {
        byteReads++;
        assert.equal(scope, projectId);
        assert.deepEqual(requested, heads);
        return heads.reduce((sum, head) => sum + Buffer.byteLength(head.revisionId, 'utf8'), 0);
      },
      getDocumentHeadRevisions: async (scope: ProjectId, requested: typeof heads) => {
        revisionReads++;
        assert.equal(scope, projectId);
        assert.deepEqual(requested, heads);
        return requested.map(head => ({ ...head, revision: { id: head.revisionId, markdown: head.revisionId } }));
      },
    }),
    projectId,
  );
  assert.deepEqual(
    archive.documents.map(({ id, revisionId, markdown }) => [id, revisionId, markdown]),
    heads
      .toSorted((a, b) => a.documentId.localeCompare(b.documentId))
      .map(({ documentId, revisionId }) => [documentId, revisionId, revisionId]),
  );
  assert.equal(byteReads, 1);
  assert.equal(revisionReads, 1);
});

test('portable export rejects missing canonical revisions before requesting bodies and on lookup', async () => {
  await assert.rejects(
    exportWorkArchive(
      persistence({
        getDocumentHeadMarkdownBytes: async () => null,
        getDocumentHeadRevisions: async () => assert.fail('missing head must not read any bodies'),
      }),
      projectId,
    ),
    { status: 409, code: 'WORK_ARCHIVE_INCOMPLETE' },
  );

  await assert.rejects(
    exportWorkArchive(
      persistence({
        getDocumentHeadRevisions: async () => [{ documentId, revisionId, revision: null }],
      }),
      projectId,
    ),
    { status: 409, code: 'WORK_ARCHIVE_INCOMPLETE' },
  );
});

const MiB = 1024 * 1024;
function sizedDocumentStore(documentCount: number, markdownFor: (index: number) => string, reads: { heads: number; later: number }) {
  const documents = Array.from({ length: documentCount }, () => ({
    id: randomUUID(),
    headRevisionId: randomUUID(),
    parentId: null,
    kind: 'scene',
    title: 'S',
    orderKey: '0',
  }));
  let position = 0;
  return persistence({
    getDocumentHeadMarkdownBytes: async () => documents.reduce((sum, _, index) => sum + Buffer.byteLength(markdownFor(index), 'utf8'), 0),
    listDocuments: async () => documents,
    listEvidenceDocumentIds: async () => {
      reads.later++;
      return [];
    },
    listAllKnowledgeNodes: async () => {
      reads.later++;
      return [];
    },
    listAssertions: async () => {
      reads.later++;
      return [];
    },
    getDocumentHeadRevisions: async (_scope: ProjectId, requested: { documentId: string; revisionId: string }[]) => {
      reads.heads++;
      return requested.map(head => ({ ...head, revision: { id: head.revisionId, markdown: markdownFor(position++) } }));
    },
  });
}
test('archive export accounts for retained settings in the cumulative UTF-8 byte floor', async () => {
  let headReads = 0;
  let knowledgeReads = 0;
  await assert.rejects(
    exportWorkArchive(
      persistence({
        getProject: async () => ({
          id: projectId,
          title: 'Fixture',
          settings: { note: 'あ'.repeat(MiB) },
          version: 1,
          createdAt: '',
          updatedAt: '',
        }),
        getDocumentHeadMarkdownBytes: async () => 6 * MiB,
        getDocumentHeadRevisions: async () => {
          headReads++;
          return [{ documentId, revisionId, revision: { id: revisionId, markdown: 'a'.repeat(6 * MiB) } }];
        },
        listAllKnowledgeNodes: async () => {
          knowledgeReads++;
          return [];
        },
        listEvidenceDocumentIds: async () => [],
      }),
      projectId,
    ),
    { status: 413, code: 'WORK_ARCHIVE_TOO_LARGE' },
  );
  assert.equal(headReads, 0);
  assert.equal(knowledgeReads, 0);
});

const archiveOverhead = async (markdown: string) => {
  const store = sizedDocumentStore(1, () => markdown, { heads: 0, later: 0 });
  return Buffer.byteLength(JSON.stringify(await exportWorkArchive(store, projectId)), 'utf8');
};

test('archive export rejects oversized UTF-8 manuscripts before reading any revision bodies', async () => {
  const reads = { heads: 0, later: 0 };
  await assert.rejects(
    exportWorkArchive(
      sizedDocumentStore(9, () => '𠮷'.repeat(MiB / 4), reads),
      projectId,
    ),
    {
      status: 413,
      code: 'WORK_ARCHIVE_TOO_LARGE',
    },
  );
  assert.equal(reads.heads, 0);
  assert.equal(reads.later, 0);
});

test('archive export counts UTF-8 bytes and JSON escapes, and accepts exactly 8 MiB', async () => {
  const base = await archiveOverhead('');
  // Exactly at the limit with ASCII: the archive is accepted.
  const atLimit = 'a'.repeat(8 * MiB - base);
  assert.equal(await archiveOverhead(atLimit), 8 * MiB);
  // One byte over: rejected.
  await assert.rejects(
    exportWorkArchive(
      sizedDocumentStore(1, () => `${atLimit}a`, { heads: 0, later: 0 }),
      projectId,
    ),
    {
      status: 413,
      code: 'WORK_ARCHIVE_TOO_LARGE',
    },
  );
  // Japanese is 3 bytes per char: 3 MiB of characters (9 MiB bytes) over the limit although < 8 MiB chars.
  const japanese = 'あ'.repeat(3 * MiB);
  assert.ok(japanese.length < 8 * MiB);
  await assert.rejects(
    exportWorkArchive(
      sizedDocumentStore(1, () => japanese, { heads: 0, later: 0 }),
      projectId,
    ),
    {
      code: 'WORK_ARCHIVE_TOO_LARGE',
    },
  );
  // Escapes double the size ("\n" -> 2 bytes, control char -> 6 bytes).
  await assert.rejects(
    exportWorkArchive(
      sizedDocumentStore(1, () => '\n'.repeat(4 * MiB + 1), { heads: 0, later: 0 }),
      projectId,
    ),
    {
      code: 'WORK_ARCHIVE_TOO_LARGE',
    },
  );
});

test('archive export reads related data when the floor is not exceeded', async () => {
  const reads = { heads: 0, later: 0 };
  await exportWorkArchive(
    sizedDocumentStore(3, () => 'a'.repeat(1000), reads),
    projectId,
  );
  assert.equal(reads.heads, 1);
  assert.equal(reads.later, 3);
});

test('archive export stops reading evidence once total retained data exceeds 8 MiB', async () => {
  const reads = { documents: 0, assertions: 0 };
  const evidenceDocuments = Array.from({ length: 100 }, () => randomUUID());
  await assert.rejects(
    exportWorkArchive(
      persistence({
        listPortableModuleRecords: async () => ({
          records: (async function* () {
            yield { moduleId: 'story', key: 'note', value: { text: 'a'.repeat(4 * MiB) } };
          })(),
          omittedAuthorityModules: [],
        }),
        listEvidenceDocumentIds: async () => evidenceDocuments,
        listDocumentEvidence: async (_project: unknown, document: string) => {
          reads.documents++;
          return records(499, () => ({
            id: randomUUID(),
            documentId: document,
            revisionId,
            fromUtf16: 0,
            toUtf16: 1,
            quoteSha256,
            status: 'confirmed',
          }));
        },
        listAssertions: async () => {
          reads.assertions++;
          return [];
        },
      }),
      projectId,
    ),
    { status: 413, code: 'WORK_ARCHIVE_TOO_LARGE' },
  );
  assert.ok(reads.documents < evidenceDocuments.length);
  assert.equal(reads.assertions, 0);
});

test('archive export ranks a sibling group whose stored order key exceeds the archive bound', async () => {
  const ids = [documentId, randomUUID()];
  const revisions = [revisionId, randomUUID()];
  const archive = await exportWorkArchive(
    persistence({
      listDocuments: async () =>
        ids.map((id, index) => ({
          id,
          parentId: null,
          kind: 'scene',
          title: 'Scene',
          orderKey: 'Z'.repeat(512 + index),
          headRevisionId: revisions[index],
        })),
      getDocumentHeadRevisions: async () =>
        ids.map((id, index) => ({
          documentId: id,
          revisionId: revisions[index],
          revision: { id: revisions[index], markdown: 'x' },
        })),
    }),
    projectId,
  );
  const keys = new Map(archive.documents.map(document => [document.id as string, document.orderKey]));
  assert.deepEqual(
    ids.map(id => keys.get(id)),
    ['0000000001', '0000000002'],
  );
});

test('archive export stops scanning knowledge when the distinct aggregate limit overflows', async t => {
  for (const kind of ['aliases', 'relations'] as const) {
    for (const count of [10_000, 10_001]) {
      await t.test(`${kind} at ${count}`, async () => {
        // At most 900 distinct records per node. Relations appear at both endpoints.
        const nodes = Array.from({ length: Math.ceil(count / 900) * 2 }, () => randomUUID());
        let emitted = 0;
        const store = persistence({
          listAllKnowledgeNodes: async () => nodes.map(id => ({ id, type: 'person', name: 'A', attributes: {}, status: 'confirmed' })),
          async *scanKnowledgeGraphBatches() {
            for (let index = 0; emitted < count; index += 2) {
              const [sourceId, targetId] = nodes.slice(index, index + 2);
              const size = Math.min(900, count - emitted);
              emitted += size;
              if (kind === 'aliases') {
                yield {
                  aliases: records(size, n => ({
                    nodeId: sourceId,
                    alias: { id: randomUUID(), nodeId: sourceId, surface: `n${n}`, normalized: `n${n}`, scope: null, status: 'confirmed' },
                  })),
                  relations: [],
                };
              } else {
                const relations = records(size, n => ({
                  id: randomUUID(),
                  sourceId,
                  targetId,
                  type: `r${n}`,
                  attributes: {},
                  validity: {},
                  status: 'confirmed',
                }));
                yield { aliases: [], relations: [sourceId, targetId].flatMap(nodeId => relations.map(relation => ({ nodeId, relation }))) };
              }
            }
            if (count > 10_000) assert.fail('export must stop before requesting another Knowledge page');
          },
        });
        const result = exportWorkArchive(store, projectId);
        if (count === 10_000) assert.equal((await result).knowledge[kind].length, count);
        else await assert.rejects(result, { status: 413, code: 'WORK_ARCHIVE_LIMIT' });
      });
    }
  }
});

test('archive export stops reading evidence at the aggregate count before the later assertion read', async t => {
  for (const current of [true, false]) {
    await t.test(current ? 'current' : 'unresolved', async () => {
      const maximum = current ? 10_000 : 20_000;
      // Unknown revision IDs exercise the independently bounded unresolved bucket.
      const ids = Array.from({ length: Math.ceil((maximum + 1) / 499) + 1 }, () => randomUUID());
      let reads = 0;
      await assert.rejects(
        exportWorkArchive(
          persistence({
            listDocuments: async () =>
              ids.map(id => ({ id, parentId: null, kind: 'scene', title: 'Scene', orderKey: id, headRevisionId: revisionId })),
            getDocumentHeadRevisions: async (_scope: unknown, heads: { documentId: string; revisionId: string }[]) =>
              heads.map(head => ({ ...head, revision: { id: head.revisionId, markdown: 'x' } })),
            listEvidenceDocumentIds: async () => ids,
            listDocumentEvidence: async (_project: unknown, document: string) => {
              reads++;
              return records(499, () => ({
                id: randomUUID(),
                documentId: document,
                revisionId: current ? revisionId : randomUUID(),
                fromUtf16: 0,
                toUtf16: 1,
                quoteSha256,
                status: 'confirmed',
              }));
            },
            listAssertions: async () => assert.fail('export must not read assertions after an aggregate evidence overflow'),
          }),
          projectId,
        ),
        { status: 413, code: 'WORK_ARCHIVE_LIMIT' },
      );
      assert.ok(reads < ids.length);
    });
  }
});

test('archive export stops after cumulative mention and assertion-evidence link limits', async t => {
  for (const kind of ['mentions', 'assertionEvidence'] as const) {
    await t.test(kind, async () => {
      const pageSize = kind === 'mentions' ? 900 : 199;
      const count = 40_001;
      const anchors = records(Math.ceil(count / pageSize) + 1, () => ({
        id: randomUUID(),
        documentId,
        revisionId: kind === 'mentions' ? revisionId : randomUUID(),
        fromUtf16: 0,
        toUtf16: 1,
        quoteSha256,
        status: 'confirmed',
      }));
      const linkedIds = Array.from({ length: pageSize }, () => randomUUID());
      let emitted = 0;
      await assert.rejects(
        exportWorkArchive(
          persistence({
            listEvidenceDocumentIds: async () => [documentId],
            listDocumentEvidence: async () => anchors,
            async *scanEvidenceLinkPages(_project: unknown, ids: readonly string[]) {
              for (const id of ids) {
                const size = Math.min(pageSize, count - emitted);
                emitted += size;
                yield {
                  evidenceId: id,
                  mentions:
                    kind === 'mentions'
                      ? records(size, n => ({
                          evidenceId: id,
                          nodeId: linkedIds[n],
                          status: 'confirmed',
                          source: 'a',
                          confidence: null,
                          extractorVersion: null,
                        }))
                      : [],
                  assertions:
                    kind === 'assertionEvidence'
                      ? records(size, n => ({ assertionId: linkedIds[n], evidenceId: id, role: 'supports' }))
                      : [],
                };
                if (emitted === count) assert.fail('export must stop retrieving pages after aggregate link overflow');
              }
            },
          }),
          projectId,
        ),
        { status: 413, code: 'WORK_ARCHIVE_LIMIT' },
      );
      assert.equal(emitted, count);
    });
  }
});
