import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { readOpenWorkZip } from './open-work-import';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const work = id(1);

interface Fixture {
  readonly kind: string;
  readonly parent?: number;
  readonly title: string;
  readonly markdown: string;
  readonly deleted?: boolean;
  readonly orderKey?: string;
}

/** The shape the export writes, including the history and deleted bodies the import must leave behind. */
async function exportZip(
  fixtures: readonly Fixture[],
  tamper: (files: Map<string, string>) => void = () => {},
  extra: readonly [string, string | Uint8Array<ArrayBuffer>][] = [],
  projectTitle = '作品名',
): Promise<Blob> {
  const files = new Map<string, string>();
  const documents = fixtures.map((fixture, index) => ({
    id: id(100 + index),
    parentId: fixture.parent === undefined ? null : id(100 + fixture.parent),
    kind: fixture.kind,
    title: fixture.title,
    orderKey: fixture.orderKey ?? String(index + 1).padStart(4, '0'),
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
    JSON.stringify({ id: work, title: projectTitle, version: 3, documents: documents.map(({ path, markdown, ...row }) => row) }),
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
  for (const [path, body] of [...files, ...extra])
    await writer.add(path, typeof body === 'string' ? new TextReader(body) : new Uint8ArrayReader(body));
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

test('departure ZIP keeps the listed sibling order when stored keys exceed the exchange bound', async () => {
  const long = 'a'.repeat(513);
  const zip = await exportZip([
    { kind: 'scene', title: '一', markdown: '', orderKey: long },
    { kind: 'scene', title: '二', markdown: '', orderKey: `${long}0` },
  ]);
  const archive = await readOpenWorkZip(zip);
  assert.deepEqual(
    archive.documents.map(({ title, orderKey }) => [title, orderKey]),
    [
      ['一', '0000000001'],
      ['二', '0000000002'],
    ],
  );
});

test('departure ZIP is rejected when damaged, unsafe or larger than the exchange allows', async () => {
  const scene = `manuscript/2-${id(101)}/index.md`;
  const rejected = [
    exportZip(fixtures, files => files.set(scene, '改変')),
    exportZip(fixtures, files => files.delete(scene)),
    exportZip(fixtures, files => files.delete('manifest.json')),
    exportZip(fixtures, () => {}, [['../escape.md', 'x']]),
    exportZip(fixtures, () => {}, [['/absolute.md', 'x']]),
    // One name as both a file and a directory, and a file that is also a parent.
    exportZip(fixtures, () => {}, [
      ['extra', 'x'],
      ['extra/', ''],
    ]),
    exportZip(fixtures, () => {}, [
      ['extra', 'x'],
      ['extra/child.md', 'x'],
    ]),
    exportZip([{ kind: 'scene', parent: 1, title: '孤児', markdown: '' }]),
    Promise.resolve(new Blob(['not a zip'])),
  ];
  // Controls: extra entries and a long manuscript are accepted on their own, so each rejection is caused by its one defect.
  await readOpenWorkZip(
    await exportZip(fixtures, () => {}, [
      ['extra', 'x'],
      ['unlisted.bin', 'x'],
    ]),
  );
  const manuscript = (length: number) => exportZip([{ kind: 'scene', title: '長編', markdown: 'a'.repeat(length) }]);
  await readOpenWorkZip(await manuscript(7 * 1024 * 1024));
  for (const zip of rejected) await assert.rejects(readOpenWorkZip(await zip), { reason: 'damaged' });
  await assert.rejects(readOpenWorkZip(await manuscript(8 * 1024 * 1024 + 1)), { reason: 'exchange_limit' });
  // An entry the import never reads still counts against the expanded size.
  const unlisted = new Uint8Array(128 * 1024 * 1024);
  await assert.rejects(readOpenWorkZip(await exportZip(fixtures, () => {}, [['unlisted.bin', unlisted]])), { reason: 'archive_limit' });
});

test('departure ZIP rejects conflicting deleted-document catalogs and head references', async () => {
  for (const mismatch of [
    { id: id(999) },
    { deletedAt: null },
    { deletedAt: '2026-02-01T00:00:00.000Z' },
    { parentId: id(100) },
    { kind: 'chapter' },
    { orderKey: 'wrong' },
    { headRevisionId: id(201) },
    { path: `manuscript/2-${id(101)}/index.md` },
  ]) {
    const zip = await exportZip(fixtures, files => {
      const manifest = JSON.parse(files.get('manifest.json') ?? '');
      Object.assign(manifest.documents[2], mismatch);
      files.set('manifest.json', JSON.stringify(manifest));
    });
    await assert.rejects(readOpenWorkZip(zip), { reason: 'damaged' }, JSON.stringify(mismatch));
  }
  const withHeadHash = (sha256?: string) =>
    exportZip(fixtures, files => {
      const path = 'history/revisions.json';
      const revisions = JSON.parse(files.get(path) ?? '');
      if (sha256) revisions[2].sha256 = sha256;
      const body = JSON.stringify(revisions);
      files.set(path, body);
      const manifest = JSON.parse(files.get('manifest.json') ?? '');
      Object.assign(
        manifest.files.find((file: { path: string }) => file.path === path),
        {
          bytes: Buffer.byteLength(body),
          sha256: createHash('sha256').update(body).digest('hex'),
        },
      );
      files.set('manifest.json', JSON.stringify(manifest));
    });
  await readOpenWorkZip(await withHeadHash());
  await assert.rejects(readOpenWorkZip(await withHeadHash('0'.repeat(64))), { reason: 'damaged' });
});

test('departure ZIP rejects a circular outline and data outside the exchange document bounds', async () => {
  const cycle = await exportZip([
    { kind: 'scene', title: '一', markdown: '', parent: 1 },
    { kind: 'scene', title: '二', markdown: '', parent: 0 },
  ]);
  await readOpenWorkZip(
    await exportZip([
      { kind: 'scene', title: '一', markdown: '' },
      { kind: 'scene', title: '二', markdown: '', parent: 0 },
    ]),
  );
  await assert.rejects(readOpenWorkZip(cycle), { reason: 'damaged' });
  const boundary = '🌸'.repeat(512);
  const valid = await readOpenWorkZip(await exportZip([{ kind: 'scene', title: boundary, markdown: '' }], () => {}, [], boundary));
  assert.equal(valid.project.title, boundary);
  assert.equal(valid.documents[0]?.title, boundary);
  for (const title of ['', '　', 'a\0b', `${boundary}🌸`]) {
    await assert.rejects(readOpenWorkZip(await exportZip([{ kind: 'scene', title, markdown: '' }])), { reason: 'damaged' });
    await assert.rejects(readOpenWorkZip(await exportZip(fixtures, () => {}, [], title)), { reason: 'damaged' });
  }
  for (const kind of ['', '　', 'a\0b', `${boundary}🌸`]) {
    await assert.rejects(readOpenWorkZip(await exportZip([{ kind, title: '場面', markdown: '' }])), { reason: 'damaged' });
  }
  for (const invalid of [{ markdown: 'a\0b' }, { orderKey: 'a\0b' }]) {
    await assert.rejects(readOpenWorkZip(await exportZip([{ kind: 'scene', title: '場面', markdown: '', ...invalid }])), {
      reason: 'damaged',
    });
  }
  const excessive = Array.from({ length: 1_000 }, () => ({ kind: 'scene', title: '場面', markdown: '' }));
  assert.equal((await readOpenWorkZip(await exportZip(excessive.slice(1)))).documents.length, 999);
  await assert.rejects(readOpenWorkZip(await exportZip(excessive)), { reason: 'archive_limit' });
});
