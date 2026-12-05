import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { migratePostgresDatabase } from '@codexia/persistence-postgres';
import { Pool } from 'pg';
import { RecentActivityStore } from './recent-activity-store.js';

const url = process.env.CODEXIA_TEST_DATABASE_URL;
if (!url) throw new Error('CODEXIA_TEST_DATABASE_URL is required for PostgreSQL recent activity tests');

const repository = 'project-one';
let pool: Pool;

before(async () => {
  await migratePostgresDatabase(url);
  pool = new Pool({ connectionString: url });
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await pool.query('TRUNCATE codexia_activity.cursor CASCADE');
});

const WRITER = '12345678-1234-4234-8234-123456789abc';

describe('RecentActivityStore (PostgreSQL)', () => {
  it('keeps cursor, writer fence and current writer atomic when a write fails', async () => {
    const store = new RecentActivityStore(pool);
    const input = { sceneId: 'scene-one', sentenceOffset: 1, deviceType: 'desktop' as const };
    await store.upsert('owner', repository, input, { writer: WRITER, sequence: 1 });
    const broken = new Pool({ connectionString: url });
    const flaky = new RecentActivityStore({
      query: broken.query.bind(broken),
      connect: async () => {
        const client = await broken.connect();
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        (client as unknown as { query: unknown }).query = (...args: unknown[]) =>
          typeof args[0] === 'string' && args[0].startsWith('UPDATE codexia_activity.cursor SET current_writer')
            ? Promise.reject(new Error('simulated storage failure'))
            : query(...args);
        return client;
      },
    } as never);
    await assert.rejects(flaky.upsert('owner', repository, { ...input, sentenceOffset: 2 }, { writer: WRITER, sequence: 2 }), {
      code: 'recent_activity_unavailable',
    });
    await broken.end();
    const [kept] = await store.list('owner', repository);
    assert.equal(kept?.sentenceOffset, 1, 'the rolled-back cursor is unchanged');
    const fence = await pool.query('SELECT sequence::int AS sequence FROM codexia_activity.writer');
    assert.deepEqual(fence.rows, [{ sequence: 1 }], 'the writer fence did not advance without its cursor');
    // The fence still admits the retried report.
    assert.equal(
      (await store.upsert('owner', repository, { ...input, sentenceOffset: 2 }, { writer: WRITER, sequence: 2 }))[0]?.sentenceOffset,
      2,
    );
  });

  it('serializes concurrent ordered reports from independent stores', async () => {
    const stores = Array.from({ length: 4 }, () => new RecentActivityStore(pool));
    await Promise.all(
      stores.map((store, index) =>
        store.upsert(
          'owner',
          repository,
          { sceneId: 'scene-one', sentenceOffset: index + 1, deviceType: 'desktop' },
          { writer: WRITER, sequence: index + 1 },
        ),
      ),
    );
    const [item] = await stores[0]!.list('owner', repository);
    const fence = await pool.query('SELECT sequence::int AS sequence FROM codexia_activity.writer');
    assert.equal(fence.rows[0].sequence, 4, 'the highest sequence is the stored fence');
    assert.equal(item?.sentenceOffset, 4, 'stale concurrent reports cannot overwrite the newest one');
  });

  it('reports an unavailable database as a storage error', async () => {
    const dead = new Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none', connectionTimeoutMillis: 500 });
    await assert.rejects(new RecentActivityStore(dead).list('owner', repository), { code: 'recent_activity_unavailable' });
    await dead.end();
  });

  it('rejects rows that break the writer-to-cursor identity', async () => {
    await assert.rejects(
      pool.query(
        `INSERT INTO codexia_activity.writer (owner_key, project_id, device_type, writer_key, sequence, page_sequence)
         VALUES (repeat('a',64), 'p', 'desktop', repeat('b',64), 1, 0)`,
      ),
    );
    await new RecentActivityStore(pool).upsert(
      'owner',
      repository,
      { sceneId: 's', sentenceOffset: 1, deviceType: 'desktop' },
      { writer: WRITER, sequence: 5 },
    );
    await assert.rejects(pool.query('UPDATE codexia_activity.writer SET page_sequence = sequence + 1'));
  });

  it('keeps per-device cursors private, owner/repository scoped, and durable across store instances', async () => {
    const first = new RecentActivityStore(pool);
    assert.deepEqual(await first.list('owner', repository), []);
    await first.upsert('owner', repository, { sceneId: 'scene-one', sentenceOffset: 2, pageIndex: 8, deviceType: 'desktop' });
    const sameDocument = await first.upsert('owner', repository, { sceneId: 'scene-one', sentenceOffset: null, deviceType: 'desktop' });
    assert.equal(
      sameDocument.find(item => item.deviceType === 'desktop')?.pageIndex,
      8,
      'omitted pageIndex keeps the existing document value',
    );
    const nextDocument = await first.upsert('owner', repository, { sceneId: 'scene-two', sentenceOffset: null, deviceType: 'desktop' });
    assert.equal(
      nextDocument.find(item => item.deviceType === 'desktop')?.pageIndex,
      null,
      'a different document does not inherit the page',
    );
    await first.upsert('owner', repository, { sceneId: 'scene-two', sentenceOffset: null, pageIndex: 4, deviceType: 'desktop' });
    const clearedPage = await first.upsert('owner', repository, {
      sceneId: 'scene-two',
      sentenceOffset: null,
      pageIndex: null,
      deviceType: 'desktop',
    });
    assert.equal(clearedPage.find(item => item.deviceType === 'desktop')?.pageIndex, null, 'explicit null clears the page');
    await first.upsert('owner', repository, { sceneId: 'scene-mobile', sentenceOffset: 0, pageIndex: 1, deviceType: 'mobile' });

    const restarted = new RecentActivityStore(pool);
    assert.equal((await restarted.list('owner', repository)).length, 2);
    assert.deepEqual(await restarted.list('another-owner', repository), []);
    assert.deepEqual(await restarted.list('owner', 'project-two'), []);
  });

  it('rejects a new partition at the entry limit without changing readable cursors', async () => {
    const store = new RecentActivityStore(pool);
    const input = { sceneId: 'scene-one', sentenceOffset: 1, deviceType: 'desktop' as const };
    await store.upsert('owner', repository, input);
    await pool.query(
      `INSERT INTO codexia_activity.cursor (owner_key, project_id, device_type, scene_id, updated_at)
       SELECT repeat('a', 64), 'limit-' || n, 'desktop', 'scene', now() FROM generate_series(1, 19999) n`,
    );
    await assert.rejects(store.upsert('owner', 'overflow', input), { code: 'recent_activity_history_full' });
    assert.equal((await store.list('owner', 'overflow')).length, 0);
    assert.equal((await store.list('owner', repository))[0]?.sentenceOffset, 1);
    await store.upsert('owner', repository, { ...input, sentenceOffset: 2 });
    assert.equal((await store.list('owner', repository))[0]?.sentenceOffset, 2);
  });

  it('fences reordered reports across store instances while merging only the omitted reading page', async () => {
    const writer = '12345678-1234-4234-8234-123456789abc';
    const otherWriter = '87654321-1234-4234-8234-123456789abc';
    const first = new RecentActivityStore(pool);
    const put = (store: RecentActivityStore, sequence: number, sentenceOffset: number, pageIndex?: number) =>
      store.upsert(
        'owner',
        repository,
        { sceneId: 'scene-one', sentenceOffset, deviceType: 'desktop', ...(pageIndex === undefined ? {} : { pageIndex }) },
        { writer, sequence },
      );
    await put(first, 3, 30);
    const restarted = new RecentActivityStore(pool);
    const current = (await restarted.list('owner', repository))[0]!;
    assert.equal(current.sentenceOffset, 30);
    const stale = (await put(restarted, 1, 10))[0]!;
    assert.deepEqual(stale, current);
    const olderPage = (await put(restarted, 2, 20, 7))[0]!;
    assert.equal(olderPage.sentenceOffset, 30);
    assert.equal(olderPage.pageIndex, 7);
    assert.equal(olderPage.updatedAt, current.updatedAt);
    assert.deepEqual((await put(restarted, 1, 10, 2))[0], olderPage);
    await put(restarted, 5, 50, 9);
    assert.equal((await put(restarted, 4, 40, 8))[0]?.pageIndex, 9);
    await put(restarted, 7, 70);
    await restarted.upsert(
      'owner',
      repository,
      { sceneId: 'other', sentenceOffset: 80, pageIndex: 12, deviceType: 'desktop' },
      { writer: otherWriter, sequence: 1 },
    );
    assert.equal((await put(restarted, 6, 60, 1))[0]?.pageIndex, 12);
    await put(restarted, 9, 90);
    await restarted.upsert('owner', repository, { sceneId: 'legacy', sentenceOffset: 100, pageIndex: 14, deviceType: 'desktop' });
    assert.equal((await put(restarted, 8, 80, 1))[0]?.pageIndex, 14);
    await restarted.upsert(
      'another-owner',
      repository,
      { sceneId: 'other-owner', sentenceOffset: 1, deviceType: 'desktop' },
      { writer, sequence: 1 },
    );
    await restarted.upsert(
      'owner',
      'other-project',
      { sceneId: 'other-project', sentenceOffset: 1, deviceType: 'desktop' },
      { writer, sequence: 1 },
    );
    await restarted.upsert('owner', repository, { sceneId: 'mobile', sentenceOffset: 1, deviceType: 'mobile' }, { writer, sequence: 1 });
    assert.equal((await restarted.list('another-owner', repository))[0]?.sceneId, 'other-owner');
    assert.equal((await restarted.list('owner', 'other-project'))[0]?.sceneId, 'other-project');
    assert.equal((await restarted.list('owner', repository)).find(item => item.deviceType === 'mobile')?.sceneId, 'mobile');
  });

  it('does not merge a delayed reading page into a newer document', async () => {
    const store = new RecentActivityStore(pool);
    const writer = '12345678-1234-4234-8234-123456789abc';

    await store.upsert('owner', repository, { sceneId: 'scene-two', sentenceOffset: 20, deviceType: 'desktop' }, { writer, sequence: 2 });
    const delayedReading = await store.upsert(
      'owner',
      repository,
      { sceneId: 'scene-one', sentenceOffset: 10, pageIndex: 8, deviceType: 'desktop' },
      { writer, sequence: 1 },
    );

    const latest = delayedReading.find(item => item.deviceType === 'desktop');
    assert.equal(latest?.sceneId, 'scene-two');
    assert.equal(latest?.sentenceOffset, 20);
    assert.equal(latest?.pageIndex, null);
  });

  it('does not restore a delayed page from a previous visit to the same document', async () => {
    const writer = '12345678-1234-4234-8234-123456789abc';

    const put = (store: RecentActivityStore, sceneId: string, sequence: number, pageIndex?: number) =>
      store.upsert(
        'owner',
        repository,
        { sceneId, sentenceOffset: sequence, deviceType: 'desktop', ...(pageIndex === undefined ? {} : { pageIndex }) },
        { writer, sequence },
      );

    const store = new RecentActivityStore(pool);
    await put(store, 'scene-one', 1);
    await put(store, 'scene-two', 3);
    await put(store, 'scene-one', 5);
    const restarted = new RecentActivityStore(pool);
    assert.equal((await put(restarted, 'scene-one', 2, 8))[0]?.pageIndex, null);
    assert.equal((await put(restarted, 'scene-one', 4, 4))[0]?.pageIndex, 4);
    assert.equal((await restarted.list('owner', repository))[0]?.sentenceOffset, 5);
  });
});
