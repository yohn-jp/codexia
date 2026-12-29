import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { readOpenWorkZip } from './open-work-import';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const work = id(1);

interface Fixture {
  readonly kind: string;
  readonly parent?: number;
  readonly title: string;
  readonly markdown: string;
  readonly deleted?: boolean;
}

/** The shape the export writes, including the history and deleted bodies the import must leave behind. */
async function exportZip(
  fixtures: readonly Fixture[],
  tamper: (files: Map<string, string>) => void = () => {},
  extra: readonly [string, string][] = [],
): Promise<Blob> {
  const files = new Map<string, string>();
  const documents = fixtures.map((fixture, index) => ({
    id: id(100 + index),
    parentId: fixture.parent === undefined ? null : id(100 + fixture.parent),
    kind: fixture.kind,
    title: fixture.title,
    orderKey: String(index + 1).padStart(4, '0'),
    headRevisionId: id(200 + index),
    deletedAt: fixture.deleted ? '2026-01-01T00:00:00.000Z' : null,
    path: fixture.deleted
      ? `history/documents/deleted/${id(100 + index)}/${id(200 + index)}.md`
      : `manuscript/${index + 1}-${id(100 + index)}/index.md`,
    markdown: fixture.markdown,
  }));
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  for (const document of documents) files.set(document.path, document.markdown);
  files.set(`history/documents/${documents[0]?.id}/${id(900)}.md`, '旧版');
  files.set(
    'metadata/project.json',
    JSON.stringify({ id: work, title: '作品名', version: 3, documents: documents.map(({ path, markdown, ...row }) => row) }),
  );
  files.set(
    'history/revisions.json',
    JSON.stringify(
      documents.map(document => ({
        id: document.headRevisionId,
        documentId: document.id,
        sha256: sha(document.markdown),
        path: document.path,
      })),
    ),
  );
  const manifest = {
    format: 'codexia-open-work/v1',
    projectId: work,
    snapshotVersion: 3,
    documents: documents.map(({ title, markdown, ...row }) => row),
    files: [...files].map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), sha256: sha(text) })),
  };
  files.set('manifest.json', JSON.stringify(manifest));
  tamper(files);
  const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  for (const [path, text] of [...files, ...extra]) await writer.add(path, new TextReader(text));
  return writer.close();
}

const fixtures: readonly Fixture[] = [
  { kind: 'volume', title: '第一巻', markdown: '' },
  { kind: 'scene', parent: 0, title: '第一場', markdown: '﻿｜東京《とうきょう》\r\n\r\n　朝😀\n' },
  { kind: 'scene', title: '削除した場面', markdown: '消した本文', deleted: true },
];

test('departure ZIP projects the current outline and manuscript byte for byte, without history or deletions', async () => {
  const archive = await readOpenWorkZip(await exportZip(fixtures));
  assert.deepEqual(archive.project, { title: '作品名', settings: {} });
  assert.deepEqual(
    archive.documents.map(({ id, parentId, title, markdown }) => ({ id, parentId, title, markdown })),
    [
      { id: id(100), parentId: null, title: '第一巻', markdown: '' },
      { id: id(101), parentId: id(100), title: '第一場', markdown: fixtures[1]?.markdown },
    ],
  );
  assert.deepEqual(await readOpenWorkZip(await exportZip(fixtures)), archive);
});

test('departure ZIP is rejected when damaged, unsafe or larger than the exchange allows', async () => {
  const scene = `manuscript/2-${id(101)}/index.md`;
  const rejected = [
    exportZip(fixtures, files => files.set(scene, '改変')),
    exportZip(fixtures, files => files.delete(scene)),
    exportZip(fixtures, files => files.delete('manifest.json')),
    exportZip(fixtures, () => {}, [['../escape.md', 'x']]),
    exportZip(fixtures, () => {}, [['/absolute.md', 'x']]),
    exportZip([{ kind: 'scene', parent: 1, title: '孤児', markdown: '' }]),
    Promise.resolve(new Blob(['not a zip'])),
  ];
  for (const zip of rejected) await assert.rejects(readOpenWorkZip(await zip), /破損/u);
  await assert.rejects(
    readOpenWorkZip(await exportZip([{ kind: 'scene', title: '長編', markdown: 'a'.repeat(8 * 1024 * 1024 + 1) }])),
    /8 MiB/u,
  );
});
